#!/usr/bin/env python3
"""Automate building and publishing a routing snapshot bundle to R2.

Gathers the TfL TransXChange timetable archive, recent compacted live TfL
Parquet files from R2, OSM data for London and the counties around it (or a
pre-built walks binary), and optionally builds rents or reuses the published ones.
Builds, validates, and publishes the resulting v1 snapshot via
`commute_etl.snapshot`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import logging
import os
import re
import sys
import tempfile
import time
import zipfile
import zlib
from collections import defaultdict
from collections.abc import Callable, Collection, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from functools import partial
from itertools import product
from pathlib import Path
from typing import Any
from urllib.parse import urlparse
from xml.etree import ElementTree as ET

import httpx
import polars as pl
from boto3.exceptions import RetriesExceededError, S3UploadFailedError
from botocore.exceptions import BotoCoreError, ClientError
from compare_builds import check

from commute_etl.cli import _parse_iso_date
from commute_etl.crime import (
    DEFAULT_CRIME_MONTHS,
    DEFAULT_POLICE_URL,
    DEFAULT_POPULATION_URL,
    CrimeSourceData,
    CrimeSourceError,
    format_year_month,
    load_crime_inputs,
)
from commute_etl.delays import (
    _TABULAR_SUFFIXES,
    WINDOW_SATURDAY_AFTERNOON,
    WINDOW_SATURDAY_LATE,
    _resolve_tabular_files,
)
from commute_etl.env import load_dotenv
from commute_etl.gtfs_rail import count_trains
from commute_etl.housing_prep import (
    DEFAULT_DOWNLOAD_TIMEOUT_S,
    DEFAULT_USER_AGENT,
)
from commute_etl.housing_prep import (
    download_file as _housing_download_file,
)
from commute_etl.http import _default_jitter
from commute_etl.map_area import merge_osm_extracts
from commute_etl.neighbourhood import (
    DEFAULT_BROADBAND_COVERAGE_URL,
    DEFAULT_BROADBAND_PERFORMANCE_URL,
    DEFAULT_COUNCIL_TAX_URL,
    DEFAULT_NO2_URL,
    DEFAULT_PM25_URL,
    NeighbourhoodSourceError,
    load_council_tax,
    load_defra_pcm_grid,
    load_nhs_lists,
    load_ofcom_broadband_coverage,
    load_ofcom_broadband_performance,
    load_ofsted_schools,
    load_onspd_postcodes,
)
from commute_etl.newest import DataFile, published_files, resolve_newest
from commute_etl.newest_rents import build_newest_rents
from commute_etl.r2 import R2Store
from commute_etl.rent_trends import (
    RentTrendsSourceError,
    fetch_rent_trends,
    parse_rent_trends,
)
from commute_etl.snapshot import (
    DEFAULT_SNAPSHOT_PREFIX,
    SNAPSHOT_CRIME_FILE,
    SNAPSHOT_MANIFEST_FILE,
    SNAPSHOT_NEIGHBOURHOOD_FILE,
    SNAPSHOT_PLACES_FILE,
    SnapshotPublishResult,
    ValidatedSnapshot,
    _normalize_prefix,
    _ordered_snapshot_files,
    build_snapshot,
    publish_snapshot,
    validate_snapshot_id,
)
from commute_etl.tfl import _write_parquet_atomic
from commute_etl.transxchange import (
    _NS as _TXC_NS,
)
from commute_etl.transxchange import (
    _iter_mode_documents as _iter_tfl_mode_documents,
)
from commute_etl.transxchange import (
    _runs_on as _profile_runs_on,
)
from commute_etl.transxchange import (
    _text as _txc_text,
)

logger = logging.getLogger(__name__)

DEFAULT_TFL_ARCHIVE_URL = (
    "https://tfl.gov.uk/tfl/syndication/feeds/journey-planner-timetables.zip"
)
DEFAULT_TFL_R2_FALLBACK_KEY = "inputs/tfl/journey-planner-timetables.zip"
# Every county within reach of the map's furthest stations.
DEFAULT_OSM_URLS = tuple(
    "https://download.geofabrik.de/europe/united-kingdom/england/"
    f"{county}-latest.osm.pbf"
    for county in (
        *("greater-london", "bedfordshire", "berkshire", "buckinghamshire"),
        *("cambridgeshire", "east-sussex", "essex", "hampshire", "hertfordshire"),
        *("kent", "oxfordshire", "surrey", "west-sussex"),
    )
)
RAIL_FEED_RELEASES_URL = (
    "https://api.github.com/repos/planarnetwork/gb-transit/releases?per_page=10"
)
RAIL_FEED_NAME = "gtfs-national-rail-only.zip"
# Some nights have no usable feed, so try a few before giving up.
_MAX_RAIL_FEEDS_TO_TRY = 3
# Allow about four times the size of the real feed, which is 26 MB.
_MAX_RAIL_DOWNLOAD_BYTES = 100_000_000
_RAIL_DOWNLOAD_DEADLINE_S = 300.0
# About 10,900 trains call in the map's area on an ordinary weekday, and at
# least 1,200 of them belong to each of the four busiest operators.
_MIN_TRAINS = 9700
# Holidays and engineering work cut more trains than this on most dates.
_ORDINARY_RAIL_SHARE = 0.95
DEFAULT_LOOKBACK_DAYS = 28
DEFAULT_OUT_DIR = Path("build/snapshot")
_DOWNLOAD_CHUNK_BYTES = 256 * 1024

_DAILY_KEY_RE = re.compile(
    r"^tfl/daily/(statuses|arrivals)/dt=(\d{4}-\d{2}-\d{2})/[^/]+\.parquet$"
)

_OPTIONAL_MODE_LABELS = {"tram": "Trams", "river_bus": "River Bus"}
# Prefer Tuesday, then mid-week days, when a narrow archive lacks a Tuesday.
_WEEKDAY_FALLBACK_ORDER: tuple[int, ...] = (1, 2, 3, 0, 4)
# Cap far-future EndDates so date selection stays bounded on open-ended feeds.
_MAX_DATE_SEARCH_HORIZON_DAYS = 365
# Generous Greater London bounds for remote Police UK coordinate sanity checks.
_LONDON_CRIME_MIN_LAT = 51.20
_LONDON_CRIME_MAX_LAT = 51.75
_LONDON_CRIME_MIN_LON = -0.60
_LONDON_CRIME_MAX_LON = 0.40
# Find the newest file instead of using a fixed address.
_LATEST = "latest"
# The November 2026 file has 406,000 postcodes. Far fewer means the layout
# changed.
_MIN_NEWEST_POSTCODES = 330_000
_MIN_NEWEST_BOROUGHS = 33
_KEPT = "kept from the last published map"

__all__ = [
    "DEFAULT_DOWNLOAD_TIMEOUT_S",
    "DEFAULT_LOOKBACK_DAYS",
    "DEFAULT_OSM_URLS",
    "DEFAULT_OUT_DIR",
    "DEFAULT_TFL_ARCHIVE_URL",
    "DEFAULT_TFL_R2_FALLBACK_KEY",
    "DEFAULT_USER_AGENT",
    "ArchiveService",
    "LiveDelayInputs",
    "RefreshResult",
    "build_parser",
    "download_file",
    "format_markdown_summary",
    "inspect_tfl_archive_services",
    "main",
    "pull_tfl_daily_parquets",
    "refresh_snapshot",
    "resolve_crime_input",
    "resolve_delay_source",
    "resolve_neighbourhood_input",
    "resolve_rail_feed",
    "resolve_rents_input",
    "resolve_tfl_archive",
    "resolve_walks_input",
    "select_target_dates",
]


@dataclass(frozen=True, slots=True)
class ArchiveService:
    """Validity metadata for one TransXChange service document."""

    service_code: str
    line: str
    start_date: date
    end_date: date
    profiles: tuple[ET.Element, ...]
    mode: str = "tube"


@dataclass(frozen=True, slots=True)
class LiveDelayInputs:
    """Staged live TfL daily Parquet files pulled from Cloudflare R2."""

    statuses_path: Path | None
    arrivals_path: Path | None
    status_files: int
    arrival_files: int
    status_rows: int
    arrival_rows: int
    dates: tuple[date, ...]


@dataclass(frozen=True, slots=True)
class RefreshResult:
    """Full result returned by `refresh_snapshot`."""

    publish_result: SnapshotPublishResult
    weekday: date
    saturday: date
    live_delays: LiveDelayInputs
    tfl_archive_source: str
    walks_source: str
    rents_source: str | None
    tfl_service_status_source: str | None = None
    tfl_operated_source: str | None = None
    crime_source: str | None = None
    neighbourhood_source: str = "omitted"
    tfl_archive_r2_uploaded_key: str | None = None
    tfl_archive_r2_upload_error: str | None = None
    changes: str = ""


class MapChangedError(RuntimeError):
    """Say why a build was not published, in Markdown."""


def _parse_non_negative_int(value: str) -> int:
    """Parse a non-negative integer CLI argument.

    Args:
        value: Raw CLI integer string.

    Returns:
        Parsed non-negative integer.

    Raises:
        argparse.ArgumentTypeError: If value is not a non-negative integer.
    """
    try:
        parsed = int(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(
            f"Invalid integer {value!r}: expected non-negative integer"
        ) from exc
    if parsed < 0:
        raise argparse.ArgumentTypeError(f"Value must be non-negative, got {parsed}")
    return parsed


def _r2_key_exists(store: R2Store, key: str) -> bool:
    """Check whether an exact object key exists in R2.

    Uses `list_keys` rather than `head_object` so missing keys return False
    cleanly without relying on provider-specific 404 exception types.

    Args:
        store: Configured R2Store instance.
        key: Exact R2 object key to test.

    Returns:
        True if key is present in the bucket, False otherwise.
    """
    return key in store.list_keys(key)


def _parse_r2_spec(spec: str, *, default_key: str) -> str | None:
    """Parse a local-or-R2 artefact specifier.

    Accepts `"r2"` (resolving to `default_key`) or `"r2://<key>"`. Any other
    value is treated as a local filesystem path and returns None.

    Args:
        spec: Raw CLI argument value.
        default_key: Default R2 key used when spec is `"r2"`.

    Returns:
        Target R2 object key, or None if spec refers to a local path.

    Raises:
        ValueError: If an `r2://` specifier omits the object key.
    """
    if spec == "r2":
        return default_key
    if spec.startswith("r2://"):
        key = spec[len("r2://") :].strip("/")
        if not key:
            raise ValueError(f"Invalid R2 specifier {spec!r}: missing key")
        return key
    return None


def download_file(
    url: str,
    dest_path: Path,
    *,
    client: httpx.Client | None = None,
    max_retries: int = 3,
    base_backoff_s: float = 1.0,
    max_backoff_s: float = 30.0,
    timeout_s: float = DEFAULT_DOWNLOAD_TIMEOUT_S,
    sleep: Callable[[float], None] = time.sleep,
    jitter: Callable[[float], float] = _default_jitter,
    now: Callable[[], datetime] | None = None,
    max_bytes: int | None = None,
    deadline_s: float | None = None,
    headers: Mapping[str, str] | None = None,
) -> Path:
    """Download a URL with streaming I/O, retries, and atomic replacement.

    Delegates HTTP streaming, Retry-After handling, exponential backoff, and
    atomic temp-file replacement to `commute_etl.housing_prep.download_file`
    with `force=True`, while rejecting 0-byte responses so empty feeds never
    populate local caches.

    Args:
        url: Remote HTTP(S) URL to download.
        dest_path: Destination local file path.
        client: Optional pre-built httpx.Client for dependency injection.
        max_retries: Maximum retry attempts after the initial try.
        base_backoff_s: Initial exponential backoff delay in seconds.
        max_backoff_s: Upper bound on retry sleep delay in seconds.
        timeout_s: HTTP timeout used when creating a default httpx.Client.
        sleep: Sleep callable between retry attempts.
        jitter: Callable applying jitter to exponential backoff delays.
        now: Optional UTC clock callable used when parsing HTTP-date headers.
        max_bytes: Optional largest response body to accept.
        deadline_s: Optional limit on the whole download, including retries.
        headers: Optional extra request headers.

    Returns:
        Destination path after atomic replacement.

    Raises:
        ValueError: If URL, destination, or retry parameters are invalid.
        RuntimeError: If the downloaded response body is empty, too large, or
            too slow to arrive.
        httpx.HTTPStatusError: On non-retryable HTTP errors or after
            exhausting retries.
        httpx.TransportError: After exhausting retries on transport errors.
    """
    result = _housing_download_file(
        url,
        dest_path,
        force=True,
        timeout_s=timeout_s,
        max_retries=max_retries,
        base_backoff_s=base_backoff_s,
        max_backoff_s=max_backoff_s,
        chunk_size=_DOWNLOAD_CHUNK_BYTES,
        client=client,
        sleep=sleep,
        jitter=jitter,
        now=now,
        max_bytes=max_bytes,
        deadline_s=deadline_s,
        headers=headers,
    )
    if result.bytes_written == 0:
        dest_path.unlink(missing_ok=True)
        raise RuntimeError(f"Downloaded empty response from {url}")
    return result.path


def inspect_tfl_archive_services(archive_path: Path) -> list[ArchiveService]:
    """Extract operating period and profile metadata from a TfL timetable zip.

    Args:
        archive_path: Path to TfL's journey-planner-timetables.zip or rail zip.

    Returns:
        List of ArchiveService records describing every supported TfL rail,
        tram, and river bus service in the archive.

    Raises:
        ValueError: If no matching services are found or required XML fields
            are missing.
    """
    services: list[ArchiveService] = []
    for mode, root in _iter_tfl_mode_documents(
        archive_path,
        include_trams=True,
        include_river_bus=True,
    ):
        service = root.find("t:Services/t:Service", _TXC_NS)
        if service is None:
            raise ValueError("TransXChange document has no Service")
        service_code = _txc_text(service, "t:ServiceCode")
        line = _txc_text(service, "t:Lines/t:Line/t:LineName")
        start_date = date.fromisoformat(
            _txc_text(service, "t:OperatingPeriod/t:StartDate")
        )
        end_date = date.fromisoformat(_txc_text(service, "t:OperatingPeriod/t:EndDate"))

        # Deduplicate operating profiles per service so date checks stay fast.
        service_profile = service.find("t:OperatingProfile", _TXC_NS)
        seen_xml: set[bytes] = set()
        unique_profiles: list[ET.Element] = []
        for journey in root.iterfind("t:VehicleJourneys/t:VehicleJourney", _TXC_NS):
            profile = journey.find("t:OperatingProfile", _TXC_NS)
            if profile is None:
                profile = service_profile
            if profile is None:
                continue
            raw_xml = ET.tostring(profile, encoding="utf-8")
            if raw_xml not in seen_xml:
                seen_xml.add(raw_xml)
                unique_profiles.append(profile)

        services.append(
            ArchiveService(
                service_code=service_code,
                line=line,
                start_date=start_date,
                end_date=end_date,
                profiles=tuple(unique_profiles),
                mode=mode,
            )
        )
    return services


def _service_runs_on(service: ArchiveService, day: date) -> bool:
    """Return True when a service has at least one journey on day."""
    return service.start_date <= day <= service.end_date and any(
        _profile_runs_on(profile, day) for profile in service.profiles
    )


def _warn_inactive_modes(
    services: Sequence[ArchiveService], weekday: date, saturday: date
) -> None:
    """Log a warning for Trams or River Bus with no service on either date.

    Dates are chosen for their Tube and DLR lines first, so a closed or missing
    mode would otherwise drop out of the snapshot unnoticed.
    """
    for mode, label in _OPTIONAL_MODE_LABELS.items():
        if not any(
            svc.mode == mode and _service_runs_on(svc, day)
            for svc in services
            for day in (weekday, saturday)
        ):
            logger.warning(
                "No active %s service on %s or %s; the snapshot will omit it.",
                label,
                weekday.isoformat(),
                saturday.isoformat(),
            )


def _active_lines(services: Sequence[ArchiveService], day: date) -> set[str]:
    """Name the lines with at least one journey on day."""
    return {svc.line for svc in services if _service_runs_on(svc, day)}


def _split_line_count(lines: Collection[tuple[str, str]]) -> tuple[int, int]:
    """Count (mode, line) pairs as (Tube and DLR, Tram and River Bus)."""
    optional = sum(mode in _OPTIONAL_MODE_LABELS for mode, _ in lines)
    return len(lines) - optional, optional


def _active_line_count(
    services: Sequence[ArchiveService],
    day: date,
) -> tuple[int, int] | None:
    """Count active Tube and DLR lines, then Tram and River Bus lines, on day.

    Matches the validation rules enforced by `build_tfl_stop_times`: no
    `(mode, line)` pair may be covered by two distinct ServiceCodes on the
    same day. Returns None on such a conflict and (0, 0) when no services run.
    Tuples compare Tube and DLR first, so extra River Bus routes can never
    outweigh a missing Tube line.
    """
    active_by_line: dict[tuple[str, str], set[str]] = defaultdict(set)
    for svc in services:
        if _service_runs_on(svc, day):
            key = (svc.mode, svc.line)
            active_by_line[key].add(svc.service_code)
            if len(active_by_line[key]) > 1:
                return None
    return _split_line_count(active_by_line)


def _next_day_of_week(reference: date, target_weekday: int) -> date:
    """Return the closest date >= reference matching target_weekday."""
    delta = (target_weekday - reference.weekday()) % 7
    return reference + timedelta(days=delta)


def _candidate_dates_in_window(
    *,
    window_start: date,
    window_end: date,
    target_weekday: int,
    today: date,
) -> list[date]:
    """List dates matching target_weekday in [window_start, window_end].

    Orders upcoming dates (`>= today`) closest first, followed by past dates
    (`< today`) most recent first.
    """
    first = _next_day_of_week(window_start, target_weekday)
    if first > window_end:
        return []

    upcoming: list[date] = []
    past: list[date] = []
    current = first
    while current <= window_end:
        if current >= today:
            upcoming.append(current)
        else:
            past.append(current)
        current += timedelta(days=7)

    past.reverse()
    return upcoming + past


def _ordinary_rail_dates(rail_feed: Path, today: date) -> set[date]:
    """Find the weekdays and Saturdays with close to the most trains in the feed.

    Compare weekdays with weekdays and Saturdays with Saturdays, which leaves
    out holidays, major engineering work and dates the feed does not cover.
    Check London on its own too, because trains elsewhere can hide work there.
    Saturdays need enough trains in the afternoon as well as late at night.
    """
    reach = range(-_MAX_DATE_SEARCH_HORIZON_DAYS, _MAX_DATE_SEARCH_HORIZON_DAYS + 1)
    days = [today + timedelta(days=offset) for offset in reach]
    # Sundays are never used, so leave them out.
    ordinary = {day for day in days if day.weekday() < 6}
    for london_only, window in product(
        (False, True), (WINDOW_SATURDAY_LATE, WINDOW_SATURDAY_AFTERNOON)
    ):
        trains = count_trains(
            rail_feed, days, london_only=london_only, saturday_window=window
        )
        for weekdays in (range(5), (5,)):
            group = {day: n for day, n in trains.items() if day.weekday() in weekdays}
            enough = max(1, _ORDINARY_RAIL_SHARE * max(group.values()))
            ordinary.difference_update(day for day, n in group.items() if n < enough)
    return ordinary


def _pick_valid_date(
    services: Sequence[ArchiveService],
    *,
    preferred_weekdays: Sequence[int],
    today: date,
    label: str,
    rail_dates: Collection[date] | None = None,
) -> date:
    """Select the conflict-free date with maximum active line coverage.

    Evaluates candidates in a bounded window (capping far-future EndDates at
    365 days past `max(today, window_start)`) and returns the first
    conflict-free candidate in preferred-weekday, upcoming-then-recent order
    that runs the most Tube and DLR lines, then the most Tram and River Bus
    lines. Logs a warning naming any lines lost by keeping to `rail_dates`.

    Args:
        services: Parsed ArchiveService list from the TfL archive.
        preferred_weekdays: Weekday indices (0=Mon..6=Sun) in priority order.
        today: Reference UTC date.
        label: Human-readable label ('weekday' or 'Saturday') for errors.
        rail_dates: Optional dates with ordinary rail service. Considers no
            others when given.

    Returns:
        Selected date inside the archive's validity window.

    Raises:
        ValueError: If no conflict-free active date exists in the archive.
    """
    window_start = min(svc.start_date for svc in services)
    raw_window_end = max(svc.end_date for svc in services)
    max_window_end = max(today, window_start) + timedelta(
        days=_MAX_DATE_SEARCH_HORIZON_DAYS
    )
    window_end = min(raw_window_end, max_window_end)
    total_lines = _split_line_count({(svc.mode, svc.line) for svc in services})

    best_date: date | None = None
    best_count = (0, 0)

    for weekday_idx in preferred_weekdays:
        candidates = _candidate_dates_in_window(
            window_start=window_start,
            window_end=window_end,
            target_weekday=weekday_idx,
            today=today,
        )
        for candidate in candidates:
            if rail_dates is not None and candidate not in rail_dates:
                continue
            active_count = _active_line_count(services, candidate)
            # Never settle for a date with no Tube or DLR service.
            if active_count and active_count[0] and active_count > best_count:
                best_count = active_count
                best_date = candidate
                if best_count == total_lines:
                    return best_date

    if best_date is not None:
        if rail_dates is not None:
            ideal = _pick_valid_date(
                services,
                preferred_weekdays=preferred_weekdays,
                today=today,
                label=label,
            )
            lost = _active_lines(services, ideal) - _active_lines(services, best_date)
            if lost:
                logger.warning(
                    "Choosing %s %s for its ordinary rail service leaves out %s, "
                    "which would run on %s.",
                    label,
                    best_date,
                    ", ".join(sorted(lost)),
                    ideal,
                )
        return best_date

    raise ValueError(
        f"No valid {label} found in TfL archive window "
        f"{window_start.isoformat()}..{window_end.isoformat()}"
        f"{' with ordinary rail service' if rail_dates is not None else ''}"
    )


def _validate_date_overrides(
    weekday_override: date | None,
    saturday_override: date | None,
) -> None:
    """Validate that explicit weekday and Saturday overrides match their days."""
    if weekday_override is not None and weekday_override.weekday() >= 5:
        raise ValueError(
            f"--weekday {weekday_override.isoformat()} is not Monday to Friday"
        )
    if saturday_override is not None and saturday_override.weekday() != 5:
        raise ValueError(
            f"--saturday {saturday_override.isoformat()} is not a Saturday"
        )


def select_target_dates(
    archive_path: Path | None = None,
    *,
    today: date | None = None,
    weekday_override: date | None = None,
    saturday_override: date | None = None,
    rail_feed: Path | None = None,
    stored_copy: bool = False,
) -> tuple[date, date, frozenset[str]]:
    """Choose weekday and Saturday dates, and any modes that must be left out.

    Picks the upcoming Tuesday (or most recent Tuesday within the TfL archive
    validity window) and upcoming Saturday (or most recent Saturday within the
    validity window) that maximise active line coverage while skipping dates
    where temporary timetables overlap on the same line. Explicit CLI overrides
    take precedence after day-of-week validation. Logs a warning when Trams or
    River Bus run on neither chosen date.

    Trams and River Bus are optional, so when their overlapping timetables rule
    out every date, logs a warning and leaves out as few of them as possible
    rather than failing. A Tube or DLR overlap on every date still fails, as
    does an override date with an overlap in a mode that is still included,
    once the snapshot is built.

    Args:
        archive_path: Optional path to the TfL TransXChange zip archive used
            to inspect service validity windows.
        today: Reference UTC date (defaults to current UTC date).
        weekday_override: Optional explicit Monday-Friday date.
        saturday_override: Optional explicit Saturday date.
        rail_feed: Optional gb-transit GTFS zip. Avoids its holidays and
            engineering work, and rejects overrides that fall on them.
        stored_copy: Whether the archive is the copy in R2, used because TfL
            refused the download. Nobody chose its age, so rejects it once
            its timetables have ended instead of going back to past dates.

    Returns:
        Tuple of `(weekday, saturday, skipped_modes)`, where `skipped_modes`
        holds `"tram"` and/or `"river_bus"` when they must be left out.

    Raises:
        ValueError: If an override falls on the wrong day of the week or
            lacks ordinary rail service, if no valid date exists even
            without Trams and River Bus, or if a stored copy has ended.
    """
    _validate_date_overrides(weekday_override, saturday_override)
    ref_today = today if today is not None else datetime.now(UTC).date()
    rail_dates: set[date] | None = None
    if rail_feed is not None:
        rail_dates = _ordinary_rail_dates(rail_feed, ref_today)
        for day in (weekday_override, saturday_override):
            if day is not None and day not in rail_dates:
                raise ValueError(
                    f"Rail feed does not cover {day} or has far fewer trains than "
                    "usual then, so choose another date"
                )
    if archive_path is None:
        chosen_weekday = (
            weekday_override
            if weekday_override is not None
            else _next_day_of_week(ref_today, 1)
        )
        chosen_saturday = (
            saturday_override
            if saturday_override is not None
            else _next_day_of_week(ref_today, 5)
        )
        return chosen_weekday, chosen_saturday, frozenset()

    services = inspect_tfl_archive_services(archive_path)
    if stored_copy:
        ends = [s.end_date for s in services if s.mode not in _OPTIONAL_MODE_LABELS]
        if ends and max(ends) < ref_today:
            raise ValueError(
                f"The stored copy of TfL's timetables ended on {max(ends)}. "
                "Publish a newer one with --upload-tfl-archive-to-r2 from a "
                "machine that can reach tfl.gov.uk"
            )
    first_error: ValueError | None = None
    # Try every mode first, then leave out as few optional modes as possible.
    # Give up River Bus before Trams, which more people commute on.
    for skipped in ((), ("river_bus",), ("tram",), ("tram", "river_bus")):
        usable = [svc for svc in services if svc.mode not in skipped]
        if not usable:
            continue
        try:
            chosen_weekday = weekday_override or _pick_valid_date(
                usable,
                preferred_weekdays=_WEEKDAY_FALLBACK_ORDER,
                today=ref_today,
                label="weekday",
                rail_dates=rail_dates,
            )
            chosen_saturday = saturday_override or _pick_valid_date(
                usable,
                preferred_weekdays=(5,),
                today=ref_today,
                label="Saturday",
                rail_dates=rail_dates,
            )
        except ValueError as exc:
            first_error = first_error or exc
            continue
        if skipped:
            logger.warning(
                "Leaving %s out of the snapshot, because timetables would "
                "otherwise overlap on every weekday or every Saturday.",
                " and ".join(_OPTIONAL_MODE_LABELS[mode] for mode in skipped),
            )
        _warn_inactive_modes(services, chosen_weekday, chosen_saturday)
        return chosen_weekday, chosen_saturday, frozenset(skipped)

    assert first_error is not None
    raise first_error


def _check_rail_feed(path: Path, today: date) -> None:
    """Reject a rail feed that is damaged, out of date, or mostly empty.

    Args:
        path: gb-transit GTFS zip.
        today: Reference UTC date.

    Raises:
        ValueError: If no Tuesday in the next six weeks has a normal number of
            trains in the map's area.
    """
    first = _next_day_of_week(today, 1)
    trains = count_trains(path, [first + timedelta(weeks=i) for i in range(6)])
    if max(trains.values()) < _MIN_TRAINS:
        raise ValueError(
            f"Rail feed has at most {max(trains.values())} trains in the map's "
            f"area on any Tuesday in the six weeks after {today}, expected "
            f"{_MIN_TRAINS} or more"
        )


def resolve_rail_feed(
    spec: str,
    *,
    cache_path: Path | None,
    staging_dir: Path,
    today: date,
    client: httpx.Client | None = None,
) -> tuple[Path, str]:
    """Find a usable National Rail feed from gb-transit.

    Try the newest releases first, because the feed is not built every night.
    Fall back to the last good copy in the cache if none of them can be used.
    Never copy the feed to R2, whose files may be public, because its licence
    may not allow that.

    Args:
        spec: `latest`, or a local zip path.
        cache_path: Optional file that keeps the last good download.
        staging_dir: Directory for downloads when there is no cache.
        today: Reference UTC date.
        client: Optional httpx.Client for dependency injection.

    Returns:
        Tuple of `(local_path, source_label)`.

    Raises:
        ValueError: If a local file is missing or unusable.
        RuntimeError: If no release or cached copy is usable.
    """
    if spec != "latest":
        local = Path(spec)
        if not local.is_file():
            raise ValueError(f"Rail feed does not exist: {local}")
        _check_rail_feed(local, today)
        return local, f"local:{local.name}"

    download = partial(
        download_file,
        client=client,
        max_bytes=_MAX_RAIL_DOWNLOAD_BYTES,
        deadline_s=_RAIL_DOWNLOAD_DEADLINE_S,
    )
    dest = cache_path if cache_path is not None else staging_dir / RAIL_FEED_NAME
    problems: list[str] = []
    # GitHub limits anonymous requests by IP address, which its runners share.
    token = os.environ.get("GITHUB_TOKEN", "").strip()
    # The HTTP library quotes an invalid header in its error, token included.
    if token and not re.fullmatch(r"[!-~]+", token):
        logger.warning("Ignoring GITHUB_TOKEN because it is malformed.")
        token = ""
    try:
        listing = download(
            RAIL_FEED_RELEASES_URL,
            staging_dir / "rail_releases.json",
            headers={"Authorization": f"Bearer {token}"} if token else None,
        )
        assets = [
            (release["tag_name"], asset["browser_download_url"], asset.get("digest"))
            for release in json.loads(listing.read_bytes())
            for asset in release["assets"]
            if asset["name"] == RAIL_FEED_NAME
        ]
    except (httpx.HTTPError, KeyError, RuntimeError, TypeError, ValueError) as exc:
        assets = []
        problems.append(f"release list: {exc}")

    for tag, url, digest in assets[:_MAX_RAIL_FEEDS_TO_TRY]:

        def fetch(path: Path, url: str = url, digest: str | None = digest) -> None:
            if not digest:
                raise ValueError("release has no published checksum")
            download(url, path)
            with path.open("rb") as handle:
                actual = hashlib.file_digest(handle, "sha256").hexdigest()
            if f"sha256:{actual}" != digest:
                raise ValueError("download does not match its published checksum")
            _check_rail_feed(path, today)

        try:
            _stage_and_validate_zip(dest, source_label=tag, fetch=fetch)
        except (httpx.HTTPError, RuntimeError, ValueError, zipfile.BadZipFile) as exc:
            problems.append(f"{tag}: {exc}")
            logger.warning("Skipping rail feed %s: %s", tag, exc)
            continue
        return dest, f"gb-transit {tag}"

    if cache_path is not None and cache_path.is_file():
        try:
            _check_rail_feed(cache_path, today)
        except ValueError as exc:
            problems.append(f"cached copy: {exc}")
        else:
            logger.warning("Using the last good rail feed at %s.", cache_path)
            return cache_path, f"cached:{cache_path.name}"
    raise RuntimeError(
        f"No usable rail feed ({'; '.join(problems) or 'no releases found'})"
    )


def pull_tfl_daily_parquets(
    store: R2Store,
    *,
    staging_dir: Path,
    reference_date: date,
    lookback_days: int = DEFAULT_LOOKBACK_DAYS,
) -> LiveDelayInputs:
    """Download and concatenate recent compacted TfL daily Parquets from R2.

    Lists keys under `tfl/daily/statuses/` and `tfl/daily/arrivals/` matching
    the lookback window `[reference_date - lookback_days, reference_date]`,
    downloads each daily Parquet file into staging_dir, and concatenates them
    with `pl.concat(..., how="diagonal_relaxed")`. Gracefully returns None
    paths when no daily files exist yet.

    Args:
        store: Configured R2Store instance.
        staging_dir: Local staging directory for downloaded and merged files.
        reference_date: Inclusive upper-bound UTC date.
        lookback_days: Lookback window size in days (0 skips R2 pull).

    Returns:
        LiveDelayInputs describing the staged Parquet paths, counts, and dates.

    Raises:
        ValueError: If lookback_days is negative.
    """
    if lookback_days < 0:
        raise ValueError(f"lookback_days must be non-negative, got {lookback_days}")

    if lookback_days == 0:
        return LiveDelayInputs(
            statuses_path=None,
            arrivals_path=None,
            status_files=0,
            arrival_files=0,
            status_rows=0,
            arrival_rows=0,
            dates=(),
        )

    start_date = reference_date - timedelta(days=lookback_days)
    discovered_dates: set[date] = set()
    dataset_paths: dict[str, Path | None] = {"statuses": None, "arrivals": None}
    dataset_files: dict[str, int] = {"statuses": 0, "arrivals": 0}
    dataset_rows: dict[str, int] = {"statuses": 0, "arrivals": 0}

    for dataset in ("statuses", "arrivals"):
        prefix = f"tfl/daily/{dataset}/"
        matched: list[tuple[date, str]] = []
        for key in store.list_keys(prefix):
            match = _DAILY_KEY_RE.fullmatch(key)
            if match is None or match.group(1) != dataset:
                continue
            try:
                key_date = date.fromisoformat(match.group(2))
            except ValueError:
                continue
            if start_date <= key_date <= reference_date:
                matched.append((key_date, key))

        matched.sort()
        if not matched:
            logger.info(
                "No compacted R2 daily %s Parquet files found in %s..%s; skipping.",
                dataset,
                start_date.isoformat(),
                reference_date.isoformat(),
            )
            continue

        frames: list[pl.DataFrame] = []
        raw_dir = staging_dir / "tfl_daily" / dataset
        raw_dir.mkdir(parents=True, exist_ok=True)
        for index, (key_date, key) in enumerate(matched):
            local_file = raw_dir / f"{key_date.isoformat()}_{index:04d}.parquet"
            store.download_file(key, local_file)
            frames.append(pl.read_parquet(local_file))
            discovered_dates.add(key_date)

        combined = pl.concat(frames, how="diagonal_relaxed")
        out_path = staging_dir / f"tfl_{dataset}.parquet"
        _write_parquet_atomic(combined, out_path)
        dataset_paths[dataset] = out_path
        dataset_files[dataset] = len(matched)
        dataset_rows[dataset] = combined.height

    return LiveDelayInputs(
        statuses_path=dataset_paths["statuses"],
        arrivals_path=dataset_paths["arrivals"],
        status_files=dataset_files["statuses"],
        arrival_files=dataset_files["arrivals"],
        status_rows=dataset_rows["statuses"],
        arrival_rows=dataset_rows["arrivals"],
        dates=tuple(sorted(discovered_dates)),
    )


def _url_basename(url: str, fallback: str) -> str:
    """Return the final non-empty path component of a URL, or fallback."""
    name = Path(urlparse(url).path).name
    return name or fallback


def _parse_tfl_r2_fallback_spec(spec: str | None) -> str | None:
    """Parse a `--tfl-r2-fallback` specifier (`r2`, `r2://<key>`, or `none`).

    Args:
        spec: Raw specifier value, or None.

    Returns:
        Target R2 object key, or None when fallback is disabled.

    Raises:
        ValueError: If spec is neither `'none'`, `'r2'`, nor `'r2://<key>'`.
    """
    if spec is None:
        return None
    cleaned = spec.strip()
    if not cleaned or cleaned.lower() == "none":
        return None
    r2_key = _parse_r2_spec(cleaned, default_key=DEFAULT_TFL_R2_FALLBACK_KEY)
    if r2_key is None:
        raise ValueError(
            f"Invalid --tfl-r2-fallback specifier {spec!r}: "
            "expected 'r2', 'r2://<key>', or 'none'"
        )
    return r2_key


def _normalize_tfl_r2_key(raw_key: str) -> str:
    """Normalise an R2 object key for mirroring the TfL timetable archive.

    Accepts a plain object key, `'r2'` (resolving to
    `DEFAULT_TFL_R2_FALLBACK_KEY`), or `'r2://<key>'`.

    Args:
        raw_key: Raw CLI flag or environment variable value.

    Returns:
        Normalised R2 object key without leading or trailing slashes.

    Raises:
        ValueError: If the resulting key is empty.
    """
    cleaned = raw_key.strip()
    if cleaned == "r2":
        return DEFAULT_TFL_R2_FALLBACK_KEY
    if cleaned.startswith("r2://"):
        key = cleaned[len("r2://") :].strip("/")
    else:
        key = cleaned.strip("/")
    if not key:
        raise ValueError(f"Invalid TfL R2 key {raw_key!r}: key cannot be empty")
    return key


def _validate_zip_file(path: Path, source_label: str) -> None:
    """Validate that path is a non-empty file with a readable ZIP directory.

    Args:
        path: Local archive path to inspect.
        source_label: Human-readable source label for error messages.

    Raises:
        zipfile.BadZipFile: If path is missing, empty, or not a valid ZIP.
    """
    if not path.is_file() or path.stat().st_size == 0:
        raise zipfile.BadZipFile(f"TfL archive from {source_label} is empty or missing")
    try:
        with zipfile.ZipFile(path, "r") as archive:
            entries = archive.infolist()
    except (zipfile.BadZipFile, zlib.error) as exc:
        raise zipfile.BadZipFile(
            f"TfL archive from {source_label} is not a valid ZIP archive: {exc}"
        ) from exc
    if not entries:
        raise zipfile.BadZipFile(
            f"TfL archive from {source_label} contains no ZIP entries"
        )


def _is_valid_zip_file(path: Path) -> bool:
    """Return True when path is a non-empty readable ZIP archive."""
    try:
        _validate_zip_file(path, str(path))
    except zipfile.BadZipFile, zlib.error:
        return False
    return True


def _stage_and_validate_zip(
    dest_path: Path,
    *,
    source_label: str,
    fetch: Callable[[Path], None],
) -> Path:
    """Fetch a ZIP into a sibling temp file, validate it, and move atomically.

    Ensures failed downloads or HTML/WAF responses never poison an existing
    cache file or leave stray temporary files behind.

    Args:
        dest_path: Final destination path for the validated ZIP.
        source_label: Source description included in validation error messages.
        fetch: Callback writing downloaded bytes to the provided temp path.

    Returns:
        `dest_path` after validation and atomic replacement.
    """
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        dir=dest_path.parent,
        prefix=f".{dest_path.name}.",
        suffix=".tmp",
    )
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        fetch(tmp_path)
        _validate_zip_file(tmp_path, source_label)
        os.replace(tmp_path, dest_path)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise
    return dest_path


def resolve_tfl_archive(
    *,
    archive_path: Path | str | None,
    archive_cache_path: Path | None,
    archive_url: str,
    staging_dir: Path,
    tfl_r2_fallback: str | None = None,
    store: R2Store | None = None,
    client: httpx.Client | None = None,
) -> tuple[Path, str]:
    """Resolve or download the TfL TransXChange timetable archive.

    Supports an explicit local path, an explicit `r2` / `r2://<key>`
    specifier, an optional local cache file, and automatic R2 mirror fallback
    when downloading `archive_url` fails or returns an invalid ZIP (such as a
    WAF HTML error page).

    Args:
        archive_path: Optional explicit local path or `r2`/`r2://<key>`
            specifier.
        archive_cache_path: Optional cache path reused if it holds a valid
            non-empty ZIP, or populated atomically after ZIP validation.
        archive_url: Remote TfL archive URL used when downloading.
        staging_dir: Staging directory for uncached or R2-sourced downloads.
        tfl_r2_fallback: Optional R2 fallback specifier (`'r2'`,
            `'r2://<key>'`, or `'none'`).
        store: Optional R2Store instance used for `r2://` inputs and fallback.
        client: Optional httpx.Client for dependency injection.

    Returns:
        Tuple of `(local_archive_path, source_label)`.

    Raises:
        ValueError: If options are invalid, R2 credentials are missing for an
            explicit R2 archive, or a local/R2 archive does not exist.
        RuntimeError: If upstream download fails and the configured R2
            fallback object is missing.
        zipfile.BadZipFile: If a downloaded archive is empty or not a valid
            ZIP (and no valid R2 fallback succeeds).
    """
    fallback_key = _parse_tfl_r2_fallback_spec(tfl_r2_fallback)
    if archive_cache_path is not None and archive_cache_path.is_dir():
        raise ValueError(
            f"--tfl-archive-cache is a directory, expected a file: {archive_cache_path}"
        )

    archive_spec = (
        archive_path.strip()
        if isinstance(archive_path, str)
        else (str(archive_path) if archive_path is not None else "")
    ) or None

    if archive_spec is not None:
        r2_key = _parse_r2_spec(archive_spec, default_key=DEFAULT_TFL_R2_FALLBACK_KEY)
        if r2_key is not None:
            if store is None:
                raise ValueError(
                    f"--tfl-archive {archive_spec!r} requires R2 credentials"
                )
            if not _r2_key_exists(store, r2_key):
                raise ValueError(f"TfL archive not found in R2: {r2_key}")
            r2_filename = Path(r2_key).name or "journey-planner-timetables.zip"
            dest = staging_dir / "tfl_r2" / r2_filename
            _stage_and_validate_zip(
                dest,
                source_label=f"r2://{r2_key}",
                fetch=lambda tmp_path: store.download_file(r2_key, tmp_path),
            )
            return dest, f"r2://{r2_key}"

        local_archive = Path(archive_spec)
        if not local_archive.is_file():
            raise ValueError(f"TfL archive file does not exist: {local_archive}")
        _validate_zip_file(local_archive, str(local_archive))
        return local_archive, f"local:{local_archive.name}"

    if archive_cache_path is not None and archive_cache_path.is_file():
        if _is_valid_zip_file(archive_cache_path):
            logger.info("Reusing cached TfL archive at %s", archive_cache_path)
            return archive_cache_path, f"cached:{archive_cache_path.name}"
        logger.warning(
            "Cached TfL archive at %s is not a valid ZIP; removing and re-fetching.",
            archive_cache_path,
        )
        archive_cache_path.unlink(missing_ok=True)

    url_name = _url_basename(
        archive_url,
        "tfl.zip"
        if archive_cache_path is not None
        else "journey-planner-timetables.zip",
    )
    dest_path = (
        archive_cache_path if archive_cache_path is not None else staging_dir / url_name
    )
    try:
        _stage_and_validate_zip(
            dest_path,
            source_label=archive_url,
            fetch=lambda tmp_path: download_file(archive_url, tmp_path, client=client),
        )
    except (
        httpx.HTTPError,
        RuntimeError,
        zipfile.BadZipFile,
        zlib.error,
    ) as upstream_exc:
        if fallback_key is None or store is None:
            raise
        if not _r2_key_exists(store, fallback_key):
            raise RuntimeError(
                f"Downloading TfL archive from {archive_url} failed "
                f"({upstream_exc}); R2 fallback object not found: "
                f"r2://{fallback_key}"
            ) from upstream_exc
        fallback_name = Path(fallback_key).name or "journey-planner-timetables.zip"
        fallback_dest = staging_dir / "tfl_r2_fallback" / fallback_name
        _stage_and_validate_zip(
            fallback_dest,
            source_label=f"r2://{fallback_key}",
            fetch=lambda tmp_path: store.download_file(fallback_key, tmp_path),
        )
        logger.warning(
            "Failed to fetch valid TfL archive from %s (%s); falling back to "
            "R2 mirror r2://%s.",
            archive_url,
            upstream_exc,
            fallback_key,
        )
        return fallback_dest, f"r2://{fallback_key} (fallback after upstream error)"

    return dest_path, f"url:{url_name}"


def _reject_r2_walks_spec(spec: str) -> None:
    """Reject R2 specifiers for walks_bin because station IDs are positional."""
    if spec == "r2" or spec.startswith("r2://"):
        raise ValueError(
            f"--walks-bin {spec!r} is disallowed: h3_walks.bin indexes "
            "stations by positional ID and must be rebuilt from OSM against "
            "the newly built timetable (only local file paths are accepted)"
        )


def _download_osm(url: str, dest_path: Path, *, client: httpx.Client | None) -> Path:
    """Download a street map, waiting out up to three minutes of failures.

    GitHub sometimes cannot reach the server for a minute, which the usual few
    seconds of retries do not cover.
    """
    return download_file(
        url,
        dest_path,
        client=client,
        max_retries=6,
        base_backoff_s=4.0,
        max_backoff_s=60.0,
    )


def resolve_walks_input(
    *,
    osm_path: Path | None,
    osm_cache_path: Path | None,
    osm_urls: Sequence[str],
    walks_bin: str | None,
    staging_dir: Path,
    client: httpx.Client | None = None,
) -> tuple[Path | None, Path | None, str]:
    """Resolve either an OSM PBF/XML file or a local pre-built `h3_walks.bin`.

    R2 reuse of `h3_walks.bin` is intentionally disallowed because walking
    sheds index stations by dense positional ID (`0..num_stations-1`), which
    can silently drift whenever a refreshed timetable adds, removes, or
    reorders stations.

    Args:
        osm_path: Optional explicit local OSM PBF/XML file.
        osm_cache_path: Optional local cache path for downloaded OSM PBF.
        osm_urls: Remote OSM PBF download URLs. Several are trimmed to the
            map's area and joined into one file.
        walks_bin: Optional local path to a pre-built `h3_walks.bin` for
            explicit local testing.
        staging_dir: Local staging directory for downloaded files.
        client: Optional httpx.Client for dependency injection.

    Returns:
        Tuple of `(resolved_osm_path, resolved_walks_bin_path, source_label)`.
        Exactly one of `resolved_osm_path` and `resolved_walks_bin_path` is
        non-None.

    Raises:
        ValueError: On conflicting options, R2 specifiers, or missing local
            files.
    """
    if osm_path is not None and walks_bin is not None:
        raise ValueError("Cannot specify both --osm and --walks-bin")

    if walks_bin is not None:
        _reject_r2_walks_spec(walks_bin)
        local_walks = Path(walks_bin)
        if not local_walks.is_file():
            raise ValueError(f"Walks binary does not exist: {local_walks}")
        return None, local_walks, f"local:{local_walks.name}"

    if osm_path is not None:
        if not osm_path.is_file():
            raise ValueError(f"OSM file does not exist: {osm_path}")
        return osm_path, None, f"local:{osm_path.name}"

    first_name = _url_basename(osm_urls[0], "greater-london-latest.osm.pbf")
    target = osm_cache_path if osm_cache_path is not None else staging_dir / first_name
    if osm_cache_path is not None and target.is_file() and target.stat().st_size > 0:
        logger.info("Reusing cached OSM file at %s", target)
        return target, None, f"cached:{target.name}"
    if len(osm_urls) == 1:
        _download_osm(osm_urls[0], target, client=client)
        return target, None, f"url:{first_name}"
    extracts = [
        _download_osm(url, staging_dir / f"extract-{index}.osm.pbf", client=client)
        for index, url in enumerate(osm_urls)
    ]
    merge_osm_extracts(extracts, target)
    for extract in extracts:
        extract.unlink()
    return target, None, f"url:{first_name} and {len(osm_urls) - 1} more"


def resolve_rents_input(
    *,
    rents_bin: str | None,
    reuse_r2_rents: bool,
    prefix: str,
    staging_dir: Path,
    store: R2Store | None,
) -> tuple[Path | None, str | None]:
    """Resolve an optional pre-built `rents.bin` from local disk or R2.

    When `rents_bin` is omitted and `reuse_r2_rents` is True, checks R2 for
    `<prefix>/latest/rents.bin` and downloads it if present so weekly
    timetable/delay refreshes preserve existing housing data. Falls back
    cleanly to None (0-hex rents.bin) when absent.

    Args:
        rents_bin: Optional local path or `r2`/`r2://<key>` specifier.
        reuse_r2_rents: Whether to preserve `<prefix>/latest/rents.bin` from
            R2 when `rents_bin` is not provided.
        prefix: Normalised R2 snapshot prefix.
        staging_dir: Local staging directory for downloaded files.
        store: Optional R2Store instance.

    Returns:
        Tuple of `(resolved_rents_bin_path, source_label)`.

    Raises:
        ValueError: If an explicitly requested local file or R2 key is missing.
    """
    latest_rents_key = f"{prefix}/latest/rents.bin"

    if rents_bin is not None:
        r2_key = _parse_r2_spec(rents_bin, default_key=latest_rents_key)
        if r2_key is not None:
            if store is None:
                raise ValueError(f"--rents-bin {rents_bin!r} requires R2 credentials")
            if not _r2_key_exists(store, r2_key):
                raise ValueError(f"Rents binary not found in R2: {r2_key}")
            staged = staging_dir / "rents.bin"
            store.download_file(r2_key, staged)
            return staged, f"r2:{r2_key}"

        local_rents = Path(rents_bin)
        if not local_rents.is_file():
            raise ValueError(f"Rents binary does not exist: {local_rents}")
        return local_rents, f"local:{local_rents.name}"

    if reuse_r2_rents and store is not None:
        if _r2_key_exists(store, latest_rents_key):
            staged = staging_dir / "rents.bin"
            store.download_file(latest_rents_key, staged)
            logger.info("Preserving existing R2 rents binary %s", latest_rents_key)
            return staged, f"r2:{latest_rents_key}"
        logger.info("No existing %s in R2; emitting 0-hex rents.bin.", latest_rents_key)

    return None, None


def _read_published_manifest(
    prefix: str, staging_dir: Path, store: R2Store | None
) -> Any:
    """Return the published `manifest.json`, or None if there is none to read."""
    latest_key = f"{prefix}/latest/{SNAPSHOT_MANIFEST_FILE}"
    if store is None or not _r2_key_exists(store, latest_key):
        return None
    staged = staging_dir / "published_manifest.json"
    store.download_file(latest_key, staged)
    try:
        return json.loads(staged.read_bytes())
    except ValueError as exc:
        logger.warning("Could not read %s: %r", latest_key, exc)
        return None


def resolve_rent_trends(
    *,
    prefix: str,
    staging_dir: Path,
    store: R2Store | None,
    client: httpx.Client | None = None,
    workbook_path: Path | None = None,
) -> dict[str, Any] | None:
    """Fetch borough rent changes, or reuse the last published ones.

    Args:
        prefix: Normalised R2 snapshot prefix.
        staging_dir: Local staging directory for downloaded files.
        store: Optional R2Store instance.
        client: Optional httpx.Client for dependency injection.
        workbook_path: Where to keep the ONS workbook, if it downloads.

    Returns:
        Rent changes for `manifest.json`, or None when neither source has any.
    """
    try:
        return fetch_rent_trends(client, workbook_path=workbook_path)
    except RentTrendsSourceError as exc:
        logger.warning("%s; reusing the last published rent trends.", exc)

    manifest = _read_published_manifest(prefix, staging_dir, store)
    if manifest is None:
        return None
    try:
        return parse_rent_trends(manifest["rentTrends"])
    except (KeyError, TypeError, ValueError) as exc:
        logger.warning("No reusable rent trends in the published manifest: %r", exc)
        return None


def resolve_crime_input(
    *,
    build_crime: bool,
    crime_bin: str | None,
    reuse_r2_crime: bool,
    prefix: str,
    staging_dir: Path,
    store: R2Store | None,
) -> tuple[Path | None, str | None]:
    """Resolve an optional pre-built `crime.bin` from local disk or R2.

    When `build_crime` is True, returns `(None, None)` so `build_snapshot`
    builds a fresh `crime.bin` from Police UK + ONS TS001. Otherwise, when
    `crime_bin` is omitted and `reuse_r2_crime` is True, preserves
    `<prefix>/latest/crime.bin` from R2 if present.

    Args:
        build_crime: Whether `build_snapshot` will build `crime.bin` fresh.
        crime_bin: Optional local path or `r2`/`r2://<key>` specifier.
        reuse_r2_crime: Whether to preserve `<prefix>/latest/crime.bin` from
            R2 when neither `build_crime` nor `crime_bin` is provided.
        prefix: Normalised R2 snapshot prefix.
        staging_dir: Local staging directory for downloaded files.
        store: Optional R2Store instance.

    Returns:
        Tuple of `(resolved_crime_bin_path, source_label)`.

    Raises:
        ValueError: On conflicting options or missing local/R2 artefacts.
    """
    if build_crime and crime_bin is not None:
        raise ValueError("Cannot specify both --build-crime and --crime-bin")
    if build_crime:
        return None, None

    latest_crime_key = f"{prefix}/latest/{SNAPSHOT_CRIME_FILE}"

    if crime_bin is not None:
        r2_key = _parse_r2_spec(crime_bin, default_key=latest_crime_key)
        if r2_key is not None:
            if store is None:
                raise ValueError(f"--crime-bin {crime_bin!r} requires R2 credentials")
            if not _r2_key_exists(store, r2_key):
                raise ValueError(f"Crime binary not found in R2: {r2_key}")
            staged = staging_dir / SNAPSHOT_CRIME_FILE
            store.download_file(r2_key, staged)
            return staged, f"r2:{r2_key}"

        local_crime = Path(crime_bin)
        if not local_crime.is_file():
            raise ValueError(f"Crime binary does not exist: {local_crime}")
        return local_crime, f"local:{local_crime.name}"

    if reuse_r2_crime and store is not None:
        if _r2_key_exists(store, latest_crime_key):
            staged = staging_dir / SNAPSHOT_CRIME_FILE
            store.download_file(latest_crime_key, staged)
            logger.info("Preserving existing R2 crime binary %s", latest_crime_key)
            return staged, f"r2:{latest_crime_key}"
        logger.info("No existing %s in R2; omitting crime.bin.", latest_crime_key)

    return None, None


def _download_neighbourhood(store: R2Store, key: str, staging_dir: Path) -> Path:
    """Download `neighbourhood.bin` and the `places.bin` beside it, if any.

    Fetch the manifest beside them too, so that `build_snapshot` can check
    that the files belong together.
    """
    staged = staging_dir / SNAPSHOT_NEIGHBOURHOOD_FILE
    store.download_file(key, staged)
    # Keep the slash with the folder, because a root-level file has neither.
    folder = key[: key.rfind("/") + 1]
    if _r2_key_exists(store, folder + SNAPSHOT_PLACES_FILE):
        for filename in (SNAPSHOT_PLACES_FILE, SNAPSHOT_MANIFEST_FILE):
            if _r2_key_exists(store, folder + filename):
                store.download_file(folder + filename, staging_dir / filename)
    return staged


def resolve_neighbourhood_input(
    *,
    build_neighbourhood: bool,
    neighbourhood_bin: str | None,
    reuse_r2_neighbourhood: bool,
    prefix: str,
    staging_dir: Path,
    store: R2Store | None,
) -> tuple[Path | None, str | None]:
    """Resolve an optional pre-built `neighbourhood.bin` from disk or R2.

    When `build_neighbourhood` is True, returns `(None, None)` so
    `build_snapshot` builds a fresh `neighbourhood.bin`. Otherwise, when
    `neighbourhood_bin` is omitted and `reuse_r2_neighbourhood` is True,
    preserves `<prefix>/latest/neighbourhood.bin` from R2 if present. A
    `places.bin` beside either file comes with it.

    Args:
        build_neighbourhood: Whether `build_snapshot` builds a fresh
            `neighbourhood.bin`.
        neighbourhood_bin: Optional local path or `r2`/`r2://<key>` specifier.
        reuse_r2_neighbourhood: Whether to preserve
            `<prefix>/latest/neighbourhood.bin` from R2 when neither
            `build_neighbourhood` nor `neighbourhood_bin` is provided.
        prefix: Normalised R2 snapshot prefix.
        staging_dir: Local staging directory for downloaded files.
        store: Optional R2Store instance.

    Returns:
        Tuple of `(resolved_neighbourhood_bin_path, manifest_source_label)`.

    Raises:
        ValueError: On conflicting options or missing local/R2 artefacts.
    """
    if build_neighbourhood and neighbourhood_bin is not None:
        raise ValueError(
            "Cannot specify both --build-neighbourhood and --neighbourhood-bin"
        )
    if build_neighbourhood:
        return None, None

    latest_nb_key = f"{prefix}/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}"

    if neighbourhood_bin is not None:
        r2_key = _parse_r2_spec(neighbourhood_bin, default_key=latest_nb_key)
        if r2_key is not None:
            if store is None:
                raise ValueError(
                    f"--neighbourhood-bin {neighbourhood_bin!r} requires R2 credentials"
                )
            if not _r2_key_exists(store, r2_key):
                raise ValueError(f"Neighbourhood binary not found in R2: {r2_key}")
            staged = _download_neighbourhood(store, r2_key, staging_dir)
            return staged, f"r2:{r2_key}"

        local_nb = Path(neighbourhood_bin)
        if not local_nb.is_file():
            raise ValueError(f"Neighbourhood binary does not exist: {local_nb}")
        return local_nb, f"local:{local_nb.name}"

    if reuse_r2_neighbourhood and store is not None:
        if _r2_key_exists(store, latest_nb_key):
            staged = _download_neighbourhood(store, latest_nb_key, staging_dir)
            logger.info("Preserving existing R2 neighbourhood binary %s", latest_nb_key)
            return staged, f"r2:{latest_nb_key}"
        logger.info("No existing %s in R2; omitting neighbourhood.bin.", latest_nb_key)

    return None, None


def _validate_remote_onspd_file(
    path: Path, source_label: str, *, newest: bool = False
) -> None:
    """Validate an ONSPD file via `load_onspd_postcodes` with non-empty rows.

    Raises:
        NeighbourhoodSourceError: If parsing fails or yields 0 London rows, or
            a file nobody has checked (`newest`) looks incomplete.
    """
    try:
        rows = load_onspd_postcodes(path, newest=newest)
    except (
        ValueError,
        OSError,
        RuntimeError,
        zipfile.BadZipFile,
        pl.exceptions.PolarsError,
    ) as exc:
        raise NeighbourhoodSourceError(
            f"Invalid ONSPD source {source_label}: {exc}"
        ) from exc
    if not rows:
        raise NeighbourhoodSourceError(
            f"ONSPD source {source_label} contained 0 Greater London rows"
        )
    boroughs = {row.borough_name for row in rows if row.borough_name}
    if newest and (
        len(rows) < _MIN_NEWEST_POSTCODES or len(boroughs) < _MIN_NEWEST_BOROUGHS
    ):
        raise NeighbourhoodSourceError(
            f"ONSPD source {source_label} has only {len(rows)} postcodes in "
            f"{len(boroughs)} London boroughs"
        )


def _resolve_neighbourhood_onspd(
    *,
    spec: str,
    r2_key: str | None = None,
    cache_dir: Path | None,
    staging_dir: Path,
    store: R2Store | None,
    client: httpx.Client | None = None,
    newest: bool = False,
) -> Path:
    """Resolve a validated ONSPD source from disk, HTTP(S) URL, or R2.

    Caller validates that `spec` is non-empty, local files exist, and R2 keys
    exist with credentials. R2 and HTTP(S) downloads are validated via
    `load_onspd_postcodes` (wrapping errors into `NeighbourhoodSourceError`);
    HTTP(S) downloads are staged before atomic promotion into `cache_dir`, and
    corrupted cache files are unlinked and retried once. Set `newest` for a
    file nobody has checked, so that an incomplete one is rejected.
    """
    if r2_key is not None:
        assert store is not None
        dest_dir = staging_dir / "neighbourhood_onspd"
        dest_dir.mkdir(parents=True, exist_ok=True)
        filename = Path(r2_key).name or "onspd.parquet"
        target = dest_dir / filename
        store.download_file(r2_key, target)
        _validate_remote_onspd_file(target, spec)
        return target

    if _is_http_url(spec):
        name = _url_basename(spec, "onspd.zip")
        suffix = f".tmp{Path(name).suffix}"

        def _fetch_stage_validate(dest_dir: Path, dest_path: Path, prefix: str) -> Path:
            dest_dir.mkdir(parents=True, exist_ok=True)
            fd, tmp_name = tempfile.mkstemp(
                dir=dest_dir,
                prefix=prefix,
                suffix=suffix,
            )
            os.close(fd)
            tmp_path = Path(tmp_name)
            try:
                try:
                    download_file(spec, tmp_path, client=client)
                except (
                    httpx.HTTPError,
                    httpx.InvalidURL,
                    ValueError,
                    RuntimeError,
                    OSError,
                ) as exc:
                    raise NeighbourhoodSourceError(
                        f"Failed to download ONSPD source {spec}: {exc}"
                    ) from exc
                _validate_remote_onspd_file(tmp_path, spec, newest=newest)
                os.replace(tmp_path, dest_path)
            except BaseException:
                tmp_path.unlink(missing_ok=True)
                raise
            return dest_path

        if cache_dir is not None:
            digest = hashlib.sha256(spec.encode("utf-8")).hexdigest()[:16]
            cache_path = cache_dir / f"{digest}_{name}"
            if cache_path.exists():
                if cache_path.is_dir():
                    raise NeighbourhoodSourceError(
                        f"ONSPD cache destination is a directory: {cache_path}"
                    )
                try:
                    _validate_remote_onspd_file(
                        cache_path, str(cache_path), newest=newest
                    )
                except NeighbourhoodSourceError as exc:
                    logger.warning(
                        "Cached ONSPD archive %s is invalid (%s); evicting "
                        "and re-fetching once from %s.",
                        cache_path,
                        exc,
                        spec,
                    )
                    cache_path.unlink(missing_ok=True)
                else:
                    logger.info("Reusing cached ONSPD archive at %s", cache_path)
                    return cache_path
            return _fetch_stage_validate(cache_dir, cache_path, f".{digest}_")

        dest_dir = staging_dir / "neighbourhood_onspd"
        return _fetch_stage_validate(dest_dir, dest_dir / name, ".onspd_")

    return Path(spec)


def _resolve_neighbourhood_ofsted(
    *,
    spec: str,
    r2_key: str | None,
    onspd_path: Path | None,
    cache_dir: Path,
    staging_dir: Path,
    store: R2Store | None,
    client: httpx.Client | None,
    newest: bool = False,
) -> str | Path:
    """Resolve an Ofsted schools CSV from disk, HTTP(S) URL, or R2.

    Parse every file here so a bad one is caught before expensive OSM and bus
    builds: a remote one triggers the neighbourhood.bin fallback, while a
    local one stops the refresh. HTTP(S) downloads land in `cache_dir`, which
    `build_snapshot` reuses.

    Args:
        spec: Local path, HTTP(S) URL, or `r2://<key>` specifier.
        r2_key: Parsed R2 key when `spec` is an R2 specifier.
        onspd_path: Resolved ONSPD file used to locate schools by postcode.
        cache_dir: Cache directory for HTTP(S) downloads.
        staging_dir: Temporary directory for R2 downloads.
        store: R2 store, required when `r2_key` is set.
        client: Optional httpx.Client for dependency injection.
        newest: Whether nobody has checked this file, so that an incomplete
            one is rejected.

    Returns:
        Local path, or the original URL for `build_snapshot` to read via
        `cache_dir`.

    Raises:
        NeighbourhoodSourceError: If a remote file cannot be downloaded or
            parsed.
        ValueError: If a local file cannot be parsed.
    """
    is_local = r2_key is None and not _is_http_url(spec)
    source: str | Path = Path(spec) if is_local else spec
    if r2_key is not None:
        assert store is not None
        source = staging_dir / "neighbourhood_ofsted" / Path(r2_key).name
        try:
            store.download_file(r2_key, source)
        except (
            BotoCoreError,
            ClientError,
            OSError,
            RetriesExceededError,
        ) as exc:
            raise NeighbourhoodSourceError(
                f"Could not download Ofsted source {spec}: {exc}"
            ) from exc

    postcodes = load_onspd_postcodes(onspd_path) if onspd_path is not None else None
    try:
        load_ofsted_schools(
            source,
            postcodes=postcodes,
            cache_dir=cache_dir,
            client=client,
            newest=newest,
        )
    except ValueError as exc:
        # Surface operator mistakes in local files instead of publishing
        # without them.
        if is_local:
            raise
        raise NeighbourhoodSourceError(f"Invalid Ofsted source {spec}: {exc}") from exc
    return source


def _prewarm_remote_neighbourhood_sources(
    *,
    has_onspd: bool,
    council_tax_source: str | None,
    no2_source: str | None,
    pm25_source: str | None,
    broadband_performance_source: str | None,
    cache_dir: Path,
    client: httpx.Client | None,
) -> None:
    """Pre-fetch and validate remote neighbourhood feeds into `cache_dir`.

    Downloads each configured HTTP(S) feed once before `build_snapshot` so
    upstream outages trigger fallback before expensive OSM/bus builds, while
    `build_snapshot` reuses the cached files without redundant downloads.
    """
    eff_no2 = no2_source if no2_source is not None else DEFAULT_NO2_URL
    eff_pm25 = pm25_source if pm25_source is not None else DEFAULT_PM25_URL
    if _is_http_url(eff_no2):
        load_defra_pcm_grid(eff_no2, cache_dir=cache_dir, client=client)
    if _is_http_url(eff_pm25):
        load_defra_pcm_grid(eff_pm25, cache_dir=cache_dir, client=client)
    if has_onspd:
        load_nhs_lists(cache_dir=cache_dir, client=client)
        eff_ct = (
            council_tax_source
            if council_tax_source is not None
            else DEFAULT_COUNCIL_TAX_URL
        )
        eff_bb_perf = (
            broadband_performance_source
            if broadband_performance_source is not None
            else DEFAULT_BROADBAND_PERFORMANCE_URL
        )
        if _is_http_url(eff_ct):
            load_council_tax(eff_ct, cache_dir=cache_dir, client=client)
        if eff_bb_perf is not None and _is_http_url(eff_bb_perf):
            load_ofcom_broadband_performance(
                eff_bb_perf, cache_dir=cache_dir, client=client
            )


def _resolve_broadband_coverage(
    source: str | None,
    *,
    published_key: str | None,
    staging_dir: Path,
    store: R2Store | None,
    cache_dir: Path,
    client: httpx.Client | None,
) -> str | None:
    """Pre-fetch Ofcom's coverage, or keep the published map's if that fails.

    Ofcom refuses downloads from GitHub. Without this, that one refusal would
    stop council tax, schools and every other neighbourhood figure updating.

    Args:
        source: Coverage path or URL, or None for the default URL.
        published_key: R2 key of the published `neighbourhood.bin`, if usable.
        staging_dir: Directory for the published file.
        store: Where the published file is, if anywhere.
        cache_dir: Directory that keeps the download for `build_snapshot`.
        client: Client to download with.

    Returns:
        `source` unchanged, or the path of the published `neighbourhood.bin`.

    Raises:
        NeighbourhoodSourceError: If the download fails and nothing is
            published to keep.
    """
    url = source if source is not None else DEFAULT_BROADBAND_COVERAGE_URL
    if not _is_http_url(url):
        return source
    try:
        load_ofcom_broadband_coverage(url, cache_dir=cache_dir, client=client)
    except NeighbourhoodSourceError as exc:
        if published_key is None or store is None:
            raise
        logger.warning(
            "%s. Keeping the published broadband figures, and leaving areas "
            "without one blank.",
            exc,
        )
        kept = staging_dir / "published_broadband.bin"
        store.download_file(published_key, kept)
        return str(kept)
    return source


def _has_remote_neighbourhood_sources(
    *,
    has_onspd: bool,
    ofsted_source: str | None,
    council_tax_source: str | None,
    no2_source: str | None,
    pm25_source: str | None,
    broadband_coverage_source: str | None,
    broadband_performance_source: str | None,
) -> bool:
    """Return True when any active neighbourhood source is an HTTP(S) URL."""
    active_sources: list[str | None] = [
        no2_source if no2_source is not None else DEFAULT_NO2_URL,
        pm25_source if pm25_source is not None else DEFAULT_PM25_URL,
        ofsted_source,
    ]
    if has_onspd:
        active_sources.extend(
            (
                council_tax_source
                if council_tax_source is not None
                else DEFAULT_COUNCIL_TAX_URL,
                broadband_coverage_source
                if broadband_coverage_source is not None
                else DEFAULT_BROADBAND_COVERAGE_URL,
                broadband_performance_source
                if broadband_performance_source is not None
                else DEFAULT_BROADBAND_PERFORMANCE_URL,
            )
        )
    return any(src is not None and _is_http_url(src) for src in active_sources)


def _validate_remote_neighbourhood_result(
    validated: ValidatedSnapshot,
    *,
    has_onspd: bool,
    ofsted_source: str | None,
    council_tax_source: str | None,
    no2_source: str | None,
    pm25_source: str | None,
    broadband_coverage_source: str | None,
) -> None:
    """Verify remote neighbourhood feeds populated expected core layers.

    Raises:
        NeighbourhoodSourceError: If a remote air-quality, Ofsted, NHS,
            council-tax, or broadband source produced 0 populated hexes.
    """
    eff_no2 = no2_source if no2_source is not None else DEFAULT_NO2_URL
    eff_pm25 = pm25_source if pm25_source is not None else DEFAULT_PM25_URL
    if (
        _is_http_url(eff_no2) or _is_http_url(eff_pm25)
    ) and validated.neighbourhood_air_quality_hexes == 0:
        raise NeighbourhoodSourceError(
            "Remote Defra PCM air-quality feed populated 0 London hexes"
        )
    if (
        ofsted_source is not None
        and (_is_http_url(ofsted_source) or ofsted_source.startswith("r2://"))
        and validated.neighbourhood_school_hexes == 0
    ):
        raise NeighbourhoodSourceError(
            "Remote Ofsted schools feed populated 0 London hexes"
        )
    if has_onspd:
        if 0 in (
            validated.neighbourhood_gp_hexes,
            validated.neighbourhood_hospital_hexes,
        ):
            raise NeighbourhoodSourceError(
                "NHS GP or hospital list populated 0 London hexes"
            )
        eff_ct = (
            council_tax_source
            if council_tax_source is not None
            else DEFAULT_COUNCIL_TAX_URL
        )
        if _is_http_url(eff_ct) and validated.neighbourhood_council_tax_hexes == 0:
            raise NeighbourhoodSourceError(
                "Remote MHCLG Council Tax feed populated 0 London hexes"
            )
        eff_bb = (
            broadband_coverage_source
            if broadband_coverage_source is not None
            else DEFAULT_BROADBAND_COVERAGE_URL
        )
        if _is_http_url(eff_bb) and validated.neighbourhood_broadband_hexes == 0:
            raise NeighbourhoodSourceError(
                "Remote Ofcom broadband coverage feed populated 0 London hexes"
            )


def _parse_explicit_r2_spec(spec: str, *, label: str) -> str | None:
    """Parse an explicit `r2://<key>` specifier without a bare `'r2'` alias.

    Args:
        spec: Raw CLI argument value.
        label: Flag label for error messages.

    Returns:
        Target R2 key/prefix, or None if spec is not an R2 specifier.

    Raises:
        ValueError: If spec is bare `'r2'` or `'r2://'` without a key.
    """
    if spec == "r2":
        raise ValueError(f"Invalid R2 specifier {spec!r} for {label}: use 'r2://<key>'")
    if spec.startswith("r2://"):
        key = spec[len("r2://") :].strip("/")
        if not key:
            raise ValueError(f"Invalid R2 specifier {spec!r} for {label}: missing key")
        return key
    return None


def _is_http_url(spec: str) -> bool:
    """Return True when spec is an HTTP or HTTPS URL."""
    return urlparse(spec).scheme.lower() in {"http", "https"}


def _r2_delay_source_keys(
    store: R2Store,
    r2_key: str,
    *,
    allow_dir: bool,
) -> list[str]:
    """List exact or prefix-matched tabular R2 keys for a delay source."""
    if _r2_key_exists(store, r2_key):
        return [r2_key]
    if allow_dir:
        prefix = f"{r2_key}/"
        matched = sorted(
            key
            for key in store.list_keys(prefix)
            if Path(key).suffix.lower() in _TABULAR_SUFFIXES
        )
        if matched:
            return matched
    return []


def resolve_delay_source(
    *,
    spec: str | None,
    label: str,
    default_filename: str,
    staging_subdir: str,
    staging_dir: Path,
    store: R2Store | None,
    allow_dir: bool = False,
    client: httpx.Client | None = None,
) -> tuple[Path | None, str | None]:
    """Resolve an optional TfL performance dataset from local, HTTP(S), or R2.

    Args:
        spec: Optional local path, `http(s)://` URL, or `r2://<key>` string.
        label: CLI flag name for error messages (e.g. `'--tfl-operated'`).
        default_filename: Fallback filename when a URL omits a tabular suffix.
        staging_subdir: Subdirectory under `staging_dir` for staged downloads.
        staging_dir: Temporary staging directory for downloaded files.
        store: Optional R2Store instance for `r2://` specifiers.
        allow_dir: Whether local directories and R2 prefixes are accepted.
        client: Optional httpx.Client for dependency injection.

    Returns:
        Tuple of `(resolved_local_path, source_label)`, or `(None, None)` when
        `spec` is None or blank.

    Raises:
        ValueError: On invalid specifiers, missing R2 credentials, missing
            objects/files, or unsupported directory inputs.
    """
    if spec is None or not spec.strip():
        return None, None
    cleaned = spec.strip()

    r2_key = _parse_explicit_r2_spec(cleaned, label=label)
    if r2_key is not None:
        if store is None:
            raise ValueError(f"{label} {cleaned!r} requires R2 credentials")
        matched_keys = _r2_delay_source_keys(store, r2_key, allow_dir=allow_dir)
        if not matched_keys:
            raise ValueError(f"{label} not found in R2: {r2_key}")
        dest_root = staging_dir / staging_subdir
        dest_root.mkdir(parents=True, exist_ok=True)
        if len(matched_keys) == 1 and matched_keys[0] == r2_key:
            filename = Path(r2_key).name or default_filename
            if Path(filename).suffix.lower() not in _TABULAR_SUFFIXES:
                filename = default_filename
            target = dest_root / filename
            store.download_file(r2_key, target)
            return target, f"r2:{r2_key}"
        for idx, key in enumerate(matched_keys):
            target = dest_root / f"{idx:04d}_{Path(key).name}"
            store.download_file(key, target)
        return dest_root, f"r2:{r2_key}"

    if _is_http_url(cleaned):
        name = _url_basename(cleaned, default_filename)
        if Path(name).suffix.lower() not in _TABULAR_SUFFIXES:
            name = default_filename
        target = staging_dir / staging_subdir / name
        download_file(cleaned, target, client=client)
        return target, f"url:{name}"

    local_path = Path(cleaned)
    if allow_dir:
        _resolve_tabular_files(local_path, label=label)
        return local_path, f"local:{local_path.name}"
    if not local_path.is_file():
        raise ValueError(f"{label} file does not exist: {local_path}")
    _resolve_tabular_files(local_path, label=label)
    return local_path, f"local:{local_path.name}"


def _resolve_optional_r2_store(
    *,
    store: R2Store | None,
    dry_run: bool,
    require_r2: bool,
) -> R2Store | None:
    """Resolve an R2Store from injection or environment variables.

    Fails fast before large downloads when R2 is required (non-dry-run publish
    or explicit `r2://` inputs). Allows missing R2 credentials during a local
    dry run, logging a warning and skipping optional R2 lookups.
    """
    if store is not None:
        return store
    try:
        return R2Store.from_env()
    except ValueError:
        if not dry_run or require_r2:
            raise
        logger.warning(
            "R2 credentials not configured; running dry-run without R2 "
            "live-delay or latest-artefact lookups."
        )
        return None


def _compare_with_live(
    out_dir: Path,
    folder: str,
    store: R2Store,
    *,
    sources: Mapping[str, str],
    accept: bool,
) -> str:
    """Return what changed from the live map, in Markdown.

    Raises:
        MapChangedError: If too much changed, or the live map can't be read,
            unless `accept` is set.
    """
    problem = "Too much changed from the live map"
    try:
        with tempfile.TemporaryDirectory() as live:
            keys = [
                key
                for key in store.list_keys(f"{folder}/")
                if key.endswith(".bin") and ".compact." not in key
            ]
            if not keys:
                return "\nThere was no live map to compare with.\n"
            for key in keys:
                store.download_file(key, Path(live, Path(key).name))
            passed, changes = check(out_dir, Path(live))
    except Exception as exc:  # Whatever went wrong, this build is unchecked.
        logger.exception("Could not compare the build with the live map")
        problem = "The build could not be compared with the live map"
        passed, changes = False, f"{problem}: {exc}\n"
    if passed or accept:
        return f"\n{changes}"
    used = "\n".join(f"- {name}: `{source}`" for name, source in sources.items())
    raise MapChangedError(
        f"## Not published\n\n{problem}, so the live map stays as it was. If the "
        "changes were meant, accept them with `--accept-changes`, or "
        f"`accept_changes` on GitHub. See section 8 of docs/hosting.md.\n\n{changes}\n"
        f"This build used:\n\n{used}\n"
    )


def _build_manifest_sources(
    *,
    tfl_archive_source: str,
    chosen_weekday: date,
    chosen_saturday: date,
    rail_source: str | None = None,
    live_delays: LiveDelayInputs,
    live_below_threshold: bool,
    ejt_path: Path | None,
    tfl_service_status_source: str | None = None,
    tfl_operated_source: str | None = None,
    resolved_osm: Path | None,
    walks_source: str,
    rents_source: str | None,
    crime_source: str | None = None,
    neighbourhood_source: str | None = None,
) -> dict[str, str]:
    """Assemble the `manifest.json` sources provenance map."""
    sources: dict[str, str] = {
        "tfl_timetable": (
            f"{tfl_archive_source} "
            f"(weekday={chosen_weekday.isoformat()}, "
            f"saturday={chosen_saturday.isoformat()})"
        ),
    }
    if rail_source is not None:
        sources["rail_timetable"] = rail_source
    if live_delays.dates:
        suffix = " [below min samples]" if live_below_threshold else ""
        sources["tfl_live_days"] = (
            f"{len(live_delays.dates)}d "
            f"({live_delays.dates[0].isoformat()}.."
            f"{live_delays.dates[-1].isoformat()}){suffix}"
        )
    else:
        sources["tfl_live_days"] = "0d"
    if ejt_path is not None:
        sources["tfl_ejt"] = ejt_path.name
    if tfl_service_status_source is not None:
        sources["tfl_service_status"] = tfl_service_status_source
    if tfl_operated_source is not None:
        sources["tfl_operated"] = tfl_operated_source
    if resolved_osm is not None:
        sources["osm"] = walks_source
    else:
        sources["walks"] = walks_source
    if rents_source is not None:
        sources["rents"] = rents_source
    if crime_source is not None:
        sources["crime"] = crime_source
    if neighbourhood_source is not None:
        sources["neighbourhood"] = neighbourhood_source
    return sources


def refresh_snapshot(
    *,
    out_dir: Path = DEFAULT_OUT_DIR,
    snapshot_id: str | None = None,
    weekday: date | None = None,
    saturday: date | None = None,
    tfl_archive_path: Path | str | None = None,
    tfl_archive_cache: Path | None = None,
    tfl_archive_url: str = DEFAULT_TFL_ARCHIVE_URL,
    tfl_r2_fallback: str | None = "r2",
    upload_tfl_archive_to_r2: bool = False,
    tfl_r2_key: str = DEFAULT_TFL_R2_FALLBACK_KEY,
    rail_gtfs: str | None = None,
    rail_gtfs_cache: Path | None = None,
    lookback_days: int = DEFAULT_LOOKBACK_DAYS,
    ejt_path: Path | None = None,
    tfl_service_status: str | None = None,
    tfl_operated: str | None = None,
    osm_path: Path | None = None,
    osm_cache: Path | None = None,
    osm_urls: Sequence[str] = DEFAULT_OSM_URLS,
    walks_bin: str | None = None,
    build_cycles: bool = False,
    build_drives: bool = False,
    build_buses: bool = False,
    build_crime: bool = False,
    crime_bin: str | None = None,
    reuse_r2_crime: bool = True,
    police_source: str | None = None,
    population_source: str | None = None,
    crime_cache_dir: Path | None = None,
    crime_months: int = DEFAULT_CRIME_MONTHS,
    build_neighbourhood: bool = False,
    neighbourhood_bin: str | None = None,
    reuse_r2_neighbourhood: bool = True,
    neighbourhood_onspd: str | None = None,
    neighbourhood_ofsted_csv: str | None = None,
    neighbourhood_council_tax_source: str | None = None,
    neighbourhood_no2_source: str | None = None,
    neighbourhood_pm25_source: str | None = None,
    neighbourhood_broadband_coverage_source: str | None = None,
    neighbourhood_broadband_performance_source: str | None = None,
    neighbourhood_cache_dir: Path | None = None,
    rents_bin: str | None = None,
    reuse_r2_rents: bool = True,
    build_rent_trends: bool = False,
    build_rents: bool = False,
    prefix: str = DEFAULT_SNAPSHOT_PREFIX,
    update_latest: bool = False,
    dry_run: bool = False,
    accept_changes: bool = False,
    today: date | None = None,
    built_at_utc: datetime | None = None,
    store: R2Store | None = None,
    client: httpx.Client | None = None,
) -> RefreshResult:
    """Gather inputs, build a validated snapshot bundle, and publish it to R2.

    Args:
        out_dir: Local output directory for the snapshot artefacts.
        snapshot_id: Safe version slug; defaults to today's UTC YYYY-MM-DD.
        weekday: Optional ordinary weekday override (YYYY-MM-DD).
        saturday: Optional ordinary Saturday override (YYYY-MM-DD).
        tfl_archive_path: Optional local path or `r2`/`r2://<key>` specifier
            for the TfL TransXChange zip archive.
        tfl_archive_cache: Optional cache path for the TfL archive download.
        tfl_archive_url: URL for downloading TfL's timetable zip.
        tfl_r2_fallback: Optional R2 fallback specifier (`'r2'`,
            `'r2://<key>'`, or `'none'`; defaults to `'r2'` when R2 is
            configured).
        upload_tfl_archive_to_r2: Upload a validated non-R2 TfL archive to R2
            at `tfl_r2_key` when not running in dry-run mode.
        tfl_r2_key: Target R2 object key for `--upload-tfl-archive-to-r2`
            (default `DEFAULT_TFL_R2_FALLBACK_KEY`).
        rail_gtfs: Optional `latest` or local path of gb-transit's National
            Rail GTFS zip. Leaves rail out when omitted.
        rail_gtfs_cache: Optional file that keeps the last good rail download.
        lookback_days: Days of compacted TfL R2 Parquet data to include.
        ejt_path: Optional TfL EJT CSV/Parquet file for delay priors.
        tfl_service_status: Optional local path, `http(s)://` URL, or
            `r2://<key>` for TfL Trains Service Status Messages.
        tfl_operated: Optional local path, `http(s)://` URL, or `r2://<key>`
            for TfL Service Operated % data.
        osm_path: Optional local OSM PBF/XML file.
        osm_cache: Optional cache path for downloaded Geofabrik OSM PBF.
        osm_urls: URLs of the Geofabrik OSM PBFs to download and join.
        walks_bin: Optional local path to a pre-built `h3_walks.bin` for
            testing (R2 specifiers are rejected).
        build_cycles: Build optional `h3_cycles.bin` cycling access shed from
            the resolved OSM file (incompatible with `walks_bin`).
        build_drives: Build optional `h3_drives.bin` drives to stations outside
            London from the resolved OSM file (incompatible with `walks_bin`).
        build_buses: Build optional `timetable_buses.bin` and
            `h3_walks_buses.bin` from the resolved TfL timetable archive.
        build_crime: Build optional `crime.bin` from `data.police.uk` and ONS
            TS001 (mutually exclusive with `crime_bin`).
        crime_bin: Optional local path or `r2`/`r2://<key>` for `crime.bin`.
        reuse_r2_crime: Preserve `<prefix>/latest/crime.bin` from R2 when
            neither `build_crime` nor `crime_bin` is provided, or as fallback
            on remote crime source failures.
        police_source: Optional Police UK URL, `.zip`, `.csv`, or directory
            for `build_crime`.
        population_source: Optional ONS TS001 URL or `.zip`/`.csv`/`.parquet`
            for `build_crime`.
        crime_cache_dir: Optional local cache directory for `build_crime`
            remote downloads.
        crime_months: Calendar months to aggregate for `build_crime`
            (default `DEFAULT_CRIME_MONTHS`).
        build_neighbourhood: Build optional `neighbourhood.bin` from public
            London datasets (mutually exclusive with `neighbourhood_bin`).
        neighbourhood_bin: Optional local path or `r2`/`r2://<key>` for
            `neighbourhood.bin`.
        reuse_r2_neighbourhood: Preserve `<prefix>/latest/neighbourhood.bin`
            from R2 when neither `build_neighbourhood` nor `neighbourhood_bin`
            is provided, or as fallback on remote source failures.
        neighbourhood_onspd: Optional ONSPD `.zip`/`.csv`/`.parquet` local
            path, `http(s)://` URL, or `r2://<key>` for `build_neighbourhood`,
            or `latest` to find the newest one.
        neighbourhood_ofsted_csv: Optional Ofsted schools CSV local path,
            `http(s)://` URL, or `r2://<key>` for `build_neighbourhood`, or
            `latest` to find the newest one.
        neighbourhood_council_tax_source: Optional MHCLG Council Tax ODS/CSV
            or URL for `build_neighbourhood`.
        neighbourhood_no2_source: Optional Defra NO2 CSV or URL for
            `build_neighbourhood`.
        neighbourhood_pm25_source: Optional Defra PM2.5 CSV or URL for
            `build_neighbourhood`.
        neighbourhood_broadband_coverage_source: Optional Ofcom coverage
            ZIP/CSV or URL for `build_neighbourhood`.
        neighbourhood_broadband_performance_source: Optional Ofcom performance
            ZIP/CSV or URL for `build_neighbourhood`.
        neighbourhood_cache_dir: Optional local cache directory for
            `build_neighbourhood` remote downloads.
        rents_bin: Optional local path or `r2`/`r2://<key>` for `rents.bin`.
        build_rent_trends: Add borough rent changes from ONS, or the last
            published ones when ONS is unavailable (the CLI always does).
        build_rents: Build `rents.bin` from the newest releases, or keep the
            published one if that fails. Needs `build_rent_trends`, which
            downloads the ONS rents, and `neighbourhood_onspd`.
        reuse_r2_rents: Preserve `<prefix>/latest/rents.bin` from R2 when
            `rents_bin` is omitted.
        prefix: R2 key prefix (default `"snapshots"`).
        update_latest: Also upload under `<prefix>/latest/`.
        dry_run: Build and validate locally, returning the upload plan without
            uploading to R2.
        accept_changes: Publish even if too much changed from the live map.
        today: Reference UTC date (defaults to current UTC date).
        built_at_utc: Build timestamp for manifest.json (defaults to now UTC).
        store: Optional pre-built R2Store for dependency injection.
        client: Optional pre-built httpx.Client for dependency injection.

    Returns:
        RefreshResult containing the publish result, chosen dates, live delay
        input stats, and source provenance labels.
    """
    clean_prefix = _normalize_prefix(prefix)
    now_utc = (
        datetime.now(UTC) if built_at_utc is None else built_at_utc.astimezone(UTC)
    )
    ref_today = today if today is not None else now_utc.date()
    resolved_snapshot_id = validate_snapshot_id(
        ref_today.isoformat() if snapshot_id is None else snapshot_id
    )
    if update_latest and resolved_snapshot_id == "latest":
        raise ValueError(
            "snapshotId cannot be 'latest' when --update-latest is enabled"
        )
    if lookback_days < 0:
        raise ValueError(f"lookback_days must be non-negative, got {lookback_days}")
    _validate_date_overrides(weekday, saturday)
    if out_dir.exists() and not out_dir.is_dir():
        raise ValueError(f"--out-dir exists and is not a directory: {out_dir}")
    if tfl_archive_cache is not None and tfl_archive_cache.is_dir():
        raise ValueError(
            f"--tfl-archive-cache is a directory, expected a file: {tfl_archive_cache}"
        )
    if osm_cache is not None and osm_cache.is_dir():
        raise ValueError(f"--osm-cache is a directory, expected a file: {osm_cache}")
    if osm_path is not None and walks_bin is not None:
        raise ValueError("Cannot specify both --osm and --walks-bin")
    if build_cycles and walks_bin is not None:
        raise ValueError(
            "--build-cycles cannot be combined with --walks-bin (requires OSM input)"
        )
    if build_drives and walks_bin is not None:
        raise ValueError(
            "--build-drives cannot be combined with --walks-bin (requires OSM input)"
        )
    if build_buses and walks_bin is not None:
        raise ValueError(
            "--build-buses cannot be combined with --walks-bin (requires OSM input)"
        )
    _parse_tfl_r2_fallback_spec(tfl_r2_fallback)
    resolved_tfl_r2_key = _normalize_tfl_r2_key(tfl_r2_key)
    tfl_archive_spec = (
        tfl_archive_path.strip()
        if isinstance(tfl_archive_path, str)
        else (str(tfl_archive_path) if tfl_archive_path is not None else "")
    ) or None
    tfl_archive_r2_key = (
        _parse_r2_spec(tfl_archive_spec, default_key=DEFAULT_TFL_R2_FALLBACK_KEY)
        if tfl_archive_spec is not None
        else None
    )
    if tfl_archive_spec is not None and tfl_archive_r2_key is None:
        local_tfl_archive = Path(tfl_archive_spec)
        if not local_tfl_archive.is_file():
            raise ValueError(f"TfL archive file does not exist: {local_tfl_archive}")
    if osm_path is not None and not osm_path.is_file():
        raise ValueError(f"OSM file does not exist: {osm_path}")
    if ejt_path is not None and not ejt_path.is_file():
        raise ValueError(f"EJT file does not exist: {ejt_path}")
    if walks_bin is not None:
        _reject_r2_walks_spec(walks_bin)
        local_walks = Path(walks_bin)
        if not local_walks.is_file():
            raise ValueError(f"Walks binary does not exist: {local_walks}")

    service_status_spec = (
        tfl_service_status.strip() if tfl_service_status is not None else ""
    ) or None
    operated_spec = (tfl_operated.strip() if tfl_operated is not None else "") or None

    service_status_r2_key = (
        _parse_explicit_r2_spec(service_status_spec, label="--tfl-service-status")
        if service_status_spec is not None
        else None
    )
    if (
        service_status_spec is not None
        and service_status_r2_key is None
        and not _is_http_url(service_status_spec)
    ):
        _resolve_tabular_files(Path(service_status_spec), label="--tfl-service-status")

    operated_r2_key = (
        _parse_explicit_r2_spec(operated_spec, label="--tfl-operated")
        if operated_spec is not None
        else None
    )
    if (
        operated_spec is not None
        and operated_r2_key is None
        and not _is_http_url(operated_spec)
    ):
        local_operated = Path(operated_spec)
        if not local_operated.is_file():
            raise ValueError(f"--tfl-operated file does not exist: {local_operated}")
        _resolve_tabular_files(local_operated, label="--tfl-operated")

    rents_r2_key = (
        _parse_r2_spec(rents_bin, default_key=f"{clean_prefix}/latest/rents.bin")
        if rents_bin is not None
        else None
    )
    if build_rents and rents_bin is not None:
        raise ValueError("--build-rents cannot be combined with --rents-bin")
    if rents_bin is not None and rents_r2_key is None:
        local_rents = Path(rents_bin)
        if not local_rents.is_file():
            raise ValueError(f"Rents binary does not exist: {local_rents}")

    if build_crime and crime_bin is not None:
        raise ValueError("Cannot specify both --build-crime and --crime-bin")
    if (
        isinstance(crime_months, bool)
        or not isinstance(crime_months, int)
        or crime_months < 1
    ):
        raise ValueError(f"crime_months must be an integer >= 1, got {crime_months!r}")
    if not build_crime and (
        police_source is not None
        or population_source is not None
        or crime_cache_dir is not None
        or crime_months != DEFAULT_CRIME_MONTHS
    ):
        raise ValueError(
            "--police-source, --population-source, --crime-cache-dir, and "
            "--crime-months require --build-crime"
        )
    if build_crime:
        if police_source is not None and not _is_http_url(police_source):
            local_police = Path(police_source)
            if not local_police.exists():
                raise ValueError(f"--police-source does not exist: {local_police}")
            if not local_police.is_file() and not local_police.is_dir():
                raise ValueError(
                    "--police-source is not a regular file or directory: "
                    f"{local_police}"
                )
        if population_source is not None and not _is_http_url(population_source):
            local_population = Path(population_source)
            if not local_population.exists():
                raise ValueError(
                    f"--population-source does not exist: {local_population}"
                )
            if local_population.is_dir():
                raise ValueError(
                    "--population-source is a directory, expected a file: "
                    f"{local_population}"
                )
            if not local_population.is_file():
                raise ValueError(
                    f"--population-source is not a regular file: {local_population}"
                )
        if (
            crime_cache_dir is not None
            and crime_cache_dir.exists()
            and not crime_cache_dir.is_dir()
        ):
            raise ValueError(
                f"--crime-cache-dir exists and is not a directory: {crime_cache_dir}"
            )

    crime_r2_key = (
        _parse_r2_spec(
            crime_bin, default_key=f"{clean_prefix}/latest/{SNAPSHOT_CRIME_FILE}"
        )
        if crime_bin is not None
        else None
    )
    if crime_bin is not None and crime_r2_key is None:
        local_crime = Path(crime_bin)
        if not local_crime.is_file():
            raise ValueError(f"Crime binary does not exist: {local_crime}")

    nb_onspd_spec = (
        neighbourhood_onspd.strip() if neighbourhood_onspd is not None else ""
    ) or None
    nb_ofsted_spec = (
        neighbourhood_ofsted_csv.strip() if neighbourhood_ofsted_csv is not None else ""
    ) or None
    if build_neighbourhood and neighbourhood_bin is not None:
        raise ValueError(
            "Cannot specify both --build-neighbourhood and --neighbourhood-bin"
        )
    if not build_neighbourhood and any(
        val is not None
        for val in (
            nb_onspd_spec,
            nb_ofsted_spec,
            neighbourhood_council_tax_source,
            neighbourhood_no2_source,
            neighbourhood_pm25_source,
            neighbourhood_broadband_coverage_source,
            neighbourhood_broadband_performance_source,
            neighbourhood_cache_dir,
        )
    ):
        raise ValueError(
            "--neighbourhood-onspd, --neighbourhood-ofsted-csv, "
            "--neighbourhood-council-tax-source, "
            "--neighbourhood-no2-source, --neighbourhood-pm25-source, "
            "--neighbourhood-broadband-coverage-source, "
            "--neighbourhood-broadband-performance-source, and "
            "--neighbourhood-cache-dir require --build-neighbourhood"
        )

    nb_onspd_r2_key: str | None = None
    nb_ofsted_r2_key: str | None = None
    if build_neighbourhood:
        if nb_onspd_spec is None:
            explicit_onspd_flags = [
                flag
                for flag, val in (
                    (
                        "--neighbourhood-council-tax-source",
                        neighbourhood_council_tax_source,
                    ),
                    (
                        "--neighbourhood-broadband-coverage-source",
                        neighbourhood_broadband_coverage_source,
                    ),
                    (
                        "--neighbourhood-broadband-performance-source",
                        neighbourhood_broadband_performance_source,
                    ),
                )
                if val is not None
            ]
            if explicit_onspd_flags:
                raise ValueError(
                    "--neighbourhood-onspd is required when specifying "
                    f"{', '.join(explicit_onspd_flags)}"
                )
        else:
            nb_onspd_r2_key = _parse_explicit_r2_spec(
                nb_onspd_spec, label="--neighbourhood-onspd"
            )
            if (
                nb_onspd_r2_key is None
                and nb_onspd_spec != _LATEST
                and not _is_http_url(nb_onspd_spec)
            ):
                local_onspd = Path(nb_onspd_spec)
                if not local_onspd.exists():
                    raise ValueError(
                        f"--neighbourhood-onspd does not exist: {local_onspd}"
                    )
                if local_onspd.is_dir():
                    raise ValueError(
                        "--neighbourhood-onspd is a directory, expected a file: "
                        f"{local_onspd}"
                    )
                if not local_onspd.is_file():
                    raise ValueError(
                        f"--neighbourhood-onspd is not a regular file: {local_onspd}"
                    )
        if nb_ofsted_spec is not None:
            nb_ofsted_r2_key = _parse_explicit_r2_spec(
                nb_ofsted_spec, label="--neighbourhood-ofsted-csv"
            )
            if (
                nb_ofsted_r2_key is None
                and nb_ofsted_spec != _LATEST
                and not _is_http_url(nb_ofsted_spec)
            ):
                local_ofsted = Path(nb_ofsted_spec)
                if not local_ofsted.exists():
                    raise ValueError(
                        f"--neighbourhood-ofsted-csv does not exist: {local_ofsted}"
                    )
                if local_ofsted.is_dir():
                    raise ValueError(
                        "--neighbourhood-ofsted-csv is a directory, expected a "
                        f"file: {local_ofsted}"
                    )
                if not local_ofsted.is_file():
                    raise ValueError(
                        "--neighbourhood-ofsted-csv is not a regular file: "
                        f"{local_ofsted}"
                    )
        for label, src in (
            (
                "--neighbourhood-council-tax-source",
                neighbourhood_council_tax_source,
            ),
            ("--neighbourhood-no2-source", neighbourhood_no2_source),
            ("--neighbourhood-pm25-source", neighbourhood_pm25_source),
            (
                "--neighbourhood-broadband-coverage-source",
                neighbourhood_broadband_coverage_source,
            ),
            (
                "--neighbourhood-broadband-performance-source",
                neighbourhood_broadband_performance_source,
            ),
        ):
            if src is not None and not _is_http_url(src):
                local_src = Path(src)
                if not local_src.exists():
                    raise ValueError(f"{label} does not exist: {local_src}")
                if local_src.is_dir():
                    raise ValueError(
                        f"{label} is a directory, expected a file: {local_src}"
                    )
                if not local_src.is_file():
                    raise ValueError(f"{label} is not a regular file: {local_src}")
        if (
            neighbourhood_cache_dir is not None
            and neighbourhood_cache_dir.exists()
            and not neighbourhood_cache_dir.is_dir()
        ):
            raise ValueError(
                "--neighbourhood-cache-dir exists and is not a directory: "
                f"{neighbourhood_cache_dir}"
            )

    neighbourhood_r2_key = (
        _parse_r2_spec(
            neighbourhood_bin,
            default_key=f"{clean_prefix}/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}",
        )
        if neighbourhood_bin is not None
        else None
    )
    if neighbourhood_bin is not None and neighbourhood_r2_key is None:
        local_nb = Path(neighbourhood_bin)
        if not local_nb.is_file():
            raise ValueError(f"Neighbourhood binary does not exist: {local_nb}")

    active_store = _resolve_optional_r2_store(
        store=store,
        dry_run=dry_run,
        require_r2=(
            tfl_archive_r2_key is not None
            or upload_tfl_archive_to_r2
            or rents_r2_key is not None
            or crime_r2_key is not None
            or neighbourhood_r2_key is not None
            or nb_onspd_r2_key is not None
            or nb_ofsted_r2_key is not None
            or service_status_r2_key is not None
            or operated_r2_key is not None
        ),
    )
    if (
        rents_r2_key is not None
        and active_store is not None
        and not _r2_key_exists(active_store, rents_r2_key)
    ):
        raise ValueError(f"Rents binary not found in R2: {rents_r2_key}")
    if (
        crime_r2_key is not None
        and active_store is not None
        and not _r2_key_exists(active_store, crime_r2_key)
    ):
        raise ValueError(f"Crime binary not found in R2: {crime_r2_key}")
    if (
        neighbourhood_r2_key is not None
        and active_store is not None
        and not _r2_key_exists(active_store, neighbourhood_r2_key)
    ):
        raise ValueError(
            f"Neighbourhood binary not found in R2: {neighbourhood_r2_key}"
        )
    if (
        nb_onspd_r2_key is not None
        and active_store is not None
        and not _r2_key_exists(active_store, nb_onspd_r2_key)
    ):
        raise ValueError(f"--neighbourhood-onspd not found in R2: {nb_onspd_r2_key}")
    if (
        nb_ofsted_r2_key is not None
        and active_store is not None
        and not _r2_key_exists(active_store, nb_ofsted_r2_key)
    ):
        raise ValueError(
            f"--neighbourhood-ofsted-csv not found in R2: {nb_ofsted_r2_key}"
        )
    if (
        service_status_r2_key is not None
        and active_store is not None
        and not _r2_delay_source_keys(
            active_store, service_status_r2_key, allow_dir=True
        )
    ):
        raise ValueError(
            f"--tfl-service-status not found in R2: {service_status_r2_key}"
        )
    if (
        operated_r2_key is not None
        and active_store is not None
        and not _r2_delay_source_keys(active_store, operated_r2_key, allow_dir=False)
    ):
        raise ValueError(f"--tfl-operated not found in R2: {operated_r2_key}")

    with tempfile.TemporaryDirectory(prefix="snapshot-refresh-") as tmp_name:
        staging_dir = Path(tmp_name)

        resolved_tfl_archive, tfl_archive_source = resolve_tfl_archive(
            archive_path=tfl_archive_spec,
            archive_cache_path=tfl_archive_cache,
            archive_url=tfl_archive_url,
            staging_dir=staging_dir,
            tfl_r2_fallback=tfl_r2_fallback,
            store=active_store,
            client=client,
        )

        rail_feed: Path | None = None
        rail_source: str | None = None
        if rail_gtfs is not None:
            rail_feed, rail_source = resolve_rail_feed(
                rail_gtfs,
                cache_path=rail_gtfs_cache,
                staging_dir=staging_dir,
                today=ref_today,
                client=client,
            )

        chosen_weekday, chosen_saturday, skipped_modes = select_target_dates(
            resolved_tfl_archive,
            today=ref_today,
            weekday_override=weekday,
            saturday_override=saturday,
            rail_feed=rail_feed,
            # Dates or a copy named by hand were chosen on purpose, such as to
            # rebuild an old map.
            stored_copy=(
                tfl_archive_spec is None
                and tfl_archive_source.startswith("r2://")
                and (weekday is None or saturday is None)
            ),
        )

        if active_store is not None and lookback_days > 0:
            live_delays = pull_tfl_daily_parquets(
                active_store,
                staging_dir=staging_dir,
                reference_date=ref_today,
                lookback_days=lookback_days,
            )
        else:
            live_delays = LiveDelayInputs(
                statuses_path=None,
                arrivals_path=None,
                status_files=0,
                arrival_files=0,
                status_rows=0,
                arrival_rows=0,
                dates=(),
            )

        resolved_service_status, service_status_source = resolve_delay_source(
            spec=service_status_spec,
            label="--tfl-service-status",
            default_filename="tfl_service_status.csv",
            staging_subdir="tfl_service_status",
            staging_dir=staging_dir,
            store=active_store,
            allow_dir=True,
            client=client,
        )
        resolved_operated, operated_source = resolve_delay_source(
            spec=operated_spec,
            label="--tfl-operated",
            default_filename="tfl_operated.csv",
            staging_subdir="tfl_operated",
            staging_dir=staging_dir,
            store=active_store,
            allow_dir=False,
            client=client,
        )

        resolved_osm, resolved_walks_bin, walks_source = resolve_walks_input(
            osm_path=osm_path,
            osm_cache_path=osm_cache,
            osm_urls=osm_urls,
            walks_bin=walks_bin,
            staging_dir=staging_dir,
            client=client,
        )

        resolved_rents_bin, rents_source = resolve_rents_input(
            rents_bin=rents_bin,
            reuse_r2_rents=reuse_r2_rents,
            prefix=clean_prefix,
            staging_dir=staging_dir,
            store=active_store,
        )

        ons_workbook = staging_dir / "ons_rents.xlsx"
        rent_trends = (
            resolve_rent_trends(
                prefix=clean_prefix,
                staging_dir=staging_dir,
                store=active_store,
                client=client,
                workbook_path=ons_workbook,
            )
            if build_rent_trends
            else None
        )

        resolved_crime_bin, crime_source = resolve_crime_input(
            build_crime=build_crime,
            crime_bin=crime_bin,
            reuse_r2_crime=reuse_r2_crime,
            prefix=clean_prefix,
            staging_dir=staging_dir,
            store=active_store,
        )

        resolved_neighbourhood_bin, neighbourhood_manifest_source = (
            resolve_neighbourhood_input(
                build_neighbourhood=build_neighbourhood,
                neighbourhood_bin=neighbourhood_bin,
                reuse_r2_neighbourhood=reuse_r2_neighbourhood,
                prefix=clean_prefix,
                staging_dir=staging_dir,
                store=active_store,
            )
        )

        has_live_inputs = (
            live_delays.statuses_path is not None
            or live_delays.arrivals_path is not None
        )
        has_historical_delays = any(
            p is not None
            for p in (ejt_path, resolved_service_status, resolved_operated)
        )

        active_build_neighbourhood = build_neighbourhood
        active_neighbourhood_bin = resolved_neighbourhood_bin
        active_neighbourhood_manifest_source = neighbourhood_manifest_source
        resolved_nb_onspd: Path | None = None
        resolved_nb_ofsted: str | Path | None = None
        # Name the files behind neighbourhood.bin, so that a later refresh
        # never goes back to older ones.
        old_manifest = _read_published_manifest(clean_prefix, staging_dir, active_store)
        old_files = published_files(old_manifest)
        found_files: dict[str, DataFile] = {}
        kept_broadband = False
        # An unnamed published file came from an older snapshot or a manual
        # link, so it may be newer than the one in the code. Keep it if there
        # is one, unless a newest file can be used.
        can_keep_published = (
            reuse_r2_neighbourhood
            and active_store is not None
            and _r2_key_exists(
                active_store, f"{clean_prefix}/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}"
            )
        )

        def _fallback_neighbourhood(exc: Exception) -> None:
            nonlocal active_build_neighbourhood
            nonlocal active_neighbourhood_bin
            nonlocal active_neighbourhood_manifest_source
            nonlocal resolved_nb_onspd
            nonlocal resolved_nb_ofsted
            if reuse_r2_neighbourhood:
                logger.warning(
                    "Building fresh neighbourhood.bin failed (%s); falling "
                    "back to existing R2 neighbourhood.bin if available.",
                    exc,
                )
            else:
                logger.warning(
                    "Building fresh neighbourhood.bin failed (%s); omitting "
                    "neighbourhood.bin (--no-reuse-r2-neighbourhood disables "
                    "R2 fallback).",
                    exc,
                )
            active_build_neighbourhood = False
            resolved_nb_onspd = None
            resolved_nb_ofsted = None
            (
                active_neighbourhood_bin,
                active_neighbourhood_manifest_source,
            ) = resolve_neighbourhood_input(
                build_neighbourhood=False,
                neighbourhood_bin=None,
                reuse_r2_neighbourhood=reuse_r2_neighbourhood,
                prefix=clean_prefix,
                staging_dir=staging_dir,
                store=active_store,
            )

        if active_build_neighbourhood:
            if nb_onspd_spec is not None:
                resolve_onspd = partial(
                    _resolve_neighbourhood_onspd,
                    r2_key=nb_onspd_r2_key,
                    cache_dir=neighbourhood_cache_dir,
                    staging_dir=staging_dir,
                    store=active_store,
                    client=client,
                )
                try:
                    if nb_onspd_spec == _LATEST:
                        found_files["onspd"], resolved_nb_onspd = resolve_newest(
                            "onspd",
                            partial(resolve_onspd, newest=True),
                            published=old_files.get("onspd"),
                            today=ref_today,
                            client=client,
                            allow_known=not can_keep_published,
                        )
                    else:
                        resolved_nb_onspd = resolve_onspd(spec=nb_onspd_spec)
                except NeighbourhoodSourceError as exc:
                    _fallback_neighbourhood(exc)
            else:
                logger.warning(
                    "--neighbourhood-onspd omitted; skipping borough, "
                    "outcode, council tax, broadband, GP, and hospital "
                    "layers in neighbourhood.bin."
                )

        # Build rents before the large sources below fill the memory.
        built_rents = False
        if build_rents:
            new_rents = staging_dir / "new_rents.bin"
            try:
                if resolved_nb_onspd is None or not ons_workbook.exists():
                    raise ValueError("no ONS postcodes or no ONS rents")
                try:
                    old_month = parse_rent_trends(old_manifest["rentTrends"])["month"]
                except KeyError, TypeError, ValueError:
                    old_month = ""
                rents_source = build_newest_rents(
                    new_rents,
                    workbook=ons_workbook,
                    onspd=resolved_nb_onspd,
                    published=resolved_rents_bin,
                    published_month=old_month,
                    today=ref_today,
                    client=client,
                )
                resolved_rents_bin = new_rents
                built_rents = True
            # Catch everything, because old rents are better than no new map.
            except Exception as exc:
                logger.warning(
                    "Could not build new rents: %s. %s",
                    exc,
                    "Keeping the published ones, and leaving areas without one blank."
                    if resolved_rents_bin is not None
                    else "None are published, so the map has no rents.",
                )
                if resolved_rents_bin is not None:
                    rents_source = _KEPT

        effective_nb_cache_dir = neighbourhood_cache_dir
        if active_build_neighbourhood and nb_ofsted_spec is not None:
            if effective_nb_cache_dir is None:
                effective_nb_cache_dir = staging_dir / "neighbourhood_cache"
            resolve_ofsted = partial(
                _resolve_neighbourhood_ofsted,
                r2_key=nb_ofsted_r2_key,
                onspd_path=resolved_nb_onspd,
                cache_dir=effective_nb_cache_dir,
                staging_dir=staging_dir,
                store=active_store,
                client=client,
            )
            try:
                if nb_ofsted_spec == _LATEST:
                    found_files["ofsted"], resolved_nb_ofsted = resolve_newest(
                        "ofsted",
                        partial(resolve_ofsted, newest=True),
                        published=old_files.get("ofsted"),
                        today=ref_today,
                        client=client,
                        allow_known=not can_keep_published,
                    )
                    nb_ofsted_spec = found_files["ofsted"].url
                else:
                    resolved_nb_ofsted = resolve_ofsted(spec=nb_ofsted_spec)
            except NeighbourhoodSourceError as exc:
                _fallback_neighbourhood(exc)

        if active_build_neighbourhood and _has_remote_neighbourhood_sources(
            has_onspd=resolved_nb_onspd is not None,
            ofsted_source=nb_ofsted_spec,
            council_tax_source=neighbourhood_council_tax_source,
            no2_source=neighbourhood_no2_source,
            pm25_source=neighbourhood_pm25_source,
            broadband_coverage_source=neighbourhood_broadband_coverage_source,
            broadband_performance_source=(neighbourhood_broadband_performance_source),
        ):
            if effective_nb_cache_dir is None:
                effective_nb_cache_dir = staging_dir / "neighbourhood_cache"
            try:
                _prewarm_remote_neighbourhood_sources(
                    has_onspd=resolved_nb_onspd is not None,
                    council_tax_source=neighbourhood_council_tax_source,
                    no2_source=neighbourhood_no2_source,
                    pm25_source=neighbourhood_pm25_source,
                    broadband_performance_source=(
                        neighbourhood_broadband_performance_source
                    ),
                    cache_dir=effective_nb_cache_dir,
                    client=client,
                )
                if resolved_nb_onspd is not None:
                    broadband = _resolve_broadband_coverage(
                        neighbourhood_broadband_coverage_source,
                        published_key=(
                            f"{clean_prefix}/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}"
                            if can_keep_published
                            else None
                        ),
                        staging_dir=staging_dir,
                        store=active_store,
                        cache_dir=effective_nb_cache_dir,
                        client=client,
                    )
                    kept_broadband = (
                        broadband != neighbourhood_broadband_coverage_source
                    )
                    neighbourhood_broadband_coverage_source = broadband
            except NeighbourhoodSourceError as exc:
                _fallback_neighbourhood(exc)

        active_build_crime = build_crime
        active_crime_bin = resolved_crime_bin
        active_crime_source = crime_source
        preloaded_crime_inputs: CrimeSourceData | None = None

        def _fallback_crime(exc: CrimeSourceError) -> None:
            nonlocal active_build_crime, active_crime_bin, active_crime_source
            if reuse_r2_crime:
                logger.warning(
                    "Building fresh crime.bin failed (%s); falling back to "
                    "existing R2 crime.bin if available.",
                    exc,
                )
            else:
                logger.warning(
                    "Building fresh crime.bin failed (%s); omitting "
                    "crime.bin (--no-reuse-r2-crime disables R2 fallback).",
                    exc,
                )
            active_build_crime = False
            active_crime_bin, active_crime_source = resolve_crime_input(
                build_crime=False,
                crime_bin=None,
                reuse_r2_crime=reuse_r2_crime,
                prefix=clean_prefix,
                staging_dir=staging_dir,
                store=active_store,
            )

        if active_build_crime:
            effective_police_source = (
                police_source if police_source is not None else DEFAULT_POLICE_URL
            )
            police_is_remote = _is_http_url(effective_police_source)
            try:
                preloaded_crime_inputs = load_crime_inputs(
                    police_source=effective_police_source,
                    population_source=(
                        population_source
                        if population_source is not None
                        else DEFAULT_POPULATION_URL
                    ),
                    months=crime_months,
                    cache_dir=crime_cache_dir,
                    client=client,
                )
                if police_is_remote:
                    has_residential = any(
                        viol + asb + burg + veh > 0
                        for _, viol, asb, burg, veh in (
                            preloaded_crime_inputs.lsoa_counts.values()
                        )
                    )
                    if not has_residential:
                        raise CrimeSourceError(
                            f"Remote police crime feed {effective_police_source} "
                            "contains zero residential-category crime rows"
                        )
                    has_london_point = any(
                        _LONDON_CRIME_MIN_LAT <= lat <= _LONDON_CRIME_MAX_LAT
                        and _LONDON_CRIME_MIN_LON <= lon <= _LONDON_CRIME_MAX_LON
                        for _, lat, lon in preloaded_crime_inputs.unique_points
                    )
                    if not has_london_point:
                        raise CrimeSourceError(
                            f"Remote police crime feed {effective_police_source} "
                            "contains no coordinates within Greater London bounds"
                        )
            except CrimeSourceError as exc:
                _fallback_crime(exc)

        active_ejt = ejt_path
        active_service_status = resolved_service_status
        active_operated = resolved_operated
        active_live_statuses = live_delays.statuses_path
        active_live_arrivals = live_delays.arrivals_path
        active_service_status_source = service_status_source
        active_operated_source = operated_source
        live_below_threshold = False

        while True:
            sources = _build_manifest_sources(
                tfl_archive_source=tfl_archive_source,
                chosen_weekday=chosen_weekday,
                chosen_saturday=chosen_saturday,
                rail_source=rail_source,
                live_delays=live_delays,
                live_below_threshold=live_below_threshold,
                ejt_path=active_ejt,
                tfl_service_status_source=active_service_status_source,
                tfl_operated_source=active_operated_source,
                resolved_osm=resolved_osm,
                walks_source=walks_source,
                rents_source=rents_source,
                crime_source=active_crime_source,
                neighbourhood_source=active_neighbourhood_manifest_source,
            )
            if active_build_neighbourhood:
                nb_files = found_files
            elif active_neighbourhood_manifest_source == (
                f"r2:{clean_prefix}/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}"
            ):
                nb_files = old_files
            else:
                nb_files = {}
            sources |= {name: str(file) for name, file in nb_files.items()}
            if active_build_neighbourhood and kept_broadband:
                sources["broadband"] = _KEPT
            try:
                built_snapshot = build_snapshot(
                    out_dir=out_dir,
                    tfl_archive_path=resolved_tfl_archive,
                    rail_gtfs_path=rail_feed,
                    weekday=chosen_weekday,
                    saturday=chosen_saturday,
                    include_trams="tram" not in skipped_modes,
                    include_river_bus="river_bus" not in skipped_modes,
                    ejt_path=active_ejt,
                    tfl_service_status_path=active_service_status,
                    tfl_operated_path=active_operated,
                    tfl_statuses_path=active_live_statuses,
                    tfl_arrivals_path=active_live_arrivals,
                    osm_path=resolved_osm,
                    walks_bin_path=resolved_walks_bin,
                    build_cycles=build_cycles,
                    build_drives=build_drives,
                    build_buses=build_buses,
                    build_crime=active_build_crime,
                    crime_bin_path=active_crime_bin,
                    police_source=police_source if active_build_crime else None,
                    population_source=(
                        population_source if active_build_crime else None
                    ),
                    crime_cache_dir=crime_cache_dir if active_build_crime else None,
                    crime_months=(
                        crime_months if active_build_crime else DEFAULT_CRIME_MONTHS
                    ),
                    crime_inputs=(
                        preloaded_crime_inputs if active_build_crime else None
                    ),
                    crime_client=client if active_build_crime else None,
                    build_neighbourhood=active_build_neighbourhood,
                    neighbourhood_bin_path=active_neighbourhood_bin,
                    neighbourhood_onspd_path=(
                        resolved_nb_onspd if active_build_neighbourhood else None
                    ),
                    neighbourhood_ofsted_source=(
                        resolved_nb_ofsted if active_build_neighbourhood else None
                    ),
                    neighbourhood_council_tax_source=(
                        neighbourhood_council_tax_source
                        if active_build_neighbourhood
                        else None
                    ),
                    neighbourhood_no2_source=(
                        neighbourhood_no2_source if active_build_neighbourhood else None
                    ),
                    neighbourhood_pm25_source=(
                        neighbourhood_pm25_source
                        if active_build_neighbourhood
                        else None
                    ),
                    neighbourhood_broadband_coverage_source=(
                        neighbourhood_broadband_coverage_source
                        if active_build_neighbourhood
                        else None
                    ),
                    neighbourhood_broadband_performance_source=(
                        neighbourhood_broadband_performance_source
                        if active_build_neighbourhood
                        else None
                    ),
                    neighbourhood_cache_dir=(
                        effective_nb_cache_dir if active_build_neighbourhood else None
                    ),
                    neighbourhood_client=(
                        client if active_build_neighbourhood else None
                    ),
                    rents_bin_path=resolved_rents_bin,
                    trim_rents=built_rents,
                    rent_trends=rent_trends,
                    snapshot_id=resolved_snapshot_id,
                    sources=sources,
                    built_at_utc=now_utc,
                )
                if active_build_neighbourhood:
                    try:
                        _validate_remote_neighbourhood_result(
                            built_snapshot,
                            has_onspd=resolved_nb_onspd is not None,
                            ofsted_source=nb_ofsted_spec,
                            council_tax_source=neighbourhood_council_tax_source,
                            no2_source=neighbourhood_no2_source,
                            pm25_source=neighbourhood_pm25_source,
                            broadband_coverage_source=(
                                neighbourhood_broadband_coverage_source
                            ),
                        )
                    except NeighbourhoodSourceError:
                        (out_dir / SNAPSHOT_NEIGHBOURHOOD_FILE).unlink(missing_ok=True)
                        (out_dir / SNAPSHOT_PLACES_FILE).unlink(missing_ok=True)
                        raise
                break
            except NeighbourhoodSourceError as exc:
                if not active_build_neighbourhood:
                    raise
                _fallback_neighbourhood(exc)
            except CrimeSourceError as exc:
                # Police forces outside London load only once the map's areas
                # are known.
                if not active_build_crime:
                    raise
                _fallback_crime(exc)
            except ValueError as exc:
                if (
                    active_build_neighbourhood
                    and _has_remote_neighbourhood_sources(
                        has_onspd=resolved_nb_onspd is not None,
                        ofsted_source=nb_ofsted_spec,
                        council_tax_source=neighbourhood_council_tax_source,
                        no2_source=neighbourhood_no2_source,
                        pm25_source=neighbourhood_pm25_source,
                        broadband_coverage_source=(
                            neighbourhood_broadband_coverage_source
                        ),
                        broadband_performance_source=(
                            neighbourhood_broadband_performance_source
                        ),
                    )
                    and "neighbourhood.bin contains 0 served hexes" in str(exc)
                ):
                    _fallback_neighbourhood(exc)
                    continue
                if (
                    live_below_threshold
                    or has_historical_delays
                    or not has_live_inputs
                    or "No delay profiles produced" not in str(exc)
                ):
                    raise
                logger.warning(
                    "Live TfL Parquet files have not yet reached minimum sample "
                    "thresholds for any (line, window); using only the built-in "
                    "Bus, Tram, and River Bus profiles for modes that run.",
                )
                live_below_threshold = True
                active_ejt = None
                active_service_status = None
                active_operated = None
                active_live_statuses = None
                active_live_arrivals = None
                active_service_status_source = None
                active_operated_source = None

        changes = ""
        if update_latest and active_store is not None:
            changes = _compare_with_live(
                out_dir,
                f"{clean_prefix}/{_LATEST}",
                active_store,
                sources=sources,
                accept=accept_changes or dry_run,
            )
        publish_result = publish_snapshot(
            snapshot_dir=out_dir,
            prefix=clean_prefix,
            update_latest=update_latest,
            dry_run=dry_run,
            store=active_store,
        )

        uploaded_tfl_r2_key: str | None = None
        tfl_archive_r2_upload_error: str | None = None
        if upload_tfl_archive_to_r2:
            if tfl_archive_source.startswith("r2://"):
                logger.info(
                    "Skipping TfL archive R2 mirror upload because archive "
                    "came from R2 (%s).",
                    tfl_archive_source,
                )
            elif dry_run:
                logger.info(
                    "Dry run: skipping TfL archive R2 mirror upload to r2://%s.",
                    resolved_tfl_r2_key,
                )
            else:
                assert active_store is not None
                try:
                    logger.info(
                        "Uploading TfL archive mirror to r2://%s.",
                        resolved_tfl_r2_key,
                    )
                    active_store.upload_file(
                        resolved_tfl_archive,
                        resolved_tfl_r2_key,
                        content_type="application/zip",
                    )
                    uploaded_tfl_r2_key = resolved_tfl_r2_key
                except (
                    BotoCoreError,
                    ClientError,
                    S3UploadFailedError,
                    OSError,
                    RuntimeError,
                ) as exc:
                    tfl_archive_r2_upload_error = f"r2://{resolved_tfl_r2_key}: {exc}"
                    logger.warning(
                        "Snapshot published, but optional TfL archive R2 "
                        "mirror upload to r2://%s failed: %s",
                        resolved_tfl_r2_key,
                        exc,
                    )

    final_crime_source = (
        active_crime_source
        if active_crime_source is not None
        else publish_result.snapshot.manifest.sources.get("crime")
    )
    if publish_result.snapshot.manifest.has_neighbourhood:
        final_neighbourhood_source = (
            "built" if active_build_neighbourhood else "preserved"
        )
    else:
        final_neighbourhood_source = "omitted"
    return RefreshResult(
        publish_result=publish_result,
        weekday=chosen_weekday,
        saturday=chosen_saturday,
        live_delays=live_delays,
        tfl_archive_source=tfl_archive_source,
        walks_source=walks_source,
        rents_source=rents_source,
        tfl_service_status_source=service_status_source,
        tfl_operated_source=operated_source,
        crime_source=final_crime_source,
        neighbourhood_source=final_neighbourhood_source,
        tfl_archive_r2_uploaded_key=uploaded_tfl_r2_key,
        tfl_archive_r2_upload_error=tfl_archive_r2_upload_error,
        changes=changes,
    )


def format_markdown_summary(result: RefreshResult) -> str:
    """Format a concise Markdown summary suitable for `$GITHUB_STEP_SUMMARY`.

    Args:
        result: Completed RefreshResult from `refresh_snapshot`.

    Returns:
        GitHub-Flavored Markdown summary string ending with a newline.
    """
    publish = result.publish_result
    snapshot = publish.snapshot
    manifest = snapshot.manifest
    mode_label = "Dry Run" if publish.dry_run else "Published"

    if result.live_delays.dates:
        live_summary = (
            f"{len(result.live_delays.dates)} days "
            f"({result.live_delays.dates[0].isoformat()} to "
            f"{result.live_delays.dates[-1].isoformat()}; "
            f"{result.live_delays.status_files} status files / "
            f"{result.live_delays.status_rows:,} rows, "
            f"{result.live_delays.arrival_files} arrival files / "
            f"{result.live_delays.arrival_rows:,} rows)"
        )
    else:
        live_summary = "none (0 daily files)"

    crime_source = result.crime_source or manifest.sources.get("crime")
    if manifest.has_crime:
        crime_source_suffix = (
            f"; source: `{crime_source}`" if crime_source is not None else ""
        )
        crime_summary_row = (
            f"| Crime H3 hexes | {snapshot.crime_served_hexes:,}/"
            f"{snapshot.crime_num_hexes:,} "
            f"({snapshot.crime_months_covered}m ending "
            f"{format_year_month(snapshot.crime_latest_year_month)})"
            f"{crime_source_suffix} |"
        )
    elif crime_source is None or crime_source == "omitted":
        crime_summary_row = (
            f"| Crime H3 hexes | omitted (`{SNAPSHOT_CRIME_FILE}` not bundled) |"
        )
    else:
        crime_summary_row = (
            f"| Crime H3 hexes | omitted (`{SNAPSHOT_CRIME_FILE}`; `{crime_source}`) |"
        )

    nb_manifest_source = manifest.sources.get("neighbourhood")
    if manifest.has_neighbourhood:
        nb_source = (
            f"{result.neighbourhood_source}, `{nb_manifest_source}`"
            if nb_manifest_source
            else result.neighbourhood_source
        )
        neighbourhood_summary_row = (
            f"| Neighbourhood H3 hexes | {snapshot.neighbourhood_served_hexes:,}/"
            f"{snapshot.neighbourhood_num_hexes:,}; source: {nb_source} |"
        )
    else:
        neighbourhood_summary_row = (
            f"| Neighbourhood H3 hexes | omitted "
            f"(`{SNAPSHOT_NEIGHBOURHOOD_FILE}` not bundled) |"
        )

    tfl_mirror_summary_rows: tuple[str, ...] = ()
    if result.tfl_archive_r2_uploaded_key is not None:
        tfl_mirror_summary_rows = (
            "| TfL archive mirror | uploaded to "
            f"`r2://{result.tfl_archive_r2_uploaded_key}` |",
        )
    elif result.tfl_archive_r2_upload_error is not None:
        safe_mirror_error = " ".join(
            result.tfl_archive_r2_upload_error.split()
        ).replace("|", "/")
        tfl_mirror_summary_rows = (
            f"| TfL archive mirror | upload failed ({safe_mirror_error}) |",
        )

    lines: list[str] = [
        f"## Snapshot Refresh ({mode_label}): `{manifest.snapshot_id}`",
        "",
        "| Metric | Value |",
        "| --- | --- |",
        f"| Snapshot ID | `{manifest.snapshot_id}` |",
        f"| Built at (UTC) | `{manifest.built_at_utc}` |",
        f"| Modes | {', '.join(manifest.modes)} |",
        (
            f"| Timetable dates | weekday `{result.weekday.isoformat()}`, "
            f"Saturday `{result.saturday.isoformat()}` |"
        ),
        f"| TfL archive | `{result.tfl_archive_source}` |",
        *tfl_mirror_summary_rows,
        f"| Live TfL data | {live_summary} |",
        f"| Stations | {manifest.stations:,} |",
        f"| H3 hexes | {manifest.hexes:,} ({snapshot.walks_num_edges:,} walk edges) |",
        *(
            (
                f"| Cycle H3 hexes | {snapshot.cycles_num_hexes:,} "
                f"({snapshot.cycles_num_edges:,} cycle edges) |",
            )
            if manifest.has_cycles
            else ()
        ),
        *(
            (
                f"| Drive H3 hexes | {snapshot.drives_num_hexes:,} "
                f"({snapshot.drives_num_edges:,} drive edges) |",
            )
            if manifest.has_drives
            else ()
        ),
        *(
            (
                f"| Bus H3 clusters | "
                f"{snapshot.buses_num_stations - snapshot.walks_num_stations:,} "
                f"({snapshot.buses_num_hexes:,} H3 hexes, "
                f"{snapshot.buses_num_edges:,} walk edges) |",
            )
            if manifest.has_buses
            else ()
        ),
        f"| Delay profiles | {manifest.delay_profiles:,} |",
        f"| Rent hexes | {snapshot.rents_num_hexes:,} |",
        f"| Rents and sold prices | {manifest.sources.get('rents', 'omitted')} |",
        f"| Rent trends | {manifest.sources.get('rent_trends', 'omitted')} |",
        crime_summary_row,
        neighbourhood_summary_row,
        *(
            (f"| Broadband | {manifest.sources['broadband']} |",)
            if "broadband" in manifest.sources
            else ()
        ),
        (
            f"| Total size | {snapshot.total_bytes:,} bytes "
            f"({snapshot.total_bytes / 1024:.1f} KiB) |"
        ),
        "",
        "### Artefacts",
        "",
        "| File | Bytes | KiB | SHA-256 |",
        "| --- | ---: | ---: | --- |",
    ]
    for filename in _ordered_snapshot_files(snapshot.files):
        info = snapshot.files[filename]
        lines.append(
            f"| `{filename}` | {info.size_bytes:,} | "
            f"{info.size_bytes / 1024:.1f} | `{info.sha256[:12]}` |"
        )

    r2_heading = (
        "### Planned R2 Uploads (Dry Run)"
        if publish.dry_run
        else "### Uploaded R2 Objects"
    )
    lines.extend(
        [
            "",
            r2_heading,
            "",
            "| R2 Key | Bytes | Cache-Control |",
            "| --- | ---: | --- |",
        ]
    )
    for item in publish.uploads:
        lines.append(f"| `{item.key}` | {item.size_bytes:,} | `{item.cache_control}` |")

    return "\n".join(lines) + "\n"


def build_parser() -> argparse.ArgumentParser:
    """Build the CLI argument parser for `refresh_snapshot.py`.

    Returns:
        Configured ArgumentParser instance.
    """
    parser = argparse.ArgumentParser(
        prog="refresh_snapshot.py",
        description=(
            "Gather TfL timetables, live R2 delay Parquet files, OSM/walks, "
            "and optional R2 rents to build and publish a v1 routing snapshot."
        ),
    )
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=DEFAULT_OUT_DIR,
        help=f"Output directory for snapshot artefacts (default: {DEFAULT_OUT_DIR}).",
    )
    parser.add_argument(
        "--snapshot-id",
        type=str,
        default=None,
        help="Snapshot identifier slug (defaults to today UTC YYYY-MM-DD).",
    )
    parser.add_argument(
        "--weekday",
        type=_parse_iso_date,
        default=None,
        help="Ordinary weekday override (YYYY-MM-DD); auto-selected if omitted.",
    )
    parser.add_argument(
        "--saturday",
        type=_parse_iso_date,
        default=None,
        help="Ordinary Saturday override (YYYY-MM-DD); auto-selected if omitted.",
    )
    parser.add_argument(
        "--tfl-archive",
        type=str,
        default=None,
        help=(
            "TfL journey-planner-timetables.zip archive: local path, 'r2' "
            f"({DEFAULT_TFL_R2_FALLBACK_KEY}), or 'r2://<key>'."
        ),
    )
    parser.add_argument(
        "--tfl-archive-cache",
        type=Path,
        default=None,
        help="Optional local cache path for the downloaded TfL archive.",
    )
    parser.add_argument(
        "--tfl-archive-url",
        type=str,
        default=DEFAULT_TFL_ARCHIVE_URL,
        help=f"TfL timetable archive URL (default: {DEFAULT_TFL_ARCHIVE_URL}).",
    )
    parser.add_argument(
        "--tfl-r2-fallback",
        type=str,
        default=None,
        help=(
            "R2 fallback specifier when --tfl-archive-url fails: 'r2', "
            "'r2://<key>', or 'none' to disable (defaults to "
            "R2_TFL_ARCHIVE_KEY env var or 'r2' when R2 is configured)."
        ),
    )
    parser.add_argument(
        "--upload-tfl-archive-to-r2",
        action="store_true",
        help=(
            "Upload a validated non-R2 TfL archive ZIP to R2 at --tfl-r2-key "
            "after snapshot validation (skipped when sourced from R2 or on "
            "--dry-run)."
        ),
    )
    parser.add_argument(
        "--tfl-r2-key",
        type=str,
        default=None,
        help=(
            "Destination R2 object key for --upload-tfl-archive-to-r2 "
            "(defaults to R2_TFL_ARCHIVE_KEY env var or "
            f"{DEFAULT_TFL_R2_FALLBACK_KEY})."
        ),
    )
    parser.add_argument(
        "--rail-gtfs",
        type=str,
        default=None,
        help=(
            "Add the Elizabeth line, Overground and National Rail from "
            "gb-transit: 'latest' or a local zip path (default: leave out). "
            "Permission to republish this timetable has not been confirmed."
        ),
    )
    parser.add_argument(
        "--rail-gtfs-cache",
        type=Path,
        default=None,
        help="Optional file that keeps the last good rail download as a fallback.",
    )
    parser.add_argument(
        "--lookback-days",
        type=_parse_non_negative_int,
        default=DEFAULT_LOOKBACK_DAYS,
        help=(
            "Days of compacted TfL daily Parquet files to pull from R2 "
            f"(default: {DEFAULT_LOOKBACK_DAYS}; 0 skips R2 live delays)."
        ),
    )
    parser.add_argument(
        "--ejt",
        type=Path,
        default=None,
        help="Optional TfL EJT CSV/Parquet file for delay priors.",
    )
    parser.add_argument(
        "--tfl-service-status",
        type=str,
        default=None,
        help=(
            "Optional TfL Trains Service Status Messages CSV/Parquet: local "
            "path/dir, 'http(s)://' URL, or 'r2://<key>'."
        ),
    )
    parser.add_argument(
        "--tfl-operated",
        type=str,
        default=None,
        help=(
            "Optional TfL Service Operated %% CSV/Parquet: local path, "
            "'http(s)://' URL, or 'r2://<key>'."
        ),
    )
    parser.add_argument(
        "--osm",
        type=Path,
        default=None,
        help="Local OSM PBF or XML file for building h3_walks.bin.",
    )
    parser.add_argument(
        "--osm-cache",
        type=Path,
        default=None,
        help="Cache path for downloaded OSM PBF (reused when present).",
    )
    parser.add_argument(
        "--osm-url",
        action="append",
        help=(
            "Geofabrik OSM PBF URL, repeated to join several (default: Greater "
            f"London and the {len(DEFAULT_OSM_URLS) - 1} counties around it)."
        ),
    )
    parser.add_argument(
        "--walks-bin",
        type=str,
        default=None,
        help=(
            "Local path to a pre-built h3_walks.bin for testing "
            "(R2 reuse is disallowed because station IDs are positional)."
        ),
    )
    parser.add_argument(
        "--build-cycles",
        action="store_true",
        help="Also build optional h3_cycles.bin cycling access shed from OSM.",
    )
    parser.add_argument(
        "--build-drives",
        action="store_true",
        help="Also build optional h3_drives.bin for stations outside London from OSM.",
    )
    parser.add_argument(
        "--build-buses",
        action="store_true",
        help=(
            "Also build optional timetable_buses.bin and h3_walks_buses.bin "
            "from the TfL timetable archive."
        ),
    )
    parser.add_argument(
        "--build-crime",
        action="store_true",
        help=(
            "Build optional crime.bin from data.police.uk and ONS Census 2021 "
            "TS001 (mutually exclusive with --crime-bin)."
        ),
    )
    parser.add_argument(
        "--crime-bin",
        type=str,
        default=None,
        help=(
            "Pre-built crime.bin: local path, 'r2' "
            "(<prefix>/latest/crime.bin), or 'r2://<key>'."
        ),
    )
    parser.add_argument(
        "--no-reuse-r2-crime",
        action="store_true",
        help=(
            "Do not download <prefix>/latest/crime.bin from R2 when "
            "--build-crime and --crime-bin are omitted, and disable R2 "
            "outage fallback when combined with --build-crime (publishing "
            "after an outage omits crime.bin and deletes any existing copy)."
        ),
    )
    parser.add_argument(
        "--police-source",
        type=str,
        default=None,
        help="Optional Police UK URL, .zip, .csv, or dir for --build-crime.",
    )
    parser.add_argument(
        "--population-source",
        type=str,
        default=None,
        help="Optional ONS TS001 URL or .zip/.csv/.parquet for --build-crime.",
    )
    parser.add_argument(
        "--crime-cache-dir",
        type=Path,
        default=None,
        help="Optional cache directory for --build-crime remote downloads.",
    )
    parser.add_argument(
        "--crime-months",
        type=int,
        default=DEFAULT_CRIME_MONTHS,
        help=(
            "Calendar months to aggregate for --build-crime "
            f"(default: {DEFAULT_CRIME_MONTHS})."
        ),
    )
    parser.add_argument(
        "--build-neighbourhood",
        action=argparse.BooleanOptionalAction,
        default=False,
        help=(
            "Build optional neighbourhood.bin and places.bin from public "
            "London datasets "
            "(mutually exclusive with --neighbourhood-bin)."
        ),
    )
    parser.add_argument(
        "--neighbourhood-bin",
        type=str,
        default=None,
        help=(
            "Pre-built neighbourhood.bin: local path, 'r2' "
            "(<prefix>/latest/neighbourhood.bin), or 'r2://<key>'."
        ),
    )
    parser.add_argument(
        "--no-reuse-r2-neighbourhood",
        action="store_true",
        help=(
            "Do not download <prefix>/latest/neighbourhood.bin from R2 when "
            "--build-neighbourhood and --neighbourhood-bin are omitted, and "
            "disable R2 outage fallback when combined with --build-neighbourhood."
        ),
    )
    parser.add_argument(
        "--neighbourhood-onspd",
        type=str,
        default=None,
        help=(
            "Optional ONSPD .zip/.csv/.parquet for --build-neighbourhood: "
            "'latest' (find the newest from ONS), local path, 'http(s)://' "
            "URL, or 'r2://<key>'."
        ),
    )
    parser.add_argument(
        "--neighbourhood-ofsted-csv",
        type=str,
        default=None,
        help=(
            "Optional Ofsted schools CSV for --build-neighbourhood: "
            "'latest' (find the newest on GOV.UK), local path, 'http(s)://' "
            "URL, or 'r2://<key>'."
        ),
    )
    parser.add_argument(
        "--neighbourhood-council-tax-source",
        type=str,
        default=None,
        help="Optional MHCLG Council Tax ODS/CSV or URL for --build-neighbourhood.",
    )
    parser.add_argument(
        "--neighbourhood-no2-source",
        type=str,
        default=None,
        help="Optional Defra PCM NO2 CSV or URL for --build-neighbourhood.",
    )
    parser.add_argument(
        "--neighbourhood-pm25-source",
        type=str,
        default=None,
        help="Optional Defra PCM PM2.5 CSV or URL for --build-neighbourhood.",
    )
    parser.add_argument(
        "--neighbourhood-broadband-coverage-source",
        type=str,
        default=None,
        help="Optional Ofcom coverage ZIP/CSV or URL for --build-neighbourhood.",
    )
    parser.add_argument(
        "--neighbourhood-broadband-performance-source",
        type=str,
        default=None,
        help="Optional Ofcom performance ZIP/CSV or URL for --build-neighbourhood.",
    )
    parser.add_argument(
        "--neighbourhood-cache-dir",
        type=Path,
        default=None,
        help="Optional cache directory for --build-neighbourhood remote downloads.",
    )
    parser.add_argument(
        "--rents-bin",
        type=str,
        default=None,
        help=(
            "Pre-built rents.bin: local path, 'r2' (<prefix>/latest/rents.bin), "
            "or 'r2://<key>'."
        ),
    )
    parser.add_argument(
        "--build-rents",
        action="store_true",
        help=(
            "Build rents.bin from the newest ONS rents and HM Land Registry "
            "sales, or keep the published one if that fails. Needs "
            "--neighbourhood-onspd."
        ),
    )
    parser.add_argument(
        "--no-reuse-r2-rents",
        action="store_true",
        help=(
            "Do not download <prefix>/latest/rents.bin from R2 when "
            "--rents-bin is omitted (emit 0-hex rents.bin instead)."
        ),
    )
    parser.add_argument(
        "--prefix",
        type=str,
        default=DEFAULT_SNAPSHOT_PREFIX,
        help=f"R2 key prefix (default: {DEFAULT_SNAPSHOT_PREFIX}).",
    )
    parser.add_argument(
        "--update-latest",
        action="store_true",
        help="Also publish the snapshot files under <prefix>/latest/.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Build, validate, and print the R2 upload plan without uploading.",
    )
    parser.add_argument(
        "--accept-changes",
        action="store_true",
        help="Publish even if too much changed from the live map.",
    )
    parser.add_argument(
        "--summary-file",
        type=Path,
        default=None,
        help=(
            "Optional file path (e.g. $GITHUB_STEP_SUMMARY) to append Markdown summary."
        ),
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    """Run the snapshot refresh CLI entrypoint.

    Args:
        argv: Optional CLI argument sequence (uses sys.argv when None).

    Returns:
        Exit status code (0 on success, 2 on input/validation error, 1 on
        network, corrupt ZIP, or runtime failure).
    """
    logging.basicConfig(
        level=logging.INFO,
        format="%(levelname)s: %(message)s",
        stream=sys.stderr,
    )
    load_dotenv()
    parser = build_parser()
    args = parser.parse_args(argv)

    snapshot_id = args.snapshot_id.strip() if args.snapshot_id else None
    tfl_archive = args.tfl_archive.strip() if args.tfl_archive else None
    tfl_service_status = (
        args.tfl_service_status.strip() if args.tfl_service_status else None
    )
    tfl_operated = args.tfl_operated.strip() if args.tfl_operated else None
    try:
        env_tfl_r2_key = os.environ.get("R2_TFL_ARCHIVE_KEY", "").strip()
        if args.tfl_r2_fallback is not None:
            tfl_r2_fallback: str | None = args.tfl_r2_fallback
        elif env_tfl_r2_key:
            if env_tfl_r2_key.lower() == "none":
                tfl_r2_fallback = "none"
            else:
                tfl_r2_fallback = f"r2://{_normalize_tfl_r2_key(env_tfl_r2_key)}"
        else:
            tfl_r2_fallback = "r2"

        if args.tfl_r2_key is not None:
            tfl_r2_key = args.tfl_r2_key
        elif env_tfl_r2_key and env_tfl_r2_key.lower() != "none":
            tfl_r2_key = env_tfl_r2_key
        else:
            tfl_r2_key = DEFAULT_TFL_R2_FALLBACK_KEY

        result = refresh_snapshot(
            out_dir=args.out_dir,
            snapshot_id=snapshot_id or None,
            weekday=args.weekday,
            saturday=args.saturday,
            tfl_archive_path=tfl_archive or None,
            tfl_archive_cache=args.tfl_archive_cache,
            tfl_archive_url=args.tfl_archive_url,
            tfl_r2_fallback=tfl_r2_fallback,
            upload_tfl_archive_to_r2=args.upload_tfl_archive_to_r2,
            tfl_r2_key=tfl_r2_key,
            rail_gtfs=args.rail_gtfs,
            rail_gtfs_cache=args.rail_gtfs_cache,
            lookback_days=args.lookback_days,
            ejt_path=args.ejt,
            tfl_service_status=tfl_service_status or None,
            tfl_operated=tfl_operated or None,
            osm_path=args.osm,
            osm_cache=args.osm_cache,
            osm_urls=args.osm_url or DEFAULT_OSM_URLS,
            walks_bin=args.walks_bin,
            build_cycles=args.build_cycles,
            build_drives=args.build_drives,
            build_buses=args.build_buses,
            build_crime=args.build_crime,
            crime_bin=args.crime_bin,
            reuse_r2_crime=not args.no_reuse_r2_crime,
            police_source=args.police_source,
            population_source=args.population_source,
            crime_cache_dir=args.crime_cache_dir,
            crime_months=args.crime_months,
            build_neighbourhood=args.build_neighbourhood,
            neighbourhood_bin=args.neighbourhood_bin,
            reuse_r2_neighbourhood=not args.no_reuse_r2_neighbourhood,
            neighbourhood_onspd=args.neighbourhood_onspd,
            neighbourhood_ofsted_csv=args.neighbourhood_ofsted_csv,
            neighbourhood_council_tax_source=args.neighbourhood_council_tax_source,
            neighbourhood_no2_source=args.neighbourhood_no2_source,
            neighbourhood_pm25_source=args.neighbourhood_pm25_source,
            neighbourhood_broadband_coverage_source=(
                args.neighbourhood_broadband_coverage_source
            ),
            neighbourhood_broadband_performance_source=(
                args.neighbourhood_broadband_performance_source
            ),
            neighbourhood_cache_dir=args.neighbourhood_cache_dir,
            rents_bin=args.rents_bin,
            reuse_r2_rents=not args.no_reuse_r2_rents,
            build_rent_trends=True,
            build_rents=args.build_rents,
            prefix=args.prefix,
            update_latest=args.update_latest,
            dry_run=args.dry_run,
            accept_changes=args.accept_changes,
        )
        summary, status = format_markdown_summary(result) + result.changes, 0
    except MapChangedError as exc:
        summary, status = str(exc), 1
    except (ValueError, OSError, pl.exceptions.PolarsError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    except (
        BotoCoreError,
        ClientError,
        CrimeSourceError,
        NeighbourhoodSourceError,
        httpx.HTTPError,
        zipfile.BadZipFile,
        zlib.error,
        RuntimeError,
    ) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    print(summary, end="")
    if args.summary_file is not None:
        args.summary_file.parent.mkdir(parents=True, exist_ok=True)
        with args.summary_file.open("a", encoding="utf-8") as handle:
            handle.write(summary)
    return status


if __name__ == "__main__":
    raise SystemExit(main())
