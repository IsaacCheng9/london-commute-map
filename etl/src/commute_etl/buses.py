"""Parse TfL bus TransXChange timetables and build H3 bus snapshots."""

from __future__ import annotations

import concurrent.futures
import math
import os
import re
import shutil
import tempfile
import zipfile
from collections import Counter, defaultdict
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import date, timedelta
from pathlib import Path
from typing import TypeVar
from xml.etree import ElementTree as ET

import h3
import polars as pl
from pyproj import Transformer

from commute_etl.delays import (
    WINDOW_ALL,
    WINDOW_SATURDAY_LATE,
    WINDOW_WEEKDAY_AM,
    WINDOW_WEEKDAY_PM,
)
from commute_etl.timetable import (
    MAX_STOP_TIME_MINS,
    MODES,
    NO_DELAY_PROFILE,
    NOT_SERVED,
    Route,
    Trip,
    _build_rail_network,
    _normalize_delay_profiles,
    serialize_timetable,
)
from commute_etl.transxchange import (
    _DAY_TAGS as _BASE_DAY_TAGS,
)
from commute_etl.transxchange import (
    _NS as _TXC_NS,
)
from commute_etl.transxchange import (
    _in_date_ranges,
    _parse_duration_s,
)
from commute_etl.walks import (
    H3_RESOLUTION,
    MAX_HEXES,
    WalksTable,
    haversine_m,
    validate_walks_table,
    write_walks_bin,
)

BUS_MODE_CODE = MODES["bus"]
BUS_OWN_HEX_WALK_MINS = 2
BUS_NEIGHBOUR_HEX_WALK_MINS = 4
BUS_RAIL_TRANSFER_MAX_M = 400.0
BUS_RAIL_TRANSFER_MIN_MINS = 2
BUS_BUS_TRANSFER_MAX_M = 300.0
BUS_BUS_TRANSFER_MIN_MINS = 4
BUS_BUS_MAX_NEIGHBOURS = 6

_WALK_M_PER_MIN = 80.0
_WALK_DETOUR = 1.3
_MAX_TRANSFER_MINS = 255
_EARTH_RADIUS_M = 6_371_008.8

# Window boundaries matching router-core/src/snapshot.rs and timetable.py.
_WEEKDAY_AM_START_MINS = 6 * 60
_WEEKDAY_AM_END_MINS = 10 * 60
_WEEKDAY_PM_START_MINS = 16 * 60
_WEEKDAY_PM_END_MINS = 21 * 60
_SATURDAY_LATE_START_MINS = 22 * 60 + 30
_SATURDAY_LATE_END_MINS = 27 * 60
_SUNDAY_POST_MIDNIGHT_CUTOFF_S = 3 * 3600

# Only spawn worker processes when enough XML files amortise startup cost.
_PARALLEL_XML_THRESHOLD = 16
_XML_CHUNK_SIZE = 8

type _DateRange = tuple[date, date]
type _ServicedOrgMap = dict[str, tuple[tuple[_DateRange, ...], tuple[_DateRange, ...]]]
_TChunk = TypeVar("_TChunk")

_BUS_DAY_TAGS: dict[str, frozenset[int]] = {
    **_BASE_DAY_TAGS,
    "MondayToSaturday": frozenset(range(6)),
}
_ALLOWED_BUS_MODES: frozenset[str] = frozenset({"", "bus", "coach"})
_TRAILING_INT_RE = re.compile(r"(\d+)$")
_SPACE_RE = re.compile(r"\s+")

# Valid OSGB36 bounds (Great Britain) to reject placeholder (0, 0) stops.
_MIN_EASTING = 1.0
_MAX_EASTING = 700_000.0
_MIN_NORTHING = 1.0
_MAX_NORTHING = 1_300_000.0


@dataclass(frozen=True, slots=True)
class _RawBusStop:
    """Raw bus stop location extracted from a TransXChange XML document."""

    name: str
    easting: float
    northing: float


@dataclass(frozen=True, slots=True)
class _RawBusTrip:
    """One bus trip before H3 stop clustering."""

    line: str
    window_mask: int
    stop_refs: tuple[str, ...]
    arrivals: tuple[int, ...]
    departures: tuple[int, ...]


@dataclass(frozen=True, slots=True)
class _ParsedBusFile:
    """Filtered trips and referenced stops extracted from one bus XML file."""

    line: str
    sort_key: tuple[date, str, str, int, int, str]
    weekday_stops: dict[str, _RawBusStop]
    saturday_stops: dict[str, _RawBusStop]
    sunday_late_stops: dict[str, _RawBusStop]
    weekday_trips: tuple[_RawBusTrip, ...]
    saturday_trips: tuple[_RawBusTrip, ...]
    sunday_late_trips: tuple[_RawBusTrip, ...]


@dataclass(frozen=True, slots=True)
class BusCluster:
    """One H3 Resolution-9 bus stop cluster in `timetable_buses.bin`."""

    h3_index: int
    name: str
    lat: float
    lon: float


@dataclass(frozen=True, slots=True)
class ClusteredBusTrip:
    """One H3-clustered bus trip ready to encode into LCMT v1 routes."""

    line: str
    window_mask: int
    cluster_indices: tuple[int, ...]
    arrivals: tuple[int, ...]
    departures: tuple[int, ...]


@dataclass(frozen=True, slots=True)
class ParsedBusNetwork:
    """Deduplicated, H3-clustered London bus network from TransXChange."""

    clusters: tuple[BusCluster, ...]
    trips: tuple[ClusteredBusTrip, ...]
    lines: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class BusesBuildResult:
    """Summary and outputs from building `timetable_buses.bin` and walks."""

    timetable_bytes: bytes
    walks_table: WalksTable
    num_bus_clusters: int
    num_bus_routes: int
    num_bus_trips: int
    num_bus_lines: int


def _clean_text(value: str | None) -> str:
    """Collapse internal whitespace and strip surrounding whitespace."""
    if not value:
        return ""
    return _SPACE_RE.sub(" ", value.strip())


def _extract_filename_revision(filename: str) -> int:
    """Extract trailing integer revision suffix from a TransXChange name."""
    stem = Path(filename).stem
    match = _TRAILING_INT_RE.search(stem)
    return int(match.group(1)) if match is not None else -1


def _parse_time_s(value: str) -> int:
    """Parse an HH:MM or HH:MM:SS departure/end time into seconds."""
    parts = value.strip().split(":")
    if len(parts) < 2:
        raise ValueError(f"Unsupported TransXChange time {value!r}")
    hours = int(parts[0])
    minutes = int(parts[1])
    seconds = int(float(parts[2])) if len(parts) >= 3 and parts[2] else 0
    return hours * 3600 + minutes * 60 + seconds


def _parse_date_ranges(element: ET.Element, path: str) -> tuple[_DateRange, ...]:
    """Extract inclusive `(StartDate, EndDate)` pairs under `path/DateRange`."""
    ranges: list[_DateRange] = []
    for date_range in element.iterfind(f"{path}/t:DateRange", _TXC_NS):
        raw_start = _clean_text(date_range.findtext("t:StartDate", namespaces=_TXC_NS))
        if not raw_start:
            continue
        raw_end = _clean_text(date_range.findtext("t:EndDate", namespaces=_TXC_NS))
        start_d = date.fromisoformat(raw_start)
        end_d = date.fromisoformat(raw_end) if raw_end else start_d
        ranges.append((start_d, end_d))
    return tuple(ranges)


