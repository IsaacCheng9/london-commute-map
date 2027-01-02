"""Build the `timetable.bin` routing snapshot from TfL stop times."""

import argparse
import math
import re
import struct
import sys
from collections import defaultdict
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from itertools import accumulate
from pathlib import Path
from typing import Any

import polars as pl

from commute_etl.delays import (
    WINDOW_ALL,
    WINDOW_SATURDAY_AFTERNOON,
    WINDOW_SATURDAY_LATE,
    WINDOW_WEEKDAY_AM,
    WINDOW_WEEKDAY_PM,
    load_delay_profiles,
    normalize_line_name,
    parse_delays_binary,
)
from commute_etl.rents import _is_same_file, _staged_output
from commute_etl.walks import WalkGraph, compute_walks_between, haversine_m

MODES: dict[str, int] = {
    "tube": 0,
    "Tube": 0,
    "elizabeth": 1,
    "elizabeth-line": 1,
    "Elizabeth": 1,
    "overground": 2,
    "Overground": 2,
    "dlr": 3,
    "DLR": 3,
    "national_rail": 4,
    "national-rail": 4,
    "National Rail": 4,
    "bus": 5,
    "Bus": 5,
    "tram": 6,
    "Tram": 6,
    "river_bus": 7,
    "river-bus": 7,
    "River Bus": 7,
}
NO_DELAY_PROFILE = 0xFFFF
NOT_SERVED = 0xFFFF
MAX_STOP_TIME_MINS = 28 * 60

# Time windows, matching the WINDOW_* constants in engine/router-core. A trip
# belongs to a window if any of it runs between the two times. The evening
# runs late so that long journeys home from 19:30 can finish on a bad day. The
# afternoon only has to cover quick trips of up to two hours that arrive by 14:00.
WINDOWS = (
    # (mask, service day, start, end)
    (WINDOW_WEEKDAY_AM, "weekday", 6 * 60, 10 * 60),
    (WINDOW_SATURDAY_LATE, "saturday", 22 * 60 + 30, 27 * 60),
    (WINDOW_WEEKDAY_PM, "weekday", 16 * 60, 22 * 60 + 30),
    (WINDOW_SATURDAY_AFTERNOON, "saturday", 12 * 60, 14 * 60),
)
# Keep the last trains home in a file of their own, as they would slow every
# evening search. Websites from before Saturdays were added look only for the
# weekday mask.
LATE_WINDOWS = (
    (WINDOW_WEEKDAY_PM, "weekday", 22 * 60, MAX_STOP_TIME_MINS),
    (WINDOW_SATURDAY_LATE, "saturday", 22 * 60, MAX_STOP_TIME_MINS),
)

# These lines share platforms, so changing between them needs no walk.
_SHARED_PLATFORM_LINES = frozenset(
    {"Circle", "District", "Hammersmith & City", "Metropolitan"}
)

# Tube lines with deep-level tunnels plus the Elizabeth line; all platforms on
# these lines (including their surface stations) use the 2-minute baseline.
_DEEP_LEVEL_LINES = frozenset(
    {
        "Bakerloo",
        "Central",
        "Elizabeth",
        "Jubilee",
        "Northern",
        "Piccadilly",
        "Victoria",
        "Waterloo & City",
    }
)

_SURFACE_ACCESS_MINS = 1
_DEEP_ACCESS_MINS = 2

# Curated entrance-to-platform times (minutes) for deep-level lines, grouped
# into three tiers above the 2-minute baseline.
_DEEP_STATION_ACCESS_MINS: dict[str, int] = {
    # 5 min: deepest station on the network (58.5 m, lift-only access).
    "hampstead": 5,
    # 4 min: major multi-level hubs and deep lift/long-escalator stations.
    "angel": 4,
    "bank": 4,
    "bond street": 4,
    "canary wharf": 4,
    "covent garden": 4,
    "euston": 4,
    "green park": 4,
    "holborn": 4,
    "king's cross st. pancras": 4,
    "liverpool street": 4,
    "london bridge": 4,
    "oxford circus": 4,
    "paddington": 4,
    "russell square": 4,
    "tottenham court road": 4,
    "victoria": 4,
    "waterloo": 4,
    "westminster": 4,
    # 3 min: smaller single-concourse deep stations.
    "archway": 3,
    "belsize park": 3,
    "camden town": 3,
    "chalk farm": 3,
    "charing cross": 3,
    "elephant & castle": 3,
    "goodge street": 3,
    "leicester square": 3,
    "moorgate": 3,
    "old street": 3,
    "piccadilly circus": 3,
    "warren street": 3,
}

