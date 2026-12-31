"""Turn the live TfL answers that recorder/ saves in R2 into daily files."""

import contextlib
import json
import os
import re
import tempfile
from collections.abc import Iterator, Mapping, Sequence
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

import polars as pl

from commute_etl.r2 import R2Store

TFL_MODES: tuple[str, ...] = ("tube", "elizabeth-line", "overground", "dlr")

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

# The recorder runs each minute of a weekday from 07:00 to 10:00 and from
# 16:00 to 20:00. Allow for a few gaps, but not for a broken recorder.
_EXPECTED_RECORDINGS = 7 * 60
_MIN_RECORDINGS = _EXPECTED_RECORDINGS * 3 // 4
# A month of recordings can take 1 GB, and R2 is free up to 10 GB.
_KEEP_RECORDINGS = timedelta(days=183)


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


def parse_arrivals(
    payload: Sequence[Mapping[str, Any]],
    polled_at_utc: datetime,
) -> pl.DataFrame:
    """Flatten a TfL arrivals JSON payload into a typed DataFrame.

    Args:
        payload: Deserialised JSON array from /Mode/{mode}/Arrivals.
        polled_at_utc: Poll timestamp recorded on every output row.

    Returns:
        Polars DataFrame conforming to ARRIVAL_SCHEMA.
    """
    polled_at = _normalize_utc(polled_at_utc)
    rows: list[dict[str, Any]] = []

    for item in payload:
        if not isinstance(item, Mapping):
            continue
        expected = _parse_iso_utc(item.get("expectedArrival"))
        # The seconds left count from when TfL made the prediction, which can
        # be a minute before it was saved.
        predicted = _parse_iso_utc(item.get("timestamp"))
        rows.append(
            {
                "polled_at_utc": polled_at,
                "stop_point_id": str(item.get("naptanId") or ""),
                "line_id": str(item.get("lineId") or ""),
                "mode_name": str(item.get("modeName") or ""),
                "direction": _optional_str(item.get("direction")),
                "destination_naptan_id": _optional_str(item.get("destinationNaptanId")),
                "destination_name": _optional_str(item.get("destinationName")),
                "platform_name": _optional_str(item.get("platformName")),
                "vehicle_id": _optional_str(item.get("vehicleId")),
                "expected_arrival_utc": expected,
                "time_to_station_s": round((expected - predicted).total_seconds())
                if expected and predicted
                else None,
            }
        )

    return pl.DataFrame(rows, schema=ARRIVAL_SCHEMA)


def _read_answer(path: Path, dataset: str, day: date) -> pl.DataFrame:
    """Read a saved answer, whose name starts with its UTC time (0730-tube.json).

    Raises:
        ValueError: If the file does not hold a list, or its name no time.
    """
    # The GitHub workflow that recorded trains before recorder/ saved Parquet.
    if path.suffix == ".parquet":
        schema = STATUS_SCHEMA if dataset == "statuses" else ARRIVAL_SCHEMA
        return _align_schema(pl.read_parquet(path), schema)
    asked_at = datetime.strptime(f"{day} {path.name[:4]} +0000", "%Y-%m-%d %H%M %z")
    payload = json.loads(path.read_bytes())
    if not isinstance(payload, list):
        raise ValueError(f"Expected a list in {path.name}")
    parse = parse_line_statuses if dataset == "statuses" else parse_arrivals
    return parse(payload, asked_at)


