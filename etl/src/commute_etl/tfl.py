"""TfL Unified API collector and nightly R2 Parquet compaction."""

import contextlib
import logging
import os
import tempfile
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

import httpx
import polars as pl

from commute_etl.http import request_with_retry
from commute_etl.r2 import R2Store

logger = logging.getLogger(__name__)

TFL_BASE_URL = "https://api.tfl.gov.uk"
TFL_MODES: tuple[str, ...] = ("tube", "elizabeth-line", "overground", "dlr")
TFL_DATASETS: tuple[str, ...] = ("statuses", "arrivals")

HUB_STOP_POINTS: dict[str, tuple[str, ...]] = {
    "bank_monument": ("940GZZLUBNK", "940GZZLUMMT", "940GZZDLBNK"),
    # The rail ID covers both the Elizabeth line and the Overground.
    "liverpool_street": ("940GZZLULVT", "910GLIVST"),
    "soho_mayfair": (
        "940GZZLUOXC",
        "940GZZLUBND",
        "910GBONDST",
        "940GZZLUTCR",
        "910GTOTCTRD",
        "940GZZLUGPK",
        "940GZZLUPCC",
    ),
    "farringdon": ("940GZZLUFCN", "910GFRNDXR"),
    "canary_wharf": ("940GZZLUCYF", "910GCANWHRF", "940GZZDLCAN"),
    "london_bridge": ("940GZZLULNB",),
    "victoria": ("940GZZLUVIC",),
    "old_street": ("940GZZLUODS",),
    "kings_cross": ("940GZZLUKSX",),
    "paddington": ("940GZZLUPAC", "910GPADTON"),
    "stratford": ("940GZZLUSTD", "910GSTFD", "940GZZDLSTD"),
}

STATUS_SCHEMA: dict[str, pl.DataType] = {
    "polled_at_utc": pl.Datetime("us", "UTC"),
    "line_id": pl.Utf8(),
    "line_name": pl.Utf8(),
    "mode_name": pl.Utf8(),
    "severity_code": pl.Int64(),
    "severity_desc": pl.Utf8(),
    "reason": pl.Utf8(),
}

ARRIVAL_SCHEMA: dict[str, pl.DataType] = {
    "polled_at_utc": pl.Datetime("us", "UTC"),
    "hub_key": pl.Utf8(),
    "stop_point_id": pl.Utf8(),
    "line_id": pl.Utf8(),
    "mode_name": pl.Utf8(),
    "direction": pl.Utf8(),
    "destination_naptan_id": pl.Utf8(),
    "destination_name": pl.Utf8(),
    "platform_name": pl.Utf8(),
    "vehicle_id": pl.Utf8(),
    "expected_arrival_utc": pl.Datetime("us", "UTC"),
    "time_to_station_s": pl.Int64(),
}

STATUS_DEDUP_SORT_COLS: tuple[str, ...] = (
    "polled_at_utc",
    "line_id",
    "severity_code",
    "severity_desc",
    "reason",
)

ARRIVAL_DEDUP_SORT_COLS: tuple[str, ...] = (
    "polled_at_utc",
    "stop_point_id",
    "line_id",
    "vehicle_id",
    "expected_arrival_utc",
    "platform_name",
)

_DATASET_CONFIG: dict[str, tuple[dict[str, pl.DataType], tuple[str, ...]]] = {
    "statuses": (STATUS_SCHEMA, STATUS_DEDUP_SORT_COLS),
    "arrivals": (ARRIVAL_SCHEMA, ARRIVAL_DEDUP_SORT_COLS),
}

_DEFAULT_HTTP_TIMEOUT_S = 30.0


@dataclass(frozen=True, slots=True)
class PollResult:
    """Summary of a single TfL poll run."""

    polled_at_utc: datetime
    statuses_path: Path
    arrivals_path: Path
    status_rows: int
    arrival_rows: int
    uploaded_keys: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class DatasetCompactionResult:
    """Summary of compacting one TfL dataset for a single UTC date."""

    dataset: str
    date: date
    raw_files: int
    existing_daily_merged: bool
    rows_written: int
    daily_key: str | None
    pruned_keys: int


def _normalize_utc(timestamp: datetime) -> datetime:
    """Convert a datetime to timezone-aware UTC.

    Args:
        timestamp: Naive (assumed UTC) or timezone-aware datetime.

    Returns:
        Timezone-aware UTC datetime.
    """
    if timestamp.tzinfo is None:
        return timestamp.replace(tzinfo=UTC)
    return timestamp.astimezone(UTC)


