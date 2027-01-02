"""Convert the gb-transit National Rail GTFS feed into stop times.

The feed covers the Elizabeth line, London Overground and National Rail. See
https://planarnetwork.github.io/gb-transit/feeds/using-this-data/ for its
rules on service days, pick-up restrictions, and splitting trains.
"""

import io
import math
import re
import zipfile
import zlib
from collections import defaultdict
from collections.abc import Collection, Iterable, Iterator, Sequence
from dataclasses import dataclass
from datetime import date, timedelta
from pathlib import Path

import polars as pl

from commute_etl.cif import TOC_NAMES
from commute_etl.delays import WINDOW_SATURDAY_LATE
from commute_etl.map_area import MAP_CENTRE, MAP_RADIUS_M, in_london
from commute_etl.timetable import (
    HIGH_SPEED_LINE,
    MAX_STOP_TIME_MINS,
    NOT_SERVED,
    WINDOWS,
)
from commute_etl.transxchange import STOP_TIMES_SCHEMA
from commute_etl.walks import haversine_m

# Both termini share one Tube station, whose name differs from theirs.
_TFL_STATION_NAMES = {
    "910GKNGX": "King's Cross St. Pancras",
    "910GSTPX": "King's Cross St. Pancras",
}
# The Elizabeth line station is a six-minute walk from the Tube station.
_SEPARATE_STATIONS = frozenset({"910GCANWHRF"})
# Southeastern reaches these stations only on the high-speed line, where trains
# cost more than normal ones, and caps and Travelcards leave them out.
_HIGH_SPEED_STATIONS = frozenset({"910GEBSFDOM", "910GSTFODOM", "910GSTPX"})
_MAX_MATCH_M = 500.0

_TRAIN_ROUTE_TYPE = "2"
_SPLIT_OR_JOIN = "4"
_MINIMUM_TIME = "2"
# Most stations have this change time, so use it for any left out.
_DEFAULT_CHANGE_SECONDS = 300
_NOT_ALLOWED = "1"
_ADDED, _REMOVED = "1", "2"
_DAY_MINS = 24 * 60
_WEEKDAYS = (
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
)
_REQUIRED_COLUMNS: dict[str, tuple[str, ...]] = {
    "agency": ("agency_id", "agency_name"),
    "calendar": ("service_id", *_WEEKDAYS, "start_date", "end_date"),
    "calendar_dates": ("service_id", "date", "exception_type"),
    "feed_info": ("feed_start_date", "feed_end_date"),
    "routes": ("route_id", "agency_id", "route_short_name", "route_type"),
    "stop_times": (
        "trip_id",
        "arrival_time",
        "departure_time",
        "stop_id",
        "stop_sequence",
        "pickup_type",
        "drop_off_type",
    ),
    "stops": (
        "stop_id",
        "stop_name",
        "stop_lat",
        "stop_lon",
        "location_type",
        "parent_station",
    ),
    "transfers": (
        "from_stop_id",
        "to_stop_id",
        "from_trip_id",
        "to_trip_id",
        "transfer_type",
        "min_transfer_time",
    ),
    "trips": ("route_id", "service_id", "trip_id"),
}
# The real feed unpacks to about 254 MB. Refuse to fill memory with far more.
_MAX_UNPACKED_BYTES = 1_000_000_000
_NEVER_BLANK = {
    *("arrival_time", "departure_time", "stop_sequence"),
    *("route_type", "stop_lat", "stop_lon"),
    *(*_WEEKDAYS, "start_date", "end_date"),
}
# Name the table and column that must list each value, so that joins never
# silently drop trains.
_REFERENCES = (
    ("routes", "agency_id", "agency", "agency_id"),
    ("trips", "route_id", "routes", "route_id"),
    ("trips", "service_id", "calendar", "service_id"),
    ("trips", "trip_id", "stop_times", "trip_id"),
    ("stop_times", "trip_id", "trips", "trip_id"),
    ("stop_times", "stop_id", "stops", "stop_id"),
    ("stops", "parent_station", "stations", "stop_id"),
    ("transfers", "from_stop_id", "stops", "stop_id"),
    ("transfers", "from_trip_id", "trips", "trip_id"),
    ("transfers", "to_trip_id", "trips", "trip_id"),
)


