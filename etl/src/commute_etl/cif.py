"""Convert National Rail ATOC CIF timetables into stop times."""

import argparse
import contextlib
import io
import re
import sys
import zipfile
from collections import defaultdict
from collections.abc import Generator, Iterable, Mapping
from dataclasses import dataclass, field
from datetime import date, timedelta
from pathlib import Path
from typing import Any

import polars as pl
from pyproj import Transformer

from commute_etl.rents import _is_same_file, _parse_iso_date
from commute_etl.tfl import _write_parquet_atomic
from commute_etl.timetable import MAX_STOP_TIME_MINS
from commute_etl.transxchange import STOP_TIMES_SCHEMA

# Default commuter-belt bounding box: (min_lat, max_lat, min_lon, max_lon).
DEFAULT_BBOX: tuple[float, float, float, float] = (50.7, 52.3, -1.4, 1.0)

# Valid Great Britain rail geographic bounds in WGS84 and OSGB36 metres.
_UK_MIN_LAT = 49.8
_UK_MAX_LAT = 61.0
_UK_MIN_LON = -8.5
_UK_MAX_LON = 2.2
_MAX_OSGB_EASTING_M = 700_000
_MAX_OSGB_NORTHING_M = 1_300_000
_MSN_EASTING_OFFSET = 10_000
_MSN_NORTHING_OFFSET = 60_000

# Working times near midnight that disambiguate a genuine 00:00 public call
# from the CIF "0000" absent-time marker on LI records.
_MIDNIGHT_WORKING_TIMES = frozenset({"0000", "0000H", "2359", "2359H"})
_PASSENGER_ACTIVITIES = frozenset({"T", "U", "D", "R"})
_SATURDAY_NEXT_DAY = "saturday_next"

# Passenger train_status codes in CIF BS records (ordinary and STP).
_PASSENGER_STATUSES = frozenset({"P", "1"})

# Passenger train_category codes in CIF BS records. Excludes ECS (EE/EL),
# rail replacement buses (BS/BR), freight (H*), and light locos.
_PASSENGER_CATEGORIES = frozenset(
    {
        "OO",
        "XX",
        "XZ",
        "OU",
        "OS",
        "OW",
        "XC",
        "XD",
        "XI",
        "XR",
        "XU",
        "OL",
    }
)

# Map ATOC two-letter operator codes to human-readable operator names.
TOC_NAMES: Mapping[str, str] = {
    "AW": "Transport for Wales",
    "CC": "c2c",
    "CH": "Chiltern",
    "CS": "Caledonian Sleeper",
    "EM": "EMR",
    "ES": "Eurostar",
    "GA": "Greater Anglia",
    "GC": "Grand Central",
    "GN": "Great Northern",
    "GR": "LNER",
    "GW": "Great Western Railway",
    "GX": "Gatwick Express",
    "HT": "Hull Trains",
    "HX": "Heathrow Express",
    "IL": "Island Line",
    "LD": "Lumo",
    "LM": "London Northwestern",
    "ME": "Merseyrail",
    "NT": "Northern Rail",
    "SE": "Southeastern",
    "SN": "Southern",
    "SR": "ScotRail",
    "SW": "South Western Railway",
    "TL": "Thameslink",
    "TP": "TransPennine Express",
    "VT": "Avanti",
    "WM": "West Midlands Railway",
    "XC": "CrossCountry",
}

_SPACE_RE = re.compile(r"\s+")
_WORD_RE = re.compile(r"[A-Za-z0-9]+(?:'[A-Za-z]+)*")
_LOWERCASE_CONNECTORS = frozenset(
    {
        "and",
        "at",
        "by",
        "cum",
        "de",
        "in",
        "la",
        "le",
        "of",
        "on",
        "super",
        "the",
        "under",
        "upon",
    }
)
_UPPERCASE_TOKENS = frozenset({"DLR", "HL", "LL", "UL"})


@dataclass(frozen=True, slots=True)
class StationInfo:
    """Canonical station metadata resolved from an ATOC .MSN file."""

    station_id: str
    station_name: str
    lat: float
    lon: float
    crs: str | None = None


@dataclass(frozen=True, slots=True)
class _RawMsnRecord:
    """Single station record parsed from an ATOC .MSN 'A' line."""

    tiploc: str
    name: str
    crs: str | None
    easting_m: int
    northing_m: int
    is_subsidiary: bool


@dataclass(slots=True)
class _PendingSchedule:
    """Schedule being streamed from consecutive .MCA records."""

    train_uid: str
    stp_indicator: str
    span_days: int
    order: int
    matched_days: tuple[str, ...]
    atoc_code: str = ""
    raw_stops: list[tuple[str, int, int]] = field(default_factory=list)


@dataclass(frozen=True, slots=True)
class _ResolvedTrip:
    """Filtered and time-resolved trip ready for STP precedence."""

    train_uid: str
    line: str
    mode: str
    stops: tuple[tuple[StationInfo, int, int], ...]


@dataclass(slots=True)
class _StpSlot:
    """Per-(service_day, train_uid) STP candidates for precedence."""

    cancelled: bool = False
    overlay: tuple[int, int, _ResolvedTrip | None] | None = None
    permanent: tuple[int, int, _ResolvedTrip | None] | None = None
    new_trips: list[_ResolvedTrip] = field(default_factory=list)