def _extract_serviced_organisations(root: ET.Element) -> _ServicedOrgMap:
    """Parse `<ServicedOrganisations>` into `code -> (working_days, holidays)`."""
    orgs: _ServicedOrgMap = {}
    for org in root.iterfind("t:ServicedOrganisations/t:ServicedOrganisation", _TXC_NS):
        code = _clean_text(org.findtext("t:OrganisationCode", namespaces=_TXC_NS))
        if not code:
            continue
        working_days = _parse_date_ranges(org, "t:WorkingDays")
        holidays = _parse_date_ranges(org, "t:Holidays")
        orgs[code] = (working_days, holidays)
    return orgs


def _day_in_date_ranges(day: date, ranges: Sequence[_DateRange]) -> bool:
    """Return True if `day` falls within any inclusive `(start, end)` range."""
    return any(start_d <= day <= end_d for start_d, end_d in ranges)


def _bus_profile_runs_on(
    profile: ET.Element,
    day: date,
    serviced_orgs: Mapping[str, tuple[tuple[_DateRange, ...], tuple[_DateRange, ...]]]
    | None = None,
) -> bool:
    """Check whether a bus OperatingProfile runs on an ordinary calendar date.

    Extends rail day-of-week matching with `MondayToSaturday`, ignores
    bank-holiday-only regular profiles, and enforces `<ServicedOrganisationDayType>`
    school-term / holiday operating rules when present.

    Args:
        profile: TransXChange OperatingProfile element.
        day: Target calendar date.
        serviced_orgs: Optional mapping from `OrganisationCode` to
            `(working_day_ranges, holiday_ranges)`.

    Returns:
        True if the profile operates on `day`.
    """
    if _in_date_ranges(profile, "t:SpecialDaysOperation/t:DaysOfNonOperation", day):
        return False
    if _in_date_ranges(profile, "t:SpecialDaysOperation/t:DaysOfOperation", day):
        return True

    runs_regular = False
    for element in profile.iterfind("t:RegularDayType/t:DaysOfWeek/*", _TXC_NS):
        tag = element.tag.rpartition("}")[2]
        days = _BUS_DAY_TAGS.get(tag)
        if days is not None and day.weekday() in days:
            runs_regular = True
            break
    if not runs_regular:
        return False

    so_day_type = profile.find("t:ServicedOrganisationDayType", _TXC_NS)
    if so_day_type is None:
        return True

    orgs = serviced_orgs or {}

    for ref_elem in so_day_type.iterfind(
        "t:DaysOfNonOperation/t:Holidays/t:ServicedOrganisationRef", _TXC_NS
    ):
        org_ranges = orgs.get(_clean_text(ref_elem.text))
        if org_ranges is not None and _day_in_date_ranges(day, org_ranges[1]):
            return False
    for ref_elem in so_day_type.iterfind(
        "t:DaysOfNonOperation/t:WorkingDays/t:ServicedOrganisationRef", _TXC_NS
    ):
        org_ranges = orgs.get(_clean_text(ref_elem.text))
        if org_ranges is not None and _day_in_date_ranges(day, org_ranges[0]):
            return False

    op_holiday_refs = [
        code
        for el in so_day_type.iterfind(
            "t:DaysOfOperation/t:Holidays/t:ServicedOrganisationRef", _TXC_NS
        )
        if (code := _clean_text(el.text))
    ]
    op_working_refs = [
        code
        for el in so_day_type.iterfind(
            "t:DaysOfOperation/t:WorkingDays/t:ServicedOrganisationRef", _TXC_NS
        )
        if (code := _clean_text(el.text))
    ]
    if op_holiday_refs or op_working_refs:
        matched_holiday = any(
            (org_ranges := orgs.get(code)) is not None
            and _day_in_date_ranges(day, org_ranges[1])
            for code in op_holiday_refs
        )
        matched_working = any(
            (org_ranges := orgs.get(code)) is not None
            and _day_in_date_ranges(day, org_ranges[0])
            for code in op_working_refs
        )
        if not (matched_holiday or matched_working):
            return False

    return True


def _parse_optional_duration_s(value: str | None) -> int:
    """Parse an optional ISO 8601 duration string, returning 0 when absent."""
    if not value or not value.strip():
        return 0
    return _parse_duration_s(value.strip())


def _extract_osgb_location(
    location: ET.Element | None,
) -> tuple[float, float] | None:
    """Extract validated OSGB36 `(easting, northing)` from a Location element."""
    if location is None:
        return None
    raw_e = location.findtext("t:Easting", namespaces=_TXC_NS)
    raw_n = location.findtext("t:Northing", namespaces=_TXC_NS)
    if not raw_e or not raw_n:
        return None
    try:
        e_val = float(raw_e)
        n_val = float(raw_n)
    except ValueError:
        return None
    if (
        math.isfinite(e_val)
        and math.isfinite(n_val)
        and _MIN_EASTING <= e_val <= _MAX_EASTING
        and _MIN_NORTHING <= n_val <= _MAX_NORTHING
    ):
        return e_val, n_val
    return None


def _extract_stop_points(
    root: ET.Element, used_stop_refs: set[str]
) -> dict[str, _RawBusStop]:
    """Extract OSGB36 stop names and coordinates for refs used by selected trips."""
    stops: dict[str, _RawBusStop] = {}
    if not used_stop_refs:
        return stops

    for point in root.iterfind("t:StopPoints/t:StopPoint", _TXC_NS):
        atco = _clean_text(point.findtext("t:AtcoCode", namespaces=_TXC_NS))
        if not atco or atco not in used_stop_refs:
            continue
        name = _clean_text(
            point.findtext("t:Descriptor/t:CommonName", namespaces=_TXC_NS)
        )
        location = point.find("t:Place/t:Location", _TXC_NS)
        coords = _extract_osgb_location(location)
        if coords is not None:
            stops[atco] = _RawBusStop(
                name=name or atco,
                easting=coords[0],
                northing=coords[1],
            )

    return stops


@dataclass(frozen=True, slots=True)
class _TimingLinkSpec:
    """Compact representation of one JourneyPatternTimingLink."""

    link_id: str
    from_ref: str
    to_ref: str
    run_s: int
    from_wait_s: int
    to_wait_s: int
    from_pass: bool
    to_pass: bool


def _build_pattern_link_specs(
    root: ET.Element,
) -> dict[str, tuple[_TimingLinkSpec, ...]]:
    """Parse JourneyPattern timing links once per document."""
    sections: dict[str, list[_TimingLinkSpec]] = {}
    for section in root.iterfind(
        "t:JourneyPatternSections/t:JourneyPatternSection", _TXC_NS
    ):
        sec_id = section.attrib.get("id", "")
        specs: list[_TimingLinkSpec] = []
        for link in section.findall("t:JourneyPatternTimingLink", _TXC_NS):
            from_ref = _clean_text(
                link.findtext("t:From/t:StopPointRef", namespaces=_TXC_NS)
            )
            to_ref = _clean_text(
                link.findtext("t:To/t:StopPointRef", namespaces=_TXC_NS)
            )
            if not from_ref or not to_ref:
                continue
            run_s = _parse_optional_duration_s(
                link.findtext("t:RunTime", namespaces=_TXC_NS)
            )
            from_wait_s = _parse_optional_duration_s(
                link.findtext("t:From/t:WaitTime", namespaces=_TXC_NS)
            )
            to_wait_s = _parse_optional_duration_s(
                link.findtext("t:To/t:WaitTime", namespaces=_TXC_NS)
            )
            from_pass = link.findtext("t:From/t:Activity", namespaces=_TXC_NS) == "pass"
            to_pass = link.findtext("t:To/t:Activity", namespaces=_TXC_NS) == "pass"
            specs.append(
                _TimingLinkSpec(
                    link_id=link.attrib.get("id", ""),
                    from_ref=from_ref,
                    to_ref=to_ref,
                    run_s=run_s,
                    from_wait_s=from_wait_s,
                    to_wait_s=to_wait_s,
                    from_pass=from_pass,
                    to_pass=to_pass,
                )
            )
        sections[sec_id] = specs

    patterns: dict[str, tuple[_TimingLinkSpec, ...]] = {}
    for pattern in root.iterfind(
        "t:Services/t:Service/t:StandardService/t:JourneyPattern", _TXC_NS
    ):
        pat_id = pattern.attrib.get("id", "")
        links: list[_TimingLinkSpec] = []
        for ref in pattern.iterfind("t:JourneyPatternSectionRefs", _TXC_NS):
            links.extend(sections.get(_clean_text(ref.text), ()))
        if links:
            patterns[pat_id] = tuple(links)
    return patterns


