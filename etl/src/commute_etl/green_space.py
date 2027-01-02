"""Work out how much of the land around each area is green space open to all.

Draw the street map onto a fine grid, mark each point as green, water or
neither, and count the points within a 15-minute walk of each area.
"""

import math
from collections.abc import Iterable, Iterator, Sequence
from itertools import pairwise
from pathlib import Path
from typing import Any

import osmium
from h3.api import basic_int as h3_int

from commute_etl.roads import NO_PUBLIC_ACCESS
from commute_etl.thames import (
    EAST_BOUND_LON,
    THAMES_CROSSINGS,
    WEST_BOUND_LON,
    is_south_of_thames,
    south_bank_polygon,
    thames_lat_bounds,
)
from commute_etl.walks import haversine_m, is_walkable_way

# 15 minutes at the speed and detour assumed for every other nearby place.
GREEN_RADIUS_M = 900.0
_STEP_M = 50.0
_RADIUS_STEPS = GREEN_RADIUS_M / _STEP_M
# Leave room for a whole circle around the outermost areas.
_MARGIN = math.ceil(_RADIUS_STEPS) + 2
_METRES_PER_DEGREE = 111_195.0
# About 5,300 points beside streets by the shore are in the sea. Allow nearly
# twice that, as a stray coastline inland adds about 40 to 150 for each area
# it floods.
_MAX_STREETS_IN_SEA = 10_000

_TAG_KEYS = ("amenity", "designation", "highway", "landuse", "leisure", "natural")
_NOT_OPEN = NO_PUBLIC_ACCESS | {"customers", "members"}
_OPEN = frozenset({"yes", "permissive", "designated", "public"})
_PARKS = frozenset(
    {
        ("designation", "common"),
        ("landuse", "common"),
        ("landuse", "recreation_ground"),
        ("landuse", "village_green"),
        ("leisure", "common"),
        ("leisure", "nature_reserve"),
        ("leisure", "park"),
    }
)
# Many of these are private, and the map seldom says so. It also seldom says
# that one is open: most of Epping Forest is just unnamed woods.
_WILD = frozenset(
    {
        ("landuse", "forest"),
        ("natural", "grassland"),
        ("natural", "heath"),
        ("natural", "scrub"),
        ("natural", "wood"),
    }
)
# These are often drawn inside a park or are also tagged as a recreation ground.
_CLOSED = frozenset(
    {
        ("amenity", "school"),
        ("leisure", "golf_course"),
        ("leisure", "sports_centre"),
    }
)
_PATHS = frozenset({"bridleway", "cycleway", "footway", "path", "steps"})
_RIGHTS_OF_WAY = ("public_", "restricted_byway", "byway_open_to_all_traffic")

type _Ring = Sequence[tuple[float, float]]


def _crossings(line: _Ring) -> Iterator[tuple[int, float, bool]]:
    """Yield each grid row a line crosses, the column, and if it goes north."""
    for (row_a, col_a), (row_b, col_b) in pairwise(line):
        for row in range(math.ceil(min(row_a, row_b)), math.ceil(max(row_a, row_b))):
            col = col_a + (row - row_a) * (col_b - col_a) / (row_b - row_a)
            yield row, col, row_b > row_a