def normalize_station_name(raw: str) -> str:
    """Normalise an uppercase ATOC station name to UK title case.

    Preserves apostrophe suffixes (e.g. "KING'S CROSS" -> "King's Cross"),
    keeps minor connecting words lowercase when non-initial (e.g.
    "HARROW-ON-THE-HILL" -> "Harrow-on-the-Hill"), and preserves standard
    station abbreviations such as "St" and "HL"/"LL"/"DLR".

    Args:
        raw: Raw station name from an .MSN record.

    Returns:
        Normalised station display name.
    """
    collapsed = _SPACE_RE.sub(" ", raw.strip())
    if not collapsed:
        return ""

    word_index = 0

    def _replace(match: re.Match[str]) -> str:
        nonlocal word_index
        token = match.group(0)
        is_first = word_index == 0
        word_index += 1

        upper = token.upper()
        if upper in _UPPERCASE_TOKENS:
            return upper
        lower = token.lower()
        if not is_first and lower in _LOWERCASE_CONNECTORS:
            return lower
        if "'" in lower:
            head, sep, tail = lower.partition("'")
            return f"{head.capitalize()}{sep}{tail}"
        return lower.capitalize()

    return _WORD_RE.sub(_replace, collapsed)


def _map_atoc_code(atoc_code: str) -> tuple[str, str]:
    """Map an ATOC two-letter operator code to (line, mode).

    Args:
        atoc_code: Two-letter ATOC code from a BX record.

    Returns:
        Tuple of (line display name, mode display name).
    """
    code = atoc_code.strip().upper()
    if code == "XR":
        return ("Elizabeth", "Elizabeth")
    if code == "LO":
        return ("Overground", "Overground")
    if not code:
        return ("National Rail", "National Rail")
    return (TOC_NAMES.get(code, code), "National Rail")


def _parse_msn_grid_coord(raw: str, offset: int) -> int | None:
    """Decode a 5-character ATOC .MSN grid coordinate into OSGB36 metres.

    ATOC .MSN stores grid coordinates in 100 m units offset by 10000 for
    eastings (e.g. "15266" decodes to 526600 m) and 60000 for northings (e.g.
    "61813" decodes to 181300 m). Blank values or "00000" indicate missing
    coordinates.

    Args:
        raw: Five-character field from an .MSN 'A' record.
        offset: Coordinate offset in 100 m units (10000 for easting, 60000 for
            northing).

    Returns:
        Coordinate in OSGB36 metres, or None when missing or invalid.
    """
    text = raw.strip()
    if len(text) != 5 or not text.isdigit():
        return None
    value = int(text)
    if value < offset:
        return None
    return (value - offset) * 100


def _parse_msn_records(
    lines: Iterable[str],
) -> tuple[dict[str, StationInfo], dict[str, StationInfo]]:
    """Parse ATOC .MSN station lines into TIPLOC and CRS lookup tables.

    Multiple TIPLOCs that share the same three-letter CRS code are grouped
    under a single canonical ``crs:<CRS>`` station with averaged OSGB36
    coordinates transformed to WGS84. Records without a CRS code use
    ``tiploc:<TIPLOC>``.

    Args:
        lines: Stream of lines from an .MSN file.

    Returns:
        Tuple of (tiploc_to_station, crs_to_station) mappings containing only
        stations with valid UK WGS84 coordinates.
    """
    raw_records: list[_RawMsnRecord] = []
    for raw_line in lines:
        line = raw_line.rstrip("\r\n")
        if len(line) < 63 or not line.startswith("A"):
            continue
        # Skip the ATOC .MSN header line, which also begins with 'A'.
        if "FILE-SPEC=" in line[:45]:
            continue

        tiploc = line[36:43].strip()
        if not tiploc:
            continue

        easting_m = _parse_msn_grid_coord(line[52:57], offset=_MSN_EASTING_OFFSET)
        northing_m = _parse_msn_grid_coord(line[58:63], offset=_MSN_NORTHING_OFFSET)
        if easting_m is None or northing_m is None:
            continue
        if (
            (easting_m == 0 and northing_m == 0)
            or easting_m > _MAX_OSGB_EASTING_M
            or northing_m > _MAX_OSGB_NORTHING_M
        ):
            continue

        name = normalize_station_name(line[5:35])
        if not name:
            continue

        crs_raw = line[49:52].strip().upper()
        crs = crs_raw if len(crs_raw) == 3 and crs_raw.isalnum() else None
        sub_crs = line[43:46].strip().upper()
        cate_status = line[35:36]
        is_subsidiary = cate_status == "9" or (
            crs is not None and bool(sub_crs) and sub_crs != crs
        )
        raw_records.append(
            _RawMsnRecord(
                tiploc=tiploc,
                name=name,
                crs=crs,
                easting_m=easting_m,
                northing_m=northing_m,
                is_subsidiary=is_subsidiary,
            )
        )

    grouped: defaultdict[str, list[_RawMsnRecord]] = defaultdict(list)
    for rec in raw_records:
        station_id = f"crs:{rec.crs}" if rec.crs is not None else f"tiploc:{rec.tiploc}"
        grouped[station_id].append(rec)

    to_wgs84 = Transformer.from_crs("EPSG:27700", "EPSG:4326", always_xy=True)
    tiploc_to_station: dict[str, StationInfo] = {}
    crs_to_station: dict[str, StationInfo] = {}

    for station_id, members in grouped.items():
        # Average unique grid positions so duplicate TIPLOCs do not skew mean.
        coords = sorted({(m.easting_m, m.northing_m) for m in members})
        mean_e = sum(e for e, _ in coords) / len(coords)
        mean_n = sum(n for _, n in coords) / len(coords)
        lon, lat = to_wgs84.transform(mean_e, mean_n)
        if not (
            _UK_MIN_LAT <= lat <= _UK_MAX_LAT and _UK_MIN_LON <= lon <= _UK_MAX_LON
        ):
            continue

        # Prefer non-subsidiary records, then shortest canonical name.
        best = min(members, key=lambda m: (m.is_subsidiary, len(m.name), m.name))
        station = StationInfo(
            station_id=station_id,
            station_name=best.name,
            lat=float(lat),
            lon=float(lon),
            crs=best.crs,
        )
        for member in members:
            tiploc_to_station[member.tiploc] = station
        if best.crs is not None:
            crs_to_station[best.crs] = station

    return tiploc_to_station, crs_to_station