def _compute_relative_calls(
    links: Sequence[_TimingLinkSpec],
    overrides: Mapping[str, tuple[int | None, int | None, int | None]] | None = None,
) -> tuple[tuple[str, int, int], ...]:
    """Turn timing links into `(stop_ref, rel_arr_s, rel_dep_s)` calls."""
    if not links:
        return ()

    calls: list[tuple[str, int, int]] = []
    elapsed_s = 0
    for idx, link in enumerate(links):
        run_s = link.run_s
        from_wait_s = link.from_wait_s
        to_wait_s = link.to_wait_s
        if overrides and link.link_id in overrides:
            ov_run, ov_from_wait, ov_to_wait = overrides[link.link_id]
            if ov_run is not None:
                run_s = ov_run
            if ov_from_wait is not None:
                from_wait_s = ov_from_wait
            if ov_to_wait is not None:
                to_wait_s = ov_to_wait

        if idx == 0:
            if not link.from_pass:
                elapsed_s += from_wait_s
                calls.append((link.from_ref, 0, elapsed_s))
            else:
                elapsed_s += from_wait_s
        elif from_wait_s > 0:
            elapsed_s += from_wait_s
            if calls and calls[-1][0] == link.from_ref:
                prev_ref, prev_arr_s, _ = calls[-1]
                calls[-1] = (prev_ref, prev_arr_s, elapsed_s)

        elapsed_s += run_s
        arrival_s = elapsed_s
        elapsed_s += to_wait_s
        if not link.to_pass:
            calls.append((link.to_ref, arrival_s, elapsed_s))

    return tuple(calls)


def _parse_departure_time_s(journey: ET.Element) -> tuple[int, int] | None:
    """Parse a VehicleJourney departure time and day shift into seconds."""
    raw_dep = journey.findtext("t:DepartureTime", namespaces=_TXC_NS)
    if not raw_dep:
        return None
    shift = int(journey.findtext("t:DepartureDayShift", "0", _TXC_NS))
    return shift * 86_400 + _parse_time_s(raw_dep), shift


def _extract_vj_overrides(
    journey: ET.Element,
) -> dict[str, tuple[int | None, int | None, int | None]] | None:
    """Extract optional per-journey timing link overrides if present."""
    vj_links = journey.findall("t:VehicleJourneyTimingLink", _TXC_NS)
    if not vj_links:
        return None
    overrides: dict[str, tuple[int | None, int | None, int | None]] = {}
    for link in vj_links:
        ref = _clean_text(
            link.findtext("t:JourneyPatternTimingLinkRef", namespaces=_TXC_NS)
        )
        if not ref:
            continue
        raw_run = link.findtext("t:RunTime", namespaces=_TXC_NS)
        raw_from_wait = link.findtext("t:From/t:WaitTime", namespaces=_TXC_NS)
        raw_to_wait = link.findtext("t:To/t:WaitTime", namespaces=_TXC_NS)
        if not (raw_run or raw_from_wait or raw_to_wait):
            continue
        overrides[ref] = (
            _parse_duration_s(raw_run.strip()) if raw_run else None,
            _parse_duration_s(raw_from_wait.strip()) if raw_from_wait else None,
            _parse_duration_s(raw_to_wait.strip()) if raw_to_wait else None,
        )
    return overrides or None