@dataclass(frozen=True, slots=True)
class _Station:
    """Station details in the form the shared stop-times table needs."""

    station_id: str
    name: str
    lat: float
    lon: float


@dataclass(frozen=True, slots=True)
class _Call:
    """One call at a station, in minutes from the start of the service day."""

    station: str
    arrival: int
    departure: int
    sets_down: bool
    picks_up: bool


def _read_feed(archive: Path) -> dict[str, pl.DataFrame]:
    """Read the tables this module needs, all as text.

    Args:
        archive: GTFS zip file.

    Returns:
        Table for each file name without its suffix, plus the `stations` among
        the stops. Each station is its own `parent_station`, and the only
        transfers are trains that split or join.

    Raises:
        ValueError: If the zip is far too large, or if it, a file, a column,
            or a value is missing or damaged.
    """
    tables: dict[str, pl.DataFrame] = {}
    try:
        with zipfile.ZipFile(archive) as feed:
            if sum(e.file_size for e in feed.infolist()) > _MAX_UNPACKED_BYTES:
                raise ValueError(f"Rail feed {archive} is far too large to unpack")
            for name, columns in _REQUIRED_COLUMNS.items():
                tables[name] = pl.read_csv(
                    io.BytesIO(feed.read(f"{name}.txt")),
                    columns=list(columns),
                    infer_schema=False,
                )
        tables["feed_info"] = tables["feed_info"].select(
            pl.col("feed_start_date", "feed_end_date").str.to_date("%Y%m%d")
        )
        # Fail here if a time cannot be read, while an older feed can be tried.
        tables["transfers"] = tables["transfers"].with_columns(
            pl.col("min_transfer_time").cast(pl.Int32)
        )
    except (
        KeyError,
        OSError,
        zipfile.BadZipFile,
        zlib.error,
        pl.exceptions.PolarsError,
    ) as exc:
        raise ValueError(
            f"Rail feed {archive} is damaged or incomplete: {exc}"
        ) from exc
    tables["stops"] = tables["stops"].with_columns(
        pl.coalesce("parent_station", "stop_id").alias("parent_station")
    )
    # A platform with no parent is now its own, so it fails the check below.
    tables["stations"] = tables["stops"].filter(pl.col("location_type") == "1")
    tables["transfers"] = tables["transfers"].filter(
        pl.col("transfer_type") == _SPLIT_OR_JOIN
    )
    for table in tables.values():
        for column in _NEVER_BLANK.intersection(table.columns):
            if table[column].has_nulls():
                raise ValueError(f"Rail feed {archive} has a blank {column}")
    for name, column, target, key in _REFERENCES:
        unknown = tables[name].join(
            tables[target], left_on=column, right_on=key, how="anti"
        )
        if not unknown.is_empty():
            raise ValueError(
                f"Rail feed {archive} has {column} {unknown[column][0]} in {name} "
                f"but not in {target}"
            )
    return tables


def _covers(tables: dict[str, pl.DataFrame], day: date) -> bool:
    """Check that a date and the day after it are in the period."""
    last = day + timedelta(days=1)
    period = pl.col("feed_start_date") <= day, pl.col("feed_end_date") >= last
    return not tables["feed_info"].filter(period).is_empty()


def _running_services(tables: dict[str, pl.DataFrame], day: date) -> set[str]:
    """Find the service IDs that run on one date.

    Args:
        tables: Feed tables from `_read_feed`.
        day: Date to check.

    Returns:
        Service IDs from the weekly calendar, with that date's changes applied.
    """
    key = day.strftime("%Y%m%d")
    weekly = tables["calendar"].filter(
        pl.col(_WEEKDAYS[day.weekday()]) == "1",
        pl.col("start_date") <= key,
        pl.col("end_date") >= key,
    )
    changes = tables["calendar_dates"].filter(pl.col("date") == key)
    changed = {
        kind: set(changes.filter(pl.col("exception_type") == kind)["service_id"])
        for kind in (_ADDED, _REMOVED)
    }
    return (set(weekly["service_id"]) | changed[_ADDED]) - changed[_REMOVED]


