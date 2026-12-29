"""Rail Data Marketplace HSP serviceMetrics probe and backfill."""

import argparse
import csv
import json
import math
import os
import re
import sys
import tempfile
import time
from collections.abc import Callable, Mapping, Sequence
from contextlib import nullcontext
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any, cast

import httpx
import polars as pl

from commute_etl.http import request_with_retry

DEFAULT_HSP_URL = (
    "https://api1.raildata.org.uk/"
    "1010-historical-service-performance-_hsp_v1/api/v1/serviceMetrics"
)
DEFAULT_FROM_TIME = "0730"
DEFAULT_TO_TIME = "0930"
DEFAULT_DAYS = "WEEKDAY"
DEFAULT_TOLERANCE: tuple[int, ...] = (3, 5, 10)
DEFAULT_CHUNK_DAYS = 7
DEFAULT_DELAY_S = 1.5
DEFAULT_OUT_DIR = Path("data/hsp/service_metrics")
DEFAULT_MAX_RETRIES = 5
DEFAULT_BASE_BACKOFF_S = 2.0
DEFAULT_MAX_BACKOFF_S = 60.0
DEFAULT_TIMEOUT_S = 60.0

VALID_DAYS: tuple[str, ...] = ("WEEKDAY", "SATURDAY", "SUNDAY")
MAX_TOLERANCES = 3
_AUTH_ERROR_STATUS_CODES: frozenset[int] = frozenset({401, 403})


@dataclass(frozen=True, slots=True)
class HspCommuteWindow:
    """Time window, day filter, and direction for an HSP backfill window.

    Attributes:
        name: Canonical window identifier matching project commute windows.
        from_time: Inclusive start time in 24-hour HHMM format.
        to_time: Inclusive end time in 24-hour HHMM format.
        days: HSP day-type filter (WEEKDAY, SATURDAY, or SUNDAY).
        reverse_corridor: When True, swap (from_loc, to_loc) so outbound
            return commutes from London termini are queried.
    """

    name: str
    from_time: str
    to_time: str
    days: str
    reverse_corridor: bool = False


COMMUTE_WINDOWS: Mapping[str, HspCommuteWindow] = {
    "weekday_am": HspCommuteWindow(
        name="weekday_am",
        from_time="0730",
        to_time="0930",
        days="WEEKDAY",
        reverse_corridor=False,
    ),
    "weekday_pm": HspCommuteWindow(
        name="weekday_pm",
        from_time="1630",
        to_time="1930",
        days="WEEKDAY",
        reverse_corridor=True,
    ),
    "saturday_late": HspCommuteWindow(
        name="saturday_late",
        from_time="2200",
        to_time="2359",
        days="SATURDAY",
        reverse_corridor=True,
    ),
}
DEFAULT_BACKFILL_WINDOWS: tuple[str, ...] = (
    "weekday_am",
    "weekday_pm",
    "saturday_late",
)

# Curated inbound commuter-belt corridors into major London rail termini.
# Outbound evening (weekday_pm) and Saturday night (saturday_late) windows
# automatically reverse each (from_loc, to_loc) pair during backfill.
DEFAULT_LONDON_CORRIDORS: tuple[tuple[str, str], ...] = (
    # Great Northern / Thameslink / LNER / EMR -> KGX / STP
    ("HAT", "KGX"),  # Hatfield -> London King's Cross
    ("WGC", "KGX"),  # Welwyn Garden City -> London King's Cross
    ("SVG", "KGX"),  # Stevenage -> London King's Cross
    ("HIT", "KGX"),  # Hitchin -> London King's Cross
    ("CBG", "KGX"),  # Cambridge -> London King's Cross
    ("PBO", "KGX"),  # Peterborough -> London King's Cross
    ("SAC", "STP"),  # St Albans City -> London St Pancras
    ("LTN", "STP"),  # Luton Airport Parkway -> London St Pancras
    ("BDM", "STP"),  # Bedford -> London St Pancras
    # Great Western Railway / Elizabeth -> PAD
    ("RDG", "PAD"),  # Reading -> London Paddington
    ("MAI", "PAD"),  # Maidenhead -> London Paddington
    ("SLO", "PAD"),  # Slough -> London Paddington
    ("OXF", "PAD"),  # Oxford -> London Paddington
    ("DID", "PAD"),  # Didcot Parkway -> London Paddington
    # South Western Railway -> WAT
    ("GLD", "WAT"),  # Guildford -> London Waterloo
    ("WOK", "WAT"),  # Woking -> London Waterloo
    ("SUR", "WAT"),  # Surbiton -> London Waterloo
    ("CLJ", "WAT"),  # Clapham Junction -> London Waterloo
    ("BSK", "WAT"),  # Basingstoke -> London Waterloo
    ("WIM", "WAT"),  # Wimbledon -> London Waterloo
    # Southeastern -> LBG / CHX / CST / VIC / STP (HS1)
    ("SEV", "LBG"),  # Sevenoaks -> London Bridge
    ("SEV", "CHX"),  # Sevenoaks -> London Charing Cross
    ("TON", "CHX"),  # Tonbridge -> London Charing Cross
    ("ORP", "LBG"),  # Orpington -> London Bridge
    ("ORP", "CST"),  # Orpington -> London Cannon Street
    ("DFD", "CST"),  # Dartford -> London Cannon Street
    ("BMS", "VIC"),  # Bromley South -> London Victoria
    ("EBD", "STP"),  # Ebbsfleet International -> London St Pancras (HS1)
    # Southern / Gatwick Express / Thameslink -> VIC / LBG
    ("BTN", "VIC"),  # Brighton -> London Victoria
    ("BTN", "LBG"),  # Brighton -> London Bridge
    ("GTW", "VIC"),  # Gatwick Airport -> London Victoria
    ("GTW", "LBG"),  # Gatwick Airport -> London Bridge
    ("ECR", "VIC"),  # East Croydon -> London Victoria
    ("ECR", "LBG"),  # East Croydon -> London Bridge
    ("RDH", "LBG"),  # Redhill -> London Bridge
    # Greater Anglia / Elizabeth / c2c -> LST / FST
    ("CHM", "LST"),  # Chelmsford -> London Liverpool Street
    ("SNF", "LST"),  # Shenfield -> London Liverpool Street
    ("COL", "LST"),  # Colchester -> London Liverpool Street
    ("BIS", "LST"),  # Bishop's Stortford -> London Liverpool Street
    ("CBG", "LST"),  # Cambridge -> London Liverpool Street
    ("SOC", "FST"),  # Southend Central -> London Fenchurch Street
    ("UPM", "FST"),  # Upminster -> London Fenchurch Street
    # London Northwestern / Avanti / Overground -> EUS
    ("WFJ", "EUS"),  # Watford Junction -> London Euston
    ("MKC", "EUS"),  # Milton Keynes Central -> London Euston
    ("HML", "EUS"),  # Hemel Hempstead -> London Euston
    # Chiltern -> MYB
    ("HWY", "MYB"),  # High Wycombe -> London Marylebone
    ("GER", "MYB"),  # Gerrards Cross -> London Marylebone
    ("AYS", "MYB"),  # Aylesbury -> London Marylebone
)

_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
type _ServiceKey = tuple[str | None, str | None, str | None, str | None, str | None]

HSP_METRICS_SCHEMA = pl.Schema(
    {
        "from_loc": pl.Utf8,
        "to_loc": pl.Utf8,
        "chunk_from_date": pl.Date,
        "chunk_to_date": pl.Date,
        "from_time": pl.Utf8,
        "to_time": pl.Utf8,
        "days": pl.Utf8,
        "origin_location": pl.Utf8,
        "destination_location": pl.Utf8,
        "gbtt_ptd": pl.Utf8,
        "gbtt_pta": pl.Utf8,
        "toc_code": pl.Utf8,
        "matched_services": pl.Int64,
        "rids": pl.List(pl.Utf8),
        "tolerance_value": pl.Int64,
        "num_tolerance": pl.Int64,
        "num_not_tolerance": pl.Int64,
        "percent_tolerance": pl.Float64,
        "global_tolerance": pl.Boolean,
    }
)