def _parse_bus_xml_bytes(
    filename: str,
    xml_bytes: bytes,
    weekday: date,
    saturday: date,
) -> _ParsedBusFile | None:
    """Parse one TfL bus TransXChange XML payload for weekday and Saturday.

    Args:
        filename: Logical XML filename (used in sort key tie-breaking).
        xml_bytes: Raw XML bytes of one TransXChange document.
        weekday: Target ordinary Monday to Friday date.
        saturday: Target ordinary Saturday date.

    Returns:
        `_ParsedBusFile` when the document has at least one active weekday or
        Saturday-late bus trip, or None when skipped/inactive.
    """
    sunday = saturday + timedelta(days=1)

    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError as exc:
        raise ValueError(f"Invalid TransXChange XML in {filename}: {exc}") from exc

    service = root.find("t:Services/t:Service", _TXC_NS)
    if service is None:
        return None

    mode_text = _clean_text(service.findtext("t:Mode", namespaces=_TXC_NS)).lower()
    if mode_text not in _ALLOWED_BUS_MODES:
        return None

    raw_start = service.findtext("t:OperatingPeriod/t:StartDate", namespaces=_TXC_NS)
    if not raw_start:
        return None
    start_date = date.fromisoformat(raw_start.strip())
    raw_end = service.findtext("t:OperatingPeriod/t:EndDate", namespaces=_TXC_NS)
    end_date = date.fromisoformat(raw_end.strip()) if raw_end else date.max

    weekday_in_period = start_date <= weekday <= end_date
    saturday_in_period = start_date <= saturday <= end_date
    sunday_in_period = start_date <= sunday <= end_date
    if not (weekday_in_period or saturday_in_period or sunday_in_period):
        return None

    lines_by_id: dict[str, str] = {}
    default_line = ""
    for line_elem in service.iterfind("t:Lines/t:Line", _TXC_NS):
        name = _clean_text(line_elem.findtext("t:LineName", namespaces=_TXC_NS))
        if not name:
            continue
        if not default_line:
            default_line = name
        line_id_attr = line_elem.attrib.get("id", "")
        if line_id_attr:
            lines_by_id[line_id_attr] = name
    if not default_line:
        return None

    pattern_links = _build_pattern_link_specs(root)
    if not pattern_links:
        return None

    modification_dt = root.attrib.get("ModificationDateTime", "")
    creation_dt = root.attrib.get("CreationDateTime", "")
    raw_rev = root.attrib.get("RevisionNumber", "")
    try:
        revision_num = int(raw_rev) if raw_rev else -1
    except ValueError:
        revision_num = -1
    sort_key = (
        start_date,
        modification_dt,
        creation_dt,
        revision_num,
        _extract_filename_revision(filename),
        filename,
    )

    serviced_orgs = _extract_serviced_organisations(root)
    default_calls_cache: dict[str, tuple[tuple[str, int, int], ...]] = {}
    service_profile = service.find("t:OperatingProfile", _TXC_NS)

    weekday_trips: list[_RawBusTrip] = []
    saturday_trips: list[_RawBusTrip] = []
    sunday_late_trips: list[_RawBusTrip] = []
    weekday_stop_refs: set[str] = set()
    saturday_stop_refs: set[str] = set()
    sunday_late_stop_refs: set[str] = set()

    for journey in root.iterfind("t:VehicleJourneys/t:VehicleJourney", _TXC_NS):
        profile = journey.find("t:OperatingProfile", _TXC_NS)
        if profile is None:
            profile = service_profile
        if profile is None:
            continue

        runs_weekday = weekday_in_period and _bus_profile_runs_on(
            profile, weekday, serviced_orgs
        )
        runs_saturday = saturday_in_period and _bus_profile_runs_on(
            profile, saturday, serviced_orgs
        )
        runs_sunday = sunday_in_period and _bus_profile_runs_on(
            profile, sunday, serviced_orgs
        )
        if not (runs_weekday or runs_saturday or runs_sunday):
            continue

        jp_ref = _clean_text(
            journey.findtext("t:JourneyPatternRef", namespaces=_TXC_NS)
        )
        links = pattern_links.get(jp_ref)
        if not links:
            continue

        overrides = _extract_vj_overrides(journey)
        if overrides is not None:
            rel_calls = _compute_relative_calls(links, overrides)
        else:
            rel_calls_cached = default_calls_cache.get(jp_ref)
            if rel_calls_cached is None:
                rel_calls_cached = _compute_relative_calls(links)
                default_calls_cache[jp_ref] = rel_calls_cached
            rel_calls = rel_calls_cached

        if len(rel_calls) < 2:
            continue

        parsed_dep = _parse_departure_time_s(journey)
        if parsed_dep is None:
            continue
        dep_s, shift = parsed_dep

        line_ref = _clean_text(journey.findtext("t:LineRef", namespaces=_TXC_NS))
        trip_line = lines_by_id.get(line_ref, default_line)
        stop_refs = tuple(ref for ref, _, _ in rel_calls)
        first_rel_dep_s = rel_calls[0][2]
        last_rel_arr_s = rel_calls[-1][1]

        first_dep_min = (dep_s + first_rel_dep_s) // 60
        last_arr_min = (dep_s + last_rel_arr_s) // 60

        if runs_weekday:
            wd_mask = 0
            if (
                first_dep_min <= _WEEKDAY_AM_END_MINS
                and last_arr_min >= _WEEKDAY_AM_START_MINS
            ):
                wd_mask |= WINDOW_WEEKDAY_AM
            if (
                first_dep_min <= _WEEKDAY_PM_END_MINS
                and last_arr_min >= _WEEKDAY_PM_START_MINS
            ):
                wd_mask |= WINDOW_WEEKDAY_PM
            if wd_mask:
                weekday_trips.append(
                    _RawBusTrip(
                        line=trip_line,
                        window_mask=wd_mask,
                        stop_refs=stop_refs,
                        arrivals=tuple(
                            (dep_s + rel_arr_s) // 60 for _, rel_arr_s, _ in rel_calls
                        ),
                        departures=tuple(
                            (dep_s + rel_dep_s) // 60 for _, _, rel_dep_s in rel_calls
                        ),
                    )
                )
                weekday_stop_refs.update(stop_refs)

        if (
            runs_saturday
            and first_dep_min <= _SATURDAY_LATE_END_MINS
            and last_arr_min >= _SATURDAY_LATE_START_MINS
        ):
            saturday_trips.append(
                _RawBusTrip(
                    line=trip_line,
                    window_mask=WINDOW_SATURDAY_LATE,
                    stop_refs=stop_refs,
                    arrivals=tuple(
                        (dep_s + rel_arr_s) // 60 for _, rel_arr_s, _ in rel_calls
                    ),
                    departures=tuple(
                        (dep_s + rel_dep_s) // 60 for _, _, rel_dep_s in rel_calls
                    ),
                )
            )
            saturday_stop_refs.update(stop_refs)

        if runs_sunday and shift == 0 and dep_s <= _SUNDAY_POST_MIDNIGHT_CUTOFF_S:
            shifted_dep_s = dep_s + 86_400
            shifted_first_min = (shifted_dep_s + first_rel_dep_s) // 60
            shifted_last_min = (shifted_dep_s + last_rel_arr_s) // 60
            if (
                shifted_first_min <= _SATURDAY_LATE_END_MINS
                and shifted_last_min >= _SATURDAY_LATE_START_MINS
            ):
                sunday_late_trips.append(
                    _RawBusTrip(
                        line=trip_line,
                        window_mask=WINDOW_SATURDAY_LATE,
                        stop_refs=stop_refs,
                        arrivals=tuple(
                            (shifted_dep_s + rel_arr_s) // 60
                            for _, rel_arr_s, _ in rel_calls
                        ),
                        departures=tuple(
                            (shifted_dep_s + rel_dep_s) // 60
                            for _, _, rel_dep_s in rel_calls
                        ),
                    )
                )
                sunday_late_stop_refs.update(stop_refs)

    if not weekday_trips and not saturday_trips and not sunday_late_trips:
        return None

    all_stops = _extract_stop_points(
        root, weekday_stop_refs | saturday_stop_refs | sunday_late_stop_refs
    )
    weekday_stops = {
        ref: all_stops[ref] for ref in weekday_stop_refs if ref in all_stops
    }
    saturday_stops = {
        ref: all_stops[ref] for ref in saturday_stop_refs if ref in all_stops
    }
    sunday_late_stops = {
        ref: all_stops[ref] for ref in sunday_late_stop_refs if ref in all_stops
    }
    return _ParsedBusFile(
        line=default_line,
        sort_key=sort_key,
        weekday_stops=weekday_stops,
        saturday_stops=saturday_stops,
        sunday_late_stops=sunday_late_stops,
        weekday_trips=tuple(weekday_trips),
        saturday_trips=tuple(saturday_trips),
        sunday_late_trips=tuple(sunday_late_trips),
    )


def _is_skipped_archive_entry(name: str) -> bool:
    """Return True for macOS metadata or rail-replacement bus entries."""
    lower = name.lower()
    parts = Path(name).parts
    return (
        "__macosx" in (part.lower() for part in parts)
        or Path(name).name.startswith("._")
        or "replacement" in lower
    )


def _parse_bus_dir_chunk(
    chunk: tuple[Path, tuple[str, ...], date, date],
) -> list[_ParsedBusFile]:
    """Stream-parse a chunk of XML files from a directory one file at a time."""
    base_dir, rel_paths, weekday, saturday = chunk
    results: list[_ParsedBusFile] = []
    for rel in rel_paths:
        parsed = _parse_bus_xml_bytes(
            rel, (base_dir / rel).read_bytes(), weekday, saturday
        )
        if parsed is not None:
            results.append(parsed)
    return results


def _parse_bus_zip_chunk(
    chunk: tuple[Path, str, tuple[str, ...], date, date],
) -> list[_ParsedBusFile]:
    """Stream-parse a chunk of XML entries from a zip archive one at a time."""
    zip_path, prefix, xml_names, weekday, saturday = chunk
    results: list[_ParsedBusFile] = []
    with zipfile.ZipFile(zip_path) as zf:
        for xml_name in xml_names:
            label = f"{prefix}!{xml_name}" if prefix else xml_name
            parsed = _parse_bus_xml_bytes(label, zf.read(xml_name), weekday, saturday)
            if parsed is not None:
                results.append(parsed)
    return results