def _optional_str(value: Any) -> str | None:
    """Coerce a JSON value to an optional string.

    Args:
        value: Raw JSON field value.

    Returns:
        String representation, or None if value is None.
    """
    if value is None:
        return None
    return str(value)


def _to_int(value: Any) -> int | None:
    """Safely coerce a JSON field value to an integer.

    Args:
        value: Raw JSON field value.

    Returns:
        Parsed int, or None if value is missing, boolean, or non-integer.
    """
    if value is None or isinstance(value, bool):
        return None
    try:
        return int(value)
    except TypeError, ValueError:
        return None


def _parse_iso_utc(value: Any) -> datetime | None:
    """Parse an ISO-8601 timestamp string into a UTC datetime.

    Args:
        value: Raw JSON timestamp field.

    Returns:
        UTC datetime, or None if missing or unparseable.
    """
    if not isinstance(value, str):
        return None
    stripped = value.strip()
    if not stripped:
        return None
    try:
        parsed = datetime.fromisoformat(stripped)
    except ValueError:
        return None
    return _normalize_utc(parsed)


def _clean_app_key(app_key: str | None) -> str | None:
    """Strip whitespace from a TfL app key and treat blanks as None.

    Args:
        app_key: Optional raw TfL app key.

    Returns:
        Non-empty trimmed key, or None.
    """
    if app_key is None:
        return None
    stripped = app_key.strip()
    return stripped or None


def _build_params(app_key: str | None) -> dict[str, str] | None:
    """Construct query parameters for a TfL API request.

    Args:
        app_key: Optional TfL app key.

    Returns:
        Dict containing app_key when set, otherwise None.
    """
    cleaned = _clean_app_key(app_key)
    if cleaned is None:
        return None
    return {"app_key": cleaned}


def _resolve_hubs(
    hubs: Sequence[str] | None,
) -> list[tuple[str, tuple[str, ...]]]:
    """Validate and resolve requested hub keys into StopPoint tuples.

    Args:
        hubs: Optional sequence of hub names; None selects all hubs.

    Returns:
        Deduplicated list of (hub_key, stop_point_ids) pairs in order.

    Raises:
        ValueError: If any requested hub name is unknown.
    """
    if hubs is None:
        return list(HUB_STOP_POINTS.items())

    unknown = [hub for hub in hubs if hub not in HUB_STOP_POINTS]
    if unknown:
        valid = ", ".join(HUB_STOP_POINTS)
        bad = ", ".join(unknown)
        raise ValueError(f"Unknown hub(s): {bad}. Valid hubs: {valid}")

    seen: set[str] = set()
    resolved: list[tuple[str, tuple[str, ...]]] = []
    for hub in hubs:
        if hub not in seen:
            seen.add(hub)
            resolved.append((hub, HUB_STOP_POINTS[hub]))
    return resolved