def _parse_cif_date(raw: str) -> date | None:
    """Parse an ATOC CIF YYMMDD date string.

    Uses a 1970 pivot century rule (years >= 70 map to 19xx, else 20xx).

    Args:
        raw: Six-character YYMMDD string.

    Returns:
        Parsed date, or None if invalid or sentinel (e.g. "999999").
    """
    if len(raw) != 6 or not raw.isdigit():
        return None
    yy = int(raw[0:2])
    mm = int(raw[2:4])
    dd = int(raw[4:6])
    year = 1900 + yy if yy >= 70 else 2000 + yy
    try:
        return date(year, mm, dd)
    except ValueError:
        return None


def _parse_hhmm(raw: str, *, allow_midnight: bool) -> int | None:
    """Parse a 4-character HHMM time into minutes since midnight.

    Args:
        raw: Four-character time field.
        allow_midnight: Whether "0000" counts as a valid time (00:00) rather
            than an absent public time marker.

    Returns:
        Minutes in [0, 1439], or None when blank, sentinel, or malformed.
    """
    if len(raw) != 4 or not raw.isdigit():
        return None
    if not allow_midnight and raw == "0000":
        return None
    hours = int(raw[0:2])
    minutes = int(raw[2:4])
    if hours > 23 or minutes > 59:
        return None
    return hours * 60 + minutes


def _parse_origin_or_term_time(line: str) -> int | None:
    """Extract the time in minutes from an LO or LT record.

    Uses the public time ([15:19]) when present and non-"0000", falling back
    to the scheduled working time ([10:14]) for unadvertised or midnight times.

    Args:
        line: Fixed-width LO or LT record line.

    Returns:
        Time in minutes [0, 1439], or None if neither field is valid.
    """
    pub = _parse_hhmm(line[15:19], allow_midnight=False)
    if pub is not None:
        return pub
    return _parse_hhmm(line[10:14], allow_midnight=True)


def _has_passenger_or_blank_activity(raw_activity: str) -> bool:
    """Return True when an LI activity field is blank or a passenger call."""
    codes = {
        raw_activity[i : i + 2].strip()
        for i in range(0, len(raw_activity), 2)
        if raw_activity[i : i + 2].strip()
    }
    return not codes or bool(codes & _PASSENGER_ACTIVITIES)


def _parse_intermediate_times(line: str) -> tuple[int, int] | None:
    """Extract public (arrival, departure) minutes from an LI record.

    Skips pass-only entries where both public arrival ([25:29]) and public
    departure ([29:33]) are "0000" or blank. Distinguishes genuine 00:00
    midnight calls from "0000" absent markers by checking that the pass field
    ([20:25]) is blank, the corresponding working time ([10:15] or [15:20]) is
    near midnight, and the activity ([42:54]) is blank or a passenger call.
    For pick-up-only or set-down-only calls where one public time is missing,
    fills it from the other.

    Args:
        line: Fixed-width LI record line.

    Returns:
        Tuple of (arrival_mins, departure_mins) in [0, 1439], or None to skip.
    """
    is_calling_midnight = not line[20:25].strip() and _has_passenger_or_blank_activity(
        line[42:54]
    )
    allow_midnight_arr = (
        is_calling_midnight and line[10:15].strip() in _MIDNIGHT_WORKING_TIMES
    )
    allow_midnight_dep = (
        is_calling_midnight and line[15:20].strip() in _MIDNIGHT_WORKING_TIMES
    )
    pub_arr = _parse_hhmm(line[25:29], allow_midnight=allow_midnight_arr)
    pub_dep = _parse_hhmm(line[29:33], allow_midnight=allow_midnight_dep)
    if pub_arr is None and pub_dep is None:
        return None
    if pub_arr is None:
        assert pub_dep is not None
        return (pub_dep, pub_dep)
    if pub_dep is None:
        return (pub_arr, pub_arr)
    return (pub_arr, pub_dep)