# Southeastern's trains to and from St Pancras. Searches can avoid them, because
# they cost more than other trains.
HIGH_SPEED_LINE = "Southeastern High Speed"
# Searches that allow high-speed trains look for each window's mask moved up by
# this many bits, so that websites from before them go on leaving them out.
_HIGH_SPEED_SHIFT = 4
# Their platforms are at the far end of St Pancras. TfL's planner allows this
# long between them and the Tube station, read on 30 December 2026.
_HIGH_SPEED_ACCESS_MINS = {"king's cross st. pancras": 8}

CHANGE_MINS = 4

# Curated same-station platform-to-platform interchange times (minutes) for
# large multi-line hubs with long connecting passages.
_INTERCHANGE_MINS: dict[str, int] = {
    "bank": 6,
    "euston": 5,
    "green park": 5,
    "king's cross st. pancras": 5,
    "liverpool street": 5,
    "oxford circus": 5,
    "paddington": 5,
    "victoria": 5,
    "waterloo": 5,
}

# Cap official change times between trains, because the 15 minutes at the main
# termini includes slack that commuters do not need.
_MAX_RAIL_CHANGE_MINS = 10
# Estimate entrance-to-platform times for trains as a third of the change time,
# as no source gives them. The resulting 4 minutes matches TfL's planner at
# King's Cross, Euston and Liverpool Street.
_RAIL_ACCESS_SHARE = 3
_MIN_RAIL_ACCESS_MINS = 2

_STATION_ACCESS_SUFFIX_RE = re.compile(
    r"\s+(?:underground|dlr)\s+station$", re.IGNORECASE
)
_MAX_TRANSFER_MINS = 255
_MAX_WALK_M = 500.0
_WALK_M_PER_MIN = 80.0
# Streets and passages are longer than the straight line between stations.
_WALK_DETOUR = 1.3
# Maximum real-street walk between stations, matching the 500 m straight-line
# fallback ceiling (500 * 1.3 / 80 = 8.125 -> 9 min).
_MAX_WALK_MINS = math.ceil(_MAX_WALK_M * _WALK_DETOUR / _WALK_M_PER_MIN)


@dataclass(frozen=True, slots=True)
class Trip:
    """One train, with a time for each stop on its route."""

    window_mask: int
    arrivals: Sequence[int]
    departures: Sequence[int]
    delay_profile_id: int = NO_DELAY_PROFILE
    # Set for a train that only runs in searches that allow high-speed trains
    # (True) or avoid them (False).
    high_speed: bool | None = None


@dataclass(frozen=True, slots=True)
class Route:
    """Trips on one line that call at the same stops in the same order."""

    name: str
    mode: int
    line_id: int
    stops: Sequence[int]
    trips: list[Trip] = field(default_factory=list)


@dataclass(frozen=True, slots=True)
class _RailNetwork:
    """Intermediate rail network shared by timetable and bus builders."""

    stations: pl.DataFrame
    entrance_names: list[str]
    platform_names: list[str]
    platforms: list[list[tuple[int, int]]]
    routes: list[Route]
    transfers: list[tuple[int, int, int]]
    num_lines: int


def _offsets(lengths: Iterable[int]) -> list[int]:
    """Turn list lengths into start offsets, ending with the total.

    Args:
        lengths: Length of each list.

    Returns:
        Offsets, one longer than lengths.
    """
    return list(accumulate(lengths, initial=0))