@dataclass(frozen=True, slots=True)
class HspQuery:
    """Validated query parameters for an HSP serviceMetrics probe.

    Attributes:
        from_loc: Uppercase 3-letter origin CRS code.
        to_loc: Uppercase 3-letter destination CRS code.
        from_date: Inclusive start date of the query window.
        to_date: Inclusive end date of the query window.
        from_time: Start time in 24-hour HHMM format.
        to_time: End time in 24-hour HHMM format.
        days: Day-type filter (WEEKDAY, SATURDAY, or SUNDAY).
        toc_filter: Optional tuple of uppercase 2-character TOC codes.
        tolerance: Tuple of up to 3 non-negative minute tolerance thresholds.
    """

    from_loc: str
    to_loc: str
    from_date: date
    to_date: date
    from_time: str = DEFAULT_FROM_TIME
    to_time: str = DEFAULT_TO_TIME
    days: str = DEFAULT_DAYS
    toc_filter: tuple[str, ...] = ()
    tolerance: tuple[int, ...] = DEFAULT_TOLERANCE

    def __post_init__(self) -> None:
        """Validate and canonicalise query fields."""
        object.__setattr__(self, "from_loc", _validate_crs(self.from_loc, "from_loc"))
        object.__setattr__(self, "to_loc", _validate_crs(self.to_loc, "to_loc"))
        _validate_date_range(self.from_date, self.to_date)
        object.__setattr__(
            self, "from_time", _validate_hhmm(self.from_time, "from_time")
        )
        object.__setattr__(self, "to_time", _validate_hhmm(self.to_time, "to_time"))
        object.__setattr__(self, "days", _validate_days(self.days))
        object.__setattr__(
            self,
            "toc_filter",
            tuple(dict.fromkeys(_validate_toc(toc) for toc in self.toc_filter)),
        )
        object.__setattr__(self, "tolerance", _validate_tolerances(self.tolerance))


@dataclass(frozen=True, slots=True)
class HspProbeResult:
    """Result returned by a checkpointed HSP serviceMetrics probe.

    Attributes:
        query: Validated HspQuery that was executed.
        dataframe: Combined Polars DataFrame across all date chunks.
        fetched_chunks: Number of chunks fetched from the HTTP API.
        resumed_chunks: Number of chunks loaded from existing checkpoints.
        checkpoint_paths: Ordered tuple of Parquet checkpoint file paths.
    """

    query: HspQuery
    dataframe: pl.DataFrame
    fetched_chunks: int
    resumed_chunks: int
    checkpoint_paths: tuple[Path, ...]


@dataclass(frozen=True, slots=True)
class HspBackfillError:
    """Recorded failure for one corridor-window query during backfill.

    Attributes:
        from_loc: Origin CRS code queried (reversed for outbound windows).
        to_loc: Destination CRS code queried (reversed for outbound windows).
        window: Canonical commute window name.
        message: Error message describing the failure.
    """

    from_loc: str
    to_loc: str
    window: str
    message: str


@dataclass(frozen=True, slots=True)
class HspBackfillResult:
    """Summary returned by a batched HSP serviceMetrics backfill.

    Attributes:
        corridors_processed: Number of corridors completed across all windows.
        windows: Ordered tuple of window names queried.
        queries_completed: Number of corridor-window queries completed cleanly.
        queries_total: Total number of corridor-window queries scheduled.
        fetched_chunks: Total date chunks fetched via HTTP across all queries.
        resumed_chunks: Total date chunks loaded from existing checkpoints.
        total_rows: Total serviceMetrics rows across fetched/resumed chunks.
        stopped_early: True when halted because max_requests was exhausted.
        checkpoint_paths: Ordered tuple of Parquet checkpoints read or written.
        errors: Tuple of per-query errors when continue_on_error is enabled.
    """

    corridors_processed: int
    windows: tuple[str, ...]
    queries_completed: int
    queries_total: int
    fetched_chunks: int
    resumed_chunks: int
    total_rows: int
    stopped_early: bool
    checkpoint_paths: tuple[Path, ...]
    errors: tuple[HspBackfillError, ...] = ()


@dataclass(slots=True)
class _RequestTracker:
    """Shared HTTP budget and polite-delay state across probe calls."""

    max_requests: int | None = None
    requests_used: int = 0
    sent_http_request: bool = False
    stopped_early: bool = False
    fetched_chunks: int = 0
    resumed_chunks: int = 0
    total_rows: int = 0
    checkpoint_paths: list[Path] = field(default_factory=list)


class _CountingHttpClient:
    """Proxy counting every live HTTP attempt sent through an httpx.Client."""

    def __init__(self, client: httpx.Client, tracker: _RequestTracker) -> None:
        self._client = client
        self._tracker = tracker

    def request(self, method: str, url: str, **kwargs: Any) -> httpx.Response:
        """Forward an HTTP request while recording the live attempt."""
        self._tracker.requests_used += 1
        self._tracker.sent_http_request = True
        return self._client.request(method, url, **kwargs)


def _validate_crs(value: str, field_name: str) -> str:
    """Validate and normalise a 3-letter ASCII CRS station code.

    Args:
        value: Raw station code string.
        field_name: Field name used in error messages.

    Returns:
        Normalised uppercase 3-letter CRS code.

    Raises:
        ValueError: If value is not exactly 3 ASCII letters.
    """
    code = value.strip().upper()
    if len(code) != 3 or not (code.isascii() and code.isalpha()):
        raise ValueError(
            f"{field_name} must be a 3-letter alphabetic CRS code, got {value!r}"
        )
    return code


def _validate_hhmm(value: str, field_name: str) -> str:
    """Validate a 24-hour HHMM time string (0000 to 2359).

    Args:
        value: Raw time string.
        field_name: Field name used in error messages.

    Returns:
        Stripped 4-digit HHMM string.

    Raises:
        ValueError: If value is not a valid 24-hour HHMM string.
    """
    cleaned = value.strip()
    if len(cleaned) != 4 or not (cleaned.isascii() and cleaned.isdigit()):
        raise ValueError(
            f"{field_name} must be a 4-digit 24-hour HHMM string, got {value!r}"
        )
    hour = int(cleaned[:2])
    minute = int(cleaned[2:])
    if not (0 <= hour <= 23 and 0 <= minute <= 59):
        raise ValueError(
            f"{field_name} must be a valid 24-hour time (0000-2359), got {value!r}"
        )
    return cleaned


def _parse_iso_date(value: date | str, field_name: str) -> date:
    """Parse and validate a YYYY-MM-DD date value.

    Args:
        value: Date instance or ISO YYYY-MM-DD string.
        field_name: Field name used in error messages.

    Returns:
        Parsed datetime.date instance.

    Raises:
        ValueError: If value is not a valid YYYY-MM-DD date.
    """
    if isinstance(value, datetime):
        raise ValueError(f"{field_name} must be a date, not a datetime")
    if isinstance(value, date):
        return value
    cleaned = value.strip()
    if not _ISO_DATE_RE.fullmatch(cleaned):
        raise ValueError(f"{field_name} must be in YYYY-MM-DD format, got {value!r}")
    try:
        return date.fromisoformat(cleaned)
    except ValueError as exc:
        raise ValueError(
            f"{field_name} must be a valid calendar date, got {value!r}"
        ) from exc


def _validate_date_range(from_date: date, to_date: date) -> None:
    """Verify that from_date is on or before to_date.

    Args:
        from_date: Inclusive start date.
        to_date: Inclusive end date.

    Raises:
        ValueError: If from_date is after to_date or either is a datetime.
    """
    if isinstance(from_date, datetime) or isinstance(to_date, datetime):
        raise ValueError("from_date and to_date must be date instances")
    if from_date > to_date:
        raise ValueError(
            f"from_date ({from_date.isoformat()}) must be on or before "
            f"to_date ({to_date.isoformat()})"
        )


def _validate_days(value: str) -> str:
    """Validate and normalise the HSP days parameter.

    Args:
        value: Raw day-type string.

    Returns:
        Normalised day-type string (WEEKDAY, SATURDAY, or SUNDAY).

    Raises:
        ValueError: If value is not one of the supported day types.
    """
    normalised = value.strip().upper()
    if normalised not in VALID_DAYS:
        allowed = ", ".join(VALID_DAYS)
        raise ValueError(f"days must be one of {allowed}, got {value!r}")
    return normalised


