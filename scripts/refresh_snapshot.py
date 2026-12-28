#!/usr/bin/env python3
"""Automate building and publishing a routing snapshot bundle to R2.

Gathers the TfL TransXChange timetable archive, recent compacted live TfL
Parquet files from R2, Greater London OSM data (or a pre-built walks binary),
and optionally reuses an existing rents binary from R2. Builds, validates, and
publishes the resulting v1 snapshot via `commute_etl.snapshot`.
"""

from __future__ import annotations

import argparse
import contextlib
import io
import logging
import math
import os
import re
import sys
import tempfile
import time
import zipfile
from collections import defaultdict
from collections.abc import Callable, Iterator, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.parse import urlparse
from xml.etree import ElementTree as ET

import httpx
import polars as pl

from commute_etl.delays import build_tfl_delays
from commute_etl.env import load_dotenv
from commute_etl.http import RETRYABLE_STATUS_CODES
from commute_etl.r2 import R2Store
from commute_etl.snapshot import (
    DEFAULT_SNAPSHOT_PREFIX,
    SNAPSHOT_FILES,
    SnapshotPublishResult,
    build_snapshot,
    publish_snapshot,
    validate_snapshot_id,
)

logger = logging.getLogger(__name__)

DEFAULT_TFL_ARCHIVE_URL = (
    "https://tfl.gov.uk/tfl/syndication/feeds/journey-planner-timetables.zip"
)
DEFAULT_OSM_URL = (
    "https://download.geofabrik.de/europe/united-kingdom/england/"
    "greater-london-latest.osm.pbf"
)
DEFAULT_LOOKBACK_DAYS = 28
DEFAULT_OUT_DIR = Path("build/snapshot")
DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
DEFAULT_DOWNLOAD_TIMEOUT_S = 120.0
_DOWNLOAD_CHUNK_BYTES = 256 * 1024

_TXC_NS = {"t": "http://www.transxchange.org.uk/"}
_RAIL_ARCHIVE_PREFIX = "LULDLR"
_TUBE_OR_DLR_FILE = re.compile(r"tfl_(?:1|25)-")
_DAILY_KEY_RE = re.compile(
    r"^tfl/daily/(statuses|arrivals)/dt=(\d{4}-\d{2}-\d{2})/[^/]+\.parquet$"
)
_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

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
# Prefer Tuesday, then mid-week days, when a narrow archive lacks a Tuesday.
_WEEKDAY_FALLBACK_ORDER: tuple[int, ...] = (1, 2, 3, 0, 4)


@dataclass(frozen=True, slots=True)
class ArchiveService:
    """Validity metadata for one TransXChange Tube or DLR service document."""

    service_code: str
    line: str
    start_date: date
    end_date: date
    profiles: tuple[ET.Element, ...]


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