def _match_key(name: str) -> str:
    """Reduce a station name to a form that both sources share."""
    without_brackets = re.sub(r"\s*\(.*?\)", "", name).casefold()
    words = re.sub(r"[^a-z0-9 ]", "", without_brackets)
    return words.removeprefix("london ").strip()


def _match_stations(
    stops: pl.DataFrame, tfl_stop_times: pl.DataFrame | None
) -> dict[str, _Station]:
    """Choose the stations to keep, reusing TfL's stations where they match.

    Reuse the TfL station with the same name within 500 m, so that both share
    an entrance and the usual change times. Leave the others separate, and let
    the timetable builder link them on foot if they are close.

    Args:
        stops: Stops table from the feed.
        tfl_stop_times: Optional stop times whose stations should be reused.

    Returns:
        Station for each feed station ID inside the map's area.
    """
    tfl: defaultdict[str, list[_Station]] = defaultdict(list)
    if tfl_stop_times is not None:
        for row in (
            tfl_stop_times.select("station_id", "station_name", "lat", "lon")
            .unique()
            .sort("station_id")
            .iter_rows()
        ):
            tfl[_match_key(row[1])].append(_Station(*row))
    tfl_names = {station.name for group in tfl.values() for station in group}

    stations: dict[str, _Station] = {}
    for stop_id, name, raw_lat, raw_lon in (
        stops.filter(pl.col("location_type") == "1")
        .select("stop_id", "stop_name", "stop_lat", "stop_lon")
        .iter_rows()
    ):
        lat, lon = float(raw_lat), float(raw_lon)
        if haversine_m(*MAP_CENTRE, lat, lon) > MAP_RADIUS_M:
            continue
        nearby = [
            (metres, station)
            for station in tfl[_match_key(_TFL_STATION_NAMES.get(stop_id, name))]
            if (metres := haversine_m(lat, lon, station.lat, station.lon))
            <= _MAX_MATCH_M
        ]
        if nearby and stop_id not in _SEPARATE_STATIONS:
            stations[stop_id] = min(nearby, key=lambda item: item[0])[1]
            continue
        name = name.removesuffix(" (London)")
        if name in tfl_names:
            name = f"{name} Rail"
        stations[stop_id] = _Station(stop_id, name, lat, lon)
    return stations


def _through_calls(
    calls: dict[str, list[_Call]], links: Iterable[tuple[str, str, str]]
) -> dict[str, list[_Call]]:
    """Let passengers stay aboard trains that split, join, or change number.

    Give each portion the calls it makes while coupled to another train. Those
    extra calls only pick up before a split, and only set down after a join.
    Otherwise one real train would appear twice between the same two stations
    and look like two independent chances to travel on a bad day.

    Args:
        calls: Calls for each trip running that day.
        links: Tuples of (station, from trip, to trip). A portion that leaves
            another train starts at the station, and a portion that joins
            another train ends there.

    Returns:
        Calls for each trip, including those made while coupled.
    """
    splits: list[tuple[int, str, str, int]] = []
    joins: list[tuple[int, str, str, int]] = []
    for station, first, second in links:
        if first not in calls or second not in calls:
            continue
        start, end = calls[second][0], calls[first][-1]
        if start.station == station:
            matches = [
                i
                for i, call in enumerate(calls[first])
                if call.station == station and call.arrival <= start.departure
            ]
            if matches:
                splits.append((start.departure, first, second, matches[-1]))
        elif end.station == station:
            matches = [
                i
                for i, call in enumerate(calls[second])
                if call.station == station and call.departure >= end.arrival
            ]
            if matches:
                joins.append((end.arrival, first, second, matches[0]))

    before: dict[str, list[_Call]] = {}
    after: dict[str, list[_Call]] = {}
    # Work outwards, so a train that splits twice passes on all its calls.
    for _, base, portion, index in sorted(splits):
        before[portion] = [
            *before.get(base, []),
            *(
                _Call(c.station, c.arrival, c.departure, False, c.picks_up)
                for c in calls[base][: index + 1]
            ),
        ]
    for _, portion, base, index in sorted(joins, reverse=True):
        after[portion] = [
            *(
                _Call(c.station, c.arrival, c.departure, c.sets_down, False)
                for c in calls[base][index:]
            ),
            *after.get(base, []),
        ]
    return {
        trip: [*before.get(trip, []), *own, *after.get(trip, [])]
        for trip, own in calls.items()
    }