def _validate_toc(value: str) -> str:
    """Validate and normalise a 2-character TOC code.

    Args:
        value: Raw TOC code string.

    Returns:
        Normalised uppercase 2-character TOC code.

    Raises:
        ValueError: If value is not 2 ASCII alphanumeric characters.
    """
    code = value.strip().upper()
    if len(code) != 2 or not (code.isascii() and code.isalnum()):
        raise ValueError(f"toc_filter entries must be 2-character codes, got {value!r}")
    return code


def _validate_tolerances(values: Sequence[int]) -> tuple[int, ...]:
    """Validate up to 3 non-negative integer minute tolerances.

    Args:
        values: Sequence of tolerance thresholds in minutes.

    Returns:
        Deduplicated tuple of validated integer tolerances preserving order.

    Raises:
        ValueError: If more than 3 values are given or any value is negative
            or not an int.
    """
    if len(values) > MAX_TOLERANCES:
        raise ValueError(
            f"tolerance accepts at most {MAX_TOLERANCES} values, got {len(values)}"
        )
    validated: list[int] = []
    for item in values:
        if isinstance(item, bool) or not isinstance(item, int):
            raise ValueError(f"tolerance values must be integers, got {item!r}")
        if item < 0:
            raise ValueError(
                f"tolerance values must be non-negative integers, got {item!r}"
            )
        if item not in validated:
            validated.append(item)
    return tuple(validated)


def build_query(
    *,
    from_loc: str,
    to_loc: str,
    from_date: date | str,
    to_date: date | str,
    from_time: str = DEFAULT_FROM_TIME,
    to_time: str = DEFAULT_TO_TIME,
    days: str = DEFAULT_DAYS,
    toc_filter: Sequence[str] | None = None,
    tolerance: Sequence[int] | None = DEFAULT_TOLERANCE,
) -> HspQuery:
    """Validate and construct a normalised HspQuery.

    Args:
        from_loc: Origin 3-letter CRS station code.
        to_loc: Destination 3-letter CRS station code.
        from_date: Inclusive start date (date or YYYY-MM-DD string).
        to_date: Inclusive end date (date or YYYY-MM-DD string).
        from_time: Start of time window in 24-hour HHMM format.
        to_time: End of time window in 24-hour HHMM format.
        days: Day filter (WEEKDAY, SATURDAY, or SUNDAY).
        toc_filter: Optional sequence of 2-character TOC codes.
        tolerance: Optional sequence of up to 3 non-negative minute thresholds.
            Defaults to (3, 5, 10) when None.

    Returns:
        A validated, normalised HspQuery instance.

    Raises:
        ValueError: If any input fails validation.
    """
    parsed_from_date = _parse_iso_date(from_date, "from_date")
    parsed_to_date = _parse_iso_date(to_date, "to_date")
    _validate_date_range(parsed_from_date, parsed_to_date)

    normalised_tocs: tuple[str, ...] = ()
    if toc_filter:
        normalised_tocs = tuple(
            dict.fromkeys(_validate_toc(code) for code in toc_filter)
        )

    raw_tolerance = DEFAULT_TOLERANCE if tolerance is None else tolerance
    normalised_tolerance = _validate_tolerances(raw_tolerance)

    return HspQuery(
        from_loc=_validate_crs(from_loc, "from_loc"),
        to_loc=_validate_crs(to_loc, "to_loc"),
        from_date=parsed_from_date,
        to_date=parsed_to_date,
        from_time=_validate_hhmm(from_time, "from_time"),
        to_time=_validate_hhmm(to_time, "to_time"),
        days=_validate_days(days),
        toc_filter=normalised_tocs,
        tolerance=normalised_tolerance,
    )


def resolve_base_url(base_url: str | None = None) -> str:
    """Resolve the HSP serviceMetrics endpoint URL.

    Checks explicit base_url first, then RDM_HSP_BASE_URL from the environment,
    falling back to DEFAULT_HSP_URL.

    Args:
        base_url: Optional explicit endpoint override.

    Returns:
        Non-empty endpoint URL string.

    Raises:
        ValueError: If an explicit base_url is blank.
    """
    if base_url is not None:
        cleaned = base_url.strip()
        if not cleaned:
            raise ValueError("base_url must not be blank")
        return cleaned
    env_url = os.environ.get("RDM_HSP_BASE_URL", "").strip()
    return env_url or DEFAULT_HSP_URL


def resolve_api_key(api_key: str | None = None) -> str:
    """Resolve the Rail Data Marketplace API key for HSP requests.

    Args:
        api_key: Optional explicit API key. Reads RDM_HSP_API_KEY when None.

    Returns:
        Non-empty API key string.

    Raises:
        ValueError: If the API key is missing or blank.
    """
    raw = api_key if api_key is not None else os.environ.get("RDM_HSP_API_KEY", "")
    cleaned = raw.strip()
    if not cleaned:
        raise ValueError(
            "Missing Rail Data Marketplace HSP API key: set the "
            "RDM_HSP_API_KEY environment variable."
        )
    return cleaned


def iter_date_chunks(
    from_date: date,
    to_date: date,
    chunk_days: int = DEFAULT_CHUNK_DAYS,
) -> list[tuple[date, date]]:
    """Split an inclusive date range into bounded inclusive chunks.

    Args:
        from_date: Inclusive start date.
        to_date: Inclusive end date.
        chunk_days: Maximum number of inclusive days per chunk (>= 1).

    Returns:
        Ordered list of inclusive (chunk_from, chunk_to) date tuples.

    Raises:
        ValueError: If chunk_days < 1 or from_date > to_date.
    """
    if isinstance(chunk_days, bool) or not isinstance(chunk_days, int):
        raise ValueError(f"chunk_days must be an integer, got {chunk_days!r}")
    if chunk_days < 1:
        raise ValueError(f"chunk_days must be at least 1, got {chunk_days}")
    _validate_date_range(from_date, to_date)

    chunks: list[tuple[date, date]] = []
    cursor = from_date
    span = timedelta(days=chunk_days - 1)
    while cursor <= to_date:
        chunk_end = min(cursor + span, to_date)
        chunks.append((cursor, chunk_end))
        cursor = chunk_end + timedelta(days=1)
    return chunks


def build_request_payload(
    query: HspQuery,
    chunk_from: date,
    chunk_to: date,
) -> dict[str, Any]:
    """Build the JSON request body for one HSP serviceMetrics chunk.

    Args:
        query: Validated HspQuery describing the probe.
        chunk_from: Inclusive start date for this chunk.
        chunk_to: Inclusive end date for this chunk.

    Returns:
        Dictionary ready to be serialised as the HTTP POST JSON body.
    """
    payload: dict[str, Any] = {
        "from_loc": query.from_loc,
        "to_loc": query.to_loc,
        "from_time": query.from_time,
        "to_time": query.to_time,
        "from_date": chunk_from.isoformat(),
        "to_date": chunk_to.isoformat(),
        "days": query.days,
    }
    if query.toc_filter:
        payload["toc_filter"] = list(query.toc_filter)
    if query.tolerance:
        payload["tolerance"] = [str(threshold) for threshold in query.tolerance]
    return payload


def checkpoint_path_for_chunk(
    out_dir: Path,
    query: HspQuery,
    chunk_from: date,
    chunk_to: date,
) -> Path:
    """Compute a deterministic checkpoint Parquet path for a query chunk.

    Encodes all distinguishing query parameters so distinct queries never
    collide on disk.

    Args:
        out_dir: Directory where checkpoint Parquet files are stored.
        query: Validated HspQuery.
        chunk_from: Inclusive chunk start date.
        chunk_to: Inclusive chunk end date.

    Returns:
        Deterministic Path for the chunk's Parquet checkpoint file.
    """
    tocs_part = "-".join(sorted(query.toc_filter)) if query.toc_filter else "ALL"
    tol_part = (
        "-".join(str(t) for t in sorted(query.tolerance))
        if query.tolerance
        else "DEFAULT"
    )
    filename = (
        f"hsp_{query.from_loc}_{query.to_loc}"
        f"_{chunk_from.isoformat()}_{chunk_to.isoformat()}"
        f"_{query.from_time}-{query.to_time}"
        f"_{query.days}"
        f"_toc-{tocs_part}"
        f"_tol-{tol_part}.parquet"
    )
    return out_dir / filename


def _parse_optional_str(value: Any) -> str | None:
    """Parse a raw HSP field into a non-empty stripped string or None."""
    if value is None:
        return None
    cleaned = str(value).strip()
    return cleaned or None