def serialize_timetable(
    stop_names: Sequence[str],
    routes: Sequence[Route],
    transfers: Iterable[tuple[int, int, int]],
) -> bytes:
    """Serialise a network to the LCMT v1 binary format.

    Args:
        stop_names: Name of each stop, indexed by stop ID.
        routes: Routes, indexed by route ID.
        transfers: Directed (from stop, to stop, walk minutes) edges.

    Returns:
        Little-endian bytes that router-core can decode.
    """
    # A trip's random delays depend on its place in the file, so put trains that
    # not every search uses last. Then avoiding them changes no other delays.
    routes = sorted(
        routes, key=lambda route: any(t.high_speed is not None for t in route.trips)
    )
    routes_at_stop: list[list[int]] = [[] for _ in stop_names]
    for route_id, route in enumerate(routes):
        # Circle line trips call at Edgware Road twice but list it once.
        for stop in set(route.stops):
            routes_at_stop[stop].append(route_id)
    edges = sorted(transfers)
    edges_from_stop = [0] * len(stop_names)
    for from_stop, _, _ in edges:
        edges_from_stop[from_stop] += 1

    trips = [trip for route in routes for trip in route.trips]
    for trip_idx, trip in enumerate(trips):
        profile_id = trip.delay_profile_id
        if (
            isinstance(profile_id, bool)
            or not isinstance(profile_id, int)
            or profile_id < 0
            or profile_id > NO_DELAY_PROFILE
        ):
            raise ValueError(
                f"trip_delay_profile_id[{trip_idx}]={profile_id!r} must be a "
                f"u16 in [0, {NO_DELAY_PROFILE}]"
            )
    route_stops = [stop for route in routes for stop in route.stops]
    arrivals = [value for trip in trips for value in trip.arrivals]
    departures = [value for trip in trips for value in trip.departures]
    stop_routes = [route for listed in routes_at_stop for route in listed]
    stop_name_bytes = [name.encode() for name in stop_names]
    route_name_bytes = [route.name.encode() for route in routes]

    columns: list[tuple[str, Sequence[int]]] = [
        ("I", _offsets(map(len, routes_at_stop))),
        ("H", stop_routes),
        ("I", _offsets(len(route.stops) for route in routes)),
        ("I", _offsets(len(route.trips) for route in routes)),
        ("B", [route.mode for route in routes]),
        ("H", [route.line_id for route in routes]),
        ("H", route_stops),
        ("I", _offsets(len(trip.arrivals) for trip in trips)),
        ("B", _search_masks(trips)),
        ("H", [trip.delay_profile_id for trip in trips]),
        ("H", arrivals),
        ("H", departures),
        ("I", _offsets(edges_from_stop)),
        ("H", [to_stop for _, to_stop, _ in edges]),
        ("B", [mins for _, _, mins in edges]),
        ("I", _offsets(map(len, stop_name_bytes))),
        ("B", b"".join(stop_name_bytes)),
        ("I", _offsets(map(len, route_name_bytes))),
        ("B", b"".join(route_name_bytes)),
    ]
    header = struct.pack(
        "<4s2H7I",
        b"LCMT",
        1,
        0,
        len(stop_names),
        len(routes),
        len(trips),
        len(route_stops),
        len(arrivals),
        len(edges),
        len(stop_routes),
    )
    return header + b"".join(
        struct.pack(f"<{len(values)}{code}", *values) for code, values in columns
    )


def _search_masks(trips: Sequence[Trip]) -> list[int]:
    """Mark which searches can use each trip.

    Args:
        trips: Every trip in the timetable.

    Returns:
        Window mask of each trip for searches that avoid high-speed trains, plus
        the same mask moved up for those that allow them. A timetable without
        high-speed trains needs no second kind.
    """
    if all(trip.high_speed is None for trip in trips):
        return [trip.window_mask for trip in trips]
    return [
        (0 if trip.high_speed else trip.window_mask)
        | (0 if trip.high_speed is False else trip.window_mask << _HIGH_SPEED_SHIFT)
        for trip in trips
    ]


def _select_trips(
    stop_times: pl.DataFrame,
    windows: Iterable[tuple[int, str, int, int]] = WINDOWS,
) -> pl.DataFrame:
    """Keep trips that run in a time window, adding their window mask.

    Args:
        stop_times: Stop times from `commute-etl tfl timetable`.
        windows: Mask, service day, start and end of each window.

    Returns:
        Stop times with a window_mask column.
    """
    # A high-speed train and its version within Kent share a trip ID.
    trip = ["line", "service_day", "trip_id"]
    # Skip calls where nobody can board or leave, or their marker would look
    # like a time after the end of the day.
    first, last = (
        pl.when(pl.col(name) != NOT_SERVED).then(pl.col(name))
        for name in ("departure_mins", "arrival_mins")
    )
    first = first.min().over(trip)
    last = last.max().over(trip)
    mask = pl.sum_horizontal(
        pl.when(pl.col("service_day") == day, first <= end, last >= start)
        .then(window)
        .otherwise(0)
        for window, day, start, end in windows
    )
    return stop_times.with_columns(window_mask=mask).filter(pl.col("window_mask") > 0)


def _list_stations(selected: pl.DataFrame) -> pl.DataFrame:
    """List the stations that trips call at, numbered by entrance stop ID."""
    return (
        selected.select("station_id", "station_name", "lat", "lon")
        .unique()
        .sort("station_id")
        .with_row_index("stop_id")
    )


def _normalize_station_name(station_name: str) -> str:
    """Normalise a station name for case-insensitive access-time lookups.

    Collapses internal whitespace, strips trailing 'Underground Station' or
    'DLR Station' suffixes if present, and folds case.

    Args:
        station_name: Station name from stop times.

    Returns:
        Normalised lowercase station name.
    """
    collapsed = " ".join(station_name.strip().split())
    stripped = _STATION_ACCESS_SUFFIX_RE.sub("", collapsed)
    return stripped.casefold()


