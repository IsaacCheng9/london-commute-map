"""OSM footpath/cycleway graph extraction and H3 Resolution-9 access-shed ETL."""

import argparse
import heapq
import math
import os
import struct
import sys
import tempfile
from array import array
from collections import Counter
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

import h3
import osmium
import polars as pl
from h3.api import basic_int as h3_ints

from commute_etl.map_area import in_london
from commute_etl.roads import drive_directions, drive_speed_kmh

AccessMode = Literal["walk", "cycle", "drive"]

WALKS_MAGIC = b"LCMW"
WALKS_VERSION = 1
WALKS_FLAGS = 0
WALKS_HEADER_STRUCT = struct.Struct("<4sHHIII")

H3_RESOLUTION = 9
MAX_HEXES = 65535
MAX_STATION_ID = 65535
MAX_WALK_MINS_LIMIT = 45
# Cycle sheds stop sooner because a 45-minute ride more than doubles the file.
MAX_CYCLE_MINS_LIMIT = 30
# Allow 15 minutes of driving after the 5 to park and walk in.
MAX_DRIVE_MINS_LIMIT = 20
# Default Max Walk on the website.
DEFAULT_WALK_FILTER_MINS = 30
_MAX_U32 = 0xFFFF_FFFF
_MAX_U64 = 0xFFFF_FFFF_FFFF_FFFF
_EARTH_RADIUS_M = 6_371_008.8

DEFAULT_ACCESS_MODE: AccessMode = "walk"
DEFAULT_WALK_SPEED_KMH = 4.8
DEFAULT_CYCLE_SPEED_KMH = 15.0
# Only for the way out of the car park, as each road has its own speed.
DEFAULT_DRIVE_SPEED_KMH = 15.0
DEFAULT_WALK_OVERHEAD_MINS = 0.0
DEFAULT_CYCLE_OVERHEAD_MINS = 2.0
DEFAULT_DRIVE_OVERHEAD_MINS = 5.0
_MODE_DEFAULTS: dict[AccessMode, tuple[int, float, float]] = {
    "walk": (MAX_WALK_MINS_LIMIT, DEFAULT_WALK_SPEED_KMH, DEFAULT_WALK_OVERHEAD_MINS),
    "cycle": (
        MAX_CYCLE_MINS_LIMIT,
        DEFAULT_CYCLE_SPEED_KMH,
        DEFAULT_CYCLE_OVERHEAD_MINS,
    ),
    "drive": (
        MAX_DRIVE_MINS_LIMIT,
        DEFAULT_DRIVE_SPEED_KMH,
        DEFAULT_DRIVE_OVERHEAD_MINS,
    ),
}
DEFAULT_STEPS_PENALTY = 1.25
DEFAULT_MAX_SNAP_M = 300.0

WALKABLE_HIGHWAYS: frozenset[str] = frozenset(
    {
        "footway",
        "pedestrian",
        "path",
        "steps",
        "living_street",
        "residential",
        "unclassified",
        "tertiary",
        "tertiary_link",
        "secondary",
        "secondary_link",
        "primary",
        "primary_link",
        "service",
        "track",
        "bridleway",
        "cycleway",
        "corridor",
    }
)

RESTRICTED_HIGHWAYS: frozenset[str] = frozenset(
    {
        "motorway",
        "motorway_link",
        "trunk",
        "trunk_link",
    }
)

CYCLABLE_HIGHWAYS: frozenset[str] = frozenset(
    {
        "cycleway",
        "residential",
        "living_street",
        "unclassified",
        "tertiary",
        "tertiary_link",
        "secondary",
        "secondary_link",
        "primary",
        "primary_link",
        "trunk",
        "trunk_link",
        "service",
        "track",
        "bridleway",
    }
)

CONDITIONAL_CYCLE_HIGHWAYS: frozenset[str] = frozenset(
    {
        "path",
        "footway",
        "pedestrian",
    }
)

# Most homes front these streets. Footpaths, tracks and service roads often cross
# parks and depots, so ignore them in a cell with this many points on streets.
_STREET_HIGHWAYS: frozenset[str] = frozenset(
    {
        "living_street",
        "pedestrian",
        "primary",
        "residential",
        "secondary",
        "tertiary",
        "trunk",
        "unclassified",
    }
)
_MIN_STREET_NODES = 3

# Residential streets show where people live. Outside London, leave out an area
# unless this many of it and its six neighbours have one, because open country
# would more than double the map and pass the file format's limit.
_HOME_HIGHWAYS: frozenset[str] = frozenset({"living_street", "residential"})
_MIN_HOME_CELLS = 3

# Exclude 'discouraged' so walkers and cyclists are not routed along unsafe or
# unpleasant links such as Rotherhithe Tunnel's narrow, fume-filled walkways.
_FORBIDDEN_ACCESS_VALUES: frozenset[str] = frozenset({"no", "private", "discouraged"})
_PERMITTED_FOOT_VALUES: frozenset[str] = frozenset({"yes", "designated", "permissive"})
_RESTRICTED_FOOT_ALLOW_VALUES: frozenset[str] = frozenset(
    {"yes", "designated", "sidewalk"}
)
# With 'separate', the pavement is also mapped as its own path.
_WALKABLE_SIDEWALK_VALUES: frozenset[str] = frozenset(
    {"yes", "both", "left", "right", "separate"}
)
_SIDEWALK_KEYS: tuple[str, ...] = (
    "sidewalk",
    "sidewalk:left",
    "sidewalk:right",
    "sidewalk:both",
)
# Homes front trunk roads this slow more often than faster ones.
_SLOW_SPEED_LIMITS: frozenset[str] = frozenset({"20 mph", "30 mph"})
# Most trunk roads this slow have a pavement. Of those in and around London that
# said either way in December 2026, 75% at 40 mph did, but only 10% at 60 mph.
_PAVED_SPEED_LIMITS: frozenset[str] = _SLOW_SPEED_LIMITS | {"40 mph"}
_FORBIDDEN_BICYCLE_VALUES: frozenset[str] = _FORBIDDEN_ACCESS_VALUES | {"dismount"}
_PERMITTED_BICYCLE_VALUES: frozenset[str] = frozenset(
    {"yes", "designated", "permissive"}
)
_ONEWAY_FORWARD_VALUES: frozenset[str] = frozenset({"yes", "1", "true"})
_ONEWAY_REVERSE_VALUES: frozenset[str] = frozenset({"-1", "reverse"})
_CONTRAFLOW_CYCLEWAY_KEYS: tuple[str, ...] = (
    "cycleway",
    "cycleway:left",
    "cycleway:right",
    "cycleway:both",
)

WALKS_PARQUET_SCHEMA: dict[str, pl.DataType] = {
    "station_id": pl.UInt16(),
    "hex_h3": pl.UInt64(),
    "walk_mins": pl.UInt8(),
}


@dataclass(frozen=True, slots=True)
class Station:
    """Station coordinate record used as a walking-shed origin."""

    station_id: int
    lat: float
    lon: float
    name: str | None = None


@dataclass(frozen=True, slots=True)
class WalkGraph:
    """Walking, cycling or driving routing graph extracted from OSM ways.

    Number the points from 0 in order of OSM node ID and keep them in flat
    arrays, because dictionaries of the 6.7 million around London take 7 GB.

    Attributes:
        points: One row for each point in number order, with its OSM node `id`,
            `lat`, `lon`, and whether it is on a `street` that homes front.
        offsets: Where each point's links start in the next two arrays, plus
            the total. The links of point i are offsets[i]:offsets[i + 1].
        neighbours: Point number at the far end of each link, searching outward
            (symmetric in walk mode; otherwise directed and reversed from the
            direction of travel).
        secs: Travel seconds along each link.
        ways_parsed: Count of routable OSM ways contributing edges.
        home_cells: H3 cells that a residential street runs through.
    """

    points: pl.DataFrame
    offsets: array[int]
    neighbours: array[int]
    secs: array[float]
    ways_parsed: int
    home_cells: frozenset[str] = frozenset()