def _parse_bus_source_streaming(
    archive_or_dir: Path,
    *,
    weekday: date,
    saturday: date,
    max_workers: int | None = None,
) -> list[_ParsedBusFile]:
    """Parse bus XMLs lazily from a directory, flat zip, or nested TfL archive.

    Streams one XML document at a time per worker instead of decompressing the
    full multi-gigabyte archive into RAM. For nested archives like TfL's
    `journey-planner-timetables.zip`, each matching inner `*bus*.zip` is copied
    to a temporary directory so workers read entries directly from disk.

    Args:
        archive_or_dir: Path to TfL zip archive, bus zip, or XML directory.
        weekday: Target ordinary Monday to Friday date.
        saturday: Target ordinary Saturday date.
        max_workers: Optional worker process count override.

    Returns:
        List of active `_ParsedBusFile` results in deterministic input order.

    Raises:
        ValueError: If `archive_or_dir` does not exist, is unsupported, or
            contains no bus XML files.
    """
    if not archive_or_dir.exists():
        raise ValueError(f"Bus timetable source does not exist: {archive_or_dir}")

    def _run_chunks(
        worker_fn: Callable[[_TChunk], list[_ParsedBusFile]],
        chunks: Sequence[_TChunk],
        total_xmls: int,
    ) -> list[_ParsedBusFile]:
        parsed_files: list[_ParsedBusFile] = []
        use_pool = total_xmls >= _PARALLEL_XML_THRESHOLD and max_workers != 1
        if use_pool:
            workers = (
                max_workers if max_workers is not None else min(os.cpu_count() or 1, 8)
            )
            with concurrent.futures.ProcessPoolExecutor(max_workers=workers) as pool:
                for batch in pool.map(worker_fn, chunks):
                    parsed_files.extend(batch)
        else:
            for chunk in chunks:
                parsed_files.extend(worker_fn(chunk))
        return parsed_files

    if archive_or_dir.is_dir():
        rel_paths = sorted(
            path.relative_to(archive_or_dir).as_posix()
            for path in archive_or_dir.rglob("*")
            if path.is_file()
            and path.suffix.lower() == ".xml"
            and not _is_skipped_archive_entry(
                path.relative_to(archive_or_dir).as_posix()
            )
        )
        if not rel_paths:
            raise ValueError(f"No TfL bus timetables found in {archive_or_dir}")
        dir_chunks = [
            (
                archive_or_dir,
                tuple(rel_paths[idx : idx + _XML_CHUNK_SIZE]),
                weekday,
                saturday,
            )
            for idx in range(0, len(rel_paths), _XML_CHUNK_SIZE)
        ]
        return _run_chunks(_parse_bus_dir_chunk, dir_chunks, len(rel_paths))

    if not archive_or_dir.is_file():
        raise ValueError(
            f"Bus timetable source is not a file or directory: {archive_or_dir}"
        )

    with zipfile.ZipFile(archive_or_dir) as outer:
        nested_bus_zips = sorted(
            name
            for name in outer.namelist()
            if name.lower().endswith(".zip")
            and "bus" in Path(name).name.lower()
            and not _is_skipped_archive_entry(name)
        )
        if nested_bus_zips:
            with tempfile.TemporaryDirectory(prefix="commute-etl-buses-") as tmp_str:
                tmp_dir = Path(tmp_str)
                zip_chunks: list[tuple[Path, str, tuple[str, ...], date, date]] = []
                total_xmls = 0
                for idx, nested_name in enumerate(nested_bus_zips):
                    inner_path = tmp_dir / f"bus_part_{idx}.zip"
                    with outer.open(nested_name) as src, inner_path.open("wb") as dst:
                        shutil.copyfileobj(src, dst)
                    with zipfile.ZipFile(inner_path) as inner:
                        xml_names = sorted(
                            name
                            for name in inner.namelist()
                            if name.lower().endswith(".xml")
                            and not _is_skipped_archive_entry(name)
                        )
                    total_xmls += len(xml_names)
                    for pos in range(0, len(xml_names), _XML_CHUNK_SIZE):
                        zip_chunks.append(
                            (
                                inner_path,
                                nested_name,
                                tuple(xml_names[pos : pos + _XML_CHUNK_SIZE]),
                                weekday,
                                saturday,
                            )
                        )
                if total_xmls == 0:
                    raise ValueError(f"No TfL bus timetables found in {archive_or_dir}")
                return _run_chunks(_parse_bus_zip_chunk, zip_chunks, total_xmls)

        xml_names = sorted(
            name
            for name in outer.namelist()
            if name.lower().endswith(".xml") and not _is_skipped_archive_entry(name)
        )

    if not xml_names:
        raise ValueError(f"No TfL bus timetables found in {archive_or_dir}")
    flat_chunks = [
        (
            archive_or_dir,
            "",
            tuple(xml_names[pos : pos + _XML_CHUNK_SIZE]),
            weekday,
            saturday,
        )
        for pos in range(0, len(xml_names), _XML_CHUNK_SIZE)
    ]
    return _run_chunks(_parse_bus_zip_chunk, flat_chunks, len(xml_names))


def _project_bus_stops(
    raw_stops: Mapping[str, _RawBusStop],
) -> dict[str, tuple[int, str, float, float]]:
    """Project OSGB36 raw bus stops to `(h3_int, clean_name, lat, lon)`."""
    if not raw_stops:
        return {}
    codes = list(raw_stops)
    eastings = [raw_stops[code].easting for code in codes]
    northings = [raw_stops[code].northing for code in codes]
    to_wgs84 = Transformer.from_crs("EPSG:27700", "EPSG:4326", always_xy=True)
    lons, lats = to_wgs84.transform(eastings, northings)

    projected: dict[str, tuple[int, str, float, float]] = {}
    for code, lat, lon in zip(codes, lats, lons, strict=True):
        if math.isfinite(lat) and math.isfinite(lon):
            cell_int = h3.str_to_int(
                h3.latlng_to_cell(float(lat), float(lon), H3_RESOLUTION)
            )
            projected[code] = (cell_int, raw_stops[code].name, float(lat), float(lon))
    return projected


def _format_bus_cluster_name(representative_name: str) -> str:
    """Append ' (Bus)' so bus stop names never collide with rail names."""
    cleaned = _clean_text(representative_name)
    if cleaned.lower().endswith("(bus)"):
        return cleaned
    return f"{cleaned} (Bus)"