def _in_bbox(station: StationInfo, bbox: tuple[float, float, float, float]) -> bool:
    """Check whether a station falls inside a WGS84 bounding box."""
    min_lat, max_lat, min_lon, max_lon = bbox
    return min_lat <= station.lat <= max_lat and min_lon <= station.lon <= max_lon


def _validate_bbox(bbox: tuple[float, float, float, float] | None) -> None:
    """Validate optional (min_lat, max_lat, min_lon, max_lon) bounds.

    Args:
        bbox: Bounding box tuple or None.

    Raises:
        ValueError: If min_lat > max_lat or min_lon > max_lon.
    """
    if bbox is None:
        return
    min_lat, max_lat, min_lon, max_lon = bbox
    if min_lat > max_lat or min_lon > max_lon:
        raise ValueError(f"Invalid bounding box {bbox!r}")


def _finalize_schedule(
    pending: _PendingSchedule,
    *,
    tiploc_to_station: Mapping[str, StationInfo],
    tiploc_crs: Mapping[str, str],
    crs_to_station: Mapping[str, StationInfo],
    in_bbox_ids: frozenset[str] | None,
    time_offset: int = 0,
) -> _ResolvedTrip | None:
    """Resolve midnight rollover, map stations, and apply bbox filtering.

    Tracks midnight rollover across all calling stops before dropping out-of-
    box stops so late services entering the bounding box after midnight keep
    their post-midnight minute offsets.

    Args:
        pending: Accumulated raw schedule stops.
        tiploc_to_station: Direct TIPLOC to StationInfo map from .MSN.
        tiploc_crs: Fallback TIPLOC to CRS map from .MCA TI/TA records.
        crs_to_station: CRS to StationInfo map from .MSN.
        in_bbox_ids: Precomputed set of allowed station_ids, or None when bbox
            filtering is disabled.
        time_offset: Initial minute offset added to all stops (e.g. 1440 for
            early-Sunday departures emitted onto Saturday late night).

    Returns:
        Resolved trip with >= 2 in-box stops within MAX_STOP_TIME_MINS, or
        None.
    """
    if len(pending.raw_stops) < 2:
        return None

    first_arr, first_dep = pending.raw_stops[0][1], pending.raw_stops[0][2]
    if (
        first_arr + time_offset > MAX_STOP_TIME_MINS
        or first_dep + time_offset > MAX_STOP_TIME_MINS
    ):
        return None

    day_offset = time_offset
    prev_mins: int | None = None
    resolved_stops: list[tuple[StationInfo, int, int]] = []

    for tiploc, raw_arr, raw_dep in pending.raw_stops:
        arr = raw_arr + day_offset
        if prev_mins is not None and arr < prev_mins:
            if prev_mins - arr > 60:
                day_offset += 1440
                arr += 1440
            else:
                arr = prev_mins
        prev_mins = arr

        dep = raw_dep + day_offset
        if dep < prev_mins:
            if prev_mins - dep > 60:
                day_offset += 1440
                dep += 1440
            else:
                dep = prev_mins
        prev_mins = dep

        if arr > MAX_STOP_TIME_MINS or dep > MAX_STOP_TIME_MINS:
            continue

        station = tiploc_to_station.get(tiploc)
        if station is None:
            fallback_crs = tiploc_crs.get(tiploc)
            if fallback_crs is not None:
                station = crs_to_station.get(fallback_crs)
        if station is None:
            continue
        if in_bbox_ids is not None and station.station_id not in in_bbox_ids:
            continue

        # Merge consecutive calls that collapse to the same canonical CRS.
        if resolved_stops and resolved_stops[-1][0].station_id == station.station_id:
            prev_station, prev_arr, _ = resolved_stops[-1]
            resolved_stops[-1] = (prev_station, prev_arr, dep)
        else:
            resolved_stops.append((station, arr, dep))

    if len(resolved_stops) < 2:
        return None

    line, mode = _map_atoc_code(pending.atoc_code)
    return _ResolvedTrip(
        train_uid=pending.train_uid,
        line=line,
        mode=mode,
        stops=tuple(resolved_stops),
    )


def _prefer_candidate(
    existing: tuple[int, int, _ResolvedTrip | None] | None,
    candidate: tuple[int, int, _ResolvedTrip | None],
) -> tuple[int, int, _ResolvedTrip | None]:
    """Return the tighter-span, or later-appearing, STP schedule candidate."""
    if existing is None or (candidate[0], candidate[1]) < (existing[0], existing[1]):
        return candidate
    return existing


def _record_candidate(
    slots: defaultdict[tuple[str, str], _StpSlot],
    pending: _PendingSchedule,
    service_days: Iterable[str],
    resolved: _ResolvedTrip | None,
) -> None:
    """Insert a resolved trip (or suppressing None overlay) into STP slots."""
    candidate = (pending.span_days, -pending.order, resolved)
    for service_day in service_days:
        slot = slots[service_day, pending.train_uid]
        if pending.stp_indicator == "N" and resolved is not None:
            slot.new_trips.append(resolved)
        elif pending.stp_indicator == "O":
            slot.overlay = _prefer_candidate(slot.overlay, candidate)
        elif pending.stp_indicator == "P" and resolved is not None:
            slot.permanent = _prefer_candidate(slot.permanent, candidate)


