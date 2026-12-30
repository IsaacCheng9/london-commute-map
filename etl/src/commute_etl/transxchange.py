"""Convert TfL's TransXChange rail, tram, and river bus timetables."""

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
_TXC_ROOT_TAG = f"{{{_NS['t']}}}TransXChange"
_RAIL_ARCHIVE_PREFIX = "LULDLR"
_EXTRA_ARCHIVE_PREFIXES = ("TRAM", "RIVER")
# TfL prefixes Tube files with operator group 1, DLR with 25, and Tram with 63.
_TUBE_OR_DLR_FILE = re.compile(r"tfl_(?:1|25)-", re.IGNORECASE)
_TRAM_FILE = re.compile(r"tfl_63-|(?:^|[-_])TR(?:M|\d)?[-_.]", re.IGNORECASE)
_RIVER_BUS_FILE = re.compile(r"tfl_[^/]*-RB\d", re.IGNORECASE)
_RIVER_BUS_LINE = re.compile(r"^RB\d+[A-Z]?$", re.IGNORECASE)
_IGNORED_XML_MODES = frozenset({"cablecar", "telecabin", "bus", "coach", "air"})
_RIVER_XML_MODES = frozenset({"ferry", "water", "river"})
_PLATFORM_CODE = re.compile(r"9400(ZZ(?:(?:LU|DL|CR)[A-Z0-9]{3}|[A-Z]+))\d*")
_PIER_ALPHA_CODE = re.compile(r"9300([A-Z]+)\d*")
_PIER_ALNUM_CODE = re.compile(r"9300([A-Z0-9]+)")
_BOARDING_SUFFIX = re.compile(r" (?:Platform|Berth|Boarding Point) .*$")
_STATION_SUFFIX = re.compile(
    r"(?:(?: DLR| Underground)? Station(?: DLR| \(London\))?| Tram Stop| DLR|\.)$"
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
    "MondayToSaturday": frozenset(range(6)),
    "Weekend": frozenset({5, 6}),
    "MondayToSunday": frozenset(range(7)),
}

type _Calls = list[tuple[str, int, int]]
# (name, x_or_lon, y_or_lat, is_wgs84)
type _StopPointInfo = tuple[str, float, float, bool]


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
    """Map a platform or pier ATCO code to its TfL station NaPTAN ID.

    Supports Tube (`9400ZZLU...`), DLR (`9400ZZDL...`), London Trams
    (`9400ZZCR...`), and River Bus piers (`9300...`).

    Args:
        platform_code: Platform or pier code such as `9400ZZLUBNK3`,
            `9400ZZCRWMB1`, or `9300WMP1`.

    Returns:
        Station ID such as `940GZZLUBNK`, `940GZZCRWMB`, or `930GWMP`, as
        used by the TfL Unified API.

    Raises:
        ValueError: If the code is not a supported TfL platform or pier.
    """
    match = _PLATFORM_CODE.fullmatch(platform_code)
    if match is not None:
        return f"940G{match[1]}"
    pier_alpha = _PIER_ALPHA_CODE.fullmatch(platform_code)
    if pier_alpha is not None:
        return f"930G{pier_alpha[1]}"
    pier_alnum = _PIER_ALNUM_CODE.fullmatch(platform_code)
    if pier_alnum is not None:
        return f"930G{pier_alnum[1]}"
    raise ValueError(f"Unsupported TfL platform code {platform_code!r}")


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
            for link in sections.get(ref.text or "", ())
        ]
        if not links:
            continue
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