def _split_high_speed(
    calls: dict[str, list[_Call]], lines: dict[str, tuple[str, str]]
) -> Iterator[tuple[str, tuple[str, str], list[_Call]]]:
    """Give each high-speed train a second version that costs a normal fare.

    The whole train goes on its own line, for people who allow high-speed
    trains. The version for people who avoid them keeps its trip ID and usual
    line, but only runs within Kent, where the normal fare applies.

    Args:
        calls: Calls for each trip.
        lines: Line and mode of each trip.

    Yields:
        Trip ID, line and mode, and calls for each version of each trip.
    """
    for trip, through in calls.items():
        line, mode = lines[trip]
        normal = [c for c in through if c.station not in _HIGH_SPEED_STATIONS]
        if line == TOC_NAMES["SE"] and len(normal) < len(through):
            yield trip, (HIGH_SPEED_LINE, mode), through
            through = normal
        yield trip, (line, mode), through


def _trip_rows(
    calls: Sequence[_Call], stations: dict[str, _Station]
) -> list[tuple[_Station, int, int]]:
    """Cut a trip to the map's area and mark calls that passengers cannot use.

    Args:
        calls: Calls for one trip, in order.
        stations: Stations to keep.

    Returns:
        Tuples of (station, arrival, departure), using `NOT_SERVED` where
        passengers cannot leave or board. Empty if nobody can make a journey.
    """
    merged: list[_Call] = []
    for call in calls:
        if merged and merged[-1].station == call.station:
            # Arrive with the first portion and leave with the second.
            last = merged.pop()
            call = _Call(
                call.station,
                last.arrival,
                call.departure,
                last.sets_down,
                call.picks_up,
            )
        merged.append(call)

    rows = [
        (
            stations[call.station],
            call.arrival if call.sets_down else NOT_SERVED,
            call.departure if call.picks_up else NOT_SERVED,
        )
        for call in merged
        if call.station in stations
        and (call.sets_down or call.picks_up)
        and max(call.arrival, call.departure) <= MAX_STOP_TIME_MINS
    ]
    boards = [i for i, row in enumerate(rows) if row[2] != NOT_SERVED]
    leaves = [i for i, row in enumerate(rows) if row[1] != NOT_SERVED]
    return rows if boards and leaves and boards[0] < leaves[-1] else []


def _line_and_mode(operator: str, agency: str, route: str | None) -> tuple[str, str]:
    """Name the line and mode for one of the feed's routes."""
    if operator == "XR":
        return "Elizabeth", "Elizabeth"
    if operator == "LO":
        return route or "Overground", "Overground"
    return TOC_NAMES.get(operator, agency), "National Rail"


def _mins(column: str) -> pl.Expr:
    """Turn HH:MM:SS text, which may pass 24:00, into whole minutes."""
    parts = pl.col(column).str.split(":")
    return parts.list.get(0).cast(pl.Int32) * 60 + parts.list.get(1).cast(pl.Int32)