def _find_zip_member(zf: zipfile.ZipFile, suffix: str, archive: Path) -> str:
    """Locate a single case-insensitive member by suffix in a zip archive.

    Args:
        zf: Open ZipFile handle.
        suffix: Lowercase file suffix including leading dot (e.g. ".mca").
        archive: Archive path for error reporting.

    Returns:
        Matching member name inside the zip.

    Raises:
        ValueError: If no matching member or multiple ambiguous members exist.
    """
    matches = sorted(
        info.filename
        for info in zf.infolist()
        if not info.is_dir()
        and not info.filename.startswith("__MACOSX/")
        and Path(info.filename).suffix.lower() == suffix
    )
    if not matches:
        raise ValueError(f"No {suffix.upper()} file found in {archive}")
    if len(matches) > 1:
        raise ValueError(
            f"Multiple {suffix.upper()} files found in {archive}: {', '.join(matches)}"
        )
    return matches[0]


def _discover_sibling_msn(mca_path: Path) -> Path:
    """Auto-discover a sibling .MSN file next to a loose .MCA file.

    Checks for a same-stem .MSN/.msn match first, then falls back to a unique
    .MSN file in the same directory.

    Args:
        mca_path: Path to a loose .MCA file.

    Returns:
        Discovered .MSN file path.

    Raises:
        ValueError: If no sibling .MSN exists or multiple files match.
    """
    parent = mca_path.parent
    stem_lower = mca_path.stem.lower()
    siblings = sorted(
        p for p in parent.iterdir() if p.is_file() and p.suffix.lower() == ".msn"
    )
    exact = [p for p in siblings if p.stem.lower() == stem_lower]
    if len(exact) == 1:
        return exact[0]
    if len(siblings) == 1:
        return siblings[0]
    if not siblings:
        raise ValueError(
            f"No .MSN station file found next to {mca_path}; pass an explicit .MSN file"
        )
    names = ", ".join(p.name for p in siblings)
    raise ValueError(
        f"Multiple .MSN files found next to {mca_path} ({names}); "
        "pass an explicit .MSN file"
    )


@contextlib.contextmanager
def _open_cif_streams(
    archive: Path, msn: Path | None
) -> Generator[tuple[Iterable[str], Iterable[str]]]:
    """Open streaming text iterators for (.MSN lines, .MCA lines).

    Accepts either an ATOC CIF .zip archive (containing .MCA and .MSN) or a
    loose .MCA file paired with an explicit or auto-discovered sibling .MSN.

    Args:
        archive: Path to a .zip archive or loose .MCA schedule file.
        msn: Optional explicit path to an .MSN station names file.

    Yields:
        Tuple of (msn_lines, mca_lines) streaming text iterators.

    Raises:
        ValueError: If paths are missing, directories, or lack .MCA/.MSN files.
        zipfile.BadZipFile: If a .zip archive is corrupt.
    """
    if not archive.exists():
        raise ValueError(f"CIF archive does not exist: {archive}")
    if archive.is_dir():
        raise ValueError(f"Expected a CIF file, got a directory: {archive}")

    if msn is not None:
        if not msn.exists():
            raise ValueError(f"MSN file does not exist: {msn}")
        if msn.is_dir():
            raise ValueError(f"Expected an MSN file, got a directory: {msn}")

    is_zip = archive.suffix.lower() == ".zip" or zipfile.is_zipfile(archive)
    if is_zip:
        with zipfile.ZipFile(archive) as zf:
            mca_member = _find_zip_member(zf, ".mca", archive)
            with contextlib.ExitStack() as stack:
                if msn is not None:
                    msn_stream = stack.enter_context(
                        msn.open("r", encoding="latin-1", errors="replace")
                    )
                else:
                    msn_member = _find_zip_member(zf, ".msn", archive)
                    msn_stream = stack.enter_context(
                        io.TextIOWrapper(
                            zf.open(msn_member), encoding="latin-1", errors="replace"
                        )
                    )
                mca_stream = stack.enter_context(
                    io.TextIOWrapper(
                        zf.open(mca_member), encoding="latin-1", errors="replace"
                    )
                )
                yield msn_stream, mca_stream
        return

    resolved_msn = msn if msn is not None else _discover_sibling_msn(archive)
    with (
        resolved_msn.open("r", encoding="latin-1", errors="replace") as msn_stream,
        archive.open("r", encoding="latin-1", errors="replace") as mca_stream,
    ):
        yield msn_stream, mca_stream


