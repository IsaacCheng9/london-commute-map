"""Say which roads cars may use and how fast they are in the morning peak."""

import re
from collections.abc import Mapping
from typing import Any

# Average km/h between 07:00 and 10:00 on main roads with each limit in mph,
# including waits at junctions. The 30 and 40 mph values are fitted to the DfT's
# 2025 speeds on 233 A roads around London (table CGN0503e), less 5% as its peak
# speeds are that much lower. Few of those roads have one of the other limits
# throughout, so their fitted values were uneven and were smoothed by hand.
_PEAK_KMH: dict[int, float] = {
    20: 18.0,
    30: 25.0,
    40: 39.0,
    50: 56.0,
    60: 66.0,
    70: 70.0,
}
# The averages for each road type in the DfT's Journey Time Statistics for 2019,
# also from 07:00 to 10:00, give 84 for motorways and guide the small roads, which
# are slower than their limit suggests.
_MOTORWAY_KMH = 84.0
_SMALL_ROAD_KMH: dict[str, float] = {
    "unclassified": 37.0,
    "residential": 22.0,
    "living_street": 15.0,
    "service": 15.0,
}
_MAIN_ROADS = ("trunk", "primary", "secondary", "tertiary")
_DRIVABLE_HIGHWAYS: frozenset[str] = frozenset(
    {
        "motorway",
        "motorway_link",
        *_MAIN_ROADS,
        *(f"{road}_link" for road in _MAIN_ROADS),
        *_SMALL_ROAD_KMH,
    }
)
# The most specific tag wins, so a bus-only road can be access=no and bus=yes, or
# motor_vehicle=no alone.
_CAR_ACCESS_KEYS = ("motorcar", "motor_vehicle", "vehicle", "access")
NO_PUBLIC_ACCESS: frozenset[str] = frozenset(
    {"no", "private", "permit", "agricultural", "delivery"}
)


def drive_speed_kmh(tags: Mapping[str, str] | Any, built_up: bool) -> float | None:
    """Return the morning peak speed on an OSM way, or None if cars can't use it.

    Args:
        tags: Mapping or osmium TagList supporting .get(key).
        built_up: Whether homes are nearby. Without a mapped limit, assume the
            usual 30 mph there and 60 mph elsewhere.
    """
    highway = tags.get("highway")
    access = next((v for key in _CAR_ACCESS_KEYS if (v := tags.get(key))), None)
    if highway not in _DRIVABLE_HIGHWAYS or access in NO_PUBLIC_ACCESS:
        return None
    # The map can't show a toll. Keep roads that only lead to one, as they often
    # have the tag too.
    crossing = {tags.get("bridge"), tags.get("tunnel")} - {None, "no"}
    if tags.get("toll") == "yes" and crossing:
        return None
    if highway == "motorway":
        return _MOTORWAY_KMH
    mapped = re.match(r"\d+", tags.get("maxspeed") or "")
    limit = int(mapped[0]) if mapped else 30 if built_up else 60
    speed = _PEAK_KMH[min(_PEAK_KMH, key=lambda known: abs(known - limit))]
    return min(speed, _SMALL_ROAD_KMH.get(highway, speed))


def drive_directions(tags: Mapping[str, str] | Any) -> tuple[bool, bool]:
    """Return whether cars may drive along and against a way's node order."""
    oneway = tags.get("oneway")
    if oneway in ("-1", "reverse"):
        return False, True
    # Mappers often leave the tag off roads that are always one-way.
    implied = tags.get("junction") in ("roundabout", "circular") or (
        tags.get("highway") == "motorway"
    )
    return True, oneway not in ("yes", "1", "true") and (oneway == "no" or not implied)
