"""Define the area the map covers and trim street data to it."""

import math
import tempfile
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import osmium

# Map every station this far from Charing Cross, which takes in Reading, Luton
# and Southend. Few people travel to London daily from further away.
MAP_CENTRE = (51.5074, -0.1278)
MAP_RADIUS_M = 60_000.0
# Keep streets for a 30-minute cycle ride (7.5 km) past the furthest station,
# and places within a 15-minute walk of the furthest area, 9.7 km past it.
_STREETS_RADIUS_M = MAP_RADIUS_M + 11_000.0
_METRES_PER_DEGREE = 111_195.0
_LON_SCALE = math.cos(math.radians(MAP_CENTRE[0]))
# Every feature that a build step reads has one of these tags. Dropping the
# rest, mostly buildings, leaves about a third of the data.
_OSM_KEYS = (
    "amenity",
    "healthcare",
    "highway",
    "landuse",
    "leisure",
    "natural",
    "shop",
)

# Trace Greater London in few enough points to read, as (lat, lon). Every
# station falls on the same side of this line as of the full boundary.
_LONDON_OUTLINE: tuple[tuple[float, float], ...] = (
    (51.286, -0.126),
    (51.378, -0.247),
    (51.325, -0.329),
    (51.378, -0.310),
    (51.466, -0.511),
    (51.614, -0.457),
    (51.644, -0.258),
    (51.690, -0.164),
    (51.682, -0.010),
    (51.606, 0.088),
    (51.633, 0.225),
    (51.539, 0.334),
    (51.526, 0.249),
    (51.343, 0.137),
    (51.297, 0.093),
    (51.325, -0.046),
)


def in_london(lat: float, lon: float) -> bool:
    """Check whether a point lies inside the outline of Greater London."""
    inside = False
    # Count how many edges a line running east from the point would cross.
    previous = _LONDON_OUTLINE[-1]
    for point in _LONDON_OUTLINE:
        (lat_a, lon_a), (lat_b, lon_b) = point, previous
        if (lat_a > lat) != (lat_b > lat) and lon < (
            (lon_b - lon_a) * (lat - lat_a) / (lat_b - lat_a) + lon_a
        ):
            inside = not inside
        previous = point
    return inside


def _near_map(item: Any) -> bool:
    """Check whether an OSM node, way, or mapped area could be needed."""
    if item.is_relation():
        # Some parks, such as nature reserves, are mapped as boundaries.
        return item.tags.get("type") in ("multipolygon", "boundary")
    # Judge a way by its first node, because few are over a kilometre long.
    location = item.nodes[0].location if item.is_way() else item.location
    if not location.valid():
        return False
    # Treat the ground as flat, which is within 1% here and much faster.
    north_m = (location.lat - MAP_CENTRE[0]) * _METRES_PER_DEGREE
    east_m = (location.lon - MAP_CENTRE[1]) * _METRES_PER_DEGREE * _LON_SCALE
    return north_m**2 + east_m**2 <= _STREETS_RADIUS_M**2


def merge_osm_extracts(sources: Sequence[Path], out_path: Path) -> None:
    """Join county street maps into one file that covers only the map's area.

    Neighbouring extracts both hold any street that crosses their border, so
    keep one copy of each.

    Args:
        sources: OSM extracts to join.
        out_path: Destination `.osm.pbf`, replaced if it exists.

    Raises:
        RuntimeError: If an extract is damaged.
    """
    merged = osmium.MergeInputReader()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out_path.parent) as folder:
        for index, source in enumerate(sources):
            trimmed = Path(folder) / f"{index}.osm.pbf"
            with osmium.BackReferenceWriter(trimmed, ref_src=source) as writer:
                for item in (
                    osmium.FileProcessor(source)
                    .with_locations()
                    .with_filter(osmium.filter.KeyFilter(*_OSM_KEYS))
                ):
                    if _near_map(item):
                        writer.add(item)
            merged.add_file(str(trimmed))
        # Rename a finished file, so that a failed run never leaves half of one.
        staged = Path(folder) / "merged.osm.pbf"
        with osmium.SimpleWriter(staged) as writer:
            merged.apply(writer, simplify=True)
        staged.replace(out_path)