def _train_calls(tables: dict[str, pl.DataFrame], services: set[str]) -> pl.DataFrame:
    """Join each train's calls to its station and operator.

    Args:
        tables: Feed tables from `_read_feed`.
        services: Service IDs to keep.

    Returns:
        One row per call, ordered by trip and position. Replacement buses are
        left out.

    Raises:
        ValueError: If a time is unreadable or a train calls at a station with
            no known position.
    """
    trains = (
        tables["trips"]
        .filter(pl.col("service_id").is_in(list(services)))
        .join(tables["routes"], on="route_id")
        .filter(pl.col("route_type") == _TRAIN_ROUTE_TYPE)
        .join(tables["agency"], on="agency_id")
    )
    boarding_points = tables["stops"].select(
        "stop_id", "stop_lat", station="parent_station"
    )
    try:
        calls = (
            tables["stop_times"]
            .join(trains, on="trip_id")
            .join(boarding_points, on="stop_id")
            .with_columns(
                pl.col("stop_sequence").cast(pl.Int32),
                arrival=_mins("arrival_time"),
                departure=_mins("departure_time"),
            )
            .sort("trip_id", "stop_sequence")
        )
        # The feed puts stations it cannot place at 0,0. Any that a train uses
        # could be on the map, but some, such as Blackpool's tram links, have
        # no trains.
        unplaced = calls.filter(pl.col("stop_lat").cast(pl.Float64) == 0)
    except pl.exceptions.PolarsError as exc:
        raise ValueError(f"Rail feed has calls that cannot be read: {exc}") from exc
    if not unplaced.is_empty():
        raise ValueError(f"Rail feed has no position for {unplaced['station'][0]}")
    return calls


def _running_services_by_day(
    tables: dict[str, pl.DataFrame], days: Collection[date]
) -> dict[date, set[str]]:
    """Find the running service IDs for each covered date in one pass.

    Args:
        tables: Feed tables from `_read_feed`.
        days: Dates to check.

    Returns:
        Mapping from each covered date in `days` to its active service IDs.
    """
    periods = list(
        tables["feed_info"]
        .select("feed_start_date", "feed_end_date")
        .drop_nulls()
        .iter_rows()
    )
    if not periods:
        return {}
    covered_days = [
        day
        for day in days
        if any(
            start <= day and end >= day + timedelta(days=1) for start, end in periods
        )
    ]
    if not covered_days:
        return {}

    by_weekday: list[list[tuple[str, str, str]]] = [[] for _ in range(7)]
    for row in (
        tables["calendar"]
        .select("service_id", "start_date", "end_date", *_WEEKDAYS)
        .iter_rows()
    ):
        service_id, start_date, end_date = row[0], row[1], row[2]
        for weekday_idx in range(7):
            if row[3 + weekday_idx] == "1":
                by_weekday[weekday_idx].append((service_id, start_date, end_date))

    added_by_date: defaultdict[str, set[str]] = defaultdict(set)
    removed_by_date: defaultdict[str, set[str]] = defaultdict(set)
    for service_id, day_key, kind in (
        tables["calendar_dates"]
        .select("service_id", "date", "exception_type")
        .iter_rows()
    ):
        if kind == _ADDED:
            added_by_date[day_key].add(service_id)
        elif kind == _REMOVED:
            removed_by_date[day_key].add(service_id)

    running: dict[date, set[str]] = {}
    for day in covered_days:
        key = day.strftime("%Y%m%d")
        services = {
            service_id
            for service_id, start_date, end_date in by_weekday[day.weekday()]
            if start_date <= key <= end_date
        }
        if key in added_by_date:
            services |= added_by_date[key]
        if key in removed_by_date:
            services -= removed_by_date[key]
        running[day] = services
    return running