def parse_tfl_bus_network(
    archive_or_dir: Path,
    *,
    weekday: date,
    saturday: date,
    max_workers: int | None = None,
) -> ParsedBusNetwork:
    """Parse TfL bus timetables and cluster stops to H3 Resolution-9 cells.

    Reads bus TransXChange XML files from TfL's journey-planner archive
    (nested `*bus*.zip` excluding `*replacement*`), a flat bus `.zip`, or a
    directory of `.xml` files. Deduplicates each bus line separately per
    service day (weekday, Saturday, and Sunday post-midnight) to its latest
    active XML file, filters trips to weekday AM (`06:00-10:00`), weekday PM
    (`16:00-21:00`), and Saturday late (`22:30-03:00`, including Sunday
    `00:00-03:00` shifted `+1440`), snaps stops to H3 Res-9 cells, and
    collapses consecutive calls in the same H3 cell (keeping first arrival and
    last departure, dropping degenerate `<2`-stop trips).

    Args:
        archive_or_dir: Path to TfL timetable zip, bus zip, or XML directory.
        weekday: Ordinary Monday to Friday date.
        saturday: Ordinary Saturday date.
        max_workers: Optional worker process count override for XML parsing.

    Returns:
        `ParsedBusNetwork` containing sorted H3 `BusCluster`s and clustered
        bus trips.

    Raises:
        ValueError: If dates fall on the wrong day of week, no bus XMLs exist,
            or no valid bus trips survive window filtering and clustering.
    """
    if weekday.weekday() >= 5:
        raise ValueError(f"{weekday} is not a Monday to Friday")
    if saturday.weekday() != 5:
        raise ValueError(f"{saturday} is not a Saturday")

    parsed_files = _parse_bus_source_streaming(
        archive_or_dir,
        weekday=weekday,
        saturday=saturday,
        max_workers=max_workers,
    )

    # Deduplicate each bus line separately per service day (weekday, Saturday,
    # Sunday post-midnight) so a one-day diversion or weekend schedule handover
    # never drops another service day's trips.
    latest_weekday_by_line: dict[str, _ParsedBusFile] = {}
    latest_saturday_by_line: dict[str, _ParsedBusFile] = {}
    latest_sunday_late_by_line: dict[str, _ParsedBusFile] = {}
    for parsed in parsed_files:
        line_key = parsed.line.upper()
        if parsed.weekday_trips:
            existing_wd = latest_weekday_by_line.get(line_key)
            if existing_wd is None or parsed.sort_key > existing_wd.sort_key:
                latest_weekday_by_line[line_key] = parsed
        if parsed.saturday_trips:
            existing_sat = latest_saturday_by_line.get(line_key)
            if existing_sat is None or parsed.sort_key > existing_sat.sort_key:
                latest_saturday_by_line[line_key] = parsed
        if parsed.sunday_late_trips:
            existing_sun = latest_sunday_late_by_line.get(line_key)
            if existing_sun is None or parsed.sort_key > existing_sun.sort_key:
                latest_sunday_late_by_line[line_key] = parsed

    all_line_keys = sorted(
        set(latest_weekday_by_line)
        | set(latest_saturday_by_line)
        | set(latest_sunday_late_by_line)
    )
    if not all_line_keys:
        raise ValueError(
            f"No active TfL bus timetables for weekday {weekday} or Saturday {saturday}"
        )

    # Collect trips and stops from each winning (line, service_day) slice.
    winning_slices: list[
        tuple[
            tuple[date, str, str, int, int, str],
            tuple[_RawBusTrip, ...],
            dict[str, _RawBusStop],
        ]
    ] = []
    for line_key in all_line_keys:
        wd_file = latest_weekday_by_line.get(line_key)
        if wd_file is not None:
            winning_slices.append(
                (wd_file.sort_key, wd_file.weekday_trips, wd_file.weekday_stops)
            )
        sat_file = latest_saturday_by_line.get(line_key)
        if sat_file is not None:
            winning_slices.append(
                (sat_file.sort_key, sat_file.saturday_trips, sat_file.saturday_stops)
            )
        sun_file = latest_sunday_late_by_line.get(line_key)
        if sun_file is not None:
            winning_slices.append(
                (
                    sun_file.sort_key,
                    sun_file.sunday_late_trips,
                    sun_file.sunday_late_stops,
                )
            )

    # Merge raw stops from oldest to newest revision so newer metadata wins.
    all_raw_stops: dict[str, _RawBusStop] = {}
    for _, _, stops_map in sorted(winning_slices, key=lambda item: item[0]):
        all_raw_stops.update(stops_map)

    projected_stops = _project_bus_stops(all_raw_stops)

    # Collapse consecutive calls in the same H3 hex and drop <2-stop trips.
    collapsed_trips: list[
        tuple[str, int, tuple[int, ...], tuple[int, ...], tuple[int, ...]]
    ] = []
    used_stop_codes_by_hex: defaultdict[int, set[str]] = defaultdict(set)

    for _, trips_seq, _ in winning_slices:
        for trip in trips_seq:
            collapsed_hexes: list[int] = []
            collapsed_arrs: list[int] = []
            collapsed_deps: list[int] = []
            trip_stop_codes: list[tuple[int, str]] = []

            for stop_ref, arr_min, dep_min in zip(
                trip.stop_refs, trip.arrivals, trip.departures, strict=True
            ):
                stop_info = projected_stops.get(stop_ref)
                if stop_info is None:
                    continue
                cell_int = stop_info[0]
                trip_stop_codes.append((cell_int, stop_ref))
                if collapsed_hexes and collapsed_hexes[-1] == cell_int:
                    # Keep first arrival and last departure in the same hex.
                    if dep_min > collapsed_deps[-1]:
                        collapsed_deps[-1] = dep_min
                else:
                    collapsed_hexes.append(cell_int)
                    collapsed_arrs.append(arr_min)
                    collapsed_deps.append(max(arr_min, dep_min))

            if len(collapsed_hexes) < 2:
                continue

            clamped_arrs = tuple(
                t if t <= MAX_STOP_TIME_MINS else NOT_SERVED for t in collapsed_arrs
            )
            clamped_deps = tuple(
                t if t <= MAX_STOP_TIME_MINS else NOT_SERVED for t in collapsed_deps
            )
            if all(
                arr == NOT_SERVED and dep == NOT_SERVED
                for arr, dep in zip(clamped_arrs, clamped_deps, strict=True)
            ):
                continue

            collapsed_trips.append(
                (
                    trip.line,
                    trip.window_mask,
                    tuple(collapsed_hexes),
                    clamped_arrs,
                    clamped_deps,
                )
            )
            for cell_int, stop_ref in trip_stop_codes:
                used_stop_codes_by_hex[cell_int].add(stop_ref)

    if not collapsed_trips:
        raise ValueError(
            "No TfL bus trips run in the morning, evening or late-night windows"
        )

    sorted_hexes = sorted(used_stop_codes_by_hex)
    hex_to_cluster_idx = {cell_int: idx for idx, cell_int in enumerate(sorted_hexes)}

    clusters: list[BusCluster] = []
    for cell_int in sorted_hexes:
        member_codes = sorted(used_stop_codes_by_hex[cell_int])
        name_counts: Counter[str] = Counter()
        lat_sum = 0.0
        lon_sum = 0.0
        for code in member_codes:
            _, name, lat, lon = projected_stops[code]
            name_counts[name] += 1
            lat_sum += lat
            lon_sum += lon
        rep_name = min(name_counts.items(), key=lambda kv: (-kv[1], kv[0]))[0]
        clusters.append(
            BusCluster(
                h3_index=cell_int,
                name=_format_bus_cluster_name(rep_name),
                lat=lat_sum / len(member_codes),
                lon=lon_sum / len(member_codes),
            )
        )

    clustered_trips = tuple(
        ClusteredBusTrip(
            line=line,
            window_mask=window_mask,
            cluster_indices=tuple(hex_to_cluster_idx[h] for h in hex_seq),
            arrivals=arrs,
            departures=deps,
        )
        for line, window_mask, hex_seq, arrs, deps in collapsed_trips
    )
    active_lines = tuple(sorted({trip.line for trip in clustered_trips}))
    return ParsedBusNetwork(
        clusters=tuple(clusters),
        trips=clustered_trips,
        lines=active_lines,
    )