def _parse_iso_date(value: str) -> date:
    """Parse a strict YYYY-MM-DD date string for CLI arguments.

    Args:
        value: Raw CLI date string.

    Returns:
        Parsed date instance.

    Raises:
        argparse.ArgumentTypeError: If value is not a valid YYYY-MM-DD date.
    """
    if not _ISO_DATE_RE.fullmatch(value):
        raise argparse.ArgumentTypeError(f"Invalid date {value!r}: expected YYYY-MM-DD")
    try:
        return date.fromisoformat(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(
            f"Invalid date {value!r}: expected YYYY-MM-DD"
        ) from exc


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


def _normalize_r2_prefix(prefix: str) -> str:
    """Normalise and validate an R2 key prefix without leading/trailing slash.

    Args:
        prefix: Raw R2 key prefix string.

    Returns:
        Trimmed slash-joined prefix string.

    Raises:
        ValueError: If prefix is empty or contains invalid path segments.
    """
    trimmed = prefix.strip("/")
    if not trimmed:
        raise ValueError("R2 prefix must not be empty")
    segments = trimmed.split("/")
    for segment in segments:
        validate_snapshot_id(segment)
    return "/".join(segments)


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


def _parse_retry_after(
    header_value: str | None,
    now: Callable[[], datetime],
) -> float | None:
    """Parse an HTTP Retry-After header into a non-negative delay in seconds.

    Args:
        header_value: Raw Retry-After header value, if present.
        now: Callable returning the current UTC datetime.

    Returns:
        Delay in seconds clamped to at least 0.0, or None if absent/invalid.
    """
    if header_value is None:
        return None
    stripped = header_value.strip()
    if not stripped:
        return None

    try:
        seconds = float(stripped)
    except ValueError:
        pass
    else:
        if math.isfinite(seconds):
            return max(seconds, 0.0)
        return None

    try:
        retry_at = parsedate_to_datetime(stripped)
    except TypeError, ValueError, IndexError, OverflowError:
        return None

    if retry_at.tzinfo is None:
        retry_at = retry_at.replace(tzinfo=UTC)
    return max((retry_at - now()).total_seconds(), 0.0)


def _write_parquet_atomic(df: pl.DataFrame, path: Path) -> None:
    """Write a Polars DataFrame as ZSTD Parquet atomically via os.replace.

    Args:
        df: DataFrame to write.
        path: Destination Parquet file path.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        dir=path.parent,
        prefix=f".{path.stem}.",
        suffix=".tmp",
    )
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        df.write_parquet(tmp_path, compression="zstd")
        os.replace(tmp_path, path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def download_file(
    url: str,
    dest_path: Path,
    *,
    client: httpx.Client | None = None,
    user_agent: str = DEFAULT_USER_AGENT,
    max_retries: int = 3,
    base_backoff_s: float = 1.0,
    max_backoff_s: float = 30.0,
    timeout_s: float = DEFAULT_DOWNLOAD_TIMEOUT_S,
    sleep: Callable[[float], None] = time.sleep,
    now: Callable[[], datetime] | None = None,
) -> Path:
    """Download a URL with streaming I/O, retries, and atomic replacement.

    Retries on HTTP 429, retryable 5xx statuses (500, 502, 503, 504), and
    httpx.TransportError. Writes into a temporary file in dest_path's parent
    directory and atomically replaces dest_path on completion.

    Args:
        url: Remote HTTP(S) URL to download.
        dest_path: Destination local file path.
        client: Optional pre-built httpx.Client for dependency injection.
        user_agent: Browser User-Agent header value.
        max_retries: Maximum retry attempts after the initial try.
        base_backoff_s: Initial exponential backoff delay in seconds.
        max_backoff_s: Upper bound on retry sleep delay in seconds.
        timeout_s: HTTP timeout used when creating a default httpx.Client.
        sleep: Sleep callable between retry attempts.
        now: Optional UTC clock callable used when parsing HTTP-date headers.

    Returns:
        Destination path after atomic replacement.

    Raises:
        ValueError: If retry parameters are negative.
        RuntimeError: If the downloaded response body is empty.
        httpx.HTTPStatusError: On non-retryable HTTP errors or after
            exhausting retries.
        httpx.TransportError: After exhausting retries on transport errors.
    """
    if max_retries < 0:
        raise ValueError("max_retries must be non-negative")
    if base_backoff_s < 0:
        raise ValueError("base_backoff_s must be non-negative")
    if max_backoff_s < 0:
        raise ValueError("max_backoff_s must be non-negative")

    clock = now if now is not None else lambda: datetime.now(UTC)
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    headers = {"User-Agent": user_agent}

    client_cm = (
        contextlib.nullcontext(client)
        if client is not None
        else httpx.Client(timeout=timeout_s, follow_redirects=True)
    )
    with client_cm as active_client:
        for attempt in range(max_retries + 1):
            tmp_path: Path | None = None
            try:
                with active_client.stream(
                    "GET",
                    url,
                    headers=headers,
                    follow_redirects=True,
                ) as response:
                    if response.status_code in RETRYABLE_STATUS_CODES:
                        if attempt == max_retries:
                            response.raise_for_status()
                        retry_after = _parse_retry_after(
                            response.headers.get("Retry-After"),
                            clock,
                        )
                        delay = (
                            min(retry_after, max_backoff_s)
                            if retry_after is not None
                            else min(base_backoff_s * (2**attempt), max_backoff_s)
                        )
                        sleep(delay)
                        continue

                    response.raise_for_status()

                    fd, tmp_name = tempfile.mkstemp(
                        dir=dest_path.parent,
                        prefix=f".{dest_path.name}.",
                        suffix=".tmp",
                    )
                    tmp_path = Path(tmp_name)
                    bytes_written = 0
                    with os.fdopen(fd, "wb") as handle:
                        for chunk in response.iter_bytes(
                            chunk_size=_DOWNLOAD_CHUNK_BYTES
                        ):
                            if chunk:
                                handle.write(chunk)
                                bytes_written += len(chunk)

                    if bytes_written == 0:
                        raise RuntimeError(f"Downloaded empty response from {url}")

                    os.replace(tmp_path, dest_path)
                    tmp_path = None
                    return dest_path
            except httpx.TransportError:
                if tmp_path is not None:
                    tmp_path.unlink(missing_ok=True)
                if attempt == max_retries:
                    raise
                delay = min(base_backoff_s * (2**attempt), max_backoff_s)
                sleep(delay)
            except Exception:
                if tmp_path is not None:
                    tmp_path.unlink(missing_ok=True)
                raise

    raise RuntimeError(f"Download retry loop exited unexpectedly for {url}")


def _txc_text(element: ET.Element, path: str) -> str:
    """Extract required non-empty child text from a TransXChange element."""
    value = element.findtext(path, namespaces=_TXC_NS)
    if not value:
        raise ValueError(f"TransXChange {element.tag} is missing {path}")
    return value


def _in_date_ranges(profile: ET.Element, path: str, day: date) -> bool:
    """Return True if any DateRange element under path contains day."""
    return any(
        date.fromisoformat(_txc_text(dates, "t:StartDate"))
        <= day
        <= date.fromisoformat(_txc_text(dates, "t:EndDate"))
        for dates in profile.iterfind(f"{path}/t:DateRange", _TXC_NS)
    )


def _profile_runs_on(profile: ET.Element, day: date) -> bool:
    """Check whether a TransXChange OperatingProfile runs on day."""
    if _in_date_ranges(profile, "t:SpecialDaysOperation/t:DaysOfNonOperation", day):
        return False
    if _in_date_ranges(profile, "t:SpecialDaysOperation/t:DaysOfOperation", day):
        return True
    for element in profile.iterfind("t:RegularDayType/t:DaysOfWeek/*", _TXC_NS):
        tag = element.tag.rpartition("}")[2]
        if tag in _DAY_TAGS and day.weekday() in _DAY_TAGS[tag]:
            return True
    return False


def _iter_tfl_rail_documents(archive_path: Path) -> Iterator[ET.Element]:
    """Yield parsed Tube and DLR TransXChange XML roots from a TfL archive.

    Args:
        archive_path: Path to TfL's journey-planner-timetables.zip or nested
            LULDLR rail zip.

    Yields:
        ElementTree roots in sorted filename order.

    Raises:
        ValueError: If no Tube or DLR documents exist in archive_path.
    """
    with zipfile.ZipFile(archive_path) as outer:
        nested = sorted(
            name for name in outer.namelist() if name.startswith(_RAIL_ARCHIVE_PREFIX)
        )
        source: Path | io.BytesIO = (
            io.BytesIO(outer.read(nested[0])) if nested else archive_path
        )
    with zipfile.ZipFile(source) as rail:
        names = sorted(
            name for name in rail.namelist() if _TUBE_OR_DLR_FILE.match(name)
        )
        if not names:
            raise ValueError(f"No Tube or DLR timetables found in {archive_path}")
        for name in names:
            yield ET.fromstring(rail.read(name))


def inspect_tfl_archive_services(archive_path: Path) -> list[ArchiveService]:
    """Extract operating period and profile metadata from a TfL timetable zip.

    Args:
        archive_path: Path to TfL's journey-planner-timetables.zip or rail zip.

    Returns:
        List of ArchiveService records describing every Tube/DLR service in
        the archive.

    Raises:
        ValueError: If no Tube/DLR services are found or required XML fields
            are missing.
    """
    services: list[ArchiveService] = []
    for root in _iter_tfl_rail_documents(archive_path):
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

        if not unique_profiles and service_profile is not None:
            unique_profiles.append(service_profile)

        services.append(
            ArchiveService(
                service_code=service_code,
                line=line,
                start_date=start_date,
                end_date=end_date,
                profiles=tuple(unique_profiles),
            )
        )
    return services


def _is_valid_service_date(
    services: Sequence[ArchiveService],
    day: date,
) -> bool:
    """Return True if day has active services and no duplicate line timetables.

    Matches the validation rules enforced by `build_tfl_stop_times`: at least
    one Tube or DLR service must run on day, and no line may be covered by two
    distinct ServiceCodes on the same day.
    """
    active_by_line: dict[str, set[str]] = defaultdict(set)
    for svc in services:
        if not (svc.start_date <= day <= svc.end_date):
            continue
        if any(_profile_runs_on(profile, day) for profile in svc.profiles):
            active_by_line[svc.line].add(svc.service_code)
            if len(active_by_line[svc.line]) > 1:
                return False
    return bool(active_by_line)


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


def _pick_valid_date(
    services: Sequence[ArchiveService],
    *,
    preferred_weekdays: Sequence[int],
    today: date,
    label: str,
) -> date:
    """Select the best valid date in an archive's validity window.

    Args:
        services: Parsed ArchiveService list from the TfL archive.
        preferred_weekdays: Weekday indices (0=Mon..6=Sun) in priority order.
        today: Reference UTC date.
        label: Human-readable label ('weekday' or 'Saturday') for errors.

    Returns:
        Selected date inside the archive's validity window.

    Raises:
        ValueError: If no conflict-free active date exists in the archive.
    """
    window_start = min(svc.start_date for svc in services)
    window_end = max(svc.end_date for svc in services)

    for weekday_idx in preferred_weekdays:
        candidates = _candidate_dates_in_window(
            window_start=window_start,
            window_end=window_end,
            target_weekday=weekday_idx,
            today=today,
        )
        for candidate in candidates:
            if _is_valid_service_date(services, candidate):
                return candidate

    raise ValueError(
        f"No valid {label} found in TfL archive window "
        f"{window_start.isoformat()}..{window_end.isoformat()}"
    )


def select_target_dates(
    archive_path: Path | None = None,
    *,
    today: date | None = None,
    weekday_override: date | None = None,
    saturday_override: date | None = None,
) -> tuple[date, date]:
    """Choose target ordinary weekday and Saturday dates for timetable parsing.

    Picks the upcoming Tuesday (or most recent Tuesday within the TfL archive
    validity window) and upcoming Saturday (or most recent Saturday within the
    validity window), skipping dates where temporary timetables overlap on the
    same line. Explicit CLI overrides take precedence after day-of-week
    validation.

    Args:
        archive_path: Optional path to the TfL TransXChange zip archive used
            to inspect service validity windows.
        today: Reference UTC date (defaults to current UTC date).
        weekday_override: Optional explicit Monday-Friday date.
        saturday_override: Optional explicit Saturday date.

    Returns:
        Tuple of `(weekday, saturday)`.

    Raises:
        ValueError: If an override falls on the wrong day of the week, or if
            no valid date exists in the archive.
    """
    if weekday_override is not None and weekday_override.weekday() >= 5:
        raise ValueError(
            f"--weekday {weekday_override.isoformat()} is not Monday to Friday"
        )
    if saturday_override is not None and saturday_override.weekday() != 5:
        raise ValueError(
            f"--saturday {saturday_override.isoformat()} is not a Saturday"
        )
    if weekday_override is not None and saturday_override is not None:
        return weekday_override, saturday_override

    ref_today = today if today is not None else datetime.now(UTC).date()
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
        return chosen_weekday, chosen_saturday

    services = inspect_tfl_archive_services(archive_path)
    chosen_weekday = (
        weekday_override
        if weekday_override is not None
        else _pick_valid_date(
            services,
            preferred_weekdays=_WEEKDAY_FALLBACK_ORDER,
            today=ref_today,
            label="weekday",
        )
    )
    chosen_saturday = (
        saturday_override
        if saturday_override is not None
        else _pick_valid_date(
            services,
            preferred_weekdays=(5,),
            today=ref_today,
            label="Saturday",
        )
    )
    return chosen_weekday, chosen_saturday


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


def resolve_tfl_archive(
    *,
    archive_path: Path | None,
    archive_cache_path: Path | None,
    archive_url: str,
    staging_dir: Path,
    client: httpx.Client | None = None,
) -> tuple[Path, str]:
    """Resolve or download the TfL TransXChange timetable archive.

    Args:
        archive_path: Optional explicit local archive path (must exist).
        archive_cache_path: Optional cache path reused if non-empty, or
            populated by downloading archive_url.
        archive_url: Remote TfL archive URL used when downloading.
        staging_dir: Staging directory for uncached downloads.
        client: Optional httpx.Client for dependency injection.

    Returns:
        Tuple of `(local_archive_path, source_label)`.

    Raises:
        ValueError: If archive_path is given but does not exist or is a dir.
    """
    if archive_path is not None:
        if not archive_path.is_file():
            raise ValueError(f"TfL archive file does not exist: {archive_path}")
        return archive_path, f"local:{archive_path.name}"

    if archive_cache_path is not None:
        if archive_cache_path.is_file() and archive_cache_path.stat().st_size > 0:
            logger.info("Reusing cached TfL archive at %s", archive_cache_path)
            return archive_cache_path, f"cached:{archive_cache_path.name}"
        download_file(archive_url, archive_cache_path, client=client)
        return archive_cache_path, f"url:{_url_basename(archive_url, 'tfl.zip')}"

    target = staging_dir / _url_basename(archive_url, "journey-planner-timetables.zip")
    download_file(archive_url, target, client=client)
    return target, f"url:{target.name}"


def resolve_walks_input(
    *,
    osm_path: Path | None,
    osm_cache_path: Path | None,
    osm_url: str,
    walks_bin: str | None,
    reuse_r2_walks: bool,
    rebuild_walks: bool,
    prefix: str,
    staging_dir: Path,
    store: R2Store | None,
    client: httpx.Client | None = None,
) -> tuple[Path | None, Path | None, str]:
    """Resolve either an OSM PBF/XML file or a pre-built `h3_walks.bin`.

    Args:
        osm_path: Optional explicit local OSM PBF/XML file.
        osm_cache_path: Optional local cache path for downloaded OSM PBF.
        osm_url: Remote OSM PBF download URL.
        walks_bin: Optional local path or `r2`/`r2://<key>` specifier for a
            pre-built `h3_walks.bin`.
        reuse_r2_walks: If True (and rebuild_walks is False), reuse
            `<prefix>/latest/h3_walks.bin` from R2 when present.
        rebuild_walks: If True, force rebuilding walks from OSM.
        prefix: Normalised R2 snapshot prefix.
        staging_dir: Local staging directory for downloaded files.
        store: Optional R2Store for downloading pre-built walks from R2.
        client: Optional httpx.Client for dependency injection.

    Returns:
        Tuple of `(resolved_osm_path, resolved_walks_bin_path, source_label)`.
        Exactly one of `resolved_osm_path` and `resolved_walks_bin_path` is
        non-None.

    Raises:
        ValueError: On conflicting options, missing files, or missing R2
            objects when explicitly requested.
    """
    if osm_path is not None and walks_bin is not None:
        raise ValueError("Cannot specify both --osm and --walks-bin")
    if walks_bin is not None and rebuild_walks:
        raise ValueError("Cannot combine --walks-bin with --rebuild-walks")

    latest_walks_key = f"{prefix}/latest/h3_walks.bin"

    if walks_bin is not None:
        r2_key = _parse_r2_spec(walks_bin, default_key=latest_walks_key)
        if r2_key is not None:
            if store is None:
                raise ValueError(f"--walks-bin {walks_bin!r} requires R2 credentials")
            if not _r2_key_exists(store, r2_key):
                raise ValueError(f"Walks binary not found in R2: {r2_key}")
            staged = staging_dir / "h3_walks.bin"
            store.download_file(r2_key, staged)
            return None, staged, f"r2:{r2_key}"

        local_walks = Path(walks_bin)
        if not local_walks.is_file():
            raise ValueError(f"Walks binary does not exist: {local_walks}")
        return None, local_walks, f"local:{local_walks.name}"

    if (
        reuse_r2_walks
        and not rebuild_walks
        and osm_path is None
        and store is not None
        and _r2_key_exists(store, latest_walks_key)
    ):
        staged = staging_dir / "h3_walks.bin"
        store.download_file(latest_walks_key, staged)
        logger.info("Reusing existing R2 walks binary %s", latest_walks_key)
        return None, staged, f"r2:{latest_walks_key}"

    if osm_path is not None:
        if not osm_path.is_file():
            raise ValueError(f"OSM file does not exist: {osm_path}")
        return osm_path, None, f"local:{osm_path.name}"

    if osm_cache_path is not None:
        if osm_cache_path.is_file() and osm_cache_path.stat().st_size > 0:
            logger.info("Reusing cached OSM file at %s", osm_cache_path)
            return osm_cache_path, None, f"cached:{osm_cache_path.name}"
        download_file(osm_url, osm_cache_path, client=client)
        return (
            osm_cache_path,
            None,
            f"url:{_url_basename(osm_url, 'greater-london-latest.osm.pbf')}",
        )

    target = staging_dir / _url_basename(osm_url, "greater-london-latest.osm.pbf")
    download_file(osm_url, target, client=client)
    return target, None, f"url:{target.name}"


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


def _live_delays_produce_profiles(
    *,
    statuses_path: Path | None,
    arrivals_path: Path | None,
    staging_dir: Path,
) -> bool:
    """Check whether staged live TfL Parquets meet min_live_samples.

    Returns False when no `(line, window)` reaches `commute_etl.delays`'s
    minimum sample threshold (e.g. during the first couple of days after
    enabling polling), allowing a clean fallback to a 0-profile `delays.bin`.
    Corrupt schemas or I/O errors still propagate.
    """
    probe_path = staging_dir / ".delays_probe.bin"
    try:
        build_tfl_delays(
            out_path=probe_path,
            tfl_statuses_path=statuses_path,
            tfl_arrivals_path=arrivals_path,
        )
    except ValueError as exc:
        if "No delay profiles produced" in str(exc):
            return False
        raise
    finally:
        probe_path.unlink(missing_ok=True)
    return True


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


def refresh_snapshot(
    *,
    out_dir: Path = DEFAULT_OUT_DIR,
    snapshot_id: str | None = None,
    weekday: date | None = None,
    saturday: date | None = None,
    tfl_archive_path: Path | None = None,
    tfl_archive_cache: Path | None = None,
    tfl_archive_url: str = DEFAULT_TFL_ARCHIVE_URL,
    lookback_days: int = DEFAULT_LOOKBACK_DAYS,
    ejt_path: Path | None = None,
    osm_path: Path | None = None,
    osm_cache: Path | None = None,
    osm_url: str = DEFAULT_OSM_URL,
    walks_bin: str | None = None,
    reuse_r2_walks: bool = False,
    rebuild_walks: bool = False,
    rents_bin: str | None = None,
    reuse_r2_rents: bool = True,
    prefix: str = DEFAULT_SNAPSHOT_PREFIX,
    update_latest: bool = False,
    dry_run: bool = False,
    today: date | None = None,
    built_at_utc: datetime | None = None,
    store: R2Store | None = None,
    client: httpx.Client | None = None,
) -> RefreshResult:
    """Gather inputs, build a validated snapshot bundle, and publish it to R2.

    Args:
        out_dir: Local output directory for the five snapshot artefacts.
        snapshot_id: Safe version slug; defaults to today's UTC YYYY-MM-DD.
        weekday: Optional ordinary weekday override (YYYY-MM-DD).
        saturday: Optional ordinary Saturday override (YYYY-MM-DD).
        tfl_archive_path: Optional local TfL TransXChange zip archive.
        tfl_archive_cache: Optional cache path for the TfL archive download.
        tfl_archive_url: URL for downloading TfL's timetable zip.
        lookback_days: Days of compacted TfL R2 Parquet data to include.
        ejt_path: Optional TfL EJT CSV/Parquet file for delay priors.
        osm_path: Optional local OSM PBF/XML file.
        osm_cache: Optional cache path for downloaded Geofabrik OSM PBF.
        osm_url: URL for downloading Geofabrik OSM PBF.
        walks_bin: Optional local path or `r2`/`r2://<key>` for `h3_walks.bin`.
        reuse_r2_walks: Reuse `<prefix>/latest/h3_walks.bin` from R2 if
            present and rebuild_walks is False.
        rebuild_walks: Force rebuilding `h3_walks.bin` from OSM.
        rents_bin: Optional local path or `r2`/`r2://<key>` for `rents.bin`.
        reuse_r2_rents: Preserve `<prefix>/latest/rents.bin` from R2 when
            `rents_bin` is omitted.
        prefix: R2 key prefix (default `"snapshots"`).
        update_latest: Also upload under `<prefix>/latest/`.
        dry_run: Build and validate locally, returning the upload plan without
            uploading to R2.
        today: Reference UTC date (defaults to current UTC date).
        built_at_utc: Build timestamp for manifest.json (defaults to now UTC).
        store: Optional pre-built R2Store for dependency injection.
        client: Optional pre-built httpx.Client for dependency injection.

    Returns:
        RefreshResult containing the publish result, chosen dates, live delay
        input stats, and source provenance labels.
    """
    clean_prefix = _normalize_r2_prefix(prefix)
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
    if osm_path is not None and walks_bin is not None:
        raise ValueError("Cannot specify both --osm and --walks-bin")
    if walks_bin is not None and rebuild_walks:
        raise ValueError("Cannot combine --walks-bin with --rebuild-walks")

    explicit_r2_requested = any(
        spec is not None and (spec == "r2" or spec.startswith("r2://"))
        for spec in (walks_bin, rents_bin)
    )
    active_store = _resolve_optional_r2_store(
        store=store,
        dry_run=dry_run,
        require_r2=explicit_r2_requested,
    )

    with tempfile.TemporaryDirectory(prefix="snapshot-refresh-") as tmp_name:
        staging_dir = Path(tmp_name)

        resolved_tfl_archive, tfl_archive_source = resolve_tfl_archive(
            archive_path=tfl_archive_path,
            archive_cache_path=tfl_archive_cache,
            archive_url=tfl_archive_url,
            staging_dir=staging_dir,
            client=client,
        )

        chosen_weekday, chosen_saturday = select_target_dates(
            resolved_tfl_archive,
            today=ref_today,
            weekday_override=weekday,
            saturday_override=saturday,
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

        resolved_osm, resolved_walks_bin, walks_source = resolve_walks_input(
            osm_path=osm_path,
            osm_cache_path=osm_cache,
            osm_url=osm_url,
            walks_bin=walks_bin,
            reuse_r2_walks=reuse_r2_walks,
            rebuild_walks=rebuild_walks,
            prefix=clean_prefix,
            staging_dir=staging_dir,
            store=active_store,
            client=client,
        )

        resolved_rents_bin, rents_source = resolve_rents_input(
            rents_bin=rents_bin,
            reuse_r2_rents=reuse_r2_rents,
            prefix=clean_prefix,
            staging_dir=staging_dir,
            store=active_store,
        )

        effective_statuses_path = live_delays.statuses_path
        effective_arrivals_path = live_delays.arrivals_path
        live_below_threshold = False
        if (
            ejt_path is None
            and (
                effective_statuses_path is not None
                or effective_arrivals_path is not None
            )
            and not _live_delays_produce_profiles(
                statuses_path=effective_statuses_path,
                arrivals_path=effective_arrivals_path,
                staging_dir=staging_dir,
            )
        ):
            logger.warning(
                "Live TfL Parquet files have not yet reached minimum sample "
                "thresholds for any (line, window); falling back to 0-profile "
                "delays.bin."
            )
            effective_statuses_path = None
            effective_arrivals_path = None
            live_below_threshold = True

        sources: dict[str, str] = {
            "tfl_timetable": (
                f"{tfl_archive_source} "
                f"(weekday={chosen_weekday.isoformat()}, "
                f"saturday={chosen_saturday.isoformat()})"
            ),
        }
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
        if resolved_osm is not None:
            sources["osm"] = walks_source
        else:
            sources["walks"] = walks_source
        if rents_source is not None:
            sources["rents"] = rents_source

        build_snapshot(
            out_dir=out_dir,
            tfl_archive_path=resolved_tfl_archive,
            weekday=chosen_weekday,
            saturday=chosen_saturday,
            ejt_path=ejt_path,
            tfl_statuses_path=effective_statuses_path,
            tfl_arrivals_path=effective_arrivals_path,
            osm_path=resolved_osm,
            walks_bin_path=resolved_walks_bin,
            rents_bin_path=resolved_rents_bin,
            snapshot_id=resolved_snapshot_id,
            sources=sources,
            built_at_utc=now_utc,
        )

        publish_result = publish_snapshot(
            snapshot_dir=out_dir,
            prefix=clean_prefix,
            update_latest=update_latest,
            dry_run=dry_run,
            store=active_store,
        )

    return RefreshResult(
        publish_result=publish_result,
        weekday=chosen_weekday,
        saturday=chosen_saturday,
        live_delays=live_delays,
        tfl_archive_source=tfl_archive_source,
        walks_source=walks_source,
        rents_source=rents_source,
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
        f"| Live TfL data | {live_summary} |",
        f"| Stations | {manifest.stations:,} |",
        f"| H3 hexes | {manifest.hexes:,} ({snapshot.walks_num_edges:,} walk edges) |",
        f"| Delay profiles | {manifest.delay_profiles:,} |",
        f"| Rent hexes | {snapshot.rents_num_hexes:,} |",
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
    for filename in SNAPSHOT_FILES:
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
        type=Path,
        default=None,
        help="Local TfL journey-planner-timetables.zip archive path.",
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
        type=str,
        default=DEFAULT_OSM_URL,
        help=f"Geofabrik OSM PBF URL (default: {DEFAULT_OSM_URL}).",
    )
    parser.add_argument(
        "--walks-bin",
        type=str,
        default=None,
        help=(
            "Pre-built h3_walks.bin: local path, 'r2' (<prefix>/latest/h3_walks.bin), "
            "or 'r2://<key>'."
        ),
    )
    parser.add_argument(
        "--reuse-r2-walks",
        action="store_true",
        help=(
            "Reuse <prefix>/latest/h3_walks.bin from R2 if present, falling "
            "back to OSM when absent."
        ),
    )
    parser.add_argument(
        "--rebuild-walks",
        action="store_true",
        help="Force rebuilding h3_walks.bin from OSM even if --reuse-r2-walks is set.",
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
        help="Also publish all five files under <prefix>/latest/.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Build, validate, and print the R2 upload plan without uploading.",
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
        network or runtime failure).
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
    try:
        result = refresh_snapshot(
            out_dir=args.out_dir,
            snapshot_id=snapshot_id or None,
            weekday=args.weekday,
            saturday=args.saturday,
            tfl_archive_path=args.tfl_archive,
            tfl_archive_cache=args.tfl_archive_cache,
            tfl_archive_url=args.tfl_archive_url,
            lookback_days=args.lookback_days,
            ejt_path=args.ejt,
            osm_path=args.osm,
            osm_cache=args.osm_cache,
            osm_url=args.osm_url,
            walks_bin=args.walks_bin,
            reuse_r2_walks=args.reuse_r2_walks,
            rebuild_walks=args.rebuild_walks,
            rents_bin=args.rents_bin,
            reuse_r2_rents=not args.no_reuse_r2_rents,
            prefix=args.prefix,
            update_latest=args.update_latest,
            dry_run=args.dry_run,
        )
    except (ValueError, OSError, zipfile.BadZipFile, pl.exceptions.PolarsError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    except (RuntimeError, httpx.HTTPError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    summary = format_markdown_summary(result)
    print(summary, end="")
    if args.summary_file is not None:
        args.summary_file.parent.mkdir(parents=True, exist_ok=True)
        with args.summary_file.open("a", encoding="utf-8") as handle:
            handle.write(summary)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
