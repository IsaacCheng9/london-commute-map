"""Convert TfL's TransXChange Tube and DLR timetables into stop times."""

import io
import re
import zipfile
from collections import defaultdict
from collections.abc import Iterator, Mapping
from datetime import date
from pathlib import Path
from xml.etree import ElementTree as ET

import polars as pl
from pyproj import Transformer

STOP_TIMES_SCHEMA: dict[str, pl.DataType] = {
    "service_day": pl.Utf8(),
    "trip_id": pl.Utf8(),
    "line": pl.Utf8(),
    "mode": pl.Utf8(),
    "stop_sequence": pl.UInt16(),
    "station_id": pl.Utf8(),
    "station_name": pl.Utf8(),
    "lat": pl.Float64(),
    "lon": pl.Float64(),
    "arrival_mins": pl.UInt16(),
    "departure_mins": pl.UInt16(),
}

_NS = {"t": "http://www.transxchange.org.uk/"}
_RAIL_ARCHIVE_PREFIX = "LULDLR"
# TfL prefixes Tube files with operator group 1 and DLR files with 25.
_TUBE_OR_DLR_FILE = re.compile(r"tfl_(?:1|25)-")
_PLATFORM_CODE = re.compile(r"9400(ZZ(?:(?:LU|DL)[A-Z0-9]{3}|[A-Z]+))\d*")
_STATION_SUFFIX = re.compile(
    r"(?: Platform .*|(?: DLR| Underground)? Station(?: DLR| \(London\))?| DLR|\.)$"
)
_DURATION = re.compile(r"PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?")

_WEEKDAYS = (
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
    "Sunday",
)
_DAY_TAGS: dict[str, frozenset[int]] = {
    **{name: frozenset({index}) for index, name in enumerate(_WEEKDAYS)},
    "MondayToFriday": frozenset(range(5)),
    "Weekend": frozenset({5, 6}),
    "MondayToSunday": frozenset(range(7)),
}

type _Calls = list[tuple[str, int, int]]


def _text(element: ET.Element, path: str) -> str:
    """Return the text of a required child element.

    Args:
        element: Parent XML element.
        path: Child path using the `t:` namespace prefix.

    Returns:
        Text content of the child.

    Raises:
        ValueError: If the child is missing or empty.
    """
    value = element.findtext(path, namespaces=_NS)
    if not value:
        raise ValueError(f"TransXChange {element.tag} is missing {path}")
    return value


def _parse_duration_s(value: str) -> int:
    """Parse an ISO 8601 `PT#H#M#S` duration into seconds.

    Args:
        value: Duration text.

    Returns:
        Duration in seconds.

    Raises:
        ValueError: If value is not a supported duration.
    """
    match = _DURATION.fullmatch(value)
    if match is None:
        raise ValueError(f"Unsupported TransXChange duration {value!r}")
    hours, minutes, seconds = (int(part or 0) for part in match.groups())
    return hours * 3600 + minutes * 60 + seconds


def _station_id(platform_code: str) -> str:
    """Map a platform ATCO code to its TfL station NaPTAN ID.

    Args:
        platform_code: Platform code such as `9400ZZLUBNK3`.

    Returns:
        Station ID such as `940GZZLUBNK`, as used by the TfL Unified API.

    Raises:
        ValueError: If the code is not a Tube or DLR platform.
    """
    match = _PLATFORM_CODE.fullmatch(platform_code)
    if match is None:
        raise ValueError(f"Unsupported TfL platform code {platform_code!r}")
    return f"940G{match[1]}"


def _in_date_ranges(profile: ET.Element, path: str, day: date) -> bool:
    """Check whether any date range under path contains day.

    Args:
        profile: OperatingProfile element.
        path: Path from the profile to the parent of the DateRange elements.
        day: Date to look for.

    Returns:
        True if a range contains day, including both ends.
    """
    return any(
        date.fromisoformat(_text(dates, "t:StartDate"))
        <= day
        <= date.fromisoformat(_text(dates, "t:EndDate"))
        for dates in profile.iterfind(f"{path}/t:DateRange", _NS)
    )


def _runs_on(profile: ET.Element, day: date) -> bool:
    """Check whether an operating profile runs on an ordinary day.

    Special date ranges override the days of the week. Bank holiday rules are
    ignored, so callers must not pass a bank holiday.

    Args:
        profile: OperatingProfile element.
        day: Date to check.

    Returns:
        True if the profile runs on day.

    Raises:
        ValueError: If the profile uses an unsupported day type.
    """
    if _in_date_ranges(profile, "t:SpecialDaysOperation/t:DaysOfNonOperation", day):
        return False
    if _in_date_ranges(profile, "t:SpecialDaysOperation/t:DaysOfOperation", day):
        return True
    for element in profile.iterfind("t:RegularDayType/t:DaysOfWeek/*", _NS):
        tag = element.tag.rpartition("}")[2]
        if tag not in _DAY_TAGS:
            raise ValueError(f"Unsupported TransXChange day type {tag!r}")
        if day.weekday() in _DAY_TAGS[tag]:
            return True
    return False