def _classify_service_mode(
    filename: str,
    service: ET.Element,
    *,
    is_tube_or_dlr_file: bool,
    include_trams: bool,
    include_river_bus: bool,
) -> str | None:
    """Determine the canonical ETL mode string for a TransXChange service.

    Args:
        filename: Logical XML filename inside the archive.
        service: `<Service>` element from the TransXChange document.
        is_tube_or_dlr_file: Whether the filename matches `tfl_1-` or `tfl_25-`.
        include_trams: Whether to include London Trams (Tramlink) services.
        include_river_bus: Whether to include River Bus services.

    Returns:
        One of `"tube"`, `"dlr"`, `"tram"`, `"river_bus"`, or None to skip.
    """
    basename = Path(filename).name
    xml_mode = (service.findtext("t:Mode", "", _NS) or "").strip().lower()
    line_name = (service.findtext("t:Lines/t:Line/t:LineName", "", _NS) or "").strip()

    if is_tube_or_dlr_file:
        if line_name == "DLR" or basename.lower().startswith("tfl_25-"):
            return "dlr"
        if xml_mode == "tram":
            return "tram" if include_trams else None
        if xml_mode in _RIVER_XML_MODES:
            return "river_bus" if include_river_bus else None
        return "tube"

    if xml_mode in _IGNORED_XML_MODES:
        return None
    if xml_mode == "tram" or (not xml_mode and _TRAM_FILE.search(basename) is not None):
        return "tram" if include_trams else None
    if (
        xml_mode in _RIVER_XML_MODES
        or _RIVER_BUS_FILE.search(basename) is not None
        or _RIVER_BUS_LINE.match(line_name) is not None
    ):
        return "river_bus" if include_river_bus else None
    return None


def _select_nested_archives(
    outer: zipfile.ZipFile, *, include_trams: bool, include_river_bus: bool
) -> list[str]:
    """Return nested TfL zip archive names to inspect inside a bundle."""
    prefixes: tuple[str, ...] = (_RAIL_ARCHIVE_PREFIX,)
    if include_trams or include_river_bus:
        prefixes = (*prefixes, *_EXTRA_ARCHIVE_PREFIXES)
    return sorted(
        name
        for name in outer.namelist()
        if name.lower().endswith(".zip")
        and Path(name).name.upper().startswith(prefixes)
    )


def _iter_mode_documents(
    archive: Path,
    *,
    include_trams: bool = False,
    include_river_bus: bool = False,
) -> Iterator[tuple[str, ET.Element]]:
    """Parse matching Tube, DLR, Tram, and River Bus documents in an archive.

    Args:
        archive: TfL's journey-planner-timetables.zip, or a nested zip in it.
        include_trams: Whether to extract London Trams (Tramlink) XML files.
        include_river_bus: Whether to extract River Bus (Thames Clippers) XML
            files.

    Yields:
        Tuples of `(mode, root)` in file name order.

    Raises:
        ValueError: If a Tube/DLR document lacks `<Service>` or the archive
            contains no matching timetables.
    """
    sources: list[Path | io.BytesIO] = []
    with zipfile.ZipFile(archive) as outer:
        nested = _select_nested_archives(
            outer,
            include_trams=include_trams,
            include_river_bus=include_river_bus,
        )
        if nested:
            sources.extend(io.BytesIO(outer.read(name)) for name in nested)
        else:
            sources.append(archive)

    found_any = False
    for source in sources:
        with zipfile.ZipFile(source) as zf:
            xml_names = sorted(
                name
                for name in zf.namelist()
                if name.lower().endswith(".xml") and not name.startswith("__MACOSX/")
            )
            for name in xml_names:
                basename = Path(name).name
                is_tube_or_dlr = _TUBE_OR_DLR_FILE.match(basename) is not None
                if is_tube_or_dlr:
                    root = ET.fromstring(zf.read(name))
                    service = root.find("t:Services/t:Service", _NS)
                    if service is None:
                        raise ValueError("TransXChange document has no Service")
                    mode = _classify_service_mode(
                        name,
                        service,
                        is_tube_or_dlr_file=True,
                        include_trams=include_trams,
                        include_river_bus=include_river_bus,
                    )
                    if mode is not None:
                        found_any = True
                        yield mode, root
                elif include_trams or include_river_bus:
                    try:
                        root = ET.fromstring(zf.read(name))
                    except ET.ParseError:
                        continue
                    if root.tag != _TXC_ROOT_TAG:
                        continue
                    service = root.find("t:Services/t:Service", _NS)
                    if service is None:
                        continue
                    mode = _classify_service_mode(
                        name,
                        service,
                        is_tube_or_dlr_file=False,
                        include_trams=include_trams,
                        include_river_bus=include_river_bus,
                    )
                    if mode is not None:
                        found_any = True
                        yield mode, root

    if not found_any:
        raise ValueError(
            f"No Tube, DLR, tram, or river bus timetables found in {archive}"
        )


