"""River Thames bank classification and pedestrian crossing distances.

Reads the shared centreline and pedestrian crossing catalogue from
`web/src/worker/thames.json` so ETL and browser code stay in exact parity.
"""

from __future__ import annotations

import json
import math
from dataclasses import dataclass
from pathlib import Path

from commute_etl.walks import haversine_m

THAMES_PATH = Path(__file__).parents[3] / "web/src/worker/thames.json"

SOUTH_BOUND_LAT = 49.0
WEST_BOUND_LON = -2.0
EAST_BOUND_LON = 2.0


@dataclass(frozen=True, slots=True)
class ThamesCrossing:
    """A pedestrian-walkable bridge or foot tunnel across the River Thames."""

    name: str
    lat: float
    lon: float
    overhead_m: float = 0.0


def _load_thames_data() -> tuple[
    tuple[tuple[float, float], ...], tuple[ThamesCrossing, ...]
]:
    """Load the River Thames centreline polyline and pedestrian crossings."""
    raw = json.loads(THAMES_PATH.read_text(encoding="utf-8"))
    centreline = tuple((float(lat), float(lon)) for lat, lon in raw["centreline"])
    crossings = tuple(
        ThamesCrossing(
            name=str(item["name"]),
            lat=float(item["lat"]),
            lon=float(item["lng"]),
            overhead_m=float(item.get("overheadM", 0.0)),
        )
        for item in raw["crossings"]
    )
    return centreline, crossings


THAMES_CENTRELINE, THAMES_CROSSINGS = _load_thames_data()

_MIN_THAMES_LAT = min(lat for lat, _ in THAMES_CENTRELINE)
_MAX_THAMES_LAT = max(lat for lat, _ in THAMES_CENTRELINE)

_SOUTH_BANK_POLYGON: tuple[tuple[float, float], ...] = (
    (THAMES_CENTRELINE[0][0], WEST_BOUND_LON),
    *THAMES_CENTRELINE,
    (THAMES_CENTRELINE[-1][0], EAST_BOUND_LON),
    (SOUTH_BOUND_LAT, EAST_BOUND_LON),
    (SOUTH_BOUND_LAT, WEST_BOUND_LON),
)


def south_bank_polygon() -> tuple[tuple[float, float], ...]:
    """Return the closed south-bank polygon ring as `(lat, lon)` vertices."""
    return (*_SOUTH_BANK_POLYGON, _SOUTH_BANK_POLYGON[0])


def thames_lat_bounds() -> tuple[float, float]:
    """Return `(min_lat, max_lat)` spanned by the River Thames centreline."""
    return _MIN_THAMES_LAT, _MAX_THAMES_LAT


def is_south_of_thames(lat: float, lon: float) -> bool:
    """Return True if `(lat, lon)` lies on the south bank of the River Thames.

    Uses a 2D point-in-polygon check against the south-bank half-plane bounded
    by the River Thames centreline so bends such as the Isle of Dogs, Greenwich
    Peninsula, Rotherhithe, and Barnes classify accurately.

    Args:
        lat: Latitude in WGS84 degrees.
        lon: Longitude in WGS84 degrees.

    Returns:
        True for the south bank, False for the north bank or outside bounds.
    """
    if (
        lat < SOUTH_BOUND_LAT
        or lat > _MAX_THAMES_LAT
        or lon < WEST_BOUND_LON
        or lon > EAST_BOUND_LON
    ):
        return False
    if lat < _MIN_THAMES_LAT:
        return True
    inside = False
    prev_lat, prev_lon = _SOUTH_BANK_POLYGON[-1]
    for curr_lat, curr_lon in _SOUTH_BANK_POLYGON:
        if (curr_lat > lat) != (prev_lat > lat) and lon < (
            (prev_lon - curr_lon) * (lat - curr_lat) / (prev_lat - curr_lat) + curr_lon
        ):
            inside = not inside
        prev_lat, prev_lon = curr_lat, curr_lon
    return inside


def crossing_distance_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Return shortest pedestrian crossing distance in metres across the Thames.

    Args:
        lat1: Origin latitude in WGS84 degrees.
        lon1: Origin longitude in WGS84 degrees.
        lat2: Destination latitude in WGS84 degrees.
        lon2: Destination longitude in WGS84 degrees.

    Returns:
        Minimum distance via a pedestrian bridge or foot tunnel, in metres.
    """
    best = math.inf
    for crossing in THAMES_CROSSINGS:
        dist = (
            haversine_m(lat1, lon1, crossing.lat, crossing.lon)
            + haversine_m(crossing.lat, crossing.lon, lat2, lon2)
            + crossing.overhead_m
        )
        if dist < best:
            best = dist
    return best


def walking_distance_m(
    lat1: float,
    lon1: float,
    lat2: float,
    lon2: float,
    *,
    from_south: bool | None = None,
    to_south: bool | None = None,
) -> float:
    """Return pedestrian walking distance in metres between two coordinates.

    Same-bank pairs use straight-line haversine distance; opposite-bank pairs
    route through the nearest pedestrian bridge or foot tunnel.

    Args:
        lat1: Origin latitude in WGS84 degrees.
        lon1: Origin longitude in WGS84 degrees.
        lat2: Destination latitude in WGS84 degrees.
        lon2: Destination longitude in WGS84 degrees.
        from_south: Optional precomputed `is_south_of_thames(lat1, lon1)`.
        to_south: Optional precomputed `is_south_of_thames(lat2, lon2)`.

    Returns:
        Pedestrian walking distance in metres.
    """
    s1 = is_south_of_thames(lat1, lon1) if from_south is None else from_south
    s2 = is_south_of_thames(lat2, lon2) if to_south is None else to_south
    if s1 == s2:
        return haversine_m(lat1, lon1, lat2, lon2)
    return crossing_distance_m(lat1, lon1, lat2, lon2)