def _write_parquet_atomic(df: pl.DataFrame, path: Path) -> None:
    """Write a Polars DataFrame as ZSTD Parquet atomically.

    Writes to a temporary file in the target directory and replaces the
    destination path via os.replace.

    Args:
        df: DataFrame to serialise.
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


def _align_schema(
    df: pl.DataFrame,
    schema: Mapping[str, pl.DataType],
) -> pl.DataFrame:
    """Select and cast columns to match the canonical dataset schema.

    Args:
        df: Input DataFrame read from Parquet.
        schema: Target column-to-dtype mapping.

    Returns:
        DataFrame with exact column order and Polars dtypes.
    """
    return df.select([pl.col(name).cast(dtype) for name, dtype in schema.items()])


def parse_line_statuses(
    payload: Sequence[Mapping[str, Any]],
    polled_at_utc: datetime,
) -> pl.DataFrame:
    """Flatten a TfL line status JSON payload into a typed Polars DataFrame.

    Args:
        payload: Deserialised JSON array from /Line/Mode/.../Status.
        polled_at_utc: Poll timestamp recorded on every output row.

    Returns:
        Polars DataFrame conforming to STATUS_SCHEMA.
    """
    polled_at = _normalize_utc(polled_at_utc)
    rows: list[dict[str, Any]] = []

    for line in payload:
        if not isinstance(line, Mapping):
            continue
        statuses = line.get("lineStatuses")
        if not isinstance(statuses, list):
            continue
        line_id = str(line.get("id") or "")
        line_name = str(line.get("name") or "")
        mode_name = str(line.get("modeName") or "")

        for status in statuses:
            if not isinstance(status, Mapping):
                continue
            rows.append(
                {
                    "polled_at_utc": polled_at,
                    "line_id": line_id,
                    "line_name": line_name,
                    "mode_name": mode_name,
                    "severity_code": _to_int(status.get("statusSeverity")),
                    "severity_desc": str(status.get("statusSeverityDescription") or ""),
                    "reason": _optional_str(status.get("reason")),
                }
            )

    return pl.DataFrame(rows, schema=STATUS_SCHEMA)


def parse_stop_arrivals(
    payload: Sequence[Mapping[str, Any]],
    *,
    hub_key: str,
    stop_point_id: str,
    polled_at_utc: datetime,
) -> pl.DataFrame:
    """Flatten a TfL StopPoint arrivals JSON payload into a typed DataFrame.

    Args:
        payload: Deserialised JSON array from /StopPoint/{id}/Arrivals.
        hub_key: Logical hub key owning the queried StopPoint.
        stop_point_id: Queried TfL StopPoint ID.
        polled_at_utc: Poll timestamp recorded on every output row.

    Returns:
        Polars DataFrame conforming to ARRIVAL_SCHEMA.
    """
    polled_at = _normalize_utc(polled_at_utc)
    rows: list[dict[str, Any]] = []

    for item in payload:
        if not isinstance(item, Mapping):
            continue
        rows.append(
            {
                "polled_at_utc": polled_at,
                "hub_key": hub_key,
                "stop_point_id": stop_point_id,
                "line_id": str(item.get("lineId") or ""),
                "mode_name": str(item.get("modeName") or ""),
                "direction": _optional_str(item.get("direction")),
                "destination_naptan_id": _optional_str(item.get("destinationNaptanId")),
                "destination_name": _optional_str(item.get("destinationName")),
                "platform_name": _optional_str(item.get("platformName")),
                "vehicle_id": _optional_str(item.get("vehicleId")),
                "expected_arrival_utc": _parse_iso_utc(item.get("expectedArrival")),
                "time_to_station_s": _to_int(item.get("timeToStation")),
            }
        )

    return pl.DataFrame(rows, schema=ARRIVAL_SCHEMA)


def _tfl_get_json(
    client: httpx.Client,
    url: str,
    *,
    app_key: str | None = None,
) -> list[Any]:
    """Fetch a JSON list from a TfL endpoint, redacting app_key on HTTP errors.

    Args:
        client: Active httpx.Client used for the HTTP request.
        url: Fully qualified TfL endpoint URL.
        app_key: Optional TfL Unified API application key.

    Returns:
        Deserialised JSON list payload.

    Raises:
        httpx.HTTPStatusError: On HTTP failure, with any app_key query
            parameter redacted from the error message.
        ValueError: If the API response is not a JSON list.
    """
    try:
        response = request_with_retry(
            client,
            "GET",
            url,
            params=_build_params(app_key),
        )
    except httpx.HTTPStatusError as exc:
        raw_url = exc.request.url
        if "app_key" not in raw_url.params:
            raise
        redacted_url = raw_url.copy_set_param("app_key", "REDACTED")
        message = str(exc).replace(str(raw_url), str(redacted_url))
        raise httpx.HTTPStatusError(
            message,
            request=exc.request,
            response=exc.response,
        ) from None

    payload = response.json()
    if not isinstance(payload, list):
        raise ValueError(
            f"Expected list response from {url}, got {type(payload).__name__}"
        )
    return payload


def fetch_line_statuses(
    client: httpx.Client,
    *,
    polled_at_utc: datetime,
    modes: Sequence[str] = TFL_MODES,
    app_key: str | None = None,
    base_url: str = TFL_BASE_URL,
) -> pl.DataFrame:
    """Fetch current line statuses from the TfL Unified API.

    Args:
        client: Active httpx.Client used for the HTTP request.
        polled_at_utc: Poll timestamp attached to returned rows.
        modes: TfL modes to query.
        app_key: Optional TfL Unified API application key.
        base_url: TfL API base URL.

    Returns:
        Typed Polars DataFrame conforming to STATUS_SCHEMA.

    Raises:
        httpx.HTTPStatusError: On HTTP failure, with app_key redacted.
        ValueError: If the API response is not a JSON list.
    """
    url = f"{base_url.rstrip('/')}/Line/Mode/{','.join(modes)}/Status"
    payload = _tfl_get_json(client, url, app_key=app_key)
    return parse_line_statuses(payload, polled_at_utc)


def fetch_stop_arrivals(
    client: httpx.Client,
    *,
    hub_key: str,
    stop_point_id: str,
    polled_at_utc: datetime,
    app_key: str | None = None,
    base_url: str = TFL_BASE_URL,
) -> pl.DataFrame:
    """Fetch live arrival predictions for one TfL StopPoint.

    Args:
        client: Active httpx.Client used for the HTTP request.
        hub_key: Logical hub key owning stop_point_id.
        stop_point_id: TfL StopPoint NaPTAN identifier.
        polled_at_utc: Poll timestamp attached to returned rows.
        app_key: Optional TfL Unified API application key.
        base_url: TfL API base URL.

    Returns:
        Typed Polars DataFrame conforming to ARRIVAL_SCHEMA.

    Raises:
        httpx.HTTPStatusError: On HTTP failure, with app_key redacted.
        ValueError: If the API response is not a JSON list.
    """
    url = f"{base_url.rstrip('/')}/StopPoint/{stop_point_id}/Arrivals"
    payload = _tfl_get_json(client, url, app_key=app_key)
    return parse_stop_arrivals(
        payload,
        hub_key=hub_key,
        stop_point_id=stop_point_id,
        polled_at_utc=polled_at_utc,
    )


def fetch_hub_arrivals(
    client: httpx.Client,
    *,
    polled_at_utc: datetime,
    hubs: Sequence[str] | None = None,
    app_key: str | None = None,
    base_url: str = TFL_BASE_URL,
) -> pl.DataFrame:
    """Fetch live arrival predictions across all configured hub StopPoints.

    Args:
        client: Active httpx.Client used for HTTP requests.
        polled_at_utc: Poll timestamp attached to returned rows.
        hubs: Optional subset of hub keys to query; None queries all hubs.
        app_key: Optional TfL Unified API application key.
        base_url: TfL API base URL.

    Returns:
        Concatenated Polars DataFrame conforming to ARRIVAL_SCHEMA.
    """
    resolved_hubs = _resolve_hubs(hubs)
    frames: list[pl.DataFrame] = []
    for hub_key, stop_point_ids in resolved_hubs:
        for stop_point_id in stop_point_ids:
            frames.append(
                fetch_stop_arrivals(
                    client,
                    hub_key=hub_key,
                    stop_point_id=stop_point_id,
                    polled_at_utc=polled_at_utc,
                    app_key=app_key,
                    base_url=base_url,
                )
            )
    if not frames:
        return pl.DataFrame(schema=ARRIVAL_SCHEMA)
    return pl.concat(frames, how="vertical")


def poll_tfl(
    *,
    out_dir: Path,
    upload_r2: bool = False,
    hubs: Sequence[str] | None = None,
    app_key: str | None = None,
    polled_at_utc: datetime | None = None,
    client: httpx.Client | None = None,
    store: R2Store | None = None,
    base_url: str = TFL_BASE_URL,
) -> PollResult:
    """Poll TfL statuses and hub arrivals, write ZSTD Parquet, and upload.

    Args:
        out_dir: Local output root directory.
        upload_r2: Whether to upload written Parquet files to Cloudflare R2.
        hubs: Optional subset of hub keys to poll; None polls all hubs.
        app_key: Optional TfL Unified API key; anonymous requests are allowed.
        polled_at_utc: Optional poll timestamp; defaults to current UTC time.
        client: Optional pre-built httpx.Client for dependency injection.
        store: Optional pre-built R2Store; loaded from env when upload_r2 is
            True and store is None.
        base_url: TfL API base URL.

    Returns:
        PollResult describing written files, row counts, and uploaded R2 keys.
    """
    # Validate hub names and R2 config before issuing network calls.
    resolved_hubs = _resolve_hubs(hubs)
    hub_names = [hub_key for hub_key, _ in resolved_hubs]
    active_store = store
    if upload_r2 and active_store is None:
        active_store = R2Store.from_env()

    cleaned_key = _clean_app_key(app_key)
    if cleaned_key is None:
        logger.info("TFL_APP_KEY not set; polling TfL API anonymously.")

    polled_at = _normalize_utc(
        polled_at_utc if polled_at_utc is not None else datetime.now(UTC)
    )

    client_cm = (
        contextlib.nullcontext(client)
        if client is not None
        else httpx.Client(timeout=_DEFAULT_HTTP_TIMEOUT_S)
    )
    with client_cm as active_client:
        statuses_df = fetch_line_statuses(
            active_client,
            polled_at_utc=polled_at,
            app_key=cleaned_key,
            base_url=base_url,
        )
        arrivals_df = fetch_hub_arrivals(
            active_client,
            polled_at_utc=polled_at,
            hubs=hub_names,
            app_key=cleaned_key,
            base_url=base_url,
        )

    dt_str = polled_at.strftime("%Y-%m-%d")
    time_str = polled_at.strftime("%H%M%S")

    statuses_path = (
        out_dir / "raw" / "statuses" / f"dt={dt_str}" / f"{time_str}.parquet"
    )
    arrivals_path = (
        out_dir / "raw" / "arrivals" / f"dt={dt_str}" / f"{time_str}.parquet"
    )

    _write_parquet_atomic(statuses_df, statuses_path)
    _write_parquet_atomic(arrivals_df, arrivals_path)

    uploaded_keys: list[str] = []
    if upload_r2 and active_store is not None:
        statuses_key = f"tfl/raw/statuses/dt={dt_str}/{time_str}.parquet"
        arrivals_key = f"tfl/raw/arrivals/dt={dt_str}/{time_str}.parquet"
        active_store.upload_file(statuses_path, statuses_key)
        active_store.upload_file(arrivals_path, arrivals_key)
        uploaded_keys.extend((statuses_key, arrivals_key))

    return PollResult(
        polled_at_utc=polled_at,
        statuses_path=statuses_path,
        arrivals_path=arrivals_path,
        status_rows=statuses_df.height,
        arrival_rows=arrivals_df.height,
        uploaded_keys=tuple(uploaded_keys),
    )


def compact_day(
    target_date: date,
    store: R2Store,
    *,
    prune_raw: bool = False,
) -> dict[str, DatasetCompactionResult]:
    """Compact raw TfL Parquet snapshots in R2 into daily Parquet files.

    Merges any pre-existing daily file for target_date so repeated runs are
    idempotent and never discard previously compacted rows. Verifies that the
    uploaded daily file exists with a positive content length before deleting
    raw keys when prune_raw is True.

    Args:
        target_date: UTC calendar date to compact.
        store: Configured R2Store instance.
        prune_raw: Whether to delete raw Parquet keys after verifying the
            uploaded daily file.

    Returns:
        Mapping from dataset name ("statuses", "arrivals") to its
        DatasetCompactionResult.

    Raises:
        RuntimeError: If an uploaded daily object reports a non-positive size.
    """
    dt_str = target_date.isoformat()
    results: dict[str, DatasetCompactionResult] = {}

    for dataset in TFL_DATASETS:
        schema, key_cols = _DATASET_CONFIG[dataset]
        raw_prefix = f"tfl/raw/{dataset}/dt={dt_str}/"
        raw_keys = sorted(
            key for key in store.list_keys(raw_prefix) if key.endswith(".parquet")
        )

        if not raw_keys:
            results[dataset] = DatasetCompactionResult(
                dataset=dataset,
                date=target_date,
                raw_files=0,
                existing_daily_merged=False,
                rows_written=0,
                daily_key=None,
                pruned_keys=0,
            )
            continue

        daily_key = f"tfl/daily/{dataset}/dt={dt_str}/data.parquet"
        existing_daily = daily_key in store.list_keys(daily_key)

        with tempfile.TemporaryDirectory(
            prefix=f"tfl-compact-{dataset}-"
        ) as tmp_dir_name:
            tmp_dir = Path(tmp_dir_name)
            frames: list[pl.DataFrame] = []

            if existing_daily:
                existing_path = tmp_dir / "existing_daily.parquet"
                store.download_file(daily_key, existing_path)
                frames.append(_align_schema(pl.read_parquet(existing_path), schema))

            for index, raw_key in enumerate(raw_keys):
                raw_path = tmp_dir / f"raw_{index:06d}.parquet"
                store.download_file(raw_key, raw_path)
                frames.append(_align_schema(pl.read_parquet(raw_path), schema))

            combined = (
                pl.concat(frames, how="vertical")
                .unique(
                    subset=list(key_cols),
                    keep="last",
                    maintain_order=True,
                )
                .sort(list(key_cols), nulls_last=True)
            )

            daily_local_path = tmp_dir / "daily.parquet"
            _write_parquet_atomic(combined, daily_local_path)
            store.upload_file(daily_local_path, daily_key)

            content_length = store.head_content_length(daily_key)
            if content_length <= 0:
                raise RuntimeError(
                    f"Compacted R2 object {daily_key} has invalid size: "
                    f"{content_length}"
                )

            pruned_keys = 0
            if prune_raw:
                store.delete_keys(raw_keys)
                pruned_keys = len(raw_keys)

        results[dataset] = DatasetCompactionResult(
            dataset=dataset,
            date=target_date,
            raw_files=len(raw_keys),
            existing_daily_merged=existing_daily,
            rows_written=combined.height,
            daily_key=daily_key,
            pruned_keys=pruned_keys,
        )

    return results