def _iter_documents(
    archive: Path,
    *,
    include_trams: bool = False,
    include_river_bus: bool = False,
) -> Iterator[ET.Element]:
    """Yield TransXChange XML roots for supported TfL services in an archive.

    Preserves the `Iterator[ET.Element]` return type for callers such as
    `scripts/refresh_snapshot.py`.

    Args:
        archive: TfL's journey-planner-timetables.zip, or a nested zip in it.
        include_trams: Whether to include London Trams (Tramlink) XML files.
        include_river_bus: Whether to include River Bus XML files.

    Yields:
        TransXChange document roots in file name order.
    """
    for _, root in _iter_mode_documents(
        archive,
        include_trams=include_trams,
        include_river_bus=include_river_bus,
    ):
        yield root


def _clean_station_name(raw_name: str) -> str:
    """Strip trailing platform, berth, and station suffixes from a name."""
    cleaned = _BOARDING_SUFFIX.sub("", raw_name.strip())
    return _STATION_SUFFIX.sub("", cleaned).strip()


def _parse_stop_point(point: ET.Element) -> tuple[str, _StopPointInfo]:
    """Extract ATCO code, common name, and OSGB36 or WGS84 coordinates."""
    atco = _text(point, "t:AtcoCode")
    name = _text(point, "t:Descriptor/t:CommonName")
    easting = point.findtext("t:Place/t:Location/t:Easting", namespaces=_NS)
    northing = point.findtext("t:Place/t:Location/t:Northing", namespaces=_NS)
    if easting and northing:
        return atco, (name, float(easting), float(northing), False)
    lat = point.findtext("t:Place/t:Location/t:Latitude", namespaces=_NS)
    lon = point.findtext("t:Place/t:Location/t:Longitude", namespaces=_NS)
    if lat and lon:
        return atco, (name, float(lon), float(lat), True)
    # Trigger the standard missing-element error.
    _text(point, "t:Place/t:Location/t:Easting")
    raise AssertionError("unreachable")


def _build_stations(
    platforms: Mapping[str, _StopPointInfo],
) -> pl.DataFrame:
    """Group platforms and piers into named, geolocated stations.

    Args:
        platforms: Mapping from platform or pier ATCO code to
            `(name, x_or_lon, y_or_lat, is_wgs84)`.

    Returns:
        DataFrame of platform, station_id, station_name, lat, and lon. Stations
        sit at the mean position of their platforms or berths.
    """
    by_station: defaultdict[str, list[str]] = defaultdict(list)
    for platform in sorted(platforms):
        by_station[_station_id(platform)].append(platform)

    names = {
        station: min(_clean_station_name(platforms[p][0]) for p in members)
        for station, members in by_station.items()
    }
    tube_names = {
        n
        for s, n in names.items()
        if not s.startswith(("940GZZDL", "940GZZCR", "930G"))
    }
    to_wgs84 = Transformer.from_crs("EPSG:27700", "EPSG:4326", always_xy=True)

    rows = []
    for station, members in by_station.items():
        name = names[station]
        # Keep names unique where DLR, Tram, or River Bus share a Tube name.
        if station.startswith("940GZZDL") and name in tube_names:
            name += " DLR"
        elif station.startswith("940GZZCR") and name in tube_names:
            name += " Tram"
        elif (
            station.startswith("930G")
            and name in tube_names
            and not name.lower().endswith("pier")
        ):
            name += " Pier"

        if all(not platforms[p][3] for p in members):
            lon, lat = to_wgs84.transform(
                sum(platforms[p][1] for p in members) / len(members),
                sum(platforms[p][2] for p in members) / len(members),
            )
        else:
            coords = [
                (platforms[p][1], platforms[p][2])
                if platforms[p][3]
                else to_wgs84.transform(platforms[p][1], platforms[p][2])
                for p in members
            ]
            lon = sum(c[0] for c in coords) / len(coords)
            lat = sum(c[1] for c in coords) / len(coords)
        rows.extend((platform, station, name, lat, lon) for platform in members)
    return pl.DataFrame(
        rows,
        schema=["platform", "station_id", "station_name", "lat", "lon"],
        orient="row",
    )