@dataclass(frozen=True, slots=True)
class WalksTable:
    """In-memory representation of an LCMW v1 station-to-H3 walking table.

    Attributes:
        hex_h3_indices: Strictly ascending unique H3 Resolution-9 integer
            indices (length <= 65535). Dense hex_id is 0..num_hexes.
        station_edge_offsets: CSR offsets into edge_hex_ids and edge_walk_mins
            of length num_stations + 1, starting at 0 and ending at num_edges.
        edge_hex_ids: Dense u16 hex_id targets sorted ascending within each
            station's CSR slice.
        edge_walk_mins: Whole walking minutes (0..=45) per edge.
    """

    hex_h3_indices: tuple[int, ...]
    station_edge_offsets: tuple[int, ...]
    edge_hex_ids: tuple[int, ...]
    edge_walk_mins: tuple[int, ...]

    @property
    def num_hexes(self) -> int:
        """Return the number of unique H3 Resolution-9 cells."""
        return len(self.hex_h3_indices)

    @property
    def num_stations(self) -> int:
        """Return the number of stations represented in the CSR offsets."""
        return max(0, len(self.station_edge_offsets) - 1)

    @property
    def num_edges(self) -> int:
        """Return the total number of (station, hex) walking edges."""
        return len(self.edge_hex_ids)

    def station_edges(self, station_id: int) -> list[tuple[int, int]]:
        """Return (hex_h3, walk_mins) pairs for a single station.

        Args:
            station_id: Zero-based station index.

        Returns:
            List of (h3_int, walk_mins) pairs ordered by ascending hex_id.

        Raises:
            IndexError: If station_id is outside 0..num_stations.
        """
        if station_id < 0 or station_id >= self.num_stations:
            raise IndexError(
                f"station_id {station_id} out of range 0..{self.num_stations}"
            )
        start = self.station_edge_offsets[station_id]
        end = self.station_edge_offsets[station_id + 1]
        return [
            (self.hex_h3_indices[self.edge_hex_ids[i]], self.edge_walk_mins[i])
            for i in range(start, end)
        ]

    def to_dataframe(self) -> pl.DataFrame:
        """Convert the CSR walking table into a flat Polars DataFrame.

        Returns:
            DataFrame with columns (station_id, hex_h3, walk_mins).
        """
        station_ids: list[int] = []
        hex_h3s: list[int] = []
        walk_mins: list[int] = []
        for sid in range(self.num_stations):
            start = self.station_edge_offsets[sid]
            end = self.station_edge_offsets[sid + 1]
            for idx in range(start, end):
                station_ids.append(sid)
                hex_h3s.append(self.hex_h3_indices[self.edge_hex_ids[idx]])
                walk_mins.append(self.edge_walk_mins[idx])
        if not station_ids:
            return pl.DataFrame(schema=WALKS_PARQUET_SCHEMA)
        return pl.DataFrame(
            {
                "station_id": station_ids,
                "hex_h3": hex_h3s,
                "walk_mins": walk_mins,
            },
            schema=WALKS_PARQUET_SCHEMA,
        )


@dataclass(frozen=True, slots=True)
class WalksComputeResult:
    """Result of computing H3 walking sheds for a set of stations."""

    table: WalksTable
    snapped_stations: int
    unsnapped_stations: int


@dataclass(frozen=True, slots=True)
class WalksBuildResult:
    """End-to-end summary of building and persisting an h3_walks.bin file."""

    table: WalksTable
    out_path: Path
    bytes_written: int
    parquet_path: Path | None
    graph_nodes: int
    graph_ways: int
    snapped_stations: int
    unsnapped_stations: int


def _max_access_mins_limit(access_mode: AccessMode) -> int:
    """Return the largest (and default) access cutoff for the chosen mode."""
    return _MODE_DEFAULTS[access_mode][0]


def _resolve_speed_kmh(
    access_mode: AccessMode,
    walk_speed_kmh: float | None,
) -> float:
    """Resolve effective travel speed in km/h for the chosen access mode."""
    if walk_speed_kmh is not None:
        return walk_speed_kmh
    return _MODE_DEFAULTS[access_mode][1]


def _resolve_overhead_mins(
    access_mode: AccessMode,
    access_overhead_mins: float | None,
) -> float:
    """Resolve fixed station access overhead in minutes for the chosen mode."""
    if access_overhead_mins is not None:
        return access_overhead_mins
    return _MODE_DEFAULTS[access_mode][2]