class _Layer:
    """A grid of points `_STEP_M` apart, each marked or not."""

    def __init__(self, rows: int, cols: int) -> None:
        self.cols = cols
        self.rows = [bytearray(cols) for _ in range(rows)]

    def fill(self, rings: Iterable[_Ring]) -> None:
        """Mark the points inside a shape's outlines but not in its holes.

        Args:
            rings: Closed outlines and holes as (row, column) positions.
        """
        crossings: dict[int, list[float]] = {}
        for ring in rings:
            for row, col, _ in _crossings(ring):
                crossings.setdefault(row, []).append(col)
        for row, cols in crossings.items():
            # Each pair of crossings enters the shape and then leaves it.
            cols.sort()
            for enter, leave in zip(cols[::2], cols[1::2], strict=True):
                self._mark(row, enter, leave)

    def fill_sea(self, coastlines: Iterable[_Ring]) -> None:
        """Mark the points on the right of coastlines, where the sea is.

        Going east, the sea starts where a coastline runs north and ends where
        one runs south. Where the map is cut off, a sea without an end reaches
        the edge of the grid, but one without a start is left as land, so that
        a gap never floods the country west of it.
        """
        crossings: dict[int, list[tuple[float, bool]]] = {}
        for line in coastlines:
            for row, col, is_north in _crossings(line):
                crossings.setdefault(row, []).append((col, is_north))
        for row, crossed in crossings.items():
            edge = (math.inf, False)
            for (start, is_start), (end, is_next_start) in pairwise(
                [*sorted(crossed), edge]
            ):
                if is_start and not is_next_start:
                    self._mark(row, start, end)

    def _mark(self, row: int, enter: float, leave: float) -> None:
        """Mark the points between two columns, ignoring any off the grid."""
        if 0 <= row < len(self.rows):
            start = math.ceil(min(self.cols, max(0, enter)))
            end = math.ceil(min(self.cols, max(start, leave)))
            self.rows[row][start:end] = b"\1" * (end - start)

    def trace(self, line: _Ring) -> None:
        """Mark a square of points around a path, reaching 75 to 100 metres."""
        for (row_a, col_a), (row_b, col_b) in zip(line, line[1:], strict=False):
            steps = math.ceil(max(abs(row_b - row_a), abs(col_b - col_a))) or 1
            for step in range(steps + 1):
                row = round(row_a + (row_b - row_a) * step / steps)
                col = round(col_a + (col_b - col_a) * step / steps)
                if 1 <= row < len(self.rows) - 1 and 1 <= col < self.cols - 1:
                    for near in self.rows[row - 1 : row + 2]:
                        near[col - 1 : col + 2] = b"\1\1\1"


def _is_open_path(tags: Any) -> bool:
    """Return True if a walkable way is a path the public can probably use."""
    foot_open = tags.get("foot") in _OPEN
    if tags.get("highway") == "track":
        # Many farm and forestry tracks are private with nothing to say so.
        return foot_open or (tags.get("designation") or "").startswith(_RIGHTS_OF_WAY)
    return tags.get("highway") in _PATHS and (
        foot_open or tags.get("access") not in _NOT_OPEN
    )