def build_rail_stop_times(
    archive: Path,
    *,
    weekday: date,
    saturday: date,
    msn: Path | None = None,
    bbox: tuple[float, float, float, float] | None = DEFAULT_BBOX,
) -> pl.DataFrame:
    """Parse National Rail ATOC CIF stop times for one weekday and Saturday.

    Streams the .MCA schedule file line-by-line so full UK timetables stay
    low-memory. Applies ATOC STP precedence per (service_day, train_uid):
    C (Cancellation) cancels P/O for that UID on that date, O (Overlay)
    overrides P (Permanent), and N (New) runs independently. Early-Sunday
    departures (00:00-04:00 on ``saturday + timedelta(days=1)``) are resolved
    in separate Sunday STP slots and emitted under ``service_day == "saturday"``
    with a ``+1440`` minute offset and a ``:next`` trip ID suffix.

    Callers must pass ordinary (non-bank-holiday) dates: BS bank holiday
    flags 'X' and 'G' indicate trains that do not run on bank holidays, so
    they run normally on ordinary dates.

    Args:
        archive: Path to an ATOC CIF .zip archive or a loose .MCA file.
        weekday: Ordinary Monday to Friday date, not a bank holiday.
        saturday: Ordinary Saturday date.
        msn: Optional explicit .MSN file path (overrides zip/sibling lookup).
        bbox: Optional (min_lat, max_lat, min_lon, max_lon) filter; pass None
            to include all Great Britain stations.

    Returns:
        DataFrame conforming to STOP_TIMES_SCHEMA, sorted by service_day,
        line, trip_id, and stop_sequence.

    Raises:
        ValueError: If dates are invalid, no stations or services are found,
            or the input archive is missing required .MCA/.MSN files.
        zipfile.BadZipFile: If a .zip archive is corrupt.
    """
    if weekday.weekday() >= 5:
        raise ValueError(f"{weekday} is not a Monday to Friday")
    if saturday.weekday() != 5:
        raise ValueError(f"{saturday} is not a Saturday")
    _validate_bbox(bbox)

    required_days: tuple[tuple[str, date], ...] = (
        ("weekday", weekday),
        ("saturday", saturday),
    )
    target_days: tuple[tuple[str, date], ...] = (
        *required_days,
        (_SATURDAY_NEXT_DAY, saturday + timedelta(days=1)),
    )

    slots: defaultdict[tuple[str, str], _StpSlot] = defaultdict(_StpSlot)

    with _open_cif_streams(archive, msn) as (msn_lines, mca_lines):
        tiploc_to_station, crs_to_station = _parse_msn_records(msn_lines)
        if not tiploc_to_station:
            raise ValueError(f"No valid stations found in MSN data for {archive}")

        in_bbox_ids: frozenset[str] | None = (
            frozenset(
                station.station_id
                for station in tiploc_to_station.values()
                if _in_bbox(station, bbox)
            )
            if bbox is not None
            else None
        )

        tiploc_crs: dict[str, str] = {}
        current: _PendingSchedule | None = None
        schedule_order = 0

        def _flush_current() -> None:
            nonlocal current
            if current is None:
                return
            base_days = tuple(
                day for day in current.matched_days if day != _SATURDAY_NEXT_DAY
            )
            if base_days:
                resolved = _finalize_schedule(
                    current,
                    tiploc_to_station=tiploc_to_station,
                    tiploc_crs=tiploc_crs,
                    crs_to_station=crs_to_station,
                    in_bbox_ids=in_bbox_ids,
                )
                if resolved is not None or current.stp_indicator == "O":
                    _record_candidate(slots, current, base_days, resolved)
            if _SATURDAY_NEXT_DAY in current.matched_days:
                resolved_next = _finalize_schedule(
                    current,
                    tiploc_to_station=tiploc_to_station,
                    tiploc_crs=tiploc_crs,
                    crs_to_station=crs_to_station,
                    in_bbox_ids=in_bbox_ids,
                    time_offset=1440,
                )
                if resolved_next is not None or current.stp_indicator == "O":
                    _record_candidate(
                        slots, current, (_SATURDAY_NEXT_DAY,), resolved_next
                    )
            current = None

        for raw_line in mca_lines:
            line = raw_line.rstrip("\r\n")
            if len(line) < 2:
                continue
            rec_type = line[0:2]

            if rec_type == "BS":
                _flush_current()
                if len(line) < 80:
                    continue
                tx_type = line[2:3]
                if tx_type == "D":
                    continue
                train_uid = line[3:9].strip()
                if not train_uid:
                    continue
                runs_from = _parse_cif_date(line[9:15])
                runs_to = _parse_cif_date(line[15:21])
                days_run = line[21:28]
                if runs_from is None or runs_to is None or len(days_run) != 7:
                    continue

                matched = tuple(
                    name
                    for name, day in target_days
                    if runs_from <= day <= runs_to and days_run[day.weekday()] == "1"
                )
                if not matched:
                    continue

                stp = line[79:80]
                if stp == "C":
                    # Record cancellations before status/category filters, as
                    # CIF 'C' records frequently omit status and category.
                    for service_day in matched:
                        slots[service_day, train_uid].cancelled = True
                    continue

                if stp not in {"P", "O", "N"}:
                    continue
                if (
                    line[29:30] not in _PASSENGER_STATUSES
                    or line[30:32] not in _PASSENGER_CATEGORIES
                ):
                    # A non-passenger STP overlay (e.g. rail replacement bus or
                    # ECS) still overrides and suppresses the permanent train.
                    if stp == "O":
                        schedule_order += 1
                        candidate = (
                            (runs_to - runs_from).days,
                            -schedule_order,
                            None,
                        )
                        for service_day in matched:
                            slot = slots[service_day, train_uid]
                            slot.overlay = _prefer_candidate(slot.overlay, candidate)
                    continue

                schedule_order += 1
                current = _PendingSchedule(
                    train_uid=train_uid,
                    stp_indicator=stp,
                    span_days=(runs_to - runs_from).days,
                    order=schedule_order,
                    matched_days=matched,
                )
                continue

            if rec_type == "BX":
                if current is not None and len(line) >= 13:
                    current.atoc_code = line[11:13].strip()
                continue

            if rec_type == "LO":
                if current is not None and len(line) >= 19:
                    tiploc = line[2:9].strip()
                    dep_mins = _parse_origin_or_term_time(line)
                    if tiploc and dep_mins is not None:
                        current.raw_stops.append((tiploc, dep_mins, dep_mins))
                continue

            if rec_type == "LI":
                if current is not None and len(line) >= 33:
                    tiploc = line[2:9].strip()
                    times = _parse_intermediate_times(line)
                    if tiploc and times is not None:
                        current.raw_stops.append((tiploc, times[0], times[1]))
                continue

            if rec_type == "LT":
                if current is not None and len(line) >= 19:
                    tiploc = line[2:9].strip()
                    arr_mins = _parse_origin_or_term_time(line)
                    if tiploc and arr_mins is not None:
                        current.raw_stops.append((tiploc, arr_mins, arr_mins))
                _flush_current()
                continue

            if rec_type in {"TI", "TA"}:
                if len(line) >= 56:
                    tiploc = line[2:9].strip()
                    crs = line[53:56].strip().upper()
                    if tiploc and len(crs) == 3 and crs.isalnum():
                        tiploc_crs[tiploc] = crs
                continue

            if rec_type == "TD":
                if len(line) >= 9:
                    tiploc_crs.pop(line[2:9].strip(), None)
                continue

            if rec_type == "ZZ":
                _flush_current()
                break

        _flush_current()

    rows: list[tuple[Any, ...]] = []
    days_seen: set[str] = set()

    for (slot_day, train_uid), slot in sorted(slots.items()):
        is_sat_next = slot_day == _SATURDAY_NEXT_DAY
        emitted_day = "saturday" if is_sat_next else slot_day
        trip_prefix = f"cif:{train_uid}:next" if is_sat_next else f"cif:{train_uid}"

        active_trips: list[tuple[str, _ResolvedTrip]] = []
        base_trip: _ResolvedTrip | None = None
        if not slot.cancelled:
            if slot.overlay is not None:
                base_trip = slot.overlay[2]
            elif slot.permanent is not None:
                base_trip = slot.permanent[2]
        if base_trip is not None:
            active_trips.append((trip_prefix, base_trip))

        for idx, new_trip in enumerate(slot.new_trips):
            if base_trip is None and len(slot.new_trips) == 1:
                trip_id = trip_prefix
            elif base_trip is not None and len(slot.new_trips) == 1:
                trip_id = f"{trip_prefix}:N"
            else:
                trip_id = f"{trip_prefix}:N{idx + 1}"
            active_trips.append((trip_id, new_trip))

        for trip_id, trip in active_trips:
            days_seen.add(emitted_day)
            for seq, (station, arr_mins, dep_mins) in enumerate(trip.stops):
                rows.append(
                    (
                        emitted_day,
                        trip_id,
                        trip.line,
                        trip.mode,
                        seq,
                        station.station_id,
                        station.station_name,
                        station.lat,
                        station.lon,
                        arr_mins,
                        dep_mins,
                    )
                )

    for service_day, day in required_days:
        if service_day not in days_seen:
            raise ValueError(f"No National Rail services run on {day}")

    return pl.DataFrame(rows, schema=STOP_TIMES_SCHEMA, orient="row").sort(
        "service_day", "line", "trip_id", "stop_sequence"
    )