def compact_day(day: date, store: R2Store) -> list[str]:
    """Merge a UTC day's saved answers into daily files, then delete them.

    Args:
        day: Date to compact, which may already have daily files.
        store: R2 bucket holding the recordings.

    Returns:
        Problems for the owner to look at: answers that could not be read,
        which stay in the bucket, and too few recordings on a weekday.

    Raises:
        RuntimeError: If an uploaded file is not the size of the local one.
    """
    problems: list[str] = []
    for dataset, schema in (("statuses", STATUS_SCHEMA), ("arrivals", ARRIVAL_SCHEMA)):
        # Keep these apart from tfl/daily/, which feeds the map's delays. The
        # recordings are there to check those delays, so must not change them.
        daily_key = f"tfl/recordings/{dataset}/dt={day}/data.parquet"
        frames = [pl.DataFrame(schema=schema)]
        read_keys: list[str] = []
        with tempfile.TemporaryDirectory(prefix="tfl-compact-") as tmp_dir:
            daily_path = Path(tmp_dir) / "daily.parquet"
            # List these first. If another run is deleting them, this one then
            # stops instead of replacing its full daily file with what is left.
            raw_keys = store.list_keys(f"tfl/raw/{dataset}/dt={day}/")
            if store.list_keys(daily_key):
                store.download_file(daily_key, daily_path)
                frames.append(pl.read_parquet(daily_path))
            for key in raw_keys:
                path = Path(tmp_dir) / key.rpartition("/")[2]
                store.download_file(key, path)
                try:
                    frames.append(_read_answer(path, dataset, day))
                    read_keys.append(key)
                except ValueError, pl.exceptions.PolarsError:
                    problems.append(f"could not read {key}, so kept it")
                # A day of answers is about 2 GB, so keep one at a time.
                path.unlink()

            rows = pl.concat(frames).unique()
            # Similar neighbours make a smaller file.
            rows = rows.sort("^(stop_point|line|vehicle)_id$", "polled_at_utc")
            if read_keys:
                _write_parquet_atomic(rows, daily_path)
                store.upload_file(daily_path, daily_key)
                if store.head_content_length(daily_key) != daily_path.stat().st_size:
                    raise RuntimeError(f"{daily_key} did not upload in full")
                store.delete_keys(read_keys)

        # Strikes and holiday closures are reported too, since an empty answer
        # can also be a fault. Only Christmas Day never has any trains.
        if day.weekday() < 5 and (day.month, day.day) != (12, 25):
            for mode in TFL_MODES:
                count = rows.filter(mode_name=mode)["polled_at_utc"].n_unique()
                if count < _MIN_RECORDINGS:
                    found = f"{count} of {_EXPECTED_RECORDINGS} recordings"
                    problems.append(f"only {found} held any {mode} {dataset}")
    return problems


def compact_finished_days(
    store: R2Store, today: date
) -> Iterator[tuple[date, list[str]]]:
    """Compact every day before today that still has saved answers.

    Also check each day since the last daily file, or yesterday if there is
    none, because a recorder that has stopped leaves nothing to compact.

    Yields:
        Each day and its problems, oldest first.
    """

    def list_days(prefix: str) -> set[date]:
        found = (re.search(r"/dt=([\d-]{10})/", key) for key in store.list_keys(prefix))
        return {date.fromisoformat(match[1]) for match in found if match}

    last = max(list_days("tfl/recordings/arrivals/"), default=today - timedelta(days=2))
    since = {last + timedelta(days=n) for n in range(1, (today - last).days)}
    for day in sorted(since | {day for day in list_days("tfl/raw/") if day < today}):
        yield day, compact_day(day, store)


def delete_old_recordings(store: R2Store, today: date) -> list[str]:
    """Delete daily files from over six months before the newest one.

    Match only the files that `compact_day` writes, as this can't be undone.
    Count back from the newest, so that the last recordings stay if the
    recorder stops.

    Returns:
        The keys deleted.
    """
    pattern = r"tfl/recordings/(?:arrivals|statuses)/dt=(\d{4}-\d\d-\d\d)/data\.parquet"
    days: dict[str, date] = {}
    for key in store.list_keys("tfl/recordings/"):
        if match := re.fullmatch(pattern, key):
            # Leave a date that doesn't exist for someone to look at.
            with contextlib.suppress(ValueError):
                days[key] = date.fromisoformat(match[1])
    oldest = min(today, max(days.values(), default=today)) - _KEEP_RECORDINGS
    old = [key for key, day in days.items() if day < oldest]
    store.delete_keys(old)
    return old