def _parse_optional_int(value: Any) -> int | None:
    """Parse a raw HSP integer or integral float string safely into int."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        if math.isfinite(value) and value.is_integer():
            return int(value)
        return None
    cleaned = str(value).strip()
    if not cleaned:
        return None
    try:
        return int(cleaned)
    except ValueError:
        pass
    try:
        parsed_float = float(cleaned)
    except ValueError:
        return None
    if math.isfinite(parsed_float) and parsed_float.is_integer():
        return int(parsed_float)
    return None


def _parse_optional_float(value: Any) -> float | None:
    """Parse a raw HSP numeric string safely into a finite float."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        result = float(value)
        return result if math.isfinite(result) else None
    cleaned = str(value).strip()
    if not cleaned:
        return None
    try:
        result = float(cleaned)
    except ValueError:
        return None
    return result if math.isfinite(result) else None


def _parse_optional_bool(value: Any) -> bool | None:
    """Parse a raw HSP boolean or boolean string safely into bool."""
    if value is None:
        return None
    if isinstance(value, bool):
        return value
    cleaned = str(value).strip().lower()
    if cleaned == "true":
        return True
    if cleaned == "false":
        return False
    return None


def _parse_rids(value: Any) -> list[str]:
    """Parse a raw HSP rids field into a list of non-empty RID strings."""
    if value is None:
        return []
    if isinstance(value, str):
        cleaned = value.strip()
        return [cleaned] if cleaned else []
    if isinstance(value, Sequence):
        rids: list[str] = []
        for item in value:
            if item is not None:
                cleaned = str(item).strip()
                if cleaned:
                    rids.append(cleaned)
        return rids
    return []


def _get_case_variant(mapping: Mapping[str, Any], *keys: str) -> Any:
    """Return the first present non-None value across candidate key names."""
    for key in keys:
        if key in mapping and mapping[key] is not None:
            return mapping[key]
    return None


def parse_service_metrics_response(
    payload: Mapping[str, Any],
    query: HspQuery,
    chunk_from: date,
    chunk_to: date,
) -> pl.DataFrame:
    """Parse an HSP serviceMetrics JSON response into a typed DataFrame.

    Handles both Services/services and Metrics/metrics key casing, converts
    empty strings to nulls, and parses string-encoded integer/float fields
    defensively. Always preserves HSP_METRICS_SCHEMA even when zero services
    are returned.

    Args:
        payload: Decoded JSON object from the HSP serviceMetrics API.
        query: Query metadata associated with the request.
        chunk_from: Inclusive chunk start date.
        chunk_to: Inclusive chunk end date.

    Returns:
        Polars DataFrame conforming to HSP_METRICS_SCHEMA.

    Raises:
        ValueError: If payload is not a JSON mapping.
    """
    if not isinstance(payload, Mapping):
        raise ValueError("HSP serviceMetrics response must be a JSON object")

    raw_services = _get_case_variant(payload, "Services", "services")
    if not isinstance(raw_services, Sequence) or isinstance(raw_services, (str, bytes)):
        raw_services = []

    rows: list[dict[str, Any]] = []
    for service in raw_services:
        if not isinstance(service, Mapping):
            continue
        raw_attrs = _get_case_variant(
            service,
            "serviceAttributesMetrics",
            "service_attributes_metrics",
        )
        attrs: Mapping[str, Any] = raw_attrs if isinstance(raw_attrs, Mapping) else {}
        base_row: dict[str, Any] = {
            "from_loc": query.from_loc,
            "to_loc": query.to_loc,
            "chunk_from_date": chunk_from,
            "chunk_to_date": chunk_to,
            "from_time": query.from_time,
            "to_time": query.to_time,
            "days": query.days,
            "origin_location": _parse_optional_str(attrs.get("origin_location")),
            "destination_location": _parse_optional_str(
                attrs.get("destination_location")
            ),
            "gbtt_ptd": _parse_optional_str(attrs.get("gbtt_ptd")),
            "gbtt_pta": _parse_optional_str(attrs.get("gbtt_pta")),
            "toc_code": _parse_optional_str(attrs.get("toc_code")),
            "matched_services": _parse_optional_int(attrs.get("matched_services")),
            "rids": _parse_rids(attrs.get("rids")),
        }

        raw_metrics = _get_case_variant(service, "Metrics", "metrics")
        metric_entries: list[Mapping[str, Any]] = (
            [m for m in raw_metrics if isinstance(m, Mapping)]
            if isinstance(raw_metrics, Sequence)
            and not isinstance(raw_metrics, (str, bytes))
            else []
        )

        if not metric_entries:
            rows.append(
                {
                    **base_row,
                    "tolerance_value": None,
                    "num_tolerance": None,
                    "num_not_tolerance": None,
                    "percent_tolerance": None,
                    "global_tolerance": None,
                }
            )
            continue

        for metric in metric_entries:
            rows.append(
                {
                    **base_row,
                    "tolerance_value": _parse_optional_int(
                        metric.get("tolerance_value")
                    ),
                    "num_tolerance": _parse_optional_int(metric.get("num_tolerance")),
                    "num_not_tolerance": _parse_optional_int(
                        metric.get("num_not_tolerance")
                    ),
                    "percent_tolerance": _parse_optional_float(
                        metric.get("percent_tolerance")
                    ),
                    "global_tolerance": _parse_optional_bool(
                        metric.get("global_tolerance")
                    ),
                }
            )

    if not rows:
        return pl.DataFrame(schema=HSP_METRICS_SCHEMA)
    return pl.DataFrame(rows, schema=HSP_METRICS_SCHEMA)


def _write_parquet_atomic(df: pl.DataFrame, target: Path) -> None:
    """Write a DataFrame to a ZSTD Parquet file atomically via os.replace.

    Args:
        df: Polars DataFrame to persist.
        target: Final destination path for the Parquet file.
    """
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{target.name}.",
        suffix=".tmp",
        dir=target.parent,
    )
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        df.write_parquet(tmp_path, compression="zstd")
        os.replace(tmp_path, target)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise


def _validate_corridors(
    corridors: Sequence[tuple[str, str]],
) -> tuple[tuple[str, str], ...]:
    """Validate, normalise, and deduplicate (from_loc, to_loc) CRS pairs.

    Args:
        corridors: Sequence of (from_loc, to_loc) station code pairs.

    Returns:
        Deduplicated tuple of validated uppercase CRS code pairs.

    Raises:
        ValueError: If the sequence is empty, any pair has invalid CRS codes,
            or from_loc equals to_loc.
    """
    if not corridors:
        raise ValueError("corridors must contain at least one (from_loc, to_loc) pair")

    seen: dict[tuple[str, str], None] = {}
    for idx, pair in enumerate(corridors):
        if (
            isinstance(pair, (str, bytes))
            or not isinstance(pair, Sequence)
            or len(pair) != 2
        ):
            raise ValueError(
                f"corridor entry {idx} must be a 2-element (from_loc, to_loc) "
                f"pair, got {pair!r}"
            )
        raw_from, raw_to = pair
        if not isinstance(raw_from, str) or not isinstance(raw_to, str):
            raise ValueError(
                f"corridor entry {idx} CRS codes must be strings, got {pair!r}"
            )
        from_loc = _validate_crs(raw_from, f"corridors[{idx}].from_loc")
        to_loc = _validate_crs(raw_to, f"corridors[{idx}].to_loc")
        if from_loc == to_loc:
            raise ValueError(
                f"corridor entry {idx} has identical origin and destination: "
                f"{from_loc!r}"
            )
        seen[(from_loc, to_loc)] = None

    return tuple(seen)