def _lookup_station_override(
    overrides: Mapping[str, int], station_name: str, default: int
) -> int:
    """Look up a station override, retrying without a leading 'London ' prefix.

    Checks the exact normalised name first so stations such as 'London Bridge'
    match before falling back for ATOC CIF terminus names such as 'London
    Paddington' or 'London Liverpool Street'.

    Args:
        overrides: Mapping of normalised station names to minutes.
        station_name: Station name from stop times.
        default: Fallback value in minutes when no override matches.

    Returns:
        Matched override or default in minutes.
    """
    key = _normalize_station_name(station_name)
    if key in overrides:
        return overrides[key]
    return overrides.get(key.removeprefix("london "), default)


def _platform_access_mins(station_name: str, line_or_group: str) -> int:
    """Estimate entrance-to-platform walk time in whole minutes.

    Sub-surface, DLR, Overground, National Rail, Tram, and River Bus
    platforms/piers default to 1 min (`_SURFACE_ACCESS_MINS`). Platforms on
    deep-level Tube lines and the Elizabeth line (including their surface
    stations) default to 2 min, with 3-5 min overrides at deep-level stations
    with long escalators, deep lifts, or large multi-level hubs.

    Args:
        station_name: Station name for the entrance.
        line_or_group: Line name or 'shared' for shared sub-surface platforms.

    Returns:
        Entrance-to-platform access time in minutes.
    """
    if line_or_group == "shared":
        return _SURFACE_ACCESS_MINS
    canonical_line = normalize_line_name(line_or_group)
    if canonical_line not in _DEEP_LEVEL_LINES:
        return _SURFACE_ACCESS_MINS
    return _lookup_station_override(
        _DEEP_STATION_ACCESS_MINS, station_name, _DEEP_ACCESS_MINS
    )


def _interchange_mins(station_name: str) -> int:
    """Estimate same-station platform-to-platform interchange time in minutes.

    Args:
        station_name: Station name.

    Returns:
        Interchange time in minutes (CHANGE_MINS by default, or 5-6 min at
        curated mega-hubs).
    """
    return _lookup_station_override(_INTERCHANGE_MINS, station_name, CHANGE_MINS)


def _inter_station_walks(
    station_rows: Sequence[tuple[str, float, float]],
    walk_graph: WalkGraph | None,
) -> list[tuple[int, int, int]]:
    """Compute directed inter-station walking times in whole minutes.

    Uses real OSM footpaths via `compute_walks_between` when `walk_graph` is
    provided, and falls back to straight-line haversine distance with detour
    factor when `walk_graph` is None.

    Args:
        station_rows: Sequence of (station_name, lat, lon) per entrance stop.
        walk_graph: Optional pedestrian WalkGraph for street-network routing.

    Returns:
        Directed (from_station, to_station, walk_mins) tuples for distinct
        stations within the transfer walk cutoff.
    """
    if walk_graph is not None:
        station_coords = [(float(lat), float(lon)) for _, lat, lon in station_rows]
        reached = compute_walks_between(
            walk_graph, station_coords, station_coords, _MAX_WALK_MINS
        )
        # Pedestrian graphs are undirected; symmetrise so floating-point
        # rounding at the cutoff or minute boundary never produces one-way
        # transfers.
        pair_secs: dict[tuple[int, int], float] = {}
        for a, targets in enumerate(reached):
            for b, secs in targets.items():
                if a == b:
                    continue
                pair = (a, b) if a < b else (b, a)
                prev = pair_secs.get(pair)
                if prev is None or secs < prev:
                    pair_secs[pair] = secs
        pairs: list[tuple[int, int, int]] = []
        for (a, b), secs in sorted(pair_secs.items()):
            walk = math.ceil(secs / 60.0)
            pairs.append((a, b, walk))
            pairs.append((b, a, walk))
        return pairs

    pairs = []
    for a, (_, lat_a, lon_a) in enumerate(station_rows):
        for b, (_, lat_b, lon_b) in enumerate(station_rows):
            if a == b:
                continue
            metres = haversine_m(lat_a, lon_a, lat_b, lon_b)
            if metres > _MAX_WALK_M:
                continue
            walk = math.ceil(metres * _WALK_DETOUR / _WALK_M_PER_MIN)
            pairs.append((a, b, walk))
    return pairs