def count_trains_batch(
    archive: Path,
    days: Collection[date],
    checks: Sequence[tuple[bool, int]],
) -> list[dict[date, int]]:
    """Count trains across `(london_only, saturday_window)` checks in one read.

    Reads and validates the GTFS zip once, then computes per-date train counts
    for each requested `(london_only, saturday_window)` combination.

    Args:
        archive: GTFS zip file.
        days: Dates to count.
        checks: Sequence of `(london_only, saturday_window)` pairs.

    Returns:
        List of `{date: count}` mappings aligned with `checks`.

    Raises:
        ValueError: If the feed is damaged.
    """
    tables = _read_feed(archive)
    running = _running_services_by_day(tables, days)
    all_services: set[str] = set()
    for services in running.values():
        all_services |= services
    stations = _match_stations(tables["stops"], None)
    all_calls = _train_calls(tables, all_services)

    # Group trips once per station filter (all stations vs London-only).
    trains_by_scope: dict[bool, pl.DataFrame] = {}
    all_day_counts_by_scope: dict[bool, dict[str, int]] = {}
    for london_only in {lo for lo, _ in checks}:
        counted = [
            stop_id
            for stop_id, station in stations.items()
            if not london_only or in_london(station.lat, station.lon)
        ]
        trains = (
            all_calls.filter(pl.col("station").is_in(counted))
            .group_by("trip_id", "service_id")
            .agg(
                calls=pl.len(),
                first=pl.col("departure").min(),
                last=pl.col("departure").max(),
            )
            .filter(pl.col("calls") > 1)
        )
        trains_by_scope[london_only] = trains
        all_day_counts_by_scope[london_only] = dict(
            trains.group_by("service_id").len().iter_rows()
        )

    sat_counts_cache: dict[tuple[bool, int], dict[str, int]] = {}
    results: list[dict[date, int]] = []
    for london_only, saturday_window in checks:
        key = (london_only, saturday_window)
        if key not in sat_counts_cache:
            start, end = next(w[2:] for w in WINDOWS if w[0] == saturday_window)
            in_window = trains_by_scope[london_only].filter(
                pl.col("last") >= start, pl.col("first") <= end
            )
            sat_counts_cache[key] = dict(
                in_window.group_by("service_id").len().iter_rows()
            )
        all_day_counts = all_day_counts_by_scope[london_only]
        sat_counts = sat_counts_cache[key]
        counts: dict[date, int] = {}
        for day in days:
            services = running.get(day)
            if not services:
                counts[day] = 0
                continue
            by_service = sat_counts if day.weekday() == 5 else all_day_counts
            counts[day] = sum(by_service.get(sid, 0) for sid in services)
        results.append(counts)
    return results


def count_trains(
    archive: Path,
    days: Collection[date],
    *,
    london_only: bool = False,
    saturday_window: int = WINDOW_SATURDAY_LATE,
) -> dict[date, int]:
    """Count the trains that call in the map's area on each date.

    Count one time window at a time on Saturdays, because the map uses only
    those parts of the day and a busy one can hide work in the other. A low
    count reveals a holiday or engineering work.

    Args:
        archive: GTFS zip file.
        days: Dates to count.
        london_only: Count only calls in London, so a train needs two there.
        saturday_window: Mask of the window to count on Saturdays.

    Returns:
        Number of trains for each date, or 0 where the feed is incomplete.

    Raises:
        ValueError: If the feed is damaged.
    """
    return count_trains_batch(archive, days, [(london_only, saturday_window)])[0]


def read_change_mins(
    archive: Path, tfl_stop_times: pl.DataFrame | None = None
) -> dict[str, int]:
    """Read the rail industry's minimum change time for each mapped station.

    Args:
        archive: Feed that `build_gtfs_stop_times` has already checked.
        tfl_stop_times: Optional TfL stop times whose stations are shared.

    Returns:
        Minutes for each station ID that `build_gtfs_stop_times` uses.
    """
    with zipfile.ZipFile(archive) as feed:
        stops, transfers = (
            pl.read_csv(io.BytesIO(feed.read(name)), infer_schema=False)
            for name in ("stops.txt", "transfers.txt")
        )
    seconds = dict(
        transfers.filter(
            pl.col("transfer_type") == _MINIMUM_TIME,
            pl.col("from_stop_id") == pl.col("to_stop_id"),
        )
        .select("from_stop_id", pl.col("min_transfer_time").cast(pl.Int32))
        .drop_nulls()
        .iter_rows()
    )
    result: dict[str, int] = {}
    # The long time at a separate station probably covers the walk to its Tube
    # station, which the timetable builder adds itself.
    for stop in _SEPARATE_STATIONS & seconds.keys():
        del seconds[stop]
    for stop, station in _match_stations(stops, tfl_stop_times).items():
        mins = math.ceil(seconds.get(stop, _DEFAULT_CHANGE_SECONDS) / 60)
        result[station.station_id] = max(mins, result.get(station.station_id, 0))
    return result