def green_space_shares(osm_path: Path, cells: Iterable[int]) -> list[int | None]:
    """Return the percentage of land near each area that is public green space.

    Count parks, commons, nature reserves, recreation grounds and gardens open
    to all. Count woods, heath, scrub and grassland only beside a public path,
    because most of those outside London are private. Leave water, including
    the sea, out of both the green space and the land.

    Args:
        osm_path: Street map with the tags that `merge_osm_extracts` keeps.
        cells: H3 cells to measure around.

    Returns:
        A percentage from 0 to 100 for each cell, or None where the street map
        has no streets or land nearby.

    Raises:
        NeighbourhoodSourceError: If a wrong coastline puts streets in the sea.
    """
    centres = [h3_int.cell_to_latlng(cell) for cell in cells]
    if not centres:
        return []
    lats, lons = zip(*centres, strict=True)
    middle_cos = math.cos(math.radians((min(lats) + max(lats)) / 2))
    lat_step = _STEP_M / _METRES_PER_DEGREE
    lon_step = lat_step / middle_cos
    south, west = min(lats) - _MARGIN * lat_step, min(lons) - _MARGIN * lon_step
    size = (
        math.ceil((max(lats) - south) / lat_step) + _MARGIN,
        math.ceil((max(lons) - west) / lon_step) + _MARGIN,
    )
    parks, wild, beside_path, closed, water, mapped = (_Layer(*size) for _ in range(6))

    def place(nodes: Iterable[Any]) -> list[tuple[float, float]]:
        return [((n.lat - south) / lat_step, (n.lon - west) / lon_step) for n in nodes]

    coastlines = []
    keys = osmium.filter.KeyFilter(*_TAG_KEYS)
    for item in (
        osmium.FileProcessor(osm_path)
        .with_areas(keys)
        .with_filter(osmium.filter.EntityFilter(osmium.osm.WAY | osmium.osm.AREA))
        .with_filter(keys)
    ):
        tags = item.tags
        if isinstance(item, osmium.osm.Way) and is_walkable_way(tags):
            mapped.trace(place((item.nodes[0], item.nodes[-1])))
            if _is_open_path(tags):
                beside_path.trace(place(item.nodes))
        if isinstance(item, osmium.osm.Way) and tags.get("natural") == "coastline":
            coastlines.append(place(item.nodes))
        if not isinstance(item, osmium.osm.Area):
            continue
        kinds = {(key, tags.get(key)) for key in _TAG_KEYS}
        access = tags.get("access")
        if ("natural", "water") in kinds or tags.get("wetland") in ("tidalflat", "mud"):
            layer = water
        elif access in _NOT_OPEN or not kinds.isdisjoint(_CLOSED):
            # Close everything inside, such as the woods in a ticketed garden.
            layer = closed
        elif not kinds.isdisjoint(_PARKS) or (
            # Almost every garden on the map belongs to one home.
            ("leisure", "garden") in kinds and access in _OPEN
        ):
            layer = parks
        elif not kinds.isdisjoint(_WILD):
            layer = wild
        else:
            continue
        layer.fill(
            place(ring)
            for outer in item.outer_rings()
            for ring in (outer, *item.inner_rings(outer))
        )

    sea = _Layer(*size)
    sea.fill_sea(coastlines)
    in_sea = sum(
        (int.from_bytes(wet) & int.from_bytes(street)).bit_count()
        for wet, street in zip(sea.rows, mapped.rows, strict=True)
    )
    if in_sea > _MAX_STREETS_IN_SEA:
        # Avoid an import cycle.
        from commute_etl.neighbourhood import NeighbourhoodSourceError

        raise NeighbourhoodSourceError(
            f"Street map puts {in_sea:,} points beside streets in the sea, so a "
            "coastline is wrong. Once OpenStreetMap is fixed, delete the cached map"
        )
    water.fill_sea(coastlines)
    # Combine whole rows at once, as numbers whose bytes are the points.
    num_rows, num_cols = size
    green = []
    for rows in zip(
        *(layer.rows for layer in (parks, wild, beside_path, closed, water)),
        strict=True,
    ):
        park, wood, path, shut, wet = (int.from_bytes(row) for row in rows)
        open_land = (park | (wood & path)) & ~(shut | wet)
        green.append(open_land.to_bytes(num_cols))

    min_t_lat, max_t_lat = thames_lat_bounds()
    north = south + num_rows * lat_step
    east = west + num_cols * lon_step
    overlaps_thames = not (
        north < min_t_lat
        or south > max_t_lat
        or east < WEST_BOUND_LON
        or west > EAST_BOUND_LON
    )
    if not overlaps_thames:
        shares: list[int | None] = []
        for lat, lon in centres:
            middle_row, middle_col = (lat - south) / lat_step, (lon - west) / lon_step
            # Lines of longitude are closer together further north.
            squash = middle_cos / math.cos(math.radians(lat))
            points = green_points = water_points = streets = 0
            for row in range(
                math.ceil(middle_row - _RADIUS_STEPS),
                math.floor(middle_row + _RADIUS_STEPS) + 1,
            ):
                half = math.sqrt(_RADIUS_STEPS**2 - (row - middle_row) ** 2) * squash
                start = math.ceil(middle_col - half)
                end = math.floor(middle_col + half) + 1
                points += end - start
                green_points += green[row].count(1, start, end)
                water_points += water.rows[row].count(1, start, end)
                streets += mapped.rows[row].count(1, start, end)
            land = points - water_points
            shares.append(
                round(100 * green_points / land) if streets and land else None
            )
        return shares

    # Rasterise the River Thames south bank once so opposite-bank green space
    # is only counted where reachable within GREEN_RADIUS_M via a crossing.
    south_bank = _Layer(*size)
    south_bank.fill(
        [
            [
                ((p_lat - south) / lat_step, (p_lon - west) / lon_step)
                for p_lat, p_lon in south_bank_polygon()
            ]
        ]
    )
    one_mask = int.from_bytes(b"\1" * num_cols)
    north_green: list[bytes] = []
    north_land: list[bytes] = []
    north_streets: list[bytes] = []
    south_green: list[bytes] = []
    south_land: list[bytes] = []
    south_streets: list[bytes] = []
    for g_row, w_row, m_row, sb_row in zip(
        green, water.rows, mapped.rows, south_bank.rows, strict=True
    ):
        g_bits = int.from_bytes(g_row)
        dry_bits = one_mask & ~int.from_bytes(w_row)
        m_bits = int.from_bytes(m_row)
        s_bits = int.from_bytes(sb_row)
        n_bits = one_mask ^ s_bits
        north_green.append((g_bits & n_bits).to_bytes(num_cols))
        north_land.append((dry_bits & n_bits).to_bytes(num_cols))
        north_streets.append((m_bits & n_bits).to_bytes(num_cols))
        south_green.append((g_bits & s_bits).to_bytes(num_cols))
        south_land.append((dry_bits & s_bits).to_bytes(num_cols))
        south_streets.append((m_bits & s_bits).to_bytes(num_cols))

    crossing_grid = tuple(
        (
            c.lat,
            c.lon,
            c.overhead_m,
            (c.lat - south) / lat_step,
            (c.lon - west) / lon_step,
        )
        for c in THAMES_CROSSINGS
    )
    crossing_lat_pad = GREEN_RADIUS_M / _METRES_PER_DEGREE + 0.001
    crossing_lon_pad = crossing_lat_pad / middle_cos + 0.001

    shares = []
    for lat, lon in centres:
        middle_row, middle_col = (lat - south) / lat_step, (lon - west) / lon_step
        # Lines of longitude are closer together further north.
        squash = middle_cos / math.cos(math.radians(lat))
        if is_south_of_thames(lat, lon):
            same_green, same_land, same_streets = (
                south_green,
                south_land,
                south_streets,
            )
            opp_green, opp_land, opp_streets = north_green, north_land, north_streets
        else:
            same_green, same_land, same_streets = (
                north_green,
                north_land,
                north_streets,
            )
            opp_green, opp_land, opp_streets = south_green, south_land, south_streets

        green_points = land_points = streets = 0
        for row in range(
            math.ceil(middle_row - _RADIUS_STEPS),
            math.floor(middle_row + _RADIUS_STEPS) + 1,
        ):
            half = math.sqrt(_RADIUS_STEPS**2 - (row - middle_row) ** 2) * squash
            start = math.ceil(middle_col - half)
            end = math.floor(middle_col + half) + 1
            green_points += same_green[row].count(1, start, end)
            land_points += same_land[row].count(1, start, end)
            streets += same_streets[row].count(1, start, end)

        nearby_crossings: list[tuple[float, float, float]] = []
        for c_lat, c_lon, overhead_m, c_row, c_col in crossing_grid:
            if (
                abs(c_lat - lat) > crossing_lat_pad
                or abs(c_lon - lon) > crossing_lon_pad
            ):
                continue
            rem_m = GREEN_RADIUS_M - (haversine_m(lat, lon, c_lat, c_lon) + overhead_m)
            if rem_m > 0.0:
                nearby_crossings.append((c_row, c_col, rem_m / _STEP_M))

        if nearby_crossings:
            row_spans: dict[int, list[tuple[int, int]]] = {}
            for c_row, c_col, rem_steps in nearby_crossings:
                for row in range(
                    max(0, math.ceil(c_row - rem_steps)),
                    min(num_rows, math.floor(c_row + rem_steps) + 1),
                ):
                    half = (
                        math.sqrt(max(0.0, rem_steps**2 - (row - c_row) ** 2)) * squash
                    )
                    start = max(0, math.ceil(c_col - half))
                    end = min(num_cols, math.floor(c_col + half) + 1)
                    if start < end:
                        row_spans.setdefault(row, []).append((start, end))
            for row, spans in row_spans.items():
                spans.sort()
                cur_s, cur_e = spans[0]
                for s, e in spans[1:]:
                    if s <= cur_e:
                        if e > cur_e:
                            cur_e = e
                    else:
                        green_points += opp_green[row].count(1, cur_s, cur_e)
                        land_points += opp_land[row].count(1, cur_s, cur_e)
                        streets += opp_streets[row].count(1, cur_s, cur_e)
                        cur_s, cur_e = s, e
                green_points += opp_green[row].count(1, cur_s, cur_e)
                land_points += opp_land[row].count(1, cur_s, cur_e)
                streets += opp_streets[row].count(1, cur_s, cur_e)

        shares.append(
            round(100 * green_points / land_points) if streets and land_points else None
        )
    return shares