def _validate_parameters(
    *,
    max_walk_mins: int = 0,
    walk_speed_kmh: float = DEFAULT_WALK_SPEED_KMH,
    max_snap_m: float = DEFAULT_MAX_SNAP_M,
    steps_penalty: float = DEFAULT_STEPS_PENALTY,
    access_mode: AccessMode = DEFAULT_ACCESS_MODE,
    access_overhead_mins: float = DEFAULT_WALK_OVERHEAD_MINS,
) -> None:
    """Validate access-shed build parameters before parsing OSM data.

    Args:
        max_walk_mins: Maximum access cutoff in minutes (0 to the mode's
            maximum: 45 for 'walk', 30 for 'cycle' and 20 for 'drive').
        walk_speed_kmh: Travel speed in km/h (> 0).
        max_snap_m: Maximum station-to-graph snap radius in metres (>= 0).
        steps_penalty: Multiplicative cost penalty on highway=steps (>= 1).
        access_mode: Access mode: 'walk', 'cycle' or 'drive'.
        access_overhead_mins: Fixed station overhead in minutes (>= 0).

    Raises:
        ValueError: If any parameter is out of its valid domain.
    """
    if access_mode not in _MODE_DEFAULTS:
        raise ValueError(
            f"access_mode must be 'walk', 'cycle' or 'drive', got {access_mode!r}"
        )
    limit = _max_access_mins_limit(access_mode)
    if (
        isinstance(max_walk_mins, bool)
        or not isinstance(max_walk_mins, int)
        or max_walk_mins < 0
        or max_walk_mins > limit
    ):
        raise ValueError(
            f"max_walk_mins must be an integer in 0..={limit} in "
            f"{access_mode!r} mode, got {max_walk_mins!r}"
        )
    if not math.isfinite(walk_speed_kmh) or walk_speed_kmh <= 0.0:
        raise ValueError(
            f"walk_speed_kmh must be a positive finite number, got {walk_speed_kmh!r}"
        )
    if not math.isfinite(max_snap_m) or max_snap_m < 0.0:
        raise ValueError(
            f"max_snap_m must be a non-negative finite number, got {max_snap_m!r}"
        )
    if not math.isfinite(steps_penalty) or steps_penalty < 1.0:
        raise ValueError(
            f"steps_penalty must be a finite number >= 1.0, got {steps_penalty!r}"
        )
    if (
        isinstance(access_overhead_mins, bool)
        or not math.isfinite(access_overhead_mins)
        or access_overhead_mins < 0.0
    ):
        raise ValueError(
            "access_overhead_mins must be a non-negative finite number, "
            f"got {access_overhead_mins!r}"
        )


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Compute great-circle distance in metres between two WGS84 points.

    Args:
        lat1: Latitude of first point in degrees.
        lon1: Longitude of first point in degrees.
        lat2: Latitude of second point in degrees.
        lon2: Longitude of second point in degrees.

    Returns:
        Geodesic distance in metres.
    """
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dphi = phi2 - phi1
    dlambda = math.radians(lon2 - lon1)
    sin_dphi = math.sin(dphi * 0.5)
    sin_dlambda = math.sin(dlambda * 0.5)
    a = (
        sin_dphi * sin_dphi
        + math.cos(phi1) * math.cos(phi2) * sin_dlambda * sin_dlambda
    )
    return 2.0 * _EARTH_RADIUS_M * math.asin(min(1.0, math.sqrt(a)))


def is_walkable_way(tags: Mapping[str, str] | Any) -> bool:
    """Return True if OSM way tags describe a pedestrian-accessible way.

    Exclude ways with foot=no/private/discouraged, and ways with
    access=no/private/discouraged unless foot=yes/designated/permissive.
    Motorways need foot=yes/designated/sidewalk or a pavement tag. So do trunk
    roads, but assume that one of 40 mph or less has a pavement when no tag
    says either way. Any other foot value keeps walkers off these roads.
    Pedestrians are banned from motorroad=yes unless foot says otherwise.

    Args:
        tags: Mapping or osmium TagList supporting .get(key).

    Returns:
        True when pedestrians may traverse the way, False otherwise.
    """
    highway = tags.get("highway")
    if highway is None:
        return False

    foot = tags.get("foot")
    if foot in _FORBIDDEN_ACCESS_VALUES:
        return False

    access = tags.get("access")
    if access in _FORBIDDEN_ACCESS_VALUES and foot not in _PERMITTED_FOOT_VALUES:
        return False

    if highway not in RESTRICTED_HIGHWAYS:
        return highway in WALKABLE_HIGHWAYS
    if foot is not None:
        return foot in _RESTRICTED_FOOT_ALLOW_VALUES
    if tags.get("motorroad") == "yes":
        return False
    sidewalks = {tags.get(key) for key in _SIDEWALK_KEYS} - {None}
    if sidewalks:
        return not sidewalks.isdisjoint(_WALKABLE_SIDEWALK_VALUES)
    is_trunk = highway in {"trunk", "trunk_link"}
    return is_trunk and tags.get("maxspeed") in _PAVED_SPEED_LIMITS


def is_cyclable_way(tags: Mapping[str, str] | Any) -> bool:
    """Return True if OSM way tags describe a bicycle-routable way.

    Exclude motorways, steps, bus_guideway, raceway, proposed, construction,
    ways with bicycle=no/private/discouraged/dismount, and ways with
    access=no/private/discouraged unless bicycle=yes/designated/permissive.
    Include path, footway, and pedestrian ways only when bicycle is explicitly
    permitted or segregated=yes.

    Args:
        tags: Mapping or osmium TagList supporting .get(key).

    Returns:
        True when cyclists may ride along the way, False otherwise.
    """
    highway = tags.get("highway")
    if highway is None:
        return False

    bicycle = tags.get("bicycle")
    if bicycle in _FORBIDDEN_BICYCLE_VALUES:
        return False

    access = tags.get("access")
    if access in _FORBIDDEN_ACCESS_VALUES and bicycle not in _PERMITTED_BICYCLE_VALUES:
        return False

    if highway in CYCLABLE_HIGHWAYS:
        return True

    if highway in CONDITIONAL_CYCLE_HIGHWAYS:
        return bicycle in _PERMITTED_BICYCLE_VALUES or tags.get("segregated") == "yes"

    return False


def _has_contraflow_cycleway(tags: Mapping[str, str] | Any) -> bool:
    """Return True when any cycleway tag grants contraflow cycling."""
    for key in _CONTRAFLOW_CYCLEWAY_KEYS:
        value = tags.get(key)
        if value is not None and value.startswith("opposite"):
            return True
    return False


def _cycle_way_directions(tags: Mapping[str, str] | Any) -> tuple[bool, bool]:
    """Return (allow_forward, allow_backward) cyclist travel along a way.

    Forward follows the way's node order (A -> B); backward runs against node
    order (B -> A). Respects oneway:bicycle overrides and contraflow cycleway
    tags (cycleway=opposite*, cycleway:left=opposite*,
    cycleway:right=opposite*, cycleway:both=opposite*).

    Args:
        tags: Mapping or osmium TagList supporting .get(key).

    Returns:
        Tuple of booleans (allow_forward, allow_backward).
    """
    oneway_bicycle = tags.get("oneway:bicycle")
    if oneway_bicycle == "no":
        return True, True
    if oneway_bicycle in _ONEWAY_FORWARD_VALUES:
        return True, False
    if oneway_bicycle in _ONEWAY_REVERSE_VALUES:
        return False, True

    if _has_contraflow_cycleway(tags):
        return True, True

    oneway = tags.get("oneway")
    if oneway in _ONEWAY_FORWARD_VALUES:
        return True, False
    if oneway in _ONEWAY_REVERSE_VALUES:
        return False, True
    return True, True


class _WalkGraphHandler(osmium.SimpleHandler):
    """Extract routing edges for one access mode from one or more OSM files."""

    def __init__(
        self,
        walk_speed_mps: float,
        steps_penalty: float,
        *,
        access_mode: AccessMode = DEFAULT_ACCESS_MODE,
        deduplicate_ways: bool = False,
        built_up_cells: Collection[str] = frozenset(),
    ) -> None:
        super().__init__()
        self._walk_speed_mps = walk_speed_mps
        self._steps_penalty = steps_penalty
        self._access_mode = access_mode
        self._built_up_cells = built_up_cells
        self._seen_way_ids: set[int] | None = set() if deduplicate_ways else None
        # Repeat a point for each way through it, and drop the copies later.
        self.point_ids = array("q")
        self.lats = array("d")
        self.lons = array("d")
        self.starts = array("q")
        self.ends = array("q")
        self.secs = array("d")
        self.street_ids = array("q")
        self.ways_parsed = 0
        self.home_cells: set[str] = set()

    def _add_point(self, ref: int, lat: float, lon: float) -> None:
        """Record where a point is."""
        self.point_ids.append(ref)
        self.lats.append(lat)
        self.lons.append(lon)

    def _add_link(self, start: int, end: int, secs: float) -> None:
        """Record a link to follow when searching outward."""
        self.starts.append(start)
        self.ends.append(end)
        self.secs.append(secs)

    def _is_built_up(self, w: Any) -> bool:
        """Check whether the middle of a way is beside a residential street."""
        middle = w.nodes[len(w.nodes) // 2]
        return middle.location.valid() and (
            h3.latlng_to_cell(middle.lat, middle.lon, H3_RESOLUTION)
            in self._built_up_cells
        )

    def way(self, w: Any) -> None:
        """Process one OSM way and add routable consecutive node edges."""
        # Count private streets too, because people still live on them.
        if w.tags.get("highway") in _HOME_HIGHWAYS:
            self.home_cells.update(
                h3.latlng_to_cell(node.lat, node.lon, H3_RESOLUTION)
                for node in w.nodes
                if node.location.valid()
            )
        if self._access_mode == "cycle":
            if not is_cyclable_way(w.tags):
                return
            allow_forward, allow_backward = _cycle_way_directions(w.tags)
            multiplier = 1.0
        elif self._access_mode == "drive":
            speed_kmh = drive_speed_kmh(w.tags, self._is_built_up(w))
            if speed_kmh is None:
                return
            allow_forward, allow_backward = drive_directions(w.tags)
            multiplier = self._walk_speed_mps * 3.6 / speed_kmh
        else:
            if not is_walkable_way(w.tags):
                return
            allow_forward, allow_backward = True, True
            multiplier = (
                self._steps_penalty if w.tags.get("highway") == "steps" else 1.0
            )

        highway = w.tags.get("highway")
        # Walks along a bypass are useful, but nobody's walk starts there.
        if highway in _STREET_HIGHWAYS and (
            self._access_mode == "cycle"
            or highway != "trunk"
            or w.tags.get("maxspeed") in _SLOW_SPEED_LIMITS
        ):
            self.street_ids.extend([node.ref for node in w.nodes])

        has_segment = False

        prev_ref: int | None = None
        prev_lat = 0.0
        prev_lon = 0.0
        for node in w.nodes:
            if not node.location.valid():
                # Break chain so missing nodes do not add shortcut edges.
                prev_ref = None
                continue
            ref = int(node.ref)
            lat = float(node.location.lat)
            lon = float(node.location.lon)
            if prev_ref is not None and ref != prev_ref:
                has_segment = True
                dist_m = haversine_m(prev_lat, prev_lon, lat, lon)
                edge_s = (dist_m / self._walk_speed_mps) * multiplier
                # Dijkstra runs outward from each station to nearby H3 hexes,
                # representing travel from home to the station. Forward travel
                # along a one-way street (prev_ref -> ref) therefore maps to
                # the reversed edge (ref -> prev_ref) in reverse Dijkstra, and
                # reverse travel (ref -> prev_ref, e.g. oneway=-1) maps to
                # (prev_ref -> ref).
                if allow_forward:
                    self._add_link(ref, prev_ref, edge_s)
                if allow_backward:
                    self._add_link(prev_ref, ref, edge_s)
                if not self.point_ids or self.point_ids[-1] != prev_ref:
                    self._add_point(prev_ref, prev_lat, prev_lon)
                self._add_point(ref, lat, lon)
            prev_ref = ref
            prev_lat = lat
            prev_lon = lon

        if has_segment:
            if self._seen_way_ids is None:
                self.ways_parsed += 1
            else:
                way_id = int(w.id)
                if way_id not in self._seen_way_ids:
                    self._seen_way_ids.add(way_id)
                    self.ways_parsed += 1


def _normalize_osm_paths(osm_path: Path | Sequence[Path]) -> tuple[Path, ...]:
    """Validate and deduplicate one or more OSM input file paths.

    Preserves first-seen order and collapses duplicate references to the same
    underlying file (including symlinks, hardlinks, and relative path aliases).

    Args:
        osm_path: Single OSM file path or non-empty sequence of OSM file paths.

    Returns:
        Non-empty tuple of validated, deduplicated OSM file paths.

    Raises:
        TypeError: If osm_path is a string/bytes or contains non-Path entries.
        FileNotFoundError: If any OSM path does not exist.
        ValueError: If osm_path is empty, or any path is a directory or not a
            regular file.
    """
    if isinstance(osm_path, Path):
        candidates: tuple[Path, ...] = (osm_path,)
    elif isinstance(osm_path, (str, bytes)):
        raise TypeError("osm_path must be a Path or sequence of Path objects")
    else:
        candidates = tuple(osm_path)
        if not candidates:
            raise ValueError("At least one OSM file path is required")
        for item in candidates:
            if not isinstance(item, Path):
                raise TypeError(
                    f"OSM path entries must be Path objects, got {type(item).__name__}"
                )

    unique_paths: list[Path] = []
    seen_file_ids: set[tuple[int, int]] = set()
    for path in candidates:
        if not path.exists():
            raise FileNotFoundError(f"OSM file not found: {path}")
        if path.is_dir():
            raise ValueError(f"OSM path is a directory, expected a file: {path}")
        if not path.is_file():
            raise ValueError(f"OSM path is not a regular file: {path}")
        stat_result = path.stat()
        file_id = (stat_result.st_dev, stat_result.st_ino)
        if file_id not in seen_file_ids:
            seen_file_ids.add(file_id)
            unique_paths.append(path)

    return tuple(unique_paths)


def pack_walk_graph(
    points: pl.DataFrame,
    links: pl.DataFrame,
    *,
    ways_parsed: int,
    home_cells: frozenset[str] = frozenset(),
) -> WalkGraph:
    """Number the points and group the links by where they start.

    Args:
        points: Columns id, lat, lon and street. Keep the first of any repeats.
        links: Columns start, end (both point IDs) and secs. Keep the fastest
            of any repeats.
        ways_parsed: Count of routable OSM ways contributing edges.
        home_cells: H3 cells that a residential street runs through.

    Returns:
        WalkGraph with the points in order of ID.
    """
    points = points.unique("id", keep="first").sort("id")
    ids = points["id"]
    # Swap the IDs for numbers half the size before sorting, which needs more
    # memory than any other step.
    links = links.select(
        ids.search_sorted(links["start"]).alias("start"),
        ids.search_sorted(links["end"]).alias("end"),
        "secs",
    )
    links = links.sort("start", "end", "secs").unique(
        ["start", "end"], keep="first", maintain_order=True
    )
    first_links = pl.int_range(points.height + 1, dtype=pl.UInt32, eager=True)
    return WalkGraph(
        points=points,
        offsets=array("I", links["start"].search_sorted(first_links)),
        neighbours=array("I", links["end"]),
        secs=array("d", links["secs"]),
        ways_parsed=ways_parsed,
        home_cells=home_cells,
    )


def extract_walk_graph(
    osm_path: Path | Sequence[Path],
    *,
    walk_speed_kmh: float | None = None,
    steps_penalty: float = DEFAULT_STEPS_PENALTY,
    access_mode: AccessMode = DEFAULT_ACCESS_MODE,
    built_up_cells: Collection[str] = frozenset(),
) -> WalkGraph:
    """Extract a pedestrian, bicycle or car routing graph from one or more OSM files.

    When multiple extracts are provided, duplicate references to the same
    underlying file are collapsed in first-seen order, OSM nodes are
    deduplicated by node ID, and edges across overlapping extract borders are
    deduplicated while retaining the minimum travel time. In 'cycle' and
    'drive' mode, one-way ways are stored in reverse-Dijkstra direction so
    searching outward from a station yields home-to-station times.

    Args:
        osm_path: Path to an .osm.pbf or .osm XML file, or a non-empty
            sequence of paths to merge into one graph.
        walk_speed_kmh: Travel speed in km/h (defaults to 4.8 for 'walk' and
            15.0 for 'cycle'). Unused in 'drive' mode, where each road has
            its own.
        steps_penalty: Time multiplier applied to highway=steps ways in 'walk'
            mode.
        access_mode: Routing network mode: 'walk', 'cycle' or 'drive'.
        built_up_cells: H3 cells with homes, to guess unmapped speed limits
            in 'drive' mode.

    Returns:
        WalkGraph with numbered points and weighted links.

    Raises:
        TypeError: If osm_path is not a Path or sequence of Paths.
        FileNotFoundError: If any OSM file does not exist.
        ValueError: If osm_path is empty, contains a directory or non-regular
            file, or routing parameters are invalid.
    """
    resolved_speed_kmh = _resolve_speed_kmh(access_mode, walk_speed_kmh)
    _validate_parameters(
        walk_speed_kmh=resolved_speed_kmh,
        steps_penalty=steps_penalty,
        access_mode=access_mode,
    )
    osm_paths = _normalize_osm_paths(osm_path)

    speed_mps = resolved_speed_kmh * (1000.0 / 3600.0)
    handler = _WalkGraphHandler(
        walk_speed_mps=speed_mps,
        steps_penalty=steps_penalty,
        access_mode=access_mode,
        deduplicate_ways=len(osm_paths) > 1,
        built_up_cells=built_up_cells,
    )
    for path in osm_paths:
        handler.apply_file(str(path), locations=True)
    return pack_walk_graph(
        pl.DataFrame(
            {"id": handler.point_ids, "lat": handler.lats, "lon": handler.lons},
            schema={"id": pl.Int64, "lat": pl.Float64, "lon": pl.Float64},
        ).with_columns(
            street=pl.col("id").is_in(
                pl.Series(handler.street_ids, dtype=pl.Int64).implode()
            )
        ),
        pl.DataFrame(
            {"start": handler.starts, "end": handler.ends, "secs": handler.secs},
            schema={"start": pl.Int64, "end": pl.Int64, "secs": pl.Float64},
        ),
        ways_parsed=handler.ways_parsed,
        home_cells=frozenset(handler.home_cells),
    )


def load_stations(path: Path) -> list[Station]:
    """Load and validate stations from a CSV or Parquet file.

    Requires columns station_id (contiguous integers 0..N-1 within u16 bounds),
    lat (finite float in -90..90), and lon (finite float in -180..180), plus an
    optional name column.

    Args:
        path: Path to a .csv or .parquet stations file.

    Returns:
        List of Station records sorted by ascending station_id.

    Raises:
        FileNotFoundError: If path does not exist.
        ValueError: If the file extension, schema, or station values are
            invalid.
    """
    if not path.is_file():
        raise FileNotFoundError(f"Stations file not found: {path}")

    suffix = path.suffix.lower()
    if suffix == ".csv":
        try:
            df = pl.read_csv(path)
        except pl.exceptions.NoDataError as exc:
            raise ValueError("Stations file is empty") from exc
    elif suffix in {".parquet", ".pq"}:
        df = pl.read_parquet(path)
    else:
        raise ValueError(
            f"Unsupported stations file format {path.suffix!r}: "
            "expected .csv or .parquet"
        )

    required = {"station_id", "lat", "lon"}
    missing = required - set(df.columns)
    if missing:
        raise ValueError(f"Stations table missing required columns: {sorted(missing)}")

    if df.height == 0:
        return []

    if not df.schema["station_id"].is_integer():
        raise ValueError(
            f"station_id column must be an integer type, got {df.schema['station_id']}"
        )
    if not df.schema["lat"].is_numeric() or not df.schema["lon"].is_numeric():
        raise ValueError("lat and lon columns must be numeric types")

    has_name = "name" in df.columns
    stations: list[Station] = []
    seen_ids: set[int] = set()
    for row in df.iter_rows(named=True):
        raw_sid = row["station_id"]
        raw_lat = row["lat"]
        raw_lon = row["lon"]
        if raw_sid is None or raw_lat is None or raw_lon is None:
            raise ValueError("Stations table contains null station_id, lat, or lon")

        sid = int(raw_sid)
        if sid < 0 or sid > MAX_STATION_ID:
            raise ValueError(
                f"station_id {sid} out of valid u16 range 0..={MAX_STATION_ID}"
            )
        if sid in seen_ids:
            raise ValueError(f"Duplicate station_id {sid} in stations table")
        seen_ids.add(sid)

        lat = float(raw_lat)
        lon = float(raw_lon)
        if not math.isfinite(lat) or lat < -90.0 or lat > 90.0:
            raise ValueError(f"Invalid latitude {lat!r} for station_id {sid}")
        if not math.isfinite(lon) or lon < -180.0 or lon > 180.0:
            raise ValueError(f"Invalid longitude {lon!r} for station_id {sid}")

        name = None
        if has_name and row["name"] is not None:
            name = str(row["name"])
        stations.append(Station(station_id=sid, lat=lat, lon=lon, name=name))

    stations.sort(key=lambda s: s.station_id)
    for expected_id, station in enumerate(stations):
        if station.station_id != expected_id:
            raise ValueError(
                "station_id values must be contiguous 0..N-1; "
                f"expected {expected_id}, got {station.station_id}"
            )
    return stations


def _nearest_point(
    points_by_lat: pl.DataFrame,
    lat: float,
    lon: float,
    max_snap_m: float,
) -> tuple[int, float] | None:
    """Find the closest point on the main streets, or failing that on any path.

    Args:
        points_by_lat: Columns lat, lon, point and main, in order of latitude.
        lat: Query latitude in degrees.
        lon: Query longitude in degrees.
        max_snap_m: Inclusive maximum distance in metres.

    Returns:
        Point number and its distance in metres, or None if no point is within
        max_snap_m. Take the lowest number when several are equally close.
    """
    # Measure only the points in a box slightly larger than the circle.
    d_lat = math.degrees(max_snap_m / _EARTH_RADIUS_M) * 1.01 + 1e-9
    d_lon = d_lat / math.cos(math.radians(min(89.0, abs(lat) + d_lat)))
    lats = points_by_lat["lat"]
    first = lats.search_sorted(lat - d_lat)
    box = points_by_lat[first : lats.search_sorted(lat + d_lat, side="right")]
    near = [
        (not main, dist_m, point)
        for p_lat, p_lon, point, main in box.filter(
            pl.col("lon").is_between(lon - d_lon, lon + d_lon)
        ).iter_rows()
        if (dist_m := haversine_m(lat, lon, p_lat, p_lon)) <= max_snap_m
    ]
    if not near:
        return None
    _, dist_m, point = min(near)
    return point, dist_m


def _largest_scc(graph: WalkGraph) -> bytearray:
    """Flag the points in the largest strongly connected component.

    Uses an iterative implementation of Tarjan's algorithm so deep OSM road
    graphs never hit Python's recursion limit. Ties on component size are
    broken deterministically by smallest minimum node ID.

    Args:
        graph: Directed or undirected WalkGraph.

    Returns:
        One byte for each point: 1 inside the component and 0 outside it.
    """
    offsets, neighbours = graph.offsets, graph.neighbours
    count = graph.points.height
    index = array("i", [-1]) * count
    lowlink = array("i", [0]) * count
    on_stack = bytearray(count)
    next_link = offsets[:count]
    tarjan_stack = array("I")
    next_index = 0
    largest = array("I")
    largest_min = 0

    for start in range(count):
        if index[start] >= 0:
            continue
        call_points = [start]
        while call_points:
            v = call_points[-1]
            if index[v] < 0:
                index[v] = lowlink[v] = next_index
                next_index += 1
                tarjan_stack.append(v)
                on_stack[v] = 1
            if next_link[v] < offsets[v + 1]:
                w = neighbours[next_link[v]]
                next_link[v] += 1
                if index[w] < 0:
                    call_points.append(w)
                elif on_stack[w] and index[w] < lowlink[v]:
                    lowlink[v] = index[w]
                continue
            call_points.pop()
            if call_points and lowlink[v] < lowlink[call_points[-1]]:
                lowlink[call_points[-1]] = lowlink[v]
            if lowlink[v] == index[v]:
                scc = array("I")
                while not scc or scc[-1] != v:
                    scc.append(tarjan_stack.pop())
                    on_stack[scc[-1]] = 0
                if (-len(scc), min(scc)) < (-len(largest), largest_min):
                    largest, largest_min = scc, min(scc)

    flags = bytearray(count)
    for point in largest:
        flags[point] = 1
    return flags


def _index_points(
    graph: WalkGraph, access_mode: AccessMode
) -> tuple[bytearray, pl.DataFrame]:
    """Find the main connected streets, and list the points to start from.

    Args:
        graph: Pedestrian or bicycle WalkGraph.
        access_mode: Access mode, either 'walk' or 'cycle'.

    Returns:
        One byte for each point, 1 on the main streets, and the table that
        `_nearest_point` searches.
    """
    # Start from the main connected streets, because the nearest path can lead
    # nowhere, such as a mapped platform or a one-way dead end.
    is_main = _largest_scc(graph)
    main = pl.Series("main", is_main, dtype=pl.UInt8).cast(pl.Boolean)
    # Keep other walking paths for places that only a tunnel links to the
    # streets, such as the middle of Heathrow.
    points_by_lat = (
        graph.points.select("lat", "lon", pl.int_range(pl.len()).alias("point"), main)
        .filter(pl.lit(access_mode == "walk") | pl.col("main"))
        .sort("lat")
    )
    return is_main, points_by_lat


def _dijkstra_bounded(
    graph: WalkGraph,
    start: int,
    initial_secs: float,
    max_walk_secs: float,
) -> dict[int, float]:
    """Run single-source Dijkstra pruned strictly at max_walk_secs.

    Args:
        graph: WalkGraph for one access mode.
        start: Number of the point to start from.
        initial_secs: Initial access seconds (snap time plus any fixed
            overhead) to reach the first point from the station.
        max_walk_secs: Inclusive maximum access duration in seconds.

    Returns:
        Mapping of reached point number to minimum total access seconds.
    """
    if initial_secs > max_walk_secs:
        return {}

    offsets, neighbours, secs = graph.offsets, graph.neighbours, graph.secs
    dist: dict[int, float] = {start: initial_secs}
    heap: list[tuple[float, int]] = [(initial_secs, start)]
    while heap:
        cur_secs, point = heapq.heappop(heap)
        if cur_secs > dist[point]:
            continue
        for link in range(offsets[point], offsets[point + 1]):
            next_secs = cur_secs + secs[link]
            if next_secs <= max_walk_secs:
                neighbour = neighbours[link]
                if next_secs < dist.get(neighbour, math.inf):
                    dist[neighbour] = next_secs
                    heapq.heappush(heap, (next_secs, neighbour))
    return dist


def _round_access_mins(secs: float) -> int:
    """Round seconds to minutes, keeping walks over 30 minutes above 30.

    Rounding 30.4 minutes down to 30 would let the website's default filter
    show areas that are really over its limit.
    """
    mins = round(secs / 60.0)
    if secs > DEFAULT_WALK_FILTER_MINS * 60:
        return max(DEFAULT_WALK_FILTER_MINS + 1, mins)
    return mins


def _cells_to_map(
    stations: Sequence[Station],
    reached: Sequence[Mapping[int, int]],
    home_cells: Collection[str],
) -> set[int]:
    """Choose which areas to map, leaving out open country outside London.

    Args:
        stations: Stations in the same order as `reached`.
        reached: Areas and minutes within reach of each station.
        home_cells: H3 cells that a residential street runs through.

    Returns:
        Every area within reach of a London station, every station's own area,
        and the other areas that have homes in or next to them.
    """
    homes_nearby = Counter(
        neighbour for cell in home_cells for neighbour in h3.grid_disk(cell, 1)
    )
    cells = {
        h3.str_to_int(cell)
        for cell, homes in homes_nearby.items()
        if homes >= _MIN_HOME_CELLS
    }
    for station, areas in zip(stations, reached, strict=True):
        cells.add(
            h3.str_to_int(h3.latlng_to_cell(station.lat, station.lon, H3_RESOLUTION))
        )
        if in_london(station.lat, station.lon):
            cells.update(areas)
    return cells


def compute_walks_table(
    graph: WalkGraph,
    stations: Sequence[Station],
    *,
    max_walk_mins: int | None = None,
    walk_speed_kmh: float | None = None,
    max_snap_m: float = DEFAULT_MAX_SNAP_M,
    access_mode: AccessMode = DEFAULT_ACCESS_MODE,
    access_overhead_mins: float | None = None,
    mapped_cells: Collection[int] = (),
) -> WalksComputeResult:
    """Compute bounded H3 Resolution-9 access sheds for all stations.

    Snaps each station to the nearest node of the graph's largest strongly
    connected component within max_snap_m, so stations do not snap to
    isolated paths or one-way dead ends. In 'walk' mode, a station with no
    such node nearby uses the nearest node of any kind. Then runs
    bounded Dijkstra up to max_walk_mins including snap time and any fixed
    access overhead (e.g. bike locking/unlocking), and gives each H3
    Resolution-9 cell the median access time of its nodes, or only of those on
    streets that homes front when it has at least 3. Nodes past the cutoff
    count towards the median, so a cell is left out when fewer than half of
    its nodes are within it. A station's own H3 cell is always included. Open
    country outside London is left out, unless it is already on the map.

    Args:
        graph: WalkGraph for one access mode.
        stations: Sequence of stations with contiguous station_id 0..N-1.
        max_walk_mins: Inclusive access-time cutoff in minutes (defaults to
            the maximum: 45 for 'walk', 30 for 'cycle' and 20 for 'drive').
        walk_speed_kmh: Speed in km/h between the station (or car park) and
            the nearest node (defaults to 4.8 for 'walk' and 15.0 otherwise).
        max_snap_m: Maximum station-to-graph snap distance in metres.
        access_mode: Access mode: 'walk', 'cycle' or 'drive'.
        access_overhead_mins: Fixed station overhead in minutes (defaults to
            0.0 for 'walk', 2.0 for 'cycle' and 5.0 for 'drive').
        mapped_cells: H3 cells that are already on the map.

    Returns:
        WalksComputeResult containing the validated WalksTable and snap stats.

    Raises:
        ValueError: If parameters, station ordering, or H3 hex count limits are
            violated.
    """
    resolved_speed_kmh = _resolve_speed_kmh(access_mode, walk_speed_kmh)
    resolved_overhead_mins = _resolve_overhead_mins(access_mode, access_overhead_mins)
    if max_walk_mins is None:
        max_walk_mins = _max_access_mins_limit(access_mode)
    _validate_parameters(
        max_walk_mins=max_walk_mins,
        walk_speed_kmh=resolved_speed_kmh,
        max_snap_m=max_snap_m,
        access_mode=access_mode,
        access_overhead_mins=resolved_overhead_mins,
    )

    ordered_stations = sorted(stations, key=lambda s: s.station_id)
    for expected_id, station in enumerate(ordered_stations):
        if station.station_id != expected_id:
            raise ValueError(
                "station_id values must be contiguous 0..N-1; "
                f"expected {expected_id}, got {station.station_id}"
            )
        if station.station_id > MAX_STATION_ID:
            raise ValueError(
                f"station_id {station.station_id} exceeds u16 limit ({MAX_STATION_ID})"
            )

    speed_mps = resolved_speed_kmh * (1000.0 / 3600.0)
    overhead_secs = resolved_overhead_mins * 60.0
    max_walk_secs = max_walk_mins * 60.0
    is_main, points_by_lat = _index_points(graph, access_mode)
    cells = array(
        "Q",
        (
            h3_ints.latlng_to_cell(lat, lon, H3_RESOLUTION)
            for lat, lon in graph.points.select("lat", "lon").iter_rows()
        ),
    )
    is_street = bytes(graph.points["street"])
    points = graph.points.select("lat", "lon", "street").with_columns(
        cell=pl.Series(cells, dtype=pl.UInt64),
        main=pl.Series(is_main, dtype=pl.UInt8).cast(pl.Boolean),
    )
    # Count the connected streets in each cell once, so that a search can tell
    # how many it did not reach.
    counts = (
        points.filter("main")
        .group_by("cell")
        .agg(all=pl.len(), street=pl.col("street").sum())
        .with_columns(homes=pl.col("street") >= _MIN_STREET_NODES)
    )
    street_cells = set(counts.filter("homes")["cell"])
    main_counts = dict(
        counts.select(
            "cell", pl.when("homes").then("street").otherwise("all")
        ).iter_rows()
    )
    per_station_hex_mins: list[dict[int, int]] = []
    snapped_stations = 0
    unsnapped_stations = 0

    for station in ordered_stations:
        station_h3 = h3.str_to_int(
            h3.latlng_to_cell(station.lat, station.lon, H3_RESOLUTION)
        )
        hex_secs: dict[int, float] = {}
        # Use the time to the first street when the station's own cell has too
        # few streets within reach to say.
        initial_secs = overhead_secs

        snapped = _nearest_point(points_by_lat, station.lat, station.lon, max_snap_m)
        if snapped is None:
            unsnapped_stations += 1
        else:
            snapped_stations += 1
            snap_point, snap_dist_m = snapped
            initial_secs += snap_dist_m / speed_mps
            reached = _dijkstra_bounded(graph, snap_point, initial_secs, max_walk_secs)
            # Paths cut off from the main streets never reach them, so those
            # streets say nothing about how far the walk is.
            on_main = is_main[snap_point]
            needed = main_counts if on_main else {}
            streets_only = street_cells if on_main else set()
            cell_secs: dict[int, list[float]] = {}
            for point, secs in reached.items():
                cell_int = cells[point]
                if cell_int in streets_only and not is_street[point]:
                    continue
                cell_secs.setdefault(cell_int, []).append(secs)

            for cell_int, times in cell_secs.items():
                # Use the typical street. The closest corner would make homes
                # look about three minutes nearer than they are, and a single
                # street near the middle can be a private track or a dead end.
                middle = (max(needed.get(cell_int, 0), len(times)) - 1) // 2
                if middle < len(times):
                    times.sort()
                    hex_secs[cell_int] = times[middle]

        hex_secs.setdefault(station_h3, initial_secs)
        rounded: dict[int, int] = {
            cell_int: min(max_walk_mins, _round_access_mins(secs))
            for cell_int, secs in hex_secs.items()
        }
        per_station_hex_mins.append(rounded)

    mapped = _cells_to_map(ordered_stations, per_station_hex_mins, graph.home_cells)
    mapped.update(mapped_cells)
    all_hexes = mapped & set[int]().union(*per_station_hex_mins)

    if len(all_hexes) > MAX_HEXES:
        raise ValueError(
            f"Unique H3 hex count {len(all_hexes)} exceeds u16 limit ({MAX_HEXES})"
        )

    hex_h3_indices = tuple(sorted(all_hexes))
    hex_to_id = {cell_int: idx for idx, cell_int in enumerate(hex_h3_indices)}

    offsets: list[int] = [0]
    edge_hex_ids: list[int] = []
    edge_walk_mins: list[int] = []
    for station_hexes in per_station_hex_mins:
        pairs = sorted(
            (hex_to_id[cell_int], mins)
            for cell_int, mins in station_hexes.items()
            if cell_int in hex_to_id
        )
        for hex_id, mins in pairs:
            edge_hex_ids.append(hex_id)
            edge_walk_mins.append(mins)
        offsets.append(len(edge_hex_ids))

    table = WalksTable(
        hex_h3_indices=hex_h3_indices,
        station_edge_offsets=tuple(offsets),
        edge_hex_ids=tuple(edge_hex_ids),
        edge_walk_mins=tuple(edge_walk_mins),
    )
    validate_walks_table(table)
    return WalksComputeResult(
        table=table,
        snapped_stations=snapped_stations,
        unsnapped_stations=unsnapped_stations,
    )


def compute_walks_between(
    graph: WalkGraph,
    origins: Sequence[tuple[float, float]],
    places: Sequence[tuple[float, float]],
    max_walk_mins: int,
) -> list[dict[int, float]]:
    """Time the walks between nearby places along real streets.

    Args:
        graph: Pedestrian WalkGraph, where a walk takes as long either way.
        origins: Latitude and longitude of each place to start from.
        places: Latitude and longitude of each place to reach.
        max_walk_mins: Inclusive limit in minutes.

    Returns:
        For each origin, the seconds to each place within the limit, by the
        place's position in `places`. A place over 300 m from any street has
        no walks.
    """
    _, points_by_lat = _index_points(graph, "walk")
    speed_mps = DEFAULT_WALK_SPEED_KMH / 3.6

    def snap(place: tuple[float, float]) -> tuple[int, float] | None:
        nearest = _nearest_point(points_by_lat, *place, DEFAULT_MAX_SNAP_M)
        return nearest and (nearest[0], nearest[1] / speed_mps)

    places_at: dict[int, list[tuple[int, float]]] = {}
    for idx, place in enumerate(places):
        if (snapped := snap(place)) is not None:
            places_at.setdefault(snapped[0], []).append((idx, snapped[1]))

    limit = max_walk_mins * 60.0
    walks: list[dict[int, float]] = []
    for origin in origins:
        snapped = snap(origin)
        reached = _dijkstra_bounded(graph, *snapped, limit) if snapped else {}
        walks.append(
            {
                idx: secs
                for point in sorted(places_at.keys() & reached.keys())
                for idx, extra in places_at[point]
                if (secs := reached[point] + extra) <= limit
            }
        )
    return walks


def validate_walks_table(table: WalksTable) -> None:
    """Validate all LCMW v1 structural, ordering, and range invariants.

    Args:
        table: WalksTable instance to validate.

    Raises:
        ValueError: If any header bound, CSR offset, sorting, or value range
            invariant is violated.
    """
    num_hexes = len(table.hex_h3_indices)
    if num_hexes > MAX_HEXES:
        raise ValueError(
            f"num_hexes {num_hexes} exceeds maximum supported u16 count ({MAX_HEXES})"
        )

    if len(table.station_edge_offsets) == 0:
        raise ValueError("station_edge_offsets must contain at least one element")
    num_stations = len(table.station_edge_offsets) - 1
    if num_stations > _MAX_U32:
        raise ValueError(f"num_stations {num_stations} exceeds u32 maximum")

    num_edges = len(table.edge_hex_ids)
    if num_edges != len(table.edge_walk_mins):
        raise ValueError(
            f"edge_hex_ids length ({num_edges}) does not match "
            f"edge_walk_mins length ({len(table.edge_walk_mins)})"
        )
    if num_edges > _MAX_U32:
        raise ValueError(f"num_edges {num_edges} exceeds u32 maximum")

    prev_h3 = -1
    for idx, h3_int in enumerate(table.hex_h3_indices):
        if h3_int < 0 or h3_int > _MAX_U64:
            raise ValueError(f"hex_h3_indices[{idx}]={h3_int} out of u64 range")
        if h3_int <= prev_h3:
            raise ValueError(
                "hex_h3_indices must be strictly ascending and unique "
                f"(index {idx}: {h3_int} <= {prev_h3})"
            )
        prev_h3 = h3_int

    offsets = table.station_edge_offsets
    if offsets[0] != 0:
        raise ValueError(f"station_edge_offsets[0] must be 0, got {offsets[0]}")
    if offsets[-1] != num_edges:
        raise ValueError(
            f"station_edge_offsets[-1] must equal num_edges ({num_edges}), "
            f"got {offsets[-1]}"
        )

    # Validate monotonicity before slicing edge arrays so every offset lies in
    # 0..=num_edges.
    for s in range(num_stations):
        start = offsets[s]
        end = offsets[s + 1]
        if end < start:
            raise ValueError(
                "station_edge_offsets must be monotonically non-decreasing "
                f"(station {s}: {start} > {end})"
            )

    for s in range(num_stations):
        start = offsets[s]
        end = offsets[s + 1]
        prev_hex_id = -1
        for edge_idx in range(start, end):
            hex_id = table.edge_hex_ids[edge_idx]
            if hex_id < 0 or hex_id >= num_hexes:
                raise ValueError(
                    f"edge_hex_ids[{edge_idx}]={hex_id} out of range 0..{num_hexes}"
                )
            if hex_id <= prev_hex_id:
                raise ValueError(
                    f"edge_hex_ids for station {s} must be strictly ascending "
                    f"(edge {edge_idx}: {hex_id} <= {prev_hex_id})"
                )
            prev_hex_id = hex_id

    for edge_idx, mins in enumerate(table.edge_walk_mins):
        if mins < 0 or mins > MAX_WALK_MINS_LIMIT:
            raise ValueError(
                f"edge_walk_mins[{edge_idx}]={mins} out of range "
                f"0..={MAX_WALK_MINS_LIMIT}"
            )


def serialize_walks_bin(table: WalksTable) -> bytes:
    """Serialize a WalksTable to the exact LCMW v1 binary format.

    Args:
        table: WalksTable to serialize.

    Returns:
        Raw little-endian bytes conforming to the LCMW v1 specification.

    Raises:
        ValueError: If table fails validation.
    """
    validate_walks_table(table)
    num_hexes = table.num_hexes
    num_stations = table.num_stations
    num_edges = table.num_edges

    header = WALKS_HEADER_STRUCT.pack(
        WALKS_MAGIC,
        WALKS_VERSION,
        WALKS_FLAGS,
        num_hexes,
        num_stations,
        num_edges,
    )
    hex_bytes = (
        struct.pack(f"<{num_hexes}Q", *table.hex_h3_indices) if num_hexes else b""
    )
    offset_bytes = struct.pack(
        f"<{num_stations + 1}I",
        *table.station_edge_offsets,
    )
    edge_hex_bytes = (
        struct.pack(f"<{num_edges}H", *table.edge_hex_ids) if num_edges else b""
    )
    edge_min_bytes = bytes(table.edge_walk_mins)
    return b"".join((header, hex_bytes, offset_bytes, edge_hex_bytes, edge_min_bytes))


def deserialize_walks_bin(data: bytes | bytearray | memoryview) -> WalksTable:
    """Parse and validate an LCMW v1 binary payload into a WalksTable.

    Args:
        data: Raw binary bytes of an h3_walks.bin file.

    Returns:
        Validated WalksTable decoded from data.

    Raises:
        ValueError: If header fields, byte length, or body invariants are
            invalid.
    """
    buf = memoryview(data)
    if len(buf) < WALKS_HEADER_STRUCT.size:
        raise ValueError(
            f"Truncated walks binary header: expected at least "
            f"{WALKS_HEADER_STRUCT.size} bytes, got {len(buf)}"
        )

    magic, version, flags, num_hexes, num_stations, num_edges = (
        WALKS_HEADER_STRUCT.unpack_from(buf, 0)
    )
    if magic != WALKS_MAGIC:
        raise ValueError(
            f"Invalid walks binary magic: expected {WALKS_MAGIC!r}, got {magic!r}"
        )
    if version != WALKS_VERSION:
        raise ValueError(
            f"Unsupported walks binary version: expected {WALKS_VERSION}, got {version}"
        )
    if flags != WALKS_FLAGS:
        raise ValueError(
            f"Unsupported walks binary flags: expected {WALKS_FLAGS}, got {flags}"
        )
    if num_hexes > MAX_HEXES:
        raise ValueError(
            f"num_hexes {num_hexes} exceeds maximum supported u16 count ({MAX_HEXES})"
        )

    expected_size = (
        WALKS_HEADER_STRUCT.size
        + num_hexes * 8
        + (num_stations + 1) * 4
        + num_edges * 2
        + num_edges
    )
    if len(buf) != expected_size:
        raise ValueError(
            f"Walks binary length mismatch: expected {expected_size} bytes, "
            f"got {len(buf)}"
        )

    pos = WALKS_HEADER_STRUCT.size
    if num_hexes:
        hex_h3_indices = struct.unpack_from(f"<{num_hexes}Q", buf, pos)
        pos += num_hexes * 8
    else:
        hex_h3_indices = ()

    station_edge_offsets = struct.unpack_from(f"<{num_stations + 1}I", buf, pos)
    pos += (num_stations + 1) * 4

    if num_edges:
        edge_hex_ids = struct.unpack_from(f"<{num_edges}H", buf, pos)
        pos += num_edges * 2
        edge_walk_mins = tuple(buf[pos : pos + num_edges])
    else:
        edge_hex_ids = ()
        edge_walk_mins = ()

    table = WalksTable(
        hex_h3_indices=hex_h3_indices,
        station_edge_offsets=station_edge_offsets,
        edge_hex_ids=edge_hex_ids,
        edge_walk_mins=edge_walk_mins,
    )
    validate_walks_table(table)
    return table


def write_walks_bin(table: WalksTable, path: Path) -> int:
    """Validate and atomically write a WalksTable in LCMW v1 binary format.

    Args:
        table: WalksTable to serialize and write.
        path: Destination path for h3_walks.bin.

    Returns:
        Total number of bytes written.

    Raises:
        ValueError: If table violates LCMW v1 invariants.
    """
    payload = serialize_walks_bin(table)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{path.name}.",
        suffix=".tmp",
        dir=path.parent,
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            fd = -1
            handle.write(payload)
        os.replace(tmp_path, path)
    except BaseException:
        if fd >= 0:
            os.close(fd)
        tmp_path.unlink(missing_ok=True)
        raise
    return len(payload)


def read_walks_bin(path: Path) -> WalksTable:
    """Read and validate an LCMW v1 h3_walks.bin file from disk.

    Args:
        path: Path to an h3_walks.bin file.

    Returns:
        Validated WalksTable decoded from the file.

    Raises:
        FileNotFoundError: If path does not exist.
        ValueError: If the binary contents are malformed or out of bounds.
    """
    return deserialize_walks_bin(path.read_bytes())


def write_walks_parquet(table: WalksTable, path: Path) -> int:
    """Write a WalksTable atomically as a ZSTD Parquet inspection file.

    Args:
        table: WalksTable to export with columns (station_id, hex_h3,
            walk_mins).
        path: Destination Parquet file path.

    Returns:
        Number of rows written.
    """
    validate_walks_table(table)
    df = table.to_dataframe()
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{path.name}.",
        suffix=".tmp",
        dir=path.parent,
    )
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        df.write_parquet(tmp_path, compression="zstd")
        os.replace(tmp_path, path)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise
    return df.height


def _validate_build_outputs(
    osm_paths: Sequence[Path],
    *,
    stations_path: Path,
    out_path: Path,
    parquet_out: Path | None,
) -> None:
    """Ensure output paths are valid and do not overwrite any input file."""
    # Import lazily to avoid a circular import because rents imports walks.
    from commute_etl.rents import _is_same_file

    if out_path.is_dir():
        raise ValueError(f"Output path is a directory: {out_path}")
    if parquet_out is not None:
        if parquet_out.is_dir():
            raise ValueError(f"Parquet output path is a directory: {parquet_out}")
        if _is_same_file(out_path, parquet_out):
            raise ValueError("Binary and Parquet output paths must be different")

    inputs = (*osm_paths, stations_path)
    for output in (out_path, parquet_out):
        if output is None:
            continue
        for source in inputs:
            if _is_same_file(output, source):
                raise ValueError(f"Output path {output} would overwrite input {source}")


def build_walks(
    osm_path: Path | Sequence[Path],
    stations_path: Path,
    out_path: Path,
    *,
    parquet_out: Path | None = None,
    max_walk_mins: int | None = None,
    walk_speed_kmh: float | None = None,
    max_snap_m: float = DEFAULT_MAX_SNAP_M,
    steps_penalty: float = DEFAULT_STEPS_PENALTY,
    access_mode: AccessMode = DEFAULT_ACCESS_MODE,
    access_overhead_mins: float | None = None,
    walk_graph: WalkGraph | None = None,
) -> WalksBuildResult:
    """Build an LCMW v1 walking or cycling access-shed snapshot from OSM inputs.

    Duplicate references to the same OSM file are collapsed in first-seen
    order, and overlapping extracts are merged without duplicating graph edges.
    Multi-extract inputs should preserve complete border-crossing ways (such as
    Geofabrik regional PBFs).

    Args:
        osm_path: Path to an .osm.pbf or .osm XML file, or a non-empty
            sequence of paths to merge.
        stations_path: Path to a stations CSV or Parquet file.
        out_path: Destination path for h3_walks.bin or h3_cycles.bin.
        parquet_out: Optional path for a (station_id, hex_h3, walk_mins) ZSTD
            Parquet export.
        max_walk_mins: Maximum access cutoff in minutes (defaults to the
            maximum: 45 for 'walk', 30 for 'cycle' and 20 for 'drive').
        walk_speed_kmh: Travel speed in km/h (defaults to 4.8 for 'walk' and
            15.0 otherwise). It only affects the way out of the car park in
            'drive' mode.
        max_snap_m: Maximum station-to-graph snap radius in metres (default
            300.0).
        steps_penalty: Multiplicative penalty for highway=steps in 'walk' mode
            (default 1.25).
        access_mode: Access mode: 'walk' (default), 'cycle' or 'drive'.
        access_overhead_mins: Fixed station overhead in minutes (defaults to
            0.0 for 'walk', 2.0 for 'cycle' and 5.0 for 'drive').
        walk_graph: Optional pre-extracted WalkGraph matching `access_mode`,
            `walk_speed_kmh`, and `steps_penalty`. Skips re-parsing `osm_path`
            when supplied.

    Returns:
        WalksBuildResult summarising the generated snapshot and statistics.

    Raises:
        TypeError: If osm_path is not a Path or sequence of Paths.
        FileNotFoundError: If any OSM file or stations_path does not exist.
        ValueError: If parameters, inputs, output collisions, or output bounds
            are invalid.
    """
    resolved_speed_kmh = _resolve_speed_kmh(access_mode, walk_speed_kmh)
    resolved_overhead_mins = _resolve_overhead_mins(access_mode, access_overhead_mins)
    if max_walk_mins is None:
        max_walk_mins = _max_access_mins_limit(access_mode)
    _validate_parameters(
        max_walk_mins=max_walk_mins,
        walk_speed_kmh=resolved_speed_kmh,
        max_snap_m=max_snap_m,
        steps_penalty=steps_penalty,
        access_mode=access_mode,
        access_overhead_mins=resolved_overhead_mins,
    )
    osm_paths = _normalize_osm_paths(osm_path)
    _validate_build_outputs(
        osm_paths,
        stations_path=stations_path,
        out_path=out_path,
        parquet_out=parquet_out,
    )
    stations = load_stations(stations_path)
    graph = (
        walk_graph
        if walk_graph is not None
        else extract_walk_graph(
            osm_paths,
            walk_speed_kmh=resolved_speed_kmh,
            steps_penalty=steps_penalty,
            access_mode=access_mode,
        )
    )
    computed = compute_walks_table(
        graph,
        stations,
        max_walk_mins=max_walk_mins,
        walk_speed_kmh=resolved_speed_kmh,
        max_snap_m=max_snap_m,
        access_mode=access_mode,
        access_overhead_mins=resolved_overhead_mins,
    )
    bytes_written = write_walks_bin(computed.table, out_path)
    if parquet_out is not None:
        write_walks_parquet(computed.table, parquet_out)

    return WalksBuildResult(
        table=computed.table,
        out_path=out_path,
        bytes_written=bytes_written,
        parquet_path=parquet_out,
        graph_nodes=graph.points.height,
        graph_ways=graph.ways_parsed,
        snapped_stations=computed.snapped_stations,
        unsnapped_stations=computed.unsnapped_stations,
    )


def _print_subparser_help(parser: argparse.ArgumentParser) -> int:
    """Print help for the walks group when invoked without a subcommand."""
    parser.print_help()
    return 0


def _run_walks_build_command(args: argparse.Namespace) -> int:
    """Handle the `commute-etl walks build` CLI subcommand.

    Args:
        args: Parsed argparse namespace for `walks build`.

    Returns:
        Exit status code (0 on success, 2 on input or validation error).
    """
    try:
        result = build_walks(
            osm_path=args.osm[0] if len(args.osm) == 1 else tuple(args.osm),
            stations_path=args.stations,
            out_path=args.out,
            parquet_out=args.parquet_out,
            max_walk_mins=args.max_walk_mins,
            walk_speed_kmh=args.walk_speed_kmh,
            max_snap_m=args.max_snap_m,
            access_mode=args.mode,
            access_overhead_mins=args.access_overhead_mins,
        )
    except (ValueError, FileNotFoundError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    label = "cycles" if args.mode == "cycle" else "walks"
    summary = (
        f"Built {label} snapshot {result.out_path} ({result.bytes_written} bytes): "
        f"{result.table.num_stations} stations "
        f"({result.snapped_stations} snapped, {result.unsnapped_stations} unsnapped), "
        f"{result.table.num_hexes} unique H3 hexes, "
        f"{result.table.num_edges} edges"
    )
    if result.parquet_path is not None:
        summary += f", parquet -> {result.parquet_path}"
    print(summary)
    return 0


def register_walks_commands(subparsers: Any) -> None:
    """Register the `walks` subcommand group on the top-level CLI parser.

    Args:
        subparsers: Subparsers action from ArgumentParser.add_subparsers.
    """
    walks_parser = subparsers.add_parser(
        "walks",
        help="Build OSM footpath or cycleway H3 Resolution-9 access-shed snapshots.",
        description=(
            "Build LCMW v1 H3 Resolution-9 walking or cycling binary snapshots."
        ),
    )
    walks_parser.set_defaults(handler=lambda _args: _print_subparser_help(walks_parser))
    walks_subparsers = walks_parser.add_subparsers(dest="walks_command")

    build_parser = walks_subparsers.add_parser(
        "build",
        help="Extract OSM footpaths/cycleways and build an LCMW v1 binary file.",
        description=(
            "Parse one or more OSM PBF or XML files, compute bounded "
            "multi-source walking or cycling sheds from stations onto H3 "
            "Resolution-9 cells, and write an LCMW v1 binary snapshot."
        ),
    )
    build_parser.add_argument(
        "--osm",
        type=Path,
        action="append",
        required=True,
        help=(
            "Path to an input .osm.pbf or .osm XML file (repeatable for "
            "multiple extracts; multi-extract inputs should preserve complete "
            "border-crossing ways, such as Geofabrik regional PBFs)."
        ),
    )
    build_parser.add_argument(
        "--stations",
        type=Path,
        required=True,
        help="Path to stations CSV or Parquet table (station_id, lat, lon).",
    )
    build_parser.add_argument(
        "--out",
        type=Path,
        required=True,
        help="Output path for the LCMW v1 h3_walks.bin or h3_cycles.bin snapshot.",
    )
    build_parser.add_argument(
        "--parquet-out",
        type=Path,
        default=None,
        help=(
            "Optional path to also write a (station_id, hex_h3, walk_mins) "
            "ZSTD Parquet file."
        ),
    )
    build_parser.add_argument(
        "--mode",
        choices=("walk", "cycle"),
        default=DEFAULT_ACCESS_MODE,
        help=(
            "Station access network mode: 'walk' or 'cycle' "
            f"(default: {DEFAULT_ACCESS_MODE})."
        ),
    )
    build_parser.add_argument(
        "--max-walk-mins",
        type=int,
        default=None,
        help=(
            f"Maximum access cutoff in minutes (default and maximum: "
            f"{MAX_WALK_MINS_LIMIT} for walk, {MAX_CYCLE_MINS_LIMIT} for cycle)."
        ),
    )
    build_parser.add_argument(
        "--walk-speed-kmh",
        "--speed-kmh",
        dest="walk_speed_kmh",
        type=float,
        default=None,
        help=(
            f"Travel speed in km/h (default: {DEFAULT_WALK_SPEED_KMH} for "
            f"walk, {DEFAULT_CYCLE_SPEED_KMH} for cycle)."
        ),
    )
    build_parser.add_argument(
        "--access-overhead-mins",
        type=float,
        default=None,
        help=(
            "Fixed station overhead in minutes added to network travel times "
            f"(default: {DEFAULT_WALK_OVERHEAD_MINS} for walk, "
            f"{DEFAULT_CYCLE_OVERHEAD_MINS} for cycle)."
        ),
    )
    build_parser.add_argument(
        "--max-snap-m",
        type=float,
        default=DEFAULT_MAX_SNAP_M,
        help=(
            "Maximum station-to-network snap radius in metres "
            f"(default: {DEFAULT_MAX_SNAP_M})."
        ),
    )
    build_parser.set_defaults(handler=_run_walks_build_command)