def _build_transfers(
    stations: pl.DataFrame,
    platforms: Sequence[Sequence[tuple[int, int]]],
    rail_changes: Mapping[int, int],
    walk_graph: WalkGraph | None = None,
) -> list[tuple[int, int, int]]:
    """Link entrances and platforms within and between nearby stations.

    The engine never chains two walks, so each transfer is a single edge:
    - Entrance <-> platform at the same station uses platform access time.
    - Platform <-> platform at the same station uses station interchange time
      (shared sub-surface lines share one platform stop, so no edge is needed).
    - Entrance <-> platform across nearby stations adds street walk to the
      platform's access time; platform <-> platform adds street walk to
      CHANGE_MINS.
    - A change to or from a train takes at least both platforms' access times,
      and one between two trains at least the station's official minimum.

    All edge weights are clamped to 255 minutes (u8 in LCMT v1).

    Args:
        stations: Stations with station_name, lat, and lon, indexed by entrance
            stop ID.
        platforms: Sequence per entrance of (platform_stop_id, access_mins).
        rail_changes: Minimum change time for each platform stop used by
            trains with an official one.
        walk_graph: Optional pedestrian WalkGraph used to route inter-station
            walks over real OSM footpaths instead of straight-line haversine.

    Returns:
        Directed (from stop, to stop, walk minutes) edges.
    """
    station_rows = stations.select("station_name", "lat", "lon").rows()
    station_pairs: list[tuple[int, int, int, int]] = [
        (a, a, 0, _interchange_mins(name_a))
        for a, (name_a, _, _) in enumerate(station_rows)
    ]
    station_pairs.extend(
        (a, b, walk, walk + CHANGE_MINS)
        for a, b, walk in _inter_station_walks(station_rows, walk_graph)
    )
    edges: list[tuple[int, int, int]] = []
    for a, b, walk, interchange in station_pairs:
        edges.extend(
            (a, platform, min(walk + access, _MAX_TRANSFER_MINS))
            for platform, access in platforms[b]
        )
        edges.extend(
            (platform, b, min(walk + access, _MAX_TRANSFER_MINS))
            for platform, access in platforms[a]
        )
        for from_stop, from_access in platforms[a]:
            for to_stop, to_access in platforms[b]:
                if from_stop == to_stop:
                    continue
                mins = interchange
                if from_stop in rail_changes or to_stop in rail_changes:
                    mins = max(mins, walk + from_access + to_access)
                if a == b and from_stop in rail_changes:
                    mins = max(mins, rail_changes.get(to_stop, 0))
                edges.append((from_stop, to_stop, min(mins, _MAX_TRANSFER_MINS)))
    return edges


def _normalize_delay_profiles(
    delay_profiles: Mapping[tuple[str, int], int] | Mapping[str, int] | None,
) -> dict[tuple[str, int], int]:
    """Validate and normalise delay profile mappings to `(line, window_mask)`.

    Args:
        delay_profiles: Optional mapping from `(line, window_mask)` or `line`
            to a non-sentinel u16 delay profile ID (`0 <= id < 65535`).

    Returns:
        Normalised mapping from `(canonical_line, window_mask)` to profile ID.

    Raises:
        ValueError: If any key, window mask, or profile ID is invalid or
            conflicting.
    """
    if delay_profiles is None:
        return {}

    normalized: dict[tuple[str, int], int] = {}
    for key, profile_id in delay_profiles.items():
        if (
            isinstance(profile_id, bool)
            or not isinstance(profile_id, int)
            or profile_id < 0
            or profile_id >= NO_DELAY_PROFILE
        ):
            raise ValueError(
                f"Invalid delay profile_id for {key!r}: {profile_id!r} "
                f"(expected integer in [0, {NO_DELAY_PROFILE - 1}])"
            )
        if isinstance(key, tuple):
            if len(key) != 2:
                raise ValueError(
                    f"Delay profile tuple key must be (line, window_mask), got {key!r}"
                )
            raw_line, window_mask = key
            if (
                isinstance(window_mask, bool)
                or not isinstance(window_mask, int)
                or window_mask < 0
                or window_mask > 255
            ):
                raise ValueError(f"Invalid window_mask for {key!r}: {window_mask!r}")
            line = normalize_line_name(raw_line)
            norm_key = (line, window_mask)
        else:
            line = normalize_line_name(key)
            norm_key = (line, WINDOW_ALL)

        existing = normalized.get(norm_key)
        if existing is not None and existing != profile_id:
            raise ValueError(
                f"Conflicting delay profile IDs for {norm_key}: "
                f"{existing} vs {profile_id}"
            )
        normalized[norm_key] = profile_id
    return normalized


def _lookup_delay_profile_id(
    line: str,
    window_mask: int,
    profiles: Mapping[tuple[str, int], int],
) -> int:
    """Resolve the delay profile ID for a trip's line and window mask.

    Matches `(line, window_mask)` first, falling back to `(line, 0)` for a
    line-wide profile, and finally `NO_DELAY_PROFILE`.

    Args:
        line: Line name from stop times.
        window_mask: Trip window bitmask.
        profiles: Normalised `(line, window_mask) -> profile_id` mapping.

    Returns:
        Matched delay profile ID or `NO_DELAY_PROFILE`.
    """
    if not profiles:
        return NO_DELAY_PROFILE
    # Nobody publishes how punctual the high-speed trains are by themselves.
    canonical = normalize_line_name("Southeastern" if line == HIGH_SPEED_LINE else line)
    exact = profiles.get((canonical, window_mask))
    if exact is not None:
        return exact
    return profiles.get((canonical, WINDOW_ALL), NO_DELAY_PROFILE)