def build_gtfs_stop_times(
    archive: Path,
    *,
    weekday: date,
    saturday: date,
    tfl_stop_times: pl.DataFrame | None = None,
) -> pl.DataFrame:
    """Convert one weekday and one Saturday, with their nights, to stop times.

    Args:
        archive: The feed's `gtfs-national-rail-only.zip`.
        weekday: Ordinary Monday to Friday date.
        saturday: Ordinary Saturday date. Trains before 04:00 on the day after
            each date are included.
        tfl_stop_times: Optional TfL stop times whose stations should be
            shared.

    Returns:
        DataFrame conforming to STOP_TIMES_SCHEMA, sorted by service day, line,
        trip, and stop sequence.

    Raises:
        ValueError: If a date is the wrong kind of day or outside the feed's
            period, the feed is damaged, or no trains run in the map's area on
            either date.
    """
    if weekday.weekday() >= 5:
        raise ValueError(f"{weekday} is not a Monday to Friday date")
    if saturday.weekday() != 5:
        raise ValueError(f"{saturday} is not a Saturday")

    tables = _read_feed(archive)
    for day in (weekday, saturday):
        if not _covers(tables, day):
            raise ValueError(
                f"{day} is outside the rail feed's period (the day after must be "
                "in it too)"
            )
    stations = _match_stations(tables["stops"], tfl_stop_times)
    parents = dict(tables["stops"].select("stop_id", "parent_station").rows())
    links = [
        (parents[stop], first, second)
        for stop, first, second in tables["transfers"]
        .select("from_stop_id", "from_trip_id", "to_trip_id")
        .iter_rows()
    ]

    rows: list[tuple[object, ...]] = []
    # Count the next day's trains as late ones. Calls after 04:00 drop out.
    for day, service_day, offset in (
        (weekday, "weekday", 0),
        (weekday + timedelta(days=1), "weekday", _DAY_MINS),
        (saturday, "saturday", 0),
        (saturday + timedelta(days=1), "saturday", _DAY_MINS),
    ):
        calls: defaultdict[str, list[_Call]] = defaultdict(list)
        lines: dict[str, tuple[str, str]] = {}
        for trip, station, arrive, depart, pickup, drop, operator, agency, route in (
            _train_calls(tables, _running_services(tables, day))
            .select(
                "trip_id",
                "station",
                pl.col("arrival") + offset,
                pl.col("departure") + offset,
                "pickup_type",
                "drop_off_type",
                # The feed writes operator codes as "=XR".
                pl.col("agency_id").str.strip_prefix("="),
                "agency_name",
                "route_short_name",
            )
            .iter_rows()
        ):
            calls[trip].append(
                _Call(
                    station,
                    arrive,
                    depart,
                    drop != _NOT_ALLOWED,
                    pickup != _NOT_ALLOWED,
                )
            )
            lines[trip] = _line_and_mode(operator, agency, route)
        suffix = ":next" if offset else ""
        for trip, line, through in _split_high_speed(
            _through_calls(calls, links), lines
        ):
            rows.extend(
                (
                    service_day,
                    f"nr:{trip}{suffix}",
                    *line,
                    sequence,
                    station.station_id,
                    station.name,
                    station.lat,
                    station.lon,
                    arrival,
                    departure,
                )
                for sequence, (station, arrival, departure) in enumerate(
                    _trip_rows(through, stations)
                )
            )

    result = pl.DataFrame(rows, schema=STOP_TIMES_SCHEMA, orient="row").sort(
        "service_day", "line", "trip_id", "stop_sequence"
    )
    for service_day, day in (("weekday", weekday), ("saturday", saturday)):
        if service_day not in result["service_day"]:
            raise ValueError(f"Rail feed has no trains in the map's area on {day}")
    return result