def _validate_stop_times_schema(df: pl.DataFrame, *, label: str) -> None:
    """Verify that a DataFrame matches STOP_TIMES_SCHEMA exactly.

    Args:
        df: Candidate stop_times DataFrame.
        label: Source label for error reporting.

    Raises:
        ValueError: If columns or dtypes do not match STOP_TIMES_SCHEMA.
    """
    expected = dict(STOP_TIMES_SCHEMA)
    actual = dict(df.schema)
    if actual != expected:
        raise ValueError(
            f"{label} does not match STOP_TIMES_SCHEMA: "
            f"expected {expected}, got {actual}"
        )


def merge_stop_times(base: pl.DataFrame, extra: pl.DataFrame) -> pl.DataFrame:
    """Concatenate two STOP_TIMES_SCHEMA DataFrames cleanly.

    Validates exact schema compatibility and ensures no (service_day, trip_id)
    pairs collide between the two inputs.

    Args:
        base: Existing stop_times DataFrame (e.g. TfL Tube and DLR).
        extra: Additional stop_times DataFrame (e.g. National Rail CIF).

    Returns:
        Combined DataFrame conforming to STOP_TIMES_SCHEMA, sorted by
        service_day, line, trip_id, and stop_sequence.

    Raises:
        ValueError: If either DataFrame has an incompatible schema or if
            (service_day, trip_id) values collide between inputs.
    """
    _validate_stop_times_schema(base, label="Base stop times")
    _validate_stop_times_schema(extra, label="Additional stop times")

    base_trips = set(base.select("service_day", "trip_id").unique().rows())
    extra_trips = set(extra.select("service_day", "trip_id").unique().rows())
    overlap = base_trips & extra_trips
    if overlap:
        sample = sorted(overlap)[0]
        raise ValueError(
            f"Duplicate (service_day, trip_id) found when merging stop times: "
            f"{sample!r}"
        )

    cols = list(STOP_TIMES_SCHEMA)
    return pl.concat([base.select(cols), extra.select(cols)], how="vertical").sort(
        "service_day", "line", "trip_id", "stop_sequence"
    )