def build_tfl_stop_times(
    archive: Path,
    *,
    weekday: date,
    saturday: date,
    include_trams: bool = False,
    include_river_bus: bool = False,
) -> pl.DataFrame:
    """Read Tube, DLR, Tram, and River Bus stop times for two service days.

    TfL publishes temporary timetables alongside the regular ones. If two
    cover a line on a chosen date, both would count, so this raises instead.
    Times after midnight count on from 24:00 of the day the trip belongs to.

    Args:
        archive: TfL's journey-planner-timetables.zip, or a nested zip in it.
        weekday: Ordinary Monday to Friday date, not a bank holiday.
        saturday: Ordinary Saturday date.
        include_trams: Whether to include London Trams (Tramlink) services
            when present in the archive.
        include_river_bus: Whether to include River Bus (Thames Clippers)
            services when present in the archive.

    Returns:
        DataFrame conforming to STOP_TIMES_SCHEMA, sorted by service day, line,
        trip, and stop sequence.

    Raises:
        ValueError: If a date falls on the wrong day, has no services, or has
            more than one timetable for a line, or if the archive has no
            matching timetables.
    """
    if weekday.weekday() >= 5:
        raise ValueError(f"{weekday} is not a Monday to Friday")
    if saturday.weekday() != 5:
        raise ValueError(f"{saturday} is not a Saturday")

    trips: list[tuple[str, str, str, str, str, int]] = []
    calls: dict[str, _Calls] = {}
    platforms: dict[str, _StopPointInfo] = {}
    timetables: dict[tuple[str, str, str], str] = {}

    for doc_idx, (mode, root) in enumerate(
        _iter_mode_documents(
            archive,
            include_trams=include_trams,
            include_river_bus=include_river_bus,
        )
    ):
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
                other = timetables.setdefault((name, mode, line), code)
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
                        mode,
                        f"{doc_idx}:{pattern}",
                        shift * 1440 + int(hours) * 60 + int(minutes),
                    )
                )

        if not used_patterns:
            continue
        patterns = _pattern_calls(root)
        calls.update(
            (f"{doc_idx}:{pattern}", patterns[pattern])
            for pattern in used_patterns
            if pattern in patterns
        )
        for point in root.iterfind("t:StopPoints/t:StopPoint", _NS):
            atco, info = _parse_stop_point(point)
            platforms[atco] = info

    for name, day in (("weekday", weekday), ("saturday", saturday)):
        if not any(service_day == name for service_day, _, _ in timetables):
            raise ValueError(f"No Tube, DLR, tram, or river bus services run on {day}")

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
            schema=["service_day", "trip_id", "line", "mode", "pattern", "start"],
            orient="row",
        )
        .join(pattern_calls, on="pattern")
        .join(stations, on="platform")
        .with_columns(
            arrival_mins=pl.col("start") + pl.col("arrival"),
            departure_mins=pl.col("start") + pl.col("departure"),
        )
        .select(pl.col(name).cast(dtype) for name, dtype in STOP_TIMES_SCHEMA.items())
        .sort("service_day", "line", "trip_id", "stop_sequence")
    )