class _SpatialBucketIndex:
    """Fixed-grid spatial bucket index for fast bounded radius queries."""

    def __init__(
        self,
        coords: Sequence[tuple[float, float]],
        bucket_radius_m: float,
    ) -> None:
        self._coords = coords
        self._cell_deg = math.degrees(max(bucket_radius_m, 1.0) / _EARTH_RADIUS_M)
        self._inv_cell = 1.0 / self._cell_deg
        self._buckets: dict[tuple[int, int], list[int]] = {}
        for idx, (lat, lon) in enumerate(coords):
            key = (
                math.floor(lat * self._inv_cell),
                math.floor(lon * self._inv_cell),
            )
            self._buckets.setdefault(key, []).append(idx)

    def query_within(
        self,
        lat: float,
        lon: float,
        max_dist_m: float,
    ) -> list[tuple[int, float]]:
        """Return all `(index, distance_m)` entries within `max_dist_m`."""
        if not self._buckets:
            return []

        lat_deg_radius = math.degrees(max_dist_m / _EARTH_RADIUS_M)
        max_abs_lat = min(89.99, abs(lat) + lat_deg_radius)
        cos_lat = max(math.cos(math.radians(max_abs_lat)), 1e-6)
        lon_deg_radius = lat_deg_radius / cos_lat

        d_lat = max(1, math.ceil(lat_deg_radius / self._cell_deg))
        d_lon = max(1, math.ceil(lon_deg_radius / self._cell_deg))

        center_lat = math.floor(lat * self._inv_cell)
        center_lon = math.floor(lon * self._inv_cell)

        matches: list[tuple[int, float]] = []
        for c_lat in range(center_lat - d_lat, center_lat + d_lat + 1):
            for c_lon in range(center_lon - d_lon, center_lon + d_lon + 1):
                bucket = self._buckets.get((c_lat, c_lon))
                if not bucket:
                    continue
                for idx in bucket:
                    n_lat, n_lon = self._coords[idx]
                    dist_m = haversine_m(lat, lon, n_lat, n_lon)
                    if dist_m <= max_dist_m:
                        matches.append((idx, dist_m))
        return matches


def _lookup_bus_delay_profile_id(
    window_mask: int,
    profiles: Mapping[tuple[str, int], int],
) -> int:
    """Resolve the calibrated `'Bus'` delay profile ID for a trip window."""
    if not profiles:
        return NO_DELAY_PROFILE
    exact = profiles.get(("Bus", window_mask))
    if exact is not None:
        return exact
    for bit in (WINDOW_WEEKDAY_AM, WINDOW_WEEKDAY_PM, WINDOW_SATURDAY_LATE):
        if window_mask & bit:
            matched = profiles.get(("Bus", bit))
            if matched is not None:
                return matched
    return profiles.get(("Bus", WINDOW_ALL), NO_DELAY_PROFILE)


def _format_bus_route_name(line: str) -> str:
    """Format a bus route name as `'Bus <line>'` without duplicating prefix."""
    cleaned = _clean_text(line)
    if cleaned.lower().startswith("bus "):
        return f"Bus {cleaned[4:].strip()}"
    return f"Bus {cleaned}"


def build_buses_timetable(
    rail_stop_times: pl.DataFrame,
    bus_network: ParsedBusNetwork,
    *,
    delay_profiles: Mapping[tuple[str, int], int] | Mapping[str, int] | None = None,
) -> tuple[bytes, int, int, int]:
    """Build combined rail + H3-clustered bus `timetable_buses.bin` bytes.

    Stop ID layout:
      - `0..N_rail-1`: rail station entrances in exact `timetable.bin` order
      - `N_rail..N_rail+N_bus-1`: H3 Res-9 bus clusters sorted by `h3_index`
      - `N_rail+N_bus..`: rail platforms in exact `timetable.bin` order

    Transfers include:
      - All baseline rail transfers (with shifted rail platform stop IDs)
      - Direct `bus <-> rail platform` (`<= 400 m`,
        `max(2, ceil(d * 1.3 / 80)) + platform_access_mins`)
      - Direct `bus <-> rail entrance` (`<= 400 m`,
        `max(2, ceil(d * 1.3 / 80))`)
      - `bus <-> bus` (`<= 300 m`, nearest 6 neighbours,
        `max(4, ceil(d * 1.3 / 80))`)

    Args:
        rail_stop_times: Baseline rail stop times DataFrame.
        bus_network: Parsed H3-clustered London bus network.
        delay_profiles: Optional `(line, window_mask) -> profile_id` mapping.

    Returns:
        Tuple of `(timetable_bytes, n_rail_entrances, num_bus_routes,
        num_bus_trips)`.
    """
    normalized_profiles = _normalize_delay_profiles(delay_profiles)
    clusters = bus_network.clusters
    n_bus = len(clusters)

    rail = _build_rail_network(
        rail_stop_times,
        delay_profiles=normalized_profiles,
        extra_entrance_slots=n_bus,
    )
    n_rail = len(rail.entrance_names)

    stop_names = [
        *rail.entrance_names,
        *(cluster.name for cluster in clusters),
        *rail.platform_names,
    ]

    # Build bus routes grouped by (line, stop_sequence).
    bus_line_ids = {
        line: rail.num_lines + idx for idx, line in enumerate(bus_network.lines)
    }
    bus_routes_map: dict[tuple[str, tuple[int, ...]], Route] = {}
    ordered_bus_trips = sorted(
        bus_network.trips,
        key=lambda t: (
            t.line,
            t.cluster_indices,
            t.window_mask,
            t.departures[0],
            t.arrivals[0],
        ),
    )
    for trip in ordered_bus_trips:
        stops = tuple(n_rail + cluster_idx for cluster_idx in trip.cluster_indices)
        key = (trip.line, stops)
        route = bus_routes_map.get(key)
        if route is None:
            route = bus_routes_map[key] = Route(
                name=_format_bus_route_name(trip.line),
                mode=BUS_MODE_CODE,
                line_id=bus_line_ids[trip.line],
                stops=stops,
            )
        route.trips.append(
            Trip(
                window_mask=trip.window_mask,
                arrivals=trip.arrivals,
                departures=trip.departures,
                delay_profile_id=_lookup_bus_delay_profile_id(
                    trip.window_mask, normalized_profiles
                ),
            )
        )
    bus_routes = list(bus_routes_map.values())

    # Assemble transfers cleanly without duplicate (from_stop, to_stop) edges.
    transfer_map: dict[tuple[int, int], int] = {}

    def _add_transfer(from_stop: int, to_stop: int, mins: int) -> None:
        if from_stop == to_stop:
            return
        clamped = min(mins, _MAX_TRANSFER_MINS)
        prev = transfer_map.get((from_stop, to_stop))
        if prev is None or clamped < prev:
            transfer_map[from_stop, to_stop] = clamped

    for from_stop, to_stop, mins in rail.transfers:
        _add_transfer(from_stop, to_stop, mins)

    rail_coords = [
        (float(lat), float(lon))
        for lat, lon in rail.stations.select("lat", "lon").rows()
    ]
    bus_coords = [(cluster.lat, cluster.lon) for cluster in clusters]

    rail_index = _SpatialBucketIndex(rail_coords, BUS_RAIL_TRANSFER_MAX_M)
    bus_index = _SpatialBucketIndex(bus_coords, BUS_BUS_TRANSFER_MAX_M)

    for bus_idx, cluster in enumerate(clusters):
        bus_stop = n_rail + bus_idx

        # Bus <-> rail entrance and direct bus <-> rail platform transfers.
        for rail_idx, dist_m in rail_index.query_within(
            cluster.lat, cluster.lon, BUS_RAIL_TRANSFER_MAX_M
        ):
            base_mins = max(
                BUS_RAIL_TRANSFER_MIN_MINS,
                math.ceil(dist_m * _WALK_DETOUR / _WALK_M_PER_MIN),
            )
            _add_transfer(bus_stop, rail_idx, base_mins)
            _add_transfer(rail_idx, bus_stop, base_mins)
            for platform_stop, access_mins in rail.platforms[rail_idx]:
                plat_mins = base_mins + access_mins
                _add_transfer(bus_stop, platform_stop, plat_mins)
                _add_transfer(platform_stop, bus_stop, plat_mins)

        # Bus <-> bus transfers (nearest 6 neighbours within 300 m).
        nearby_buses = [
            (other_idx, dist_m)
            for other_idx, dist_m in bus_index.query_within(
                cluster.lat, cluster.lon, BUS_BUS_TRANSFER_MAX_M
            )
            if other_idx != bus_idx
        ]
        nearby_buses.sort(key=lambda pair: (pair[1], pair[0]))
        for other_idx, dist_m in nearby_buses[:BUS_BUS_MAX_NEIGHBOURS]:
            bus_mins = max(
                BUS_BUS_TRANSFER_MIN_MINS,
                math.ceil(dist_m * _WALK_DETOUR / _WALK_M_PER_MIN),
            )
            _add_transfer(bus_stop, n_rail + other_idx, bus_mins)

    transfers = [
        (from_stop, to_stop, mins)
        for (from_stop, to_stop), mins in transfer_map.items()
    ]
    all_routes = [*rail.routes, *bus_routes]
    payload = serialize_timetable(stop_names, all_routes, transfers)
    return payload, n_rail, len(bus_routes), len(ordered_bus_trips)