def _build_rail_network(
    stop_times: pl.DataFrame,
    *,
    delay_profiles: Mapping[tuple[str, int], int] | Mapping[str, int] | None = None,
    extra_entrance_slots: int = 0,
    windows: Iterable[tuple[int, str, int, int]] = WINDOWS,
    stations: pl.DataFrame | None = None,
    walk_graph: WalkGraph | None = None,
) -> _RailNetwork:
    """Build rail entrances, platforms, routes, and transfers.

    Args:
        stop_times: Stop times from `commute-etl tfl timetable` or
            `commute-etl rail timetable`. An optional change_mins column gives
            the official minimum change time of train calls.
        delay_profiles: Optional mapping from `(line, window_mask)` or `line`
            to `delays.bin` profile IDs (`0 <= id < 65535`).
        extra_entrance_slots: Number of stop IDs reserved immediately after
            rail entrances (e.g. for H3 bus stop clusters) before rail
            platform stop IDs begin.
        windows: Time windows to keep trips from.
        stations: Entrances to use, from `_list_stations`, which must include
            every station in stop_times. By default, the stations of the trips.
        walk_graph: Optional pedestrian WalkGraph for inter-station footpath
            transfers. Falls back to 500 m straight-line haversine when None.

    Returns:
        Populated `_RailNetwork` with platform stop IDs offset by
        `len(stations) + extra_entrance_slots`.

    Raises:
        ValueError: If no trip runs in any time window, a delay profile ID is
            out of range, or `extra_entrance_slots` is negative.
    """
    if extra_entrance_slots < 0:
        raise ValueError(
            f"extra_entrance_slots must be non-negative, got {extra_entrance_slots}"
        )
    normalized_profiles = _normalize_delay_profiles(delay_profiles)
    selected = _select_trips(stop_times, windows)
    if selected.is_empty():
        raise ValueError("No trips run in any of the timetable's time windows")

    if stations is None:
        stations = _list_stations(selected)
    entrances = dict(stations.select("station_id", "stop_id").rows())
    entrance_names = stations["station_name"].to_list()
    line_ids = {line: i for i, line in enumerate(selected["line"].unique().sort())}

    lines_by_platform: defaultdict[tuple[int, str], list[str]] = defaultdict(list)
    for station, line in (
        selected.select("station_id", "line").unique().sort("station_id", "line").rows()
    ):
        group = "shared" if line in _SHARED_PLATFORM_LINES else line
        lines_by_platform[entrances[station], group].append(line)

    platforms: list[list[tuple[int, int]]] = [[] for _ in entrance_names]
    # Give National Rail operators separate arrival and departure stops. The
    # engine allows 1 minute to change at a single stop, but a walk between two
    # can take the official time. Trains call at both, so staying on board
    # costs nothing.
    platform_ids: dict[tuple[str, str], tuple[int, ...]] = {}
    rail_changes: dict[int, int] = {}
    official: dict[tuple[str, str], int] = {}
    split_lines: set[str] = set()
    if "change_mins" in selected.columns:
        calls = selected.select("station_id", "line", "mode", "change_mins")
        for station, line, mode, mins in calls.drop_nulls().unique().iter_rows():
            official[station, line] = min(mins, _MAX_RAIL_CHANGE_MINS)
            if mode == "National Rail":
                split_lines.add(line)
    platform_names: list[str] = []
    station_codes = stations["station_id"].to_list()
    platform_base = len(entrance_names) + extra_entrance_slots
    for (entrance, group), lines in lines_by_platform.items():
        first = platform_base + len(platform_names)
        stops = (first, first + 1) if group in split_lines else (first,)
        access_mins = _platform_access_mins(entrance_names[entrance], group)
        change_mins = official.get((station_codes[entrance], group))
        if change_mins is not None:
            estimate = math.ceil(change_mins / _RAIL_ACCESS_SHARE)
            access_mins = max(access_mins, estimate, _MIN_RAIL_ACCESS_MINS)
            if group == HIGH_SPEED_LINE:
                access_mins = _lookup_station_override(
                    _HIGH_SPEED_ACCESS_MINS, entrance_names[entrance], access_mins
                )
            rail_changes.update(dict.fromkeys(stops, change_mins))
        platforms[entrance].extend((stop, access_mins) for stop in stops)
        platform_ids.update(((station_codes[entrance], line), stops) for line in lines)
        name = f"{entrance_names[entrance]} ({', '.join(lines)})"
        platform_names.extend([name] * len(stops))

    high_speed_ids = set(selected.filter(pl.col("line") == HIGH_SPEED_LINE)["trip_id"])
    routes: dict[tuple[str, tuple[int, ...], bool | None], Route] = {}
    # Put Saturday afternoon last. A trip's random delays depend on its place in
    # the file, so mixing them in would change the weekday figures.
    trips = selected.sort(
        pl.col("window_mask") == WINDOW_SATURDAY_AFTERNOON,
        "line",
        "service_day",
        "trip_id",
        "stop_sequence",
    ).group_by("line", "service_day", "trip_id", maintain_order=True)
    for (line, _, trip_id), trip in trips:
        line = str(line)
        high_speed = line == HIGH_SPEED_LINE if trip_id in high_speed_ids else None
        stops = tuple(
            stop for code in trip["station_id"] for stop in platform_ids[code, line]
        )
        arrivals = _clamp_times(trip["arrival_mins"])
        departures = _clamp_times(trip["departure_mins"])
        if line in split_lines:
            arrivals = [t for time in arrivals for t in (time, NOT_SERVED)]
            departures = [t for time in departures for t in (NOT_SERVED, time)]
        route = routes.get((line, stops, high_speed))
        if route is None:
            mode_code = MODES[trip["mode"][0]]
            name = (
                line if line == "DLR" or mode_code in {2, 4, 6, 7} else f"{line} line"
            )
            route = routes[line, stops, high_speed] = Route(
                name=f"{name} to {trip['station_name'][-1]}",
                mode=mode_code,
                line_id=line_ids[line],
                stops=stops,
            )
        window_mask = int(trip["window_mask"][0])
        route.trips.append(
            Trip(
                window_mask=window_mask,
                arrivals=arrivals,
                departures=departures,
                delay_profile_id=_lookup_delay_profile_id(
                    line, window_mask, normalized_profiles
                ),
                high_speed=high_speed,
            )
        )

    return _RailNetwork(
        stations=stations,
        entrance_names=entrance_names,
        platform_names=platform_names,
        platforms=platforms,
        routes=list(routes.values()),
        transfers=_build_transfers(
            stations, platforms, rail_changes, walk_graph=walk_graph
        ),
        num_lines=len(line_ids),
    )