def load_corridors(path: Path) -> tuple[tuple[str, str], ...]:
    """Load and validate HSP station corridors from a CSV or JSON file.

    Supported formats:
      - CSV with header columns ``from_loc`` and ``to_loc``.
      - JSON array of 2-element lists (``[["HAT", "KGX"], ...]``) or objects
        (``[{"from_loc": "HAT", "to_loc": "KGX"}, ...]``).

    Args:
        path: Path to a ``.csv`` or ``.json`` corridors file.

    Returns:
        Deduplicated tuple of validated uppercase ``(from_loc, to_loc)`` pairs.

    Raises:
        ValueError: If the file does not exist, cannot be parsed, has an
            unsupported extension, or contains invalid or empty corridors.
    """
    if not path.exists():
        raise ValueError(f"Corridors file does not exist: {path}")
    if path.is_dir():
        raise ValueError(f"Corridors path is a directory: {path}")

    suffix = path.suffix.lower()
    raw_pairs: list[tuple[str, str]] = []

    if suffix == ".csv":
        try:
            text = path.read_text(encoding="utf-8-sig")
        except OSError as exc:
            raise ValueError(f"Could not read corridors CSV {path}: {exc}") from exc
        reader = csv.DictReader(text.splitlines())
        if reader.fieldnames is None:
            raise ValueError(f"Corridors CSV {path} is empty")
        header_map = {
            name.strip().lower(): name for name in reader.fieldnames if name is not None
        }
        from_col = header_map.get("from_loc")
        to_col = header_map.get("to_loc")
        if from_col is None or to_col is None:
            raise ValueError(
                f"Corridors CSV {path} must contain 'from_loc' and 'to_loc' "
                f"columns, got {reader.fieldnames}"
            )
        for row_idx, row in enumerate(reader):
            raw_from = row.get(from_col)
            raw_to = row.get(to_col)
            if raw_from is None or raw_to is None:
                raise ValueError(
                    f"Corridors CSV {path} row {row_idx} is missing "
                    "'from_loc' or 'to_loc'"
                )
            raw_pairs.append((raw_from, raw_to))
    elif suffix == ".json":
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise ValueError(f"Could not read corridors JSON {path}: {exc}") from exc
        if not isinstance(payload, list):
            raise ValueError(f"Corridors JSON {path} must be a list of corridor pairs")
        for idx, item in enumerate(payload):
            if isinstance(item, Mapping):
                if "from_loc" not in item or "to_loc" not in item:
                    raise ValueError(
                        f"Corridors JSON {path} entry {idx} must contain "
                        "'from_loc' and 'to_loc'"
                    )
                raw_from = item["from_loc"]
                raw_to = item["to_loc"]
                if not isinstance(raw_from, str) or not isinstance(raw_to, str):
                    raise ValueError(
                        f"Corridors JSON {path} entry {idx} CRS codes must be "
                        f"strings, got {item!r}"
                    )
                raw_pairs.append((raw_from, raw_to))
            elif (
                isinstance(item, list)
                and len(item) == 2
                and isinstance(item[0], str)
                and isinstance(item[1], str)
            ):
                raw_pairs.append((item[0], item[1]))
            else:
                raise ValueError(
                    f"Corridors JSON {path} entry {idx} must be a 2-string "
                    f"list or {{from_loc, to_loc}} object, got {item!r}"
                )
    else:
        raise ValueError(
            f"Unsupported corridors format {path.suffix!r}: expected .csv or .json"
        )

    return _validate_corridors(raw_pairs)


def _validate_windows(windows: Sequence[str]) -> tuple[HspCommuteWindow, ...]:
    """Validate and deduplicate requested backfill commute window names.

    Args:
        windows: Sequence of window names (e.g. 'weekday_am').

    Returns:
        Deduplicated tuple of HspCommuteWindow specs preserving order.

    Raises:
        ValueError: If windows is empty or contains an unknown window name.
    """
    if not windows:
        raise ValueError("windows must contain at least one commute window")
    resolved: dict[str, HspCommuteWindow] = {}
    allowed = ", ".join(COMMUTE_WINDOWS)
    for raw in windows:
        name = raw.strip().lower()
        spec = COMMUTE_WINDOWS.get(name)
        if spec is None:
            raise ValueError(f"window must be one of {allowed}, got {raw!r}")
        resolved[name] = spec
    return tuple(resolved.values())


def _validate_max_requests(max_requests: int | None) -> int | None:
    """Validate an optional positive HTTP request budget cap."""
    if max_requests is None:
        return None
    if isinstance(max_requests, bool) or not isinstance(max_requests, int):
        raise ValueError(f"max_requests must be an integer, got {max_requests!r}")
    if max_requests < 1:
        raise ValueError(f"max_requests must be at least 1, got {max_requests}")
    return max_requests


def _validate_retry_options(
    max_retries: int,
    base_backoff_s: float,
    max_backoff_s: float,
) -> None:
    """Validate retry count and backoff parameters before any HTTP call."""
    if (
        isinstance(max_retries, bool)
        or not isinstance(max_retries, int)
        or max_retries < 0
    ):
        raise ValueError(
            f"max_retries must be a non-negative integer, got {max_retries!r}"
        )
    if (
        isinstance(base_backoff_s, bool)
        or not isinstance(base_backoff_s, (int, float))
        or not math.isfinite(base_backoff_s)
        or base_backoff_s < 0
    ):
        raise ValueError(
            "base_backoff_s must be a non-negative finite number, "
            f"got {base_backoff_s!r}"
        )
    if (
        isinstance(max_backoff_s, bool)
        or not isinstance(max_backoff_s, (int, float))
        or not math.isfinite(max_backoff_s)
        or max_backoff_s < 0
    ):
        raise ValueError(
            f"max_backoff_s must be a non-negative finite number, got {max_backoff_s!r}"
        )


def probe_service_metrics(
    query: HspQuery,
    *,
    out_dir: Path = DEFAULT_OUT_DIR,
    chunk_days: int = DEFAULT_CHUNK_DAYS,
    delay_s: float = DEFAULT_DELAY_S,
    base_url: str | None = None,
    api_key: str | None = None,
    force: bool = False,
    max_retries: int = DEFAULT_MAX_RETRIES,
    base_backoff_s: float = DEFAULT_BASE_BACKOFF_S,
    max_backoff_s: float = DEFAULT_MAX_BACKOFF_S,
    timeout_s: float = DEFAULT_TIMEOUT_S,
    client: httpx.Client | None = None,
    sleep: Callable[[float], None] = time.sleep,
    jitter: Callable[[float], float] | None = None,
    _tracker: _RequestTracker | None = None,
) -> HspProbeResult:
    """Execute a chunked, checkpointed HSP serviceMetrics probe.

    Splits the date window into inclusive chunks, resumes any existing
    Parquet checkpoints unless force is True, applies polite inter-request
    delays between consecutive HTTP calls, and returns the combined dataset.

    Args:
        query: Validated HspQuery describing the probe window.
        out_dir: Directory for per-chunk ZSTD Parquet checkpoints.
        chunk_days: Maximum inclusive days per HTTP request chunk.
        delay_s: Polite delay in seconds between consecutive HTTP calls.
        base_url: Optional endpoint URL override.
        api_key: Optional API key override (defaults to RDM_HSP_API_KEY).
        force: Re-fetch chunks even when checkpoint files already exist.
        max_retries: Maximum retries forwarded to request_with_retry.
        base_backoff_s: Base retry backoff in seconds.
        max_backoff_s: Maximum retry backoff in seconds.
        timeout_s: HTTP client timeout in seconds when creating a client.
        client: Optional caller-managed httpx.Client (used for tests).
        sleep: Sleep callable used for inter-request delays and retries.
        jitter: Optional jitter callable forwarded to request_with_retry.
        _tracker: Internal shared HTTP budget and delay tracker for backfill.

    Returns:
        HspProbeResult containing the combined DataFrame and chunk stats.

    Raises:
        ValueError: If credentials, endpoint, chunk_days, or delay_s are
            invalid.
        httpx.HTTPError: If an HTTP request fails after exhausting retries.
    """
    if isinstance(delay_s, bool) or not math.isfinite(delay_s) or delay_s < 0:
        raise ValueError(f"delay_s must be a non-negative finite number, got {delay_s}")
    _validate_retry_options(max_retries, base_backoff_s, max_backoff_s)

    resolved_key = resolve_api_key(api_key)
    resolved_url = resolve_base_url(base_url)
    chunks = iter_date_chunks(query.from_date, query.to_date, chunk_days=chunk_days)

    headers = {
        "x-apikey": resolved_key,
        "Accept": "application/json",
    }

    tracker = _tracker if _tracker is not None else _RequestTracker()
    frames: list[pl.DataFrame] = []
    checkpoint_paths: list[Path] = []
    fetched_chunks = 0
    resumed_chunks = 0

    client_ctx = (
        nullcontext(client) if client is not None else httpx.Client(timeout=timeout_s)
    )
    with client_ctx as active_client:
        counting_client = cast(
            httpx.Client, _CountingHttpClient(active_client, tracker)
        )
        for chunk_from, chunk_to in chunks:
            checkpoint_path = checkpoint_path_for_chunk(
                out_dir, query, chunk_from, chunk_to
            )

            if not force and checkpoint_path.is_file():
                cached_df = pl.read_parquet(checkpoint_path)
                frames.append(cached_df)
                checkpoint_paths.append(checkpoint_path)
                resumed_chunks += 1
                tracker.resumed_chunks += 1
                tracker.total_rows += cached_df.height
                tracker.checkpoint_paths.append(checkpoint_path)
                continue

            if (
                tracker.max_requests is not None
                and tracker.requests_used >= tracker.max_requests
            ):
                tracker.stopped_early = True
                break

            if tracker.sent_http_request and delay_s > 0:
                sleep(delay_s)

            effective_max_retries = max_retries
            if tracker.max_requests is not None:
                remaining_budget = tracker.max_requests - tracker.requests_used
                effective_max_retries = min(max_retries, remaining_budget - 1)

            payload = build_request_payload(query, chunk_from, chunk_to)
            retry_kwargs: dict[str, Any] = {
                "max_retries": effective_max_retries,
                "base_backoff_s": base_backoff_s,
                "max_backoff_s": max_backoff_s,
                "sleep": sleep,
                "headers": headers,
                "json": payload,
            }
            if jitter is not None:
                retry_kwargs["jitter"] = jitter

            response = request_with_retry(
                counting_client,
                "POST",
                resolved_url,
                **retry_kwargs,
            )

            chunk_df = parse_service_metrics_response(
                response.json(),
                query,
                chunk_from,
                chunk_to,
            )
            _write_parquet_atomic(chunk_df, checkpoint_path)
            checkpoint_paths.append(checkpoint_path)
            frames.append(chunk_df)
            fetched_chunks += 1
            tracker.fetched_chunks += 1
            tracker.total_rows += chunk_df.height
            tracker.checkpoint_paths.append(checkpoint_path)

    combined = (
        pl.concat(frames, how="vertical")
        if frames
        else pl.DataFrame(schema=HSP_METRICS_SCHEMA)
    )
    return HspProbeResult(
        query=query,
        dataframe=combined,
        fetched_chunks=fetched_chunks,
        resumed_chunks=resumed_chunks,
        checkpoint_paths=tuple(checkpoint_paths),
    )


