"""Rail Data Marketplace HSP serviceMetrics probe."""

import argparse
import math
import os
import re
import sys
import tempfile
import time
from collections.abc import Callable, Mapping, Sequence
from contextlib import nullcontext
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any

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

    Returns:
        HspProbeResult containing the combined DataFrame and chunk stats.

    Raises:
        ValueError: If credentials, endpoint, chunk_days, or delay_s are
            invalid.
        httpx.HTTPError: If an HTTP request fails after exhausting retries.
    """
    if isinstance(delay_s, bool) or not math.isfinite(delay_s) or delay_s < 0:
        raise ValueError(f"delay_s must be a non-negative finite number, got {delay_s}")

    resolved_key = resolve_api_key(api_key)
    resolved_url = resolve_base_url(base_url)
    chunks = iter_date_chunks(query.from_date, query.to_date, chunk_days=chunk_days)

    headers = {
        "x-apikey": resolved_key,
        "Accept": "application/json",
    }

    frames: list[pl.DataFrame] = []
    checkpoint_paths: list[Path] = []
    fetched_chunks = 0
    resumed_chunks = 0
    sent_http_request = False

    client_ctx = (
        nullcontext(client) if client is not None else httpx.Client(timeout=timeout_s)
    )
    with client_ctx as active_client:
        for chunk_from, chunk_to in chunks:
            checkpoint_path = checkpoint_path_for_chunk(
                out_dir, query, chunk_from, chunk_to
            )
            checkpoint_paths.append(checkpoint_path)

            if not force and checkpoint_path.is_file():
                frames.append(pl.read_parquet(checkpoint_path))
                resumed_chunks += 1
                continue

            if sent_http_request and delay_s > 0:
                sleep(delay_s)

            payload = build_request_payload(query, chunk_from, chunk_to)
            retry_kwargs: dict[str, Any] = {
                "max_retries": max_retries,
                "base_backoff_s": base_backoff_s,
                "max_backoff_s": max_backoff_s,
                "sleep": sleep,
                "headers": headers,
                "json": payload,
            }
            if jitter is not None:
                retry_kwargs["jitter"] = jitter

            response = request_with_retry(
                active_client,
                "POST",
                resolved_url,
                **retry_kwargs,
            )
            sent_http_request = True

            chunk_df = parse_service_metrics_response(
                response.json(),
                query,
                chunk_from,
                chunk_to,
            )
            _write_parquet_atomic(chunk_df, checkpoint_path)
            frames.append(chunk_df)
            fetched_chunks += 1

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