def build_timetable(
    stop_times: pl.DataFrame,
    *,
    delay_profiles: Mapping[tuple[str, int], int] | Mapping[str, int] | None = None,
    walk_graph: WalkGraph | None = None,
) -> tuple[bytes, pl.DataFrame]:
    """Group stop times into routes and add walking changes.

    Each station gets an entrance stop, where walks from home or the office
    start and end, and a platform stop for each group of lines that share
    platforms. Entrances come first, so their stop IDs match the station IDs
    used by `commute-etl walks build`.

    Args:
        stop_times: Stop times from `commute-etl tfl timetable`.
        delay_profiles: Optional mapping from `(line, window_mask)` or `line`
            to `delays.bin` profile IDs (`0 <= id < 65535`). Matches
            `(line, window_mask)` first and falls back to `(line, 0)`.
        walk_graph: Optional pedestrian WalkGraph for inter-station footpath
            transfers. Falls back to 500 m straight-line haversine when None.

    Returns:
        Tuple of LCMT v1 bytes and a stations table with station_id, name, lat,
        and lon.

    Raises:
        ValueError: If no trip runs in any time window or a delay profile ID is
            out of range.
    """
    net = _build_rail_network(
        stop_times,
        delay_profiles=delay_profiles,
        walk_graph=walk_graph,
    )
    stop_names = [*net.entrance_names, *net.platform_names]
    payload = serialize_timetable(stop_names, net.routes, net.transfers)
    return payload, net.stations.select(
        station_id="stop_id", name="station_name", lat="lat", lon="lon"
    )


def build_late_timetable(
    stop_times: pl.DataFrame,
    *,
    walk_graph: WalkGraph | None = None,
) -> bytes:
    """Build the timetable of last trains home on a weeknight and a Saturday.

    Number the station entrances as `build_timetable` does, so that the same
    walking times fit both. Leave out river buses, as nobody would call one the
    last train, and stations with no trains at other times.

    Args:
        stop_times: The stop times given to `build_timetable`.
        walk_graph: Optional pedestrian WalkGraph for inter-station footpath
            transfers. Falls back to 500 m straight-line haversine when None.

    Returns:
        LCMT v1 bytes.

    Raises:
        ValueError: If no trains run late.
    """
    stations = _list_stations(_select_trips(stop_times))
    trains = stop_times.filter(
        pl.col("mode") != "river_bus",
        pl.col("station_id").is_in(stations["station_id"].to_list()),
    )
    net = _build_rail_network(
        trains,
        windows=LATE_WINDOWS,
        stations=stations,
        walk_graph=walk_graph,
    )
    stop_names = [*net.entrance_names, *net.platform_names]
    return serialize_timetable(stop_names, net.routes, net.transfers)