def backfill_service_metrics(
    *,
    from_date: date | str,
    to_date: date | str,
    corridors: Sequence[tuple[str, str]] = DEFAULT_LONDON_CORRIDORS,
    windows: Sequence[str] = DEFAULT_BACKFILL_WINDOWS,
    toc_filter: Sequence[str] | None = None,
    tolerance: Sequence[int] | None = DEFAULT_TOLERANCE,
    out_dir: Path = DEFAULT_OUT_DIR,
    chunk_days: int = DEFAULT_CHUNK_DAYS,
    delay_s: float = DEFAULT_DELAY_S,
    max_requests: int | None = None,
    base_url: str | None = None,
    api_key: str | None = None,
    force: bool = False,
    continue_on_error: bool = False,
    max_retries: int = DEFAULT_MAX_RETRIES,
    base_backoff_s: float = DEFAULT_BASE_BACKOFF_S,
    max_backoff_s: float = DEFAULT_MAX_BACKOFF_S,
    timeout_s: float = DEFAULT_TIMEOUT_S,
    client: httpx.Client | None = None,
    sleep: Callable[[float], None] = time.sleep,
    jitter: Callable[[float], float] | None = None,
) -> HspBackfillResult:
    """Backfill HSP serviceMetrics across multiple corridors and windows.

    Shares one httpx.Client and polite inter-request delay across all
    corridors, windows, and date chunks. Already-checkpointed chunks are
    resumed with zero sleep and do not count against max_requests. Evening
    (weekday_pm) and Saturday night (saturday_late) windows query the reverse
    (to_loc -> from_loc) outbound direction automatically.

    Args:
        from_date: Inclusive start date (date or YYYY-MM-DD string).
        to_date: Inclusive end date (date or YYYY-MM-DD string).
        corridors: Sequence of inbound (from_loc, to_loc) CRS pairs.
        windows: Sequence of commute window names to backfill.
        toc_filter: Optional sequence of 2-character TOC codes.
        tolerance: Optional sequence of up to 3 minute thresholds.
        out_dir: Directory for per-chunk ZSTD Parquet checkpoints.
        chunk_days: Maximum inclusive days per HTTP request chunk.
        delay_s: Polite delay in seconds between consecutive HTTP calls.
        max_requests: Optional cap on live HTTP requests before stopping
            cleanly for later checkpoint resume.
        base_url: Optional endpoint URL override.
        api_key: Optional API key override (defaults to RDM_HSP_API_KEY).
        force: Re-fetch chunks even when checkpoint files already exist.
        continue_on_error: Record non-auth query errors and continue to
            remaining corridors/windows instead of aborting. Auth failures
            (HTTP 401/403) always fail fast.
        max_retries: Maximum retries forwarded to request_with_retry.
        base_backoff_s: Base retry backoff in seconds.
        max_backoff_s: Maximum retry backoff in seconds.
        timeout_s: HTTP client timeout in seconds when creating a client.
        client: Optional caller-managed httpx.Client (used for tests).
        sleep: Sleep callable used for inter-request delays and retries.
        jitter: Optional jitter callable forwarded to request_with_retry.

    Returns:
        HspBackfillResult summarising chunks, rows, errors, and budget state.

    Raises:
        ValueError: If corridors, windows, dates, credentials, or options are
            invalid.
        httpx.HTTPError: On 401/403 auth failures or any HTTP failure when
            continue_on_error is False.
    """
    validated_corridors = _validate_corridors(corridors)
    validated_windows = _validate_windows(windows)
    parsed_from = _parse_iso_date(from_date, "from_date")
    parsed_to = _parse_iso_date(to_date, "to_date")
    iter_date_chunks(parsed_from, parsed_to, chunk_days=chunk_days)
    if isinstance(delay_s, bool) or not math.isfinite(delay_s) or delay_s < 0:
        raise ValueError(f"delay_s must be a non-negative finite number, got {delay_s}")
    _validate_retry_options(max_retries, base_backoff_s, max_backoff_s)
    validated_max_requests = _validate_max_requests(max_requests)
    resolved_key = resolve_api_key(api_key)
    resolved_url = resolve_base_url(base_url)

    # Pre-validate toc_filter and tolerance before opening any HTTP client.
    sample_from, sample_to = validated_corridors[0]
    build_query(
        from_loc=sample_from,
        to_loc=sample_to,
        from_date=parsed_from,
        to_date=parsed_to,
        from_time=validated_windows[0].from_time,
        to_time=validated_windows[0].to_time,
        days=validated_windows[0].days,
        toc_filter=toc_filter,
        tolerance=tolerance,
    )

    tracker = _RequestTracker(max_requests=validated_max_requests)
    errors: list[HspBackfillError] = []
    queries_completed = 0
    corridors_processed = 0
    queries_total = len(validated_corridors) * len(validated_windows)

    client_ctx = (
        nullcontext(client) if client is not None else httpx.Client(timeout=timeout_s)
    )
    with client_ctx as active_client:
        for inbound_from, inbound_to in validated_corridors:
            corridor_had_error = False
            for window_spec in validated_windows:
                q_from, q_to = (
                    (inbound_to, inbound_from)
                    if window_spec.reverse_corridor
                    else (inbound_from, inbound_to)
                )
                query = build_query(
                    from_loc=q_from,
                    to_loc=q_to,
                    from_date=parsed_from,
                    to_date=parsed_to,
                    from_time=window_spec.from_time,
                    to_time=window_spec.to_time,
                    days=window_spec.days,
                    toc_filter=toc_filter,
                    tolerance=tolerance,
                )
                try:
                    probe_service_metrics(
                        query,
                        out_dir=out_dir,
                        chunk_days=chunk_days,
                        delay_s=delay_s,
                        base_url=resolved_url,
                        api_key=resolved_key,
                        force=force,
                        max_retries=max_retries,
                        base_backoff_s=base_backoff_s,
                        max_backoff_s=max_backoff_s,
                        timeout_s=timeout_s,
                        client=active_client,
                        sleep=sleep,
                        jitter=jitter,
                        _tracker=tracker,
                    )
                except (httpx.HTTPError, ValueError) as exc:
                    if (
                        isinstance(exc, httpx.HTTPStatusError)
                        and exc.response.status_code in _AUTH_ERROR_STATUS_CODES
                    ) or not continue_on_error:
                        raise
                    corridor_had_error = True
                    errors.append(
                        HspBackfillError(
                            from_loc=q_from,
                            to_loc=q_to,
                            window=window_spec.name,
                            message=str(exc),
                        )
                    )
                    continue

                if tracker.stopped_early:
                    break
                queries_completed += 1

            if tracker.stopped_early:
                break
            if not corridor_had_error:
                corridors_processed += 1

    return HspBackfillResult(
        corridors_processed=corridors_processed,
        windows=tuple(w.name for w in validated_windows),
        queries_completed=queries_completed,
        queries_total=queries_total,
        fetched_chunks=tracker.fetched_chunks,
        resumed_chunks=tracker.resumed_chunks,
        total_rows=tracker.total_rows,
        stopped_early=tracker.stopped_early,
        checkpoint_paths=tuple(tracker.checkpoint_paths),
        errors=tuple(errors),
    )