def _handle_rail_timetable(args: argparse.Namespace) -> int:
    """Execute the `rail timetable` CLI subcommand.

    Args:
        args: Parsed argparse namespace for `rail timetable`.

    Returns:
        Exit status code (0 on success, 2 on invalid inputs).
    """
    try:
        if args.out.is_dir():
            raise ValueError(f"Output path is a directory: {args.out}")
        if _is_same_file(args.out, args.archive):
            raise ValueError(f"Output path would overwrite the archive: {args.out}")
        if args.msn is not None and _is_same_file(args.out, args.msn):
            raise ValueError(f"Output path would overwrite the MSN file: {args.out}")
        if args.merge_with is not None:
            if not args.merge_with.exists():
                raise ValueError(f"Merge file does not exist: {args.merge_with}")
            if args.merge_with.is_dir():
                raise ValueError(
                    f"Expected a Parquet file for --merge-with, got a directory: "
                    f"{args.merge_with}"
                )

        if args.gtfs and (args.msn is not None or args.no_bbox):
            raise ValueError("--msn and --no-bbox cannot be used with --gtfs")
        existing = (
            pl.read_parquet(args.merge_with) if args.merge_with is not None else None
        )
        if args.gtfs:
            # Import here, because gtfs_rail needs this module's names.
            from commute_etl.gtfs_rail import build_gtfs_stop_times

            stop_times = build_gtfs_stop_times(
                args.archive,
                weekday=args.weekday,
                saturday=args.saturday,
                tfl_stop_times=existing,
            )
        else:
            stop_times = build_rail_stop_times(
                args.archive,
                weekday=args.weekday,
                saturday=args.saturday,
                msn=args.msn,
                bbox=None if args.no_bbox else DEFAULT_BBOX,
            )
        if existing is not None:
            stop_times = merge_stop_times(existing, stop_times)

        _write_parquet_atomic(stop_times, args.out)
    except (ValueError, OSError, zipfile.BadZipFile, pl.exceptions.PolarsError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    trips = stop_times.group_by("service_day", "mode").agg(pl.col("trip_id").n_unique())
    for (day,), modes in trips.sort("service_day", "mode").group_by(
        "service_day", maintain_order=True
    ):
        counts = ", ".join(f"{mode} {count}" for _, mode, count in modes.rows())
        print(f"Rail {day} trips: {counts}")
    print(f"Wrote {stop_times.height} stop times -> {args.out}")
    return 0


def register_rail_commands(subparsers: Any) -> None:
    """Register the `rail` subcommand group on the root CLI parser.

    Args:
        subparsers: Subparsers action from ArgumentParser.add_subparsers.
    """
    rail_parser = subparsers.add_parser(
        "rail",
        help="Convert National Rail ATOC CIF timetables to stop times.",
        description="Convert National Rail ATOC CIF timetables to stop times.",
    )
    rail_parser.set_defaults(handler=lambda _args: (rail_parser.print_help(), 0)[1])
    rail_subparsers = rail_parser.add_subparsers(dest="rail_command")

    timetable_parser = rail_subparsers.add_parser(
        "timetable",
        help="Convert an ATOC CIF archive or .MCA file to stop times.",
    )
    timetable_parser.add_argument(
        "--archive",
        type=Path,
        required=True,
        help="Path to an ATOC CIF .zip archive or loose .MCA schedule file.",
    )
    timetable_parser.add_argument(
        "--gtfs",
        action="store_true",
        help=(
            "Read --archive as gb-transit's gtfs-national-rail-only.zip, and "
            "share stations with --merge-with."
        ),
    )
    timetable_parser.add_argument(
        "--msn",
        type=Path,
        default=None,
        help=(
            "Optional path to a Master Station Names (.MSN) file. "
            "Auto-discovered from the archive or sibling directory if omitted."
        ),
    )
    timetable_parser.add_argument(
        "--weekday",
        type=_parse_iso_date,
        required=True,
        help="Ordinary Monday to Friday date to read (YYYY-MM-DD).",
    )
    timetable_parser.add_argument(
        "--saturday",
        type=_parse_iso_date,
        required=True,
        help="Ordinary Saturday date to read (YYYY-MM-DD).",
    )
    timetable_parser.add_argument(
        "--out",
        type=Path,
        required=True,
        help="Output Parquet file of stop times.",
    )
    timetable_parser.add_argument(
        "--merge-with",
        type=Path,
        default=None,
        help=(
            "Optional existing stop_times.parquet (e.g. TfL Tube+DLR) to "
            "concatenate with the parsed National Rail stop times."
        ),
    )
    timetable_parser.add_argument(
        "--no-bbox",
        action="store_true",
        help="Disable the default London commuter-belt geographic bounding box.",
    )
    timetable_parser.set_defaults(handler=_handle_rail_timetable)