def _pattern_calls(root: ET.Element) -> dict[str, _Calls]:
    """List the stops each journey pattern serves.

    Args:
        root: TransXChange document root.

    Returns:
        Mapping from journey pattern ID to (platform code, arrival, departure)
        calls, in whole minutes after the trip starts. Stops passed without
        stopping are left out.
    """
    sections = {
        section.attrib["id"]: section.findall("t:JourneyPatternTimingLink", _NS)
        for section in root.iterfind(
            "t:JourneyPatternSections/t:JourneyPatternSection", _NS
        )
    }
    patterns: dict[str, _Calls] = {}
    for pattern in root.iterfind(
        "t:Services/t:Service/t:StandardService/t:JourneyPattern", _NS
    ):
        links = [
            link
            for ref in pattern.iterfind("t:JourneyPatternSectionRefs", _NS)
            for link in sections[ref.text or ""]
        ]
        calls: _Calls = [(_text(links[0], "t:From/t:StopPointRef"), 0, 0)]
        elapsed_s = 0
        for link in links:
            elapsed_s += _parse_duration_s(_text(link, "t:RunTime"))
            arrival = elapsed_s // 60
            elapsed_s += _parse_duration_s(
                link.findtext("t:To/t:WaitTime", "PT0S", _NS)
            )
            if link.findtext("t:To/t:Activity", namespaces=_NS) != "pass":
                stop = _text(link, "t:To/t:StopPointRef")
                calls.append((stop, arrival, elapsed_s // 60))
        patterns[pattern.attrib["id"]] = calls
    return patterns


def _iter_documents(archive: Path) -> Iterator[ET.Element]:
    """Parse each Tube and DLR document in a TfL timetable archive.

    Args:
        archive: TfL's journey-planner-timetables.zip, or the rail zip in it.

    Yields:
        TransXChange document roots, in file name order.

    Raises:
        ValueError: If the archive has no Tube or DLR timetables.
    """
    with zipfile.ZipFile(archive) as outer:
        nested = [n for n in outer.namelist() if n.startswith(_RAIL_ARCHIVE_PREFIX)]
        source = io.BytesIO(outer.read(nested[0])) if nested else archive
    with zipfile.ZipFile(source) as rail:
        names = sorted(n for n in rail.namelist() if _TUBE_OR_DLR_FILE.match(n))
        if not names:
            raise ValueError(f"No Tube or DLR timetables found in {archive}")
        for name in names:
            yield ET.fromstring(rail.read(name))


def _build_stations(
    platforms: Mapping[str, tuple[str, int, int]],
) -> pl.DataFrame:
    """Group platforms into named, geolocated stations.

    Args:
        platforms: Mapping from platform code to (name, easting, northing).

    Returns:
        DataFrame of platform, station_id, station_name, lat, and lon. Stations
        sit at the mean position of their platforms.
    """
    by_station: defaultdict[str, list[str]] = defaultdict(list)
    for platform in sorted(platforms):
        by_station[_station_id(platform)].append(platform)

    names = {
        station: min(_STATION_SUFFIX.sub("", platforms[p][0]) for p in members)
        for station, members in by_station.items()
    }
    tube_names = {n for s, n in names.items() if not s.startswith("940GZZDL")}
    to_wgs84 = Transformer.from_crs("EPSG:27700", "EPSG:4326", always_xy=True)

    rows = []
    for station, members in by_station.items():
        name = names[station]
        # Keep names unique where the Tube and DLR stations share one.
        if station.startswith("940GZZDL") and name in tube_names:
            name += " DLR"
        lon, lat = to_wgs84.transform(
            sum(platforms[p][1] for p in members) / len(members),
            sum(platforms[p][2] for p in members) / len(members),
        )
        rows.extend((platform, station, name, lat, lon) for platform in members)
    return pl.DataFrame(
        rows,
        schema=["platform", "station_id", "station_name", "lat", "lon"],
        orient="row",
    )


def build_tfl_stop_times(
    archive: Path, *, weekday: date, saturday: date
) -> pl.DataFrame:
    """Read Tube and DLR stop times for one weekday and one Saturday.

    TfL publishes temporary timetables alongside the regular ones. If two
    cover a line on a chosen date, both would count, so this raises instead.
    Times after midnight count on from 24:00 of the day the trip belongs to.

    Args:
        archive: TfL's journey-planner-timetables.zip, or the rail zip in it.
        weekday: Ordinary Monday to Friday date, not a bank holiday.
        saturday: Ordinary Saturday date.

    Returns:
        DataFrame conforming to STOP_TIMES_SCHEMA, sorted by service day, line,
        trip, and stop sequence.

    Raises:
        ValueError: If a date falls on the wrong day, has no services, or has
            more than one timetable for a line, or if the archive has no Tube or
            DLR timetables.
    """
    if weekday.weekday() >= 5:
        raise ValueError(f"{weekday} is not a Monday to Friday")
    if saturday.weekday() != 5:
        raise ValueError(f"{saturday} is not a Saturday")

    trips: list[tuple[str, str, str, str, int]] = []
    calls: dict[str, _Calls] = {}
    platforms: dict[str, tuple[str, int, int]] = {}
    timetables: dict[tuple[str, str], str] = {}

    for root in _iter_documents(archive):
        service = root.find("t:Services/t:Service", _NS)
        if service is None:
            raise ValueError("TransXChange document has no Service")
        code = _text(service, "t:ServiceCode")
        line = _text(service, "t:Lines/t:Line/t:LineName")
        start = date.fromisoformat(_text(service, "t:OperatingPeriod/t:StartDate"))
        end = date.fromisoformat(_text(service, "t:OperatingPeriod/t:EndDate"))
        days = {
            name: day
            for name, day in (("weekday", weekday), ("saturday", saturday))
            if start <= day <= end
        }
        if not days:
            continue

        used_patterns: set[str] = set()
        service_profile = service.find("t:OperatingProfile", _NS)
        for journey in root.iterfind("t:VehicleJourneys/t:VehicleJourney", _NS):
            profile = journey.find("t:OperatingProfile", _NS)
            if profile is None:
                profile = service_profile
            if profile is None:
                raise ValueError(f"TransXChange service {code} has no profile")
            for name, day in days.items():
                if not _runs_on(profile, day):
                    continue
                other = timetables.setdefault((name, line), code)
                if other != code:
                    raise ValueError(
                        f"{line} has two timetables on {day} ({other} and {code}). "
                        "Choose a date without a temporary timetable"
                    )
                hours, minutes = _text(journey, "t:DepartureTime").split(":")[:2]
                shift = int(journey.findtext("t:DepartureDayShift", "0", _NS))
                pattern = _text(journey, "t:JourneyPatternRef")
                used_patterns.add(pattern)
                trips.append(
                    (
                        name,
                        _text(journey, "t:VehicleJourneyCode"),
                        line,
                        pattern,
                        shift * 1440 + int(hours) * 60 + int(minutes),
                    )
                )

        if not used_patterns:
            continue
        patterns = _pattern_calls(root)
        calls.update((pattern, patterns[pattern]) for pattern in used_patterns)
        for point in root.iterfind("t:StopPoints/t:StopPoint", _NS):
            platforms[_text(point, "t:AtcoCode")] = (
                _text(point, "t:Descriptor/t:CommonName"),
                int(_text(point, "t:Place/t:Location/t:Easting")),
                int(_text(point, "t:Place/t:Location/t:Northing")),
            )

    for name, day in (("weekday", weekday), ("saturday", saturday)):
        if not any(service_day == name for service_day, _ in timetables):
            raise ValueError(f"No Tube or DLR services run on {day}")

    pattern_calls = pl.DataFrame(
        [
            (pattern, sequence, *call)
            for pattern, items in calls.items()
            for sequence, call in enumerate(items)
        ],
        schema=["pattern", "stop_sequence", "platform", "arrival", "departure"],
        orient="row",
    )
    used_platforms = set(pattern_calls["platform"])
    stations = _build_stations(
        {code: value for code, value in platforms.items() if code in used_platforms}
    )
    return (
        pl.DataFrame(
            trips,
            schema=["service_day", "trip_id", "line", "pattern", "start"],
            orient="row",
        )
        .join(pattern_calls, on="pattern")
        .join(stations, on="platform")
        .with_columns(
            mode=pl.when(pl.col("line") == "DLR")
            .then(pl.lit("dlr"))
            .otherwise(pl.lit("tube")),
            arrival_mins=pl.col("start") + pl.col("arrival"),
            departure_mins=pl.col("start") + pl.col("departure"),
        )
        .select(pl.col(name).cast(dtype) for name, dtype in STOP_TIMES_SCHEMA.items())
        .sort("service_day", "line", "trip_id", "stop_sequence")
    )