def format_backfill_summary(result: HspBackfillResult) -> str:
    """Format a concise plain-text progress summary for an HSP backfill run.

    Args:
        result: Completed or budget-capped HspBackfillResult.

    Returns:
        Multi-line summary string reporting corridors, chunks, rows, and any
        early-stop or error status.
    """
    total_chunks = result.fetched_chunks + result.resumed_chunks
    lines = [
        (
            "HSP Backfill Summary: "
            f"{result.corridors_processed} corridors processed "
            f"({result.queries_completed}/{result.queries_total} queries "
            f"completed across {', '.join(result.windows)})"
        ),
        (
            f"Chunks: {total_chunks} total "
            f"({result.fetched_chunks} fetched, {result.resumed_chunks} resumed) | "
            f"Rows: {result.total_rows}"
        ),
    ]
    if result.stopped_early:
        lines.append(
            "Stopped early: reached --max-requests budget "
            "(re-run to resume from checkpoints)."
        )
    if result.errors:
        lines.append(f"Errors: {len(result.errors)}")
        for err in result.errors:
            lines.append(
                f"  - {err.from_loc} -> {err.to_loc} ({err.window}): {err.message}"
            )
    return "\n".join(lines)


def _compute_weighted_punctuality(
    rows: list[dict[str, Any]],
) -> float | None:
    """Compute weighted punctuality percentage across chunks for one threshold.

    Uses exact num_tolerance / (num_tolerance + num_not_tolerance) totals only
    when every row provides both count fields, falling back to
    matched_services-weighted percent_tolerance, then unweighted
    percent_tolerance.
    """
    total_in = 0
    total_observed = 0
    all_have_counts = bool(rows)
    for row in rows:
        num_in = row["num_tolerance"]
        num_out = row["num_not_tolerance"]
        if num_in is None or num_out is None:
            all_have_counts = False
            break
        total_in += num_in
        total_observed += num_in + num_out
    if all_have_counts and total_observed > 0:
        return 100.0 * total_in / total_observed

    weighted_sum = 0.0
    total_weight = 0
    for row in rows:
        pct = row["percent_tolerance"]
        weight = row["matched_services"]
        if pct is not None and weight is not None and weight > 0:
            weighted_sum += pct * weight
            total_weight += weight
    if total_weight > 0:
        return weighted_sum / total_weight

    unweighted = [
        row["percent_tolerance"] for row in rows if row["percent_tolerance"] is not None
    ]
    if unweighted:
        return sum(unweighted) / len(unweighted)
    return None


def format_summary(result: HspProbeResult) -> str:
    """Format a plain-text summary table for an HSP probe result.

    Groups metrics by (toc_code, origin_location, destination_location,
    gbtt_ptd, gbtt_pta) and displays total matched services alongside weighted
    punctuality percentages for each tolerance threshold across all chunks.

    Args:
        result: Completed HspProbeResult to summarise.

    Returns:
        Multi-line plain-text summary string.
    """
    query = result.query
    total_chunks = result.fetched_chunks + result.resumed_chunks
    header_parts = [
        f"HSP Service Metrics: {query.from_loc} -> {query.to_loc}",
        f"{query.from_date.isoformat()} to {query.to_date.isoformat()}",
        f"{query.from_time}-{query.to_time}",
        query.days,
    ]
    if query.toc_filter:
        header_parts.append(f"TOC: {','.join(query.toc_filter)}")

    lines = [
        " | ".join(header_parts),
        (
            f"Chunks: {total_chunks} total "
            f"({result.fetched_chunks} fetched, {result.resumed_chunks} resumed)"
        ),
    ]

    df = result.dataframe
    if df.height == 0:
        lines.append("")
        lines.append("No matching services found.")
        return "\n".join(lines)

    records = df.to_dicts()
    tolerances = sorted(
        {
            int(row["tolerance_value"])
            for row in records
            if row["tolerance_value"] is not None
        }
    )

    grouped: dict[_ServiceKey, list[dict[str, Any]]] = {}
    for row in records:
        key: _ServiceKey = (
            row["toc_code"],
            row["origin_location"],
            row["destination_location"],
            row["gbtt_ptd"],
            row["gbtt_pta"],
        )
        grouped.setdefault(key, []).append(row)

    headers = [
        "TOC",
        "Origin",
        "Dest",
        "PTD",
        "PTA",
        "Matched",
        *(f"<={tol}m" for tol in tolerances),
    ]
    right_aligned = set(range(5, len(headers)))

    sorted_keys = sorted(
        grouped,
        key=lambda k: (
            k[3] or "",
            k[4] or "",
            k[0] or "",
            k[1] or "",
            k[2] or "",
        ),
    )

    table_rows: list[list[str]] = []
    for key in sorted_keys:
        group_rows = grouped[key]
        # Deduplicate matched_services per chunk so multiple tolerance rows
        # for the same service chunk are not double-counted.
        chunk_matched: dict[tuple[date, date], int] = {}
        for row in group_rows:
            chunk_key = (row["chunk_from_date"], row["chunk_to_date"])
            if chunk_key not in chunk_matched and row["matched_services"] is not None:
                chunk_matched[chunk_key] = int(row["matched_services"])
        matched_display = str(sum(chunk_matched.values())) if chunk_matched else "-"

        tol_cells: list[str] = []
        for tol in tolerances:
            tol_rows = [r for r in group_rows if r["tolerance_value"] == tol]
            pct = _compute_weighted_punctuality(tol_rows)
            tol_cells.append(f"{pct:.1f}%" if pct is not None else "-")

        toc, origin, dest, ptd, pta = key
        table_rows.append(
            [
                toc or "-",
                origin or "-",
                dest or "-",
                ptd or "-",
                pta or "-",
                matched_display,
                *tol_cells,
            ]
        )

    widths = [
        max(len(headers[i]), *(len(row[i]) for row in table_rows))
        for i in range(len(headers))
    ]

    def _format_row(cells: Sequence[str]) -> str:
        formatted = [
            cell.rjust(widths[i]) if i in right_aligned else cell.ljust(widths[i])
            for i, cell in enumerate(cells)
        ]
        return "  ".join(formatted).rstrip()

    lines.append("")
    lines.append(_format_row(headers))
    lines.append("  ".join("-" * w for w in widths))
    for row in table_rows:
        lines.append(_format_row(row))
    return "\n".join(lines)


def _run_probe_command(args: argparse.Namespace) -> int:
    """Handle the `commute-etl hsp probe` CLI subcommand.

    Args:
        args: Parsed argparse namespace for the probe command.

    Returns:
        Process exit status code (0 on success, 2 on validation error).
    """
    try:
        query = build_query(
            from_loc=args.from_loc,
            to_loc=args.to_loc,
            from_date=args.from_date,
            to_date=args.to_date,
            from_time=args.from_time,
            to_time=args.to_time,
            days=args.days,
            toc_filter=args.toc,
            tolerance=args.tolerance,
        )
        result = probe_service_metrics(
            query,
            out_dir=args.out_dir,
            chunk_days=args.chunk_days,
            delay_s=args.delay_s,
            base_url=args.base_url,
            force=args.force,
        )
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    print(format_summary(result))
    return 0