def _clamp_times(times: pl.Series) -> list[int]:
    """Mark times after the engine's 04:00 limit as not served.

    Args:
        times: Minutes from midnight at the start of the service day.

    Returns:
        Times the engine accepts.
    """
    return [t if t <= MAX_STOP_TIME_MINS else NOT_SERVED for t in times]


def _run_timetable_build_command(args: argparse.Namespace) -> int:
    """Execute the `timetable build` CLI subcommand.

    Args:
        args: Parsed argparse namespace for `timetable build`.

    Returns:
        Exit status code (0 on success, 2 on invalid inputs).
    """
    outputs = (args.out, args.stations_out)
    inputs = [args.stop_times]
    if args.delay_profiles is not None:
        inputs.append(args.delay_profiles)
    if args.delays is not None:
        inputs.append(args.delays)
    try:
        # Check first, as a failed second replacement cannot undo the first.
        for output in outputs:
            if output.is_dir():
                raise ValueError(f"Output path is a directory: {output}")
            for input_path in inputs:
                if _is_same_file(output, input_path):
                    raise ValueError(f"Output path would overwrite the input: {output}")
        if _is_same_file(*outputs):
            raise ValueError("--out and --stations-out must be different files")

        delay_profiles: dict[tuple[str, int], int] | None = None
        if args.delay_profiles is not None:
            delay_profiles = load_delay_profiles(args.delay_profiles)
        if args.delays is not None:
            if not args.delays.exists():
                raise ValueError(f"Delays file does not exist: {args.delays}")
            if args.delays.is_dir():
                raise ValueError(f"Delays path is a directory: {args.delays}")
            parsed_delays = parse_delays_binary(args.delays.read_bytes())
            if delay_profiles is not None:
                for key, profile_id in delay_profiles.items():
                    if profile_id >= parsed_delays.num_profiles:
                        raise ValueError(
                            f"Delay profile {key} references profile_id="
                            f"{profile_id} >= {parsed_delays.num_profiles} "
                            f"in {args.delays}"
                        )

        payload, stations = build_timetable(
            pl.read_parquet(args.stop_times),
            delay_profiles=delay_profiles,
        )
        # Stage both files so that a failure leaves the old pair in place.
        with (
            _staged_output(args.out) as staged_bin,
            _staged_output(args.stations_out) as staged_stations,
        ):
            staged_bin.write_bytes(payload)
            stations.write_parquet(staged_stations)
    except (ValueError, OSError, pl.exceptions.PolarsError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    stops, routes, trips = struct.unpack_from("<3I", payload, 8)
    print(
        f"Built timetable: {stations.height} stations, {stops} stops, "
        f"{routes} routes, {trips} trips -> {args.out} ({len(payload)} bytes), "
        f"stations -> {args.stations_out}"
    )
    return 0


def register_timetable_commands(subparsers: Any) -> None:
    """Register the `timetable` subcommand group on the top-level CLI parser.

    Args:
        subparsers: Subparsers action from ArgumentParser.add_subparsers.
    """
    timetable_parser = subparsers.add_parser(
        "timetable",
        help="Build the timetable.bin routing snapshot.",
        description="Build the LCMT v1 timetable snapshot for the routing engine.",
    )
    timetable_subparsers = timetable_parser.add_subparsers(
        dest="timetable_command", required=True
    )
    build_parser = timetable_subparsers.add_parser(
        "build",
        help="Build timetable.bin and its stations table from TfL stop times.",
    )
    build_parser.add_argument(
        "--stop-times",
        type=Path,
        required=True,
        help="Parquet file written by `commute-etl tfl timetable`.",
    )
    build_parser.add_argument(
        "--out",
        type=Path,
        required=True,
        help="Output path for the LCMT v1 timetable.bin snapshot.",
    )
    build_parser.add_argument(
        "--stations-out",
        type=Path,
        required=True,
        help="Output Parquet stations table for `commute-etl walks build`.",
    )
    build_parser.add_argument(
        "--delay-profiles",
        type=Path,
        default=None,
        help=(
            "Optional .parquet or .json delay profiles table emitted by "
            "`commute-etl delays build` to wire trip_delay_profile_id."
        ),
    )
    build_parser.add_argument(
        "--delays",
        type=Path,
        default=None,
        help=(
            "Optional LCMD v1 delays.bin snapshot used to validate that "
            "assigned trip_delay_profile_id values are in bounds."
        ),
    )
    build_parser.set_defaults(handler=_run_timetable_build_command)