def merge_bus_walks_table(
    base_walks: WalksTable,
    bus_h3_indices: Sequence[int],
) -> WalksTable:
    """Merge baseline rail `WalksTable` with H3 bus cluster 1-ring walks.

    Preserves all baseline rail walk edges (`0..N_rail-1`) verbatim and appends
    `N_bus` bus cluster station entries (`N_rail..N_rail+N_bus-1`), each with a
    `2 min` edge to its own H3 hex and `4 min` edges to its immediate 1-ring H3
    neighbours (`h3.grid_disk(cell, 1)`).

    Args:
        base_walks: Baseline rail `WalksTable` (`num_stations == N_rail`).
        bus_h3_indices: Strictly ascending H3 Res-9 integer indices for the bus
            clusters (`len == N_bus`).

    Returns:
        Validated merged `WalksTable` with `num_stations = N_rail + N_bus`.

    Raises:
        ValueError: If `bus_h3_indices` is not strictly ascending or the merged
            hex union exceeds `MAX_HEXES` (65535).
    """
    prev = -1
    for idx, cell_int in enumerate(bus_h3_indices):
        if cell_int <= prev:
            raise ValueError(
                "bus_h3_indices must be strictly ascending and unique "
                f"(index {idx}: {cell_int} <= {prev})"
            )
        prev = cell_int

    bus_disks: list[list[tuple[int, int]]] = []
    all_hexes_set = set(base_walks.hex_h3_indices)
    for cell_int in bus_h3_indices:
        cell_str = h3.int_to_str(cell_int)
        ring_edges: list[tuple[int, int]] = []
        for neighbour_str in h3.grid_disk(cell_str, 1):
            nb_int = h3.str_to_int(neighbour_str)
            mins = (
                BUS_OWN_HEX_WALK_MINS
                if nb_int == cell_int
                else BUS_NEIGHBOUR_HEX_WALK_MINS
            )
            ring_edges.append((nb_int, mins))
            all_hexes_set.add(nb_int)
        bus_disks.append(ring_edges)

    if len(all_hexes_set) > MAX_HEXES:
        raise ValueError(
            f"Merged bus walk H3 hex count {len(all_hexes_set)} exceeds "
            f"u16 limit ({MAX_HEXES})"
        )

    all_hexes = tuple(sorted(all_hexes_set))
    hex_to_id = {cell_int: idx for idx, cell_int in enumerate(all_hexes)}

    # Baseline hex_h3_indices is strictly ascending, so IDs stay sorted.
    old_to_new = [hex_to_id[cell_int] for cell_int in base_walks.hex_h3_indices]
    edge_hex_ids: list[int] = [old_to_new[hex_id] for hex_id in base_walks.edge_hex_ids]
    edge_walk_mins: list[int] = list(base_walks.edge_walk_mins)
    offsets: list[int] = list(base_walks.station_edge_offsets)

    for ring_edges in bus_disks:
        mapped = sorted((hex_to_id[nb_int], mins) for nb_int, mins in ring_edges)
        for hex_id, mins in mapped:
            edge_hex_ids.append(hex_id)
            edge_walk_mins.append(mins)
        offsets.append(len(edge_hex_ids))

    merged = WalksTable(
        hex_h3_indices=all_hexes,
        station_edge_offsets=tuple(offsets),
        edge_hex_ids=tuple(edge_hex_ids),
        edge_walk_mins=tuple(edge_walk_mins),
    )
    validate_walks_table(merged)
    return merged


def build_buses_snapshot(
    *,
    bus_archive_path: Path,
    weekday: date,
    saturday: date,
    rail_stop_times: pl.DataFrame,
    base_walks: WalksTable,
    delay_profiles: Mapping[tuple[str, int], int] | Mapping[str, int] | None = None,
    timetable_out: Path | None = None,
    walks_out: Path | None = None,
    max_workers: int | None = None,
) -> BusesBuildResult:
    """Build combined `timetable_buses.bin` and `h3_walks_buses.bin` artefacts.

    Args:
        bus_archive_path: Path to TfL `journey-planner-timetables.zip`, a bus
            zip, or a directory of bus TransXChange XML files.
        weekday: Ordinary Monday to Friday date.
        saturday: Ordinary Saturday date.
        rail_stop_times: Baseline rail stop-times DataFrame.
        base_walks: Baseline rail `WalksTable` (`num_stations == N_rail`).
        delay_profiles: Optional `(line, window_mask) -> profile_id` mapping.
        timetable_out: Optional output file path for `timetable_buses.bin`.
        walks_out: Optional output file path for `h3_walks_buses.bin`.
        max_workers: Optional worker process count override for XML parsing.

    Returns:
        `BusesBuildResult` containing the generated bytes, merged walks table,
        and summary counts.
    """
    bus_network = parse_tfl_bus_network(
        bus_archive_path,
        weekday=weekday,
        saturday=saturday,
        max_workers=max_workers,
    )
    timetable_bytes, n_rail, num_bus_routes, num_bus_trips = build_buses_timetable(
        rail_stop_times,
        bus_network,
        delay_profiles=delay_profiles,
    )
    if base_walks.num_stations != n_rail:
        raise ValueError(
            f"Baseline walks station count ({base_walks.num_stations}) does not "
            f"match rail entrance count ({n_rail})"
        )
    walks_table = merge_bus_walks_table(
        base_walks,
        [cluster.h3_index for cluster in bus_network.clusters],
    )
    if timetable_out is not None:
        timetable_out.parent.mkdir(parents=True, exist_ok=True)
        timetable_out.write_bytes(timetable_bytes)
    if walks_out is not None:
        write_walks_bin(walks_table, walks_out)

    return BusesBuildResult(
        timetable_bytes=timetable_bytes,
        walks_table=walks_table,
        num_bus_clusters=len(bus_network.clusters),
        num_bus_routes=num_bus_routes,
        num_bus_trips=num_bus_trips,
        num_bus_lines=len(bus_network.lines),
    )