def _run_backfill_command(args: argparse.Namespace) -> int:
    """Handle the `commute-etl hsp backfill` CLI subcommand.

    Args:
        args: Parsed argparse namespace for the backfill command.

    Returns:
        Process exit status code (0 on success, 2 on validation error, 1 on
        HTTP failure).
    """
    try:
        corridors = (
            load_corridors(args.corridors)
            if args.corridors is not None
            else DEFAULT_LONDON_CORRIDORS
        )
        result = backfill_service_metrics(
            from_date=args.from_date,
            to_date=args.to_date,
            corridors=corridors,
            windows=args.windows,
            toc_filter=args.toc_filter,
            tolerance=args.tolerance,
            out_dir=args.out_dir,
            chunk_days=args.chunk_days,
            delay_s=args.delay_s,
            max_requests=args.max_requests,
            base_url=args.base_url,
            force=args.force,
            continue_on_error=args.continue_on_error,
        )
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    except httpx.HTTPError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    print(format_backfill_summary(result))
    return 0


def _print_subparser_help(parser: argparse.ArgumentParser) -> int:
    """Print help for a subcommand group invoked without an action."""
    parser.print_help()
    return 0


def register_hsp_commands(subparsers: Any) -> None:
    """Register the `hsp` subcommand group on the top-level CLI parser.

    Args:
        subparsers: Subparsers action from ArgumentParser.add_subparsers.
    """
    hsp_parser = subparsers.add_parser(
        "hsp",
        help="National Rail Historical Service Performance (HSP) commands.",
        description="Query Rail Data Marketplace HSP endpoints.",
    )
    hsp_parser.set_defaults(handler=lambda _args: _print_subparser_help(hsp_parser))
    hsp_subparsers = hsp_parser.add_subparsers(dest="hsp_command")

    probe_parser = hsp_subparsers.add_parser(
        "probe",
        help="Probe HSP serviceMetrics over a date range with Parquet checkpoints.",
        description=(
            "Query Rail Data Marketplace HSP serviceMetrics in polite date "
            "chunks, checkpoint each chunk as ZSTD Parquet, and print a "
            "weighted punctuality summary."
        ),
    )
    probe_parser.add_argument(
        "--from-loc",
        required=True,
        help="Origin 3-letter CRS station code (e.g. HAT).",
    )
    probe_parser.add_argument(
        "--to-loc",
        required=True,
        help="Destination 3-letter CRS station code (e.g. KGX).",
    )
    probe_parser.add_argument(
        "--from-date",
        required=True,
        help="Inclusive start date in YYYY-MM-DD format.",
    )
    probe_parser.add_argument(
        "--to-date",
        required=True,
        help="Inclusive end date in YYYY-MM-DD format.",
    )
    probe_parser.add_argument(
        "--from-time",
        default=DEFAULT_FROM_TIME,
        help=f"Start time in 24-hour HHMM format (default: {DEFAULT_FROM_TIME}).",
    )
    probe_parser.add_argument(
        "--to-time",
        default=DEFAULT_TO_TIME,
        help=f"End time in 24-hour HHMM format (default: {DEFAULT_TO_TIME}).",
    )
    probe_parser.add_argument(
        "--days",
        type=str.upper,
        choices=VALID_DAYS,
        default=DEFAULT_DAYS,
        help=f"Day type filter (default: {DEFAULT_DAYS}).",
    )
    probe_parser.add_argument(
        "--toc",
        action="extend",
        nargs="+",
        default=None,
        help="Optional 2-character TOC code filter (repeatable or space-separated).",
    )
    probe_parser.add_argument(
        "--tolerance",
        nargs="+",
        type=int,
        default=list(DEFAULT_TOLERANCE),
        help="Up to 3 non-negative minute thresholds (default: 3 5 10).",
    )
    probe_parser.add_argument(
        "--chunk-days",
        type=int,
        default=DEFAULT_CHUNK_DAYS,
        help=f"Inclusive days per API request chunk (default: {DEFAULT_CHUNK_DAYS}).",
    )
    probe_parser.add_argument(
        "--delay-s",
        type=float,
        default=DEFAULT_DELAY_S,
        help=(
            "Polite delay in seconds between consecutive HTTP requests "
            f"(default: {DEFAULT_DELAY_S})."
        ),
    )
    probe_parser.add_argument(
        "--out-dir",
        type=Path,
        default=DEFAULT_OUT_DIR,
        help=f"Checkpoint output directory (default: {DEFAULT_OUT_DIR}).",
    )
    probe_parser.add_argument(
        "--base-url",
        default=None,
        help="Override RDM_HSP_BASE_URL / default HSP serviceMetrics endpoint.",
    )
    probe_parser.add_argument(
        "--force",
        action="store_true",
        help="Re-fetch chunks even if Parquet checkpoints already exist.",
    )
    probe_parser.set_defaults(handler=_run_probe_command)

    backfill_parser = hsp_subparsers.add_parser(
        "backfill",
        help="Backfill HSP serviceMetrics across London corridors and windows.",
        description=(
            "Batch-query Rail Data Marketplace HSP serviceMetrics across "
            "commuter corridors and standard commute windows with resumable "
            "Parquet checkpoints and optional HTTP request budgets."
        ),
    )
    backfill_parser.add_argument(
        "--corridors",
        type=Path,
        default=None,
        help=(
            "Optional CSV or JSON file of (from_loc, to_loc) CRS pairs "
            "(default: curated London commuter corridors)."
        ),
    )
    backfill_parser.add_argument(
        "--windows",
        nargs="+",
        choices=DEFAULT_BACKFILL_WINDOWS,
        default=list(DEFAULT_BACKFILL_WINDOWS),
        help=(
            "Commute windows to backfill "
            f"(default: {' '.join(DEFAULT_BACKFILL_WINDOWS)})."
        ),
    )
    backfill_parser.add_argument(
        "--from-date",
        required=True,
        help="Inclusive start date in YYYY-MM-DD format.",
    )
    backfill_parser.add_argument(
        "--to-date",
        required=True,
        help="Inclusive end date in YYYY-MM-DD format.",
    )
    backfill_parser.add_argument(
        "--chunk-days",
        type=int,
        default=DEFAULT_CHUNK_DAYS,
        help=f"Inclusive days per API request chunk (default: {DEFAULT_CHUNK_DAYS}).",
    )
    backfill_parser.add_argument(
        "--delay-s",
        type=float,
        default=DEFAULT_DELAY_S,
        help=(
            "Polite delay in seconds between consecutive HTTP requests "
            f"(default: {DEFAULT_DELAY_S})."
        ),
    )
    backfill_parser.add_argument(
        "--tolerance",
        nargs="+",
        type=int,
        default=list(DEFAULT_TOLERANCE),
        help="Up to 3 non-negative minute thresholds (default: 3 5 10).",
    )
    backfill_parser.add_argument(
        "--toc-filter",
        "--toc",
        dest="toc_filter",
        action="extend",
        nargs="+",
        default=None,
        help="Optional 2-character TOC code filter (repeatable or space-separated).",
    )
    backfill_parser.add_argument(
        "--max-requests",
        type=int,
        default=None,
        help=(
            "Maximum live HTTP requests to send before stopping cleanly for "
            "later checkpoint resume."
        ),
    )
    backfill_parser.add_argument(
        "--out-dir",
        type=Path,
        default=DEFAULT_OUT_DIR,
        help=f"Checkpoint output directory (default: {DEFAULT_OUT_DIR}).",
    )
    backfill_parser.add_argument(
        "--base-url",
        default=None,
        help="Override RDM_HSP_BASE_URL / default HSP serviceMetrics endpoint.",
    )
    backfill_parser.add_argument(
        "--force",
        action="store_true",
        help="Re-fetch chunks even if Parquet checkpoints already exist.",
    )
    backfill_parser.add_argument(
        "--continue-on-error",
        action="store_true",
        help=(
            "Record non-auth corridor/window errors and continue instead of "
            "aborting (HTTP 401/403 always fail fast)."
        ),
    )
    backfill_parser.set_defaults(handler=_run_backfill_command)
