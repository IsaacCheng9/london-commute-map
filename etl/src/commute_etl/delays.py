"""Build the `delays.bin` (LCMD v1) reliability snapshot from TfL data."""

import argparse
import contextlib
import json
import math
import re
import struct
import sys
from collections import defaultdict
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import polars as pl

from commute_etl.rents import _is_same_file, _staged_output

DELAYS_MAGIC = b"LCMD"
DELAYS_VERSION = 1
DELAYS_FLAGS = 0
DELAYS_HEADER_STRUCT = struct.Struct("<4sHHI")
DELAYS_HEADER_SIZE = DELAYS_HEADER_STRUCT.size

DELAY_PERCENTILES: tuple[int, ...] = (10, 25, 50, 60, 70, 80, 90, 95, 99)
DELAY_QUANTILE_COUNT = len(DELAY_PERCENTILES)
MAX_CANCEL_BPS = 10_000
MIN_DELAY_QUANTILE_S = -32768
MAX_DELAY_QUANTILE_S = 32767
NO_DELAY_PROFILE = 0xFFFF
# 0xFFFF is reserved as NO_DELAY_PROFILE in timetable.bin.
MAX_DELAY_PROFILES = NO_DELAY_PROFILE
DEFAULT_MIN_LIVE_SAMPLES = 50
DEFAULT_RECENT_EJT_PERIODS = 13

# Window bitmasks matching engine/router-core/src/snapshot.rs and timetable.py.
WINDOW_ALL = 0
WINDOW_WEEKDAY_AM = 1 << 0
WINDOW_SATURDAY_LATE = 1 << 1
WINDOW_WEEKDAY_PM = 1 << 2

_WINDOW_NAMES: dict[int, str] = {
    WINDOW_ALL: "all",
    WINDOW_WEEKDAY_AM: "weekday_am",
    WINDOW_SATURDAY_LATE: "saturday_late",
    WINDOW_WEEKDAY_PM: "weekday_pm",
}

PROFILES_SCHEMA: dict[str, pl.DataType] = {
    "profile_id": pl.UInt16(),
    "line": pl.Utf8(),
    "window_mask": pl.UInt8(),
    "p_cancel_bps": pl.UInt16(),
    "p50_s": pl.Int16(),
    "p90_s": pl.Int16(),
    "source": pl.Utf8(),
}

_LONDON_TZ = ZoneInfo("Europe/London")

# Standard normal quantiles z_p for DELAY_PERCENTILES.
_NORMAL_Z: tuple[float, ...] = (
    -1.2815515655446004,
    -0.6744897501960817,
    0.0,
    0.2533471031357997,
    0.5244005127080407,
    0.8416212335729143,
    1.2815515655446004,
    1.6448536269514722,
    2.3263478740408408,
)
# Right-skewed log-normal shape for fitting EJT mean to 9 delay quantiles.
_EJT_LOGNORMAL_SIGMA = 0.85
# Conservative cancellation fallback (bps per minute of EJT) when operated_pct
# is absent, capped below severe-disruption levels.
_EJT_FALLBACK_CANCEL_BPS_PER_MIN = 35.0
_EJT_FALLBACK_CANCEL_MAX_BPS = 1500

# Ignore artificial gaps across service-day boundaries in arrival headways.
_MAX_HEADWAY_S = 3600
_MIN_PLATFORM_BASE_SAMPLES = 4
_SEVERE_HEADWAY_EXCESS_S = 900

_LINE_ALIASES: dict[str, str] = {
    "bakerloo": "Bakerloo",
    "central": "Central",
    "circle": "Circle",
    "district": "District",
    "dlr": "DLR",
    "docklands light railway": "DLR",
    "hammersmith & city": "Hammersmith & City",
    "hammersmith and city": "Hammersmith & City",
    "hammersmith-city": "Hammersmith & City",
    "hammersmith city": "Hammersmith & City",
    "h&c": "Hammersmith & City",
    "h & c": "Hammersmith & City",
    "h and c": "Hammersmith & City",
    "jubilee": "Jubilee",
    "metropolitan": "Metropolitan",
    "met": "Metropolitan",
    "northern": "Northern",
    "piccadilly": "Piccadilly",
    "victoria": "Victoria",
    "waterloo & city": "Waterloo & City",
    "waterloo and city": "Waterloo & City",
    "waterloo-city": "Waterloo & City",
    "waterloo city": "Waterloo & City",
    "w&c": "Waterloo & City",
    "w & c": "Waterloo & City",
    "w and c": "Waterloo & City",
    "elizabeth": "Elizabeth",
    "elizabeth-line": "Elizabeth",
    "london overground": "London Overground",
    "london-overground": "London Overground",
    "liberty": "Liberty",
    "lioness": "Lioness",
    "mildmay": "Mildmay",
    "suffragette": "Suffragette",
    "weaver": "Weaver",
    "windrush": "Windrush",
}

_EJT_LINE_ALIASES: tuple[str, ...] = ("line", "line_name")
_EJT_VALUE_ALIASES: tuple[str, ...] = (
    "excess_journey_time_mins",
    "ejt_mins",
    "average_excess_journey_time",
    "excess_journey_time",
    "ejt",
)
_EJT_OPERATED_ALIASES: tuple[str, ...] = (
    "scheduled_operated_pct",
    "pct_scheduled_operated",
    "operated_pct",
)
_EJT_YEAR_ALIASES: tuple[str, ...] = ("financial_year", "year")
_EJT_PERIOD_ALIASES: tuple[str, ...] = ("period", "reporting_period", "date")

_STATUS_SEVERITY_ALIASES: tuple[str, ...] = ("severity_code", "status_severity")
_LINE_SUFFIX_RE = re.compile(r"(?:^|\s+)line$", re.IGNORECASE)
_SPACE_RE = re.compile(r"\s+")
_NATURAL_TOKEN_RE = re.compile(r"(\d+)")

# Non-operating TfL statusSeverity codes (normal overnight closures) excluded
# from live reliability samples so closed hours do not dilute active service.
_NON_OPERATING_SEVERITIES = frozenset({20})  # Service Closed

# Map TfL Unified API statusSeverity codes to (cancel weight, implied delay s).
# Good Service (10) and non-delay informational codes (e.g. 17-19) resolve to
# (0.0, 0); active disruption codes above 10 (11, 16) are mapped explicitly.
_SEVERITY_IMPACTS: dict[int, tuple[float, int]] = {
    0: (0.10, 480),  # Special Service
    1: (1.00, 1800),  # Closed
    2: (1.00, 1800),  # Suspended
    3: (0.50, 1200),  # Part Suspended
    4: (0.50, 1200),  # Planned Closure
    5: (0.50, 1200),  # Part Closure
    6: (0.15, 900),  # Severe Delays
    7: (0.25, 720),  # Reduced Service
    8: (0.25, 720),  # Bus Service
    9: (0.03, 300),  # Minor Delays
    11: (0.50, 1200),  # Part Closed
    16: (1.00, 1800),  # Not Running
}


@dataclass(frozen=True, slots=True)
class DelayProfile:
    """One cancellation and delay-quantile profile for `delays.bin`."""

    key: str
    line: str
    window_mask: int
    p_cancel_bps: int
    delay_quantiles_s: tuple[int, ...]
    source: str


@dataclass(frozen=True, slots=True)
class ParsedDelayTable:
    """Decoded contents of an LCMD v1 `delays.bin` payload."""

    flags: int
    p_cancel_bps: tuple[int, ...]
    delay_quantiles_s: tuple[tuple[int, ...], ...]

    @property
    def num_profiles(self) -> int:
        """Return the number of delay profiles in the decoded table."""
        return len(self.p_cancel_bps)


@dataclass(frozen=True, slots=True)
class DelaysBuildResult:
    """Summary of building a `delays.bin` snapshot."""

    out_path: Path
    profiles_path: Path | None
    profiles: tuple[DelayProfile, ...]
    bytes_written: int


@dataclass(frozen=True, slots=True)
class _LiveStatusStats:
    """Empirical status disruption metrics for one (line, window)."""

    sample_count: int
    p_cancel_bps: int
    quantiles_s: tuple[int, ...]


@dataclass(frozen=True, slots=True)
class _LiveArrivalStats:
    """Empirical headway/wait excess metrics for one (line, window)."""

    sample_count: int
    fallback_cancel_bps: int
    quantiles_s: tuple[int, ...]


def normalize_line_name(raw: str) -> str:
    """Normalise a TfL line name to match `transxchange.py` conventions.

    Strips surrounding whitespace and a trailing 'line' suffix, and resolves
    common TfL abbreviations such as 'H&C', 'W&C', and API slugs.

    Args:
        raw: Raw line name or TfL API line ID.

    Returns:
        Canonical line name (e.g. 'Bakerloo', 'Hammersmith & City', 'DLR').

    Raises:
        ValueError: If raw is empty or whitespace-only.
    """
    collapsed = _SPACE_RE.sub(" ", raw.strip())
    if not collapsed:
        raise ValueError("Line name must not be empty")

    stripped = _LINE_SUFFIX_RE.sub("", collapsed).strip()
    if not stripped:
        raise ValueError(f"Line name must not be empty: {raw!r}")

    lower = stripped.lower()
    if lower in _LINE_ALIASES:
        return _LINE_ALIASES[lower]

    hyphen_free = _SPACE_RE.sub(" ", lower.replace("-", " "))
    if hyphen_free in _LINE_ALIASES:
        return _LINE_ALIASES[hyphen_free]

    return stripped


def _validate_int_in_range(value: Any, *, low: int, high: int, label: str) -> int:
    """Verify that value is a non-bool int within [low, high].

    Args:
        value: Candidate integer value.
        low: Inclusive lower bound.
        high: Inclusive upper bound.
        label: Field name for error messages.

    Returns:
        Validated integer value.

    Raises:
        ValueError: If value is not an integer or is outside [low, high].
    """
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"{label} must be an integer, got {value!r}")
    if value < low or value > high:
        raise ValueError(f"{label}={value} out of range [{low}, {high}]")
    return value


def serialize_delays(profiles: Sequence[DelayProfile]) -> bytes:
    """Serialise delay profiles to canonical LCMD v1 binary bytes.

    Layout (little-endian, tightly packed):
      - Header (12 bytes, <4sHHI): magic b'LCMD', version 1, flags 0, N
      - p_cancel_bps: N * u16 (each in 0..=10000)
      - delay_quantiles_s: 9 * N * i16 (monotonic per profile)

    Args:
        profiles: Sequence of DelayProfile entries to encode.

    Returns:
        Exact LCMD v1 binary payload of length `12 + 20 * len(profiles)`.

    Raises:
        ValueError: If profile count, cancellation rate, quantile count,
            quantile bounds, or monotonicity invariants are violated.
    """
    num_profiles = len(profiles)
    if num_profiles > MAX_DELAY_PROFILES:
        raise ValueError(
            f"Too many delay profiles: {num_profiles} > {MAX_DELAY_PROFILES}"
        )

    cancel_values: list[int] = []
    quantile_values: list[int] = []

    for profile_id, profile in enumerate(profiles):
        bps = _validate_int_in_range(
            profile.p_cancel_bps,
            low=0,
            high=MAX_CANCEL_BPS,
            label=f"p_cancel_bps[{profile_id}]",
        )
        cancel_values.append(bps)

        quantiles = profile.delay_quantiles_s
        if len(quantiles) != DELAY_QUANTILE_COUNT:
            raise ValueError(
                f"delay_quantiles_s[{profile_id}] must have "
                f"{DELAY_QUANTILE_COUNT} entries, got {len(quantiles)}"
            )
        prev: int | None = None
        for q_idx, raw_q in enumerate(quantiles):
            q_val = _validate_int_in_range(
                raw_q,
                low=MIN_DELAY_QUANTILE_S,
                high=MAX_DELAY_QUANTILE_S,
                label=f"delay_quantiles_s[{profile_id}][{q_idx}]",
            )
            if prev is not None and q_val < prev:
                raise ValueError(
                    f"delay_quantiles_s for profile {profile_id} is not "
                    f"monotonic at index {q_idx}: {q_val} < {prev}"
                )
            prev = q_val
            quantile_values.append(q_val)

    header = DELAYS_HEADER_STRUCT.pack(
        DELAYS_MAGIC, DELAYS_VERSION, DELAYS_FLAGS, num_profiles
    )
    if num_profiles == 0:
        return header
    return (
        header
        + struct.pack(f"<{num_profiles}H", *cancel_values)
        + struct.pack(f"<{DELAY_QUANTILE_COUNT * num_profiles}h", *quantile_values)
    )


def parse_delays_binary(data: bytes) -> ParsedDelayTable:
    """Decode and validate an LCMD v1 `delays.bin` binary payload.

    Args:
        data: Raw binary bytes of a `delays.bin` file.

    Returns:
        Validated ParsedDelayTable.

    Raises:
        ValueError: If magic, version, flags, byte length, cancellation rates,
            or quantile monotonicity checks fail.
    """
    if len(data) < DELAYS_HEADER_SIZE:
        raise ValueError(
            f"Truncated LCMD header: expected at least {DELAYS_HEADER_SIZE} "
            f"bytes, got {len(data)}"
        )

    magic, version, flags, num_profiles = DELAYS_HEADER_STRUCT.unpack_from(data, 0)
    if magic != DELAYS_MAGIC:
        raise ValueError(
            f"Invalid LCMD magic: expected {DELAYS_MAGIC!r}, got {magic!r}"
        )
    if version != DELAYS_VERSION:
        raise ValueError(
            f"Unsupported LCMD version: expected {DELAYS_VERSION}, got {version}"
        )
    if flags != DELAYS_FLAGS:
        raise ValueError(
            f"Unsupported LCMD flags: expected {DELAYS_FLAGS}, got {flags}"
        )

    expected_len = DELAYS_HEADER_SIZE + 20 * num_profiles
    if len(data) != expected_len:
        raise ValueError(
            f"LCMD byte length mismatch: expected {expected_len}, got {len(data)}"
        )

    if num_profiles == 0:
        return ParsedDelayTable(flags=flags, p_cancel_bps=(), delay_quantiles_s=())

    cancel_offset = DELAYS_HEADER_SIZE
    quantiles_offset = cancel_offset + 2 * num_profiles

    p_cancel_bps = struct.unpack_from(f"<{num_profiles}H", data, cancel_offset)
    for profile_id, bps in enumerate(p_cancel_bps):
        if bps > MAX_CANCEL_BPS:
            raise ValueError(
                f"p_cancel_bps[{profile_id}]={bps} exceeds {MAX_CANCEL_BPS}"
            )

    raw_quantiles = struct.unpack_from(
        f"<{DELAY_QUANTILE_COUNT * num_profiles}h", data, quantiles_offset
    )
    grouped: list[tuple[int, ...]] = []
    for profile_id in range(num_profiles):
        start = profile_id * DELAY_QUANTILE_COUNT
        chunk = raw_quantiles[start : start + DELAY_QUANTILE_COUNT]
        for q_idx in range(1, DELAY_QUANTILE_COUNT):
            if chunk[q_idx] < chunk[q_idx - 1]:
                raise ValueError(
                    f"delay_quantiles_s for profile {profile_id} is not "
                    f"monotonic at index {q_idx}: "
                    f"{chunk[q_idx]} < {chunk[q_idx - 1]}"
                )
        grouped.append(chunk)

    return ParsedDelayTable(
        flags=flags,
        p_cancel_bps=p_cancel_bps,
        delay_quantiles_s=tuple(grouped),
    )


def _clamp_quantile_s(value: float) -> int:
    """Round and clamp a delay in seconds to signed i16 bounds."""
    rounded = round(value)
    return max(MIN_DELAY_QUANTILE_S, min(MAX_DELAY_QUANTILE_S, rounded))


def _clamp_cancel_bps(value: float) -> int:
    """Round and clamp a cancellation rate in basis points to [0, 10000]."""
    rounded = round(value)
    return max(0, min(MAX_CANCEL_BPS, rounded))


def _enforce_monotonic(values: Iterable[int]) -> tuple[int, ...]:
    """Clamp quantiles to i16 range and enforce non-decreasing order."""
    out: list[int] = []
    for raw in values:
        clamped = max(MIN_DELAY_QUANTILE_S, min(MAX_DELAY_QUANTILE_S, raw))
        if out and clamped < out[-1]:
            clamped = out[-1]
        out.append(clamped)
    return tuple(out)


def _percentile(sorted_values: Sequence[float], pct: float) -> float:
    """Compute a linear-interpolated (R-7) percentile from sorted values.

    Args:
        sorted_values: Non-empty sequence already sorted ascending.
        pct: Percentile in [0, 100].

    Returns:
        Interpolated percentile value.
    """
    n = len(sorted_values)
    if n == 1:
        return float(sorted_values[0])
    pos = (pct / 100.0) * (n - 1)
    lo = math.floor(pos)
    hi = math.ceil(pos)
    if lo == hi:
        return float(sorted_values[lo])
    weight = pos - lo
    return sorted_values[lo] * (1.0 - weight) + sorted_values[hi] * weight


def _quantiles_from_sorted(sorted_values: Sequence[float]) -> tuple[int, ...]:
    """Compute the 9 LCMD delay quantiles from sorted delay samples (s)."""
    return _enforce_monotonic(
        _clamp_quantile_s(_percentile(sorted_values, pct)) for pct in DELAY_PERCENTILES
    )


def fit_ejt_quantiles(ejt_mins: float) -> tuple[int, ...]:
    """Fit a right-skewed log-normal 9-quantile delay curve to mean EJT.

    Uses a log-normal distribution with shape `_EJT_LOGNORMAL_SIGMA` whose
    analytical mean equals `ejt_mins * 60` seconds.

    Args:
        ejt_mins: Mean Excess Journey Time in minutes (finite and >= 0).

    Returns:
        Monotonic 9-tuple of delay quantiles in seconds.

    Raises:
        ValueError: If ejt_mins is NaN, infinite, or negative.
    """
    if not math.isfinite(ejt_mins) or ejt_mins < 0.0:
        raise ValueError(f"ejt_mins must be finite and >= 0, got {ejt_mins!r}")
    if ejt_mins == 0.0:
        return (0,) * DELAY_QUANTILE_COUNT

    mean_s = ejt_mins * 60.0
    sigma = _EJT_LOGNORMAL_SIGMA
    half_var = 0.5 * sigma * sigma
    return _enforce_monotonic(
        _clamp_quantile_s(mean_s * math.exp(sigma * z - half_var)) for z in _NORMAL_Z
    )


def _derive_cancel_bps_from_ejt(ejt_mins: float, operated_pct: float | None) -> int:
    """Compute `p_cancel_bps` from operated percentage or an EJT fallback.

    Args:
        ejt_mins: Mean Excess Journey Time in minutes.
        operated_pct: Optional percentage of scheduled service operated.

    Returns:
        Cancellation probability in basis points (0..=10000).
    """
    if operated_pct is not None:
        return _clamp_cancel_bps((100.0 - operated_pct) * 100.0)
    if ejt_mins <= 0.0:
        return 0
    return min(
        _EJT_FALLBACK_CANCEL_MAX_BPS,
        _clamp_cancel_bps(ejt_mins * _EJT_FALLBACK_CANCEL_BPS_PER_MIN),
    )


def _normalize_col_key(name: str) -> str:
    """Canonicalise a column header for case-insensitive alias matching."""
    return re.sub(r"[^a-z0-9]+", "_", name.strip().lower()).strip("_")


def _find_column(columns: Sequence[str], aliases: Sequence[str]) -> str | None:
    """Return the first actual column matching any canonical alias."""
    by_key = {_normalize_col_key(col): col for col in columns}
    for alias in aliases:
        if alias in by_key:
            return by_key[alias]
    return None


def _parse_float(value: Any, *, field: str, allow_percent: bool = False) -> float:
    """Parse a finite float from a CSV or Parquet cell.

    Args:
        value: Raw cell value.
        field: Column label for error messages.
        allow_percent: Whether to strip a trailing '%' sign from strings.

    Returns:
        Finite float value.

    Raises:
        ValueError: If value cannot be parsed or is non-finite.
    """
    if value is None or isinstance(value, bool):
        raise ValueError(f"Invalid numeric value for {field}: {value!r}")
    if isinstance(value, (int, float)):
        parsed = float(value)
    elif isinstance(value, str):
        cleaned = value.strip()
        if allow_percent and cleaned.endswith("%"):
            cleaned = cleaned[:-1].strip()
        if not cleaned:
            raise ValueError(f"Missing numeric value for {field}")
        try:
            parsed = float(cleaned)
        except ValueError as exc:
            raise ValueError(f"Invalid numeric value for {field}: {value!r}") from exc
    else:
        raise ValueError(f"Invalid numeric value for {field}: {value!r}")

    if not math.isfinite(parsed):
        raise ValueError(f"Non-finite numeric value for {field}: {value!r}")
    return parsed


def _natural_sort_key(value: Any) -> tuple[tuple[int, int | str], ...]:
    """Build a natural sort key so 'P2' < 'P10' and '2024/25' < '2025/26'."""
    if value is None:
        return ()
    text = str(value).strip()
    parts: list[tuple[int, int | str]] = []
    for token in _NATURAL_TOKEN_RE.split(text):
        if not token:
            continue
        if token.isdigit():
            parts.append((0, int(token)))
        else:
            parts.append((1, token.lower()))
    return tuple(parts)


def _read_tabular(path: Path) -> pl.DataFrame:
    """Read a CSV or Parquet table, raising ValueError on I/O or format errors.

    Args:
        path: Path to a `.csv`, `.parquet`, or `.pq` file.

    Returns:
        Loaded Polars DataFrame.

    Raises:
        ValueError: If the file cannot be read or has an unsupported format.
    """
    if not path.exists():
        raise ValueError(f"Input file does not exist: {path}")
    if path.is_dir():
        raise ValueError(f"Expected a file, got a directory: {path}")

    suffix = path.suffix.lower()
    try:
        if suffix in {".parquet", ".pq"}:
            return pl.read_parquet(path)
        if suffix == ".csv":
            return pl.read_csv(path, infer_schema_length=None)
    except (OSError, pl.exceptions.PolarsError) as exc:
        raise ValueError(f"Could not read {path}: {exc}") from exc

    raise ValueError(f"Unsupported input format for {path}: expected .csv or .parquet")


def load_ejt_profiles(
    ejt_path: Path, *, recent_periods: int = DEFAULT_RECENT_EJT_PERIODS
) -> dict[str, DelayProfile]:
    """Load and aggregate a TfL EJT / Lost Customer Hours table into profiles.

    Args:
        ejt_path: Path to a CSV or Parquet table of per-line TfL metrics.
        recent_periods: Maximum number of most-recent periods to aggregate per
            line when period/financial_year columns are present.

    Returns:
        Mapping from canonical line name to its line-wide (`window_mask=0`)
        DelayProfile with `source='ejt'`.

    Raises:
        ValueError: If required columns are missing, values are invalid, or
            the table is empty.
    """
    if recent_periods < 1:
        raise ValueError(f"recent_periods must be >= 1, got {recent_periods}")

    df = _read_tabular(ejt_path)
    if df.is_empty():
        raise ValueError(f"EJT table is empty: {ejt_path}")

    line_col = _find_column(df.columns, _EJT_LINE_ALIASES)
    if line_col is None:
        raise ValueError(
            f"EJT table {ejt_path} is missing a line column "
            f"(expected one of {_EJT_LINE_ALIASES}; got {df.columns})"
        )
    ejt_col = _find_column(df.columns, _EJT_VALUE_ALIASES)
    if ejt_col is None:
        raise ValueError(
            f"EJT table {ejt_path} is missing an EJT column "
            f"(expected one of {_EJT_VALUE_ALIASES}; got {df.columns})"
        )
    operated_col = _find_column(df.columns, _EJT_OPERATED_ALIASES)
    year_col = _find_column(df.columns, _EJT_YEAR_ALIASES)
    period_col = _find_column(df.columns, _EJT_PERIOD_ALIASES)

    records_by_line: defaultdict[
        str, list[tuple[tuple[Any, ...], float, float | None]]
    ] = defaultdict(list)

    for row_idx, row in enumerate(df.iter_rows(named=True)):
        raw_line = row[line_col]
        if raw_line is None or not str(raw_line).strip():
            raise ValueError(
                f"EJT table {ejt_path} row {row_idx} has missing line name"
            )
        line = normalize_line_name(str(raw_line))

        ejt_mins = _parse_float(row[ejt_col], field=f"{ejt_col} (row {row_idx})")
        if ejt_mins < 0.0:
            raise ValueError(
                f"EJT table {ejt_path} row {row_idx} has negative EJT: {ejt_mins}"
            )

        operated_pct: float | None = None
        if operated_col is not None:
            raw_op = row[operated_col]
            if raw_op is not None and not (
                isinstance(raw_op, str) and not raw_op.strip()
            ):
                operated_pct = _parse_float(
                    raw_op,
                    field=f"{operated_col} (row {row_idx})",
                    allow_percent=True,
                )
                if operated_pct < 0.0 or operated_pct > 100.0:
                    raise ValueError(
                        f"EJT table {ejt_path} row {row_idx} has operated_pct "
                        f"out of [0, 100]: {operated_pct}"
                    )

        order_key: list[Any] = []
        if year_col is not None:
            order_key.append(_natural_sort_key(row[year_col]))
        if period_col is not None:
            order_key.append(_natural_sort_key(row[period_col]))
        order_key.append(row_idx)
        records_by_line[line].append((tuple(order_key), ejt_mins, operated_pct))

    has_period_cols = year_col is not None or period_col is not None
    profiles: dict[str, DelayProfile] = {}
    for line, items in sorted(records_by_line.items()):
        if has_period_cols:
            items.sort(key=lambda item: item[0])
            items = items[-recent_periods:]

        ejt_values = sorted(item[1] for item in items)
        median_ejt = _percentile(ejt_values, 50.0)

        op_values = sorted(item[2] for item in items if item[2] is not None)
        median_op = _percentile(op_values, 50.0) if op_values else None

        profiles[line] = DelayProfile(
            key=f"{line}:{_WINDOW_NAMES[WINDOW_ALL]}",
            line=line,
            window_mask=WINDOW_ALL,
            p_cancel_bps=_derive_cancel_bps_from_ejt(median_ejt, median_op),
            delay_quantiles_s=fit_ejt_quantiles(median_ejt),
            source="ejt",
        )

    return profiles


def _resolve_parquet_files(source: Path | Sequence[Path], *, label: str) -> list[Path]:
    """Expand one or more Parquet files or directories into sorted file paths.

    Args:
        source: Single file/directory path or sequence of paths.
        label: Option label for error messages.

    Returns:
        Sorted list of Parquet file paths.

    Raises:
        ValueError: If a path does not exist or no Parquet files are found.
    """
    roots = [source] if isinstance(source, Path) else list(source)
    files: list[Path] = []
    for root in roots:
        if not root.exists():
            raise ValueError(f"{label} path does not exist: {root}")
        if root.is_dir():
            matched = sorted(p for p in root.rglob("*.parquet") if p.is_file())
            if not matched:
                raise ValueError(
                    f"No Parquet files found under {label} directory: {root}"
                )
            files.extend(matched)
        else:
            files.append(root)
    if not files:
        raise ValueError(f"No Parquet files provided for {label}")
    return files


def _timestamp_to_window_mask(value: Any) -> int:
    """Map a UTC or timezone-aware timestamp to its London commute window mask.

    Matches the exact weekday AM (06:00-10:00), weekday PM (16:00-21:00), and
    Saturday late (Sat 22:30-24:00, Sun 00:00-03:00) windows in `timetable.py`.

    Args:
        value: Datetime or ISO-8601 timestamp string.

    Returns:
        Window bitmask (`1`, `2`, or `4`), or `0` if outside commute windows.
    """
    if value is None:
        return 0
    if isinstance(value, str):
        try:
            dt = datetime.fromisoformat(value)
        except ValueError:
            return 0
    elif isinstance(value, datetime):
        dt = value
    else:
        return 0

    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    local = dt.astimezone(_LONDON_TZ)
    mins = local.hour * 60 + local.minute
    weekday = local.weekday()

    if weekday < 5:
        if 6 * 60 <= mins <= 10 * 60:
            return WINDOW_WEEKDAY_AM
        if 16 * 60 <= mins <= 21 * 60:
            return WINDOW_WEEKDAY_PM
        return 0
    if weekday == 5 and mins >= 22 * 60 + 30:
        return WINDOW_SATURDAY_LATE
    if weekday == 6 and mins <= 3 * 60:
        return WINDOW_SATURDAY_LATE
    return 0


def _severity_impact(severity_code: int) -> tuple[float, int]:
    """Return `(cancel_weight, implied_delay_s)` for a TfL status severity."""
    if severity_code in _SEVERITY_IMPACTS:
        return _SEVERITY_IMPACTS[severity_code]
    if severity_code >= 10:
        return (0.0, 0)
    return (0.15, 600)


def _load_live_status_stats(
    files: Sequence[Path],
) -> dict[tuple[str, int], _LiveStatusStats]:
    """Aggregate empirical disruption rates per (line, window) from statuses.

    Non-operating status codes (e.g. 20 'Service Closed') are skipped so
    normal overnight closures do not inflate sample counts or dilute disruption
    rates. Multiple status rows for the same `(polled_at_utc, line)` are
    collapsed to the highest-impact severity so each poll counts once.

    Args:
        files: Parquet files written by `tfl poll` or `tfl compact`.

    Returns:
        Mapping from `(line, window_mask)` to empirical status statistics.

    Raises:
        ValueError: If a Parquet file cannot be read or lacks required columns.
    """
    # (line, window_mask, polled_at_utc) -> highest-impact severity in poll.
    per_poll: dict[tuple[str, int, Any], int] = {}

    for path in files:
        try:
            df = pl.read_parquet(path)
        except (OSError, pl.exceptions.PolarsError) as exc:
            raise ValueError(f"Could not read statuses Parquet {path}: {exc}") from exc

        if df.is_empty():
            continue

        ts_col = _find_column(df.columns, ("polled_at_utc",))
        sev_col = _find_column(df.columns, _STATUS_SEVERITY_ALIASES)
        name_col = _find_column(df.columns, ("line_name",))
        id_col = _find_column(df.columns, ("line_id", "line"))
        if ts_col is None or sev_col is None or (name_col is None and id_col is None):
            raise ValueError(
                f"Statuses Parquet {path} is missing required columns "
                f"(need polled_at_utc, severity_code/status_severity, and "
                f"line_name/line_id; got {df.columns})"
            )

        for row in df.iter_rows(named=True):
            ts = row[ts_col]
            raw_sev = row[sev_col]
            if ts is None or raw_sev is None or isinstance(raw_sev, bool):
                continue
            try:
                sev = int(raw_sev)
            except TypeError, ValueError:
                continue
            if sev in _NON_OPERATING_SEVERITIES:
                continue

            raw_line = row[name_col] if name_col is not None else None
            if (raw_line is None or not str(raw_line).strip()) and id_col is not None:
                raw_line = row[id_col]
            if raw_line is None or not str(raw_line).strip():
                continue

            window_mask = _timestamp_to_window_mask(ts)
            if window_mask == 0:
                continue

            line = normalize_line_name(str(raw_line))
            key = (line, window_mask, ts)
            prev = per_poll.get(key)
            if prev is None or _severity_impact(sev) > _severity_impact(prev):
                per_poll[key] = sev

    grouped: defaultdict[tuple[str, int], list[int]] = defaultdict(list)
    for (line, window_mask, _), sev in per_poll.items():
        grouped[line, window_mask].append(sev)

    stats: dict[tuple[str, int], _LiveStatusStats] = {}
    for (line, window_mask), severities in grouped.items():
        impacts = [_severity_impact(sev) for sev in severities]
        mean_cancel = sum(w for w, _ in impacts) / len(impacts)
        delays = sorted(float(delay_s) for _, delay_s in impacts)
        stats[line, window_mask] = _LiveStatusStats(
            sample_count=len(severities),
            p_cancel_bps=_clamp_cancel_bps(mean_cancel * MAX_CANCEL_BPS),
            quantiles_s=_quantiles_from_sorted(delays),
        )
    return stats


def _compute_excess_samples(
    by_platform: Mapping[tuple[str, str], Sequence[int]],
) -> list[float]:
    """Compute excess headway/wait seconds relative to each platform's P25.

    Args:
        by_platform: Mapping from `(stop_point_id, platform_key)` to observed
            headways or next-train waits in seconds.

    Returns:
        Sorted list of non-negative excess seconds across all observations.
    """
    all_values = sorted(float(v) for values in by_platform.values() for v in values)
    if not all_values:
        return []
    line_base = _percentile(all_values, 25.0)

    excess: list[float] = []
    for values in by_platform.values():
        sorted_plat = sorted(float(v) for v in values)
        base = (
            _percentile(sorted_plat, 25.0)
            if len(sorted_plat) >= _MIN_PLATFORM_BASE_SAMPLES
            else line_base
        )
        excess.extend(max(0.0, v - base) for v in sorted_plat)
    excess.sort()
    return excess


def _load_live_arrival_stats(
    files: Sequence[Path],
    *,
    min_live_samples: int = DEFAULT_MIN_LIVE_SAMPLES,
) -> dict[tuple[str, int], _LiveArrivalStats]:
    """Compute empirical headway/wait excess per (line, window) from arrivals.

    Within each poll at a `(stop_point_id, platform)`, computes consecutive
    headways `t_{i+1} - t_i` and measures excess over the platform's 25th
    percentile baseline headway. Falls back to next-train `time_to_station_s`
    excess when headway samples are fewer than `min_live_samples`.

    Args:
        files: Parquet files written by `tfl poll` or `tfl compact`.
        min_live_samples: Minimum headway observations required before using
            consecutive headways instead of single-train wait-time fallback.

    Returns:
        Mapping from `(line, window_mask)` to empirical arrival statistics.

    Raises:
        ValueError: If a Parquet file cannot be read or lacks required columns.
    """
    # (line, window_mask, polled_at_utc, stop_point_id, platform_key)
    # -> list of (vehicle_id, time_to_station_s)
    poll_groups: defaultdict[
        tuple[str, int, Any, str, str], list[tuple[str | None, int]]
    ] = defaultdict(list)

    for path in files:
        try:
            df = pl.read_parquet(path)
        except (OSError, pl.exceptions.PolarsError) as exc:
            raise ValueError(f"Could not read arrivals Parquet {path}: {exc}") from exc

        if df.is_empty():
            continue

        ts_col = _find_column(df.columns, ("polled_at_utc",))
        line_col = _find_column(df.columns, ("line_id", "line_name", "line"))
        stop_col = _find_column(df.columns, ("stop_point_id", "station_id"))
        tts_col = _find_column(df.columns, ("time_to_station_s",))
        platform_col = _find_column(df.columns, ("platform_name",))
        direction_col = _find_column(df.columns, ("direction",))
        vehicle_col = _find_column(df.columns, ("vehicle_id",))

        if ts_col is None or line_col is None or stop_col is None or tts_col is None:
            raise ValueError(
                f"Arrivals Parquet {path} is missing required columns "
                f"(need polled_at_utc, line_id, stop_point_id, "
                f"time_to_station_s; got {df.columns})"
            )

        for row in df.iter_rows(named=True):
            ts = row[ts_col]
            raw_line = row[line_col]
            raw_stop = row[stop_col]
            raw_tts = row[tts_col]
            if (
                ts is None
                or raw_line is None
                or raw_stop is None
                or raw_tts is None
                or isinstance(raw_tts, bool)
            ):
                continue
            if not str(raw_line).strip() or not str(raw_stop).strip():
                continue
            try:
                tts = int(raw_tts)
            except TypeError, ValueError:
                continue
            if tts < 0:
                continue

            window_mask = _timestamp_to_window_mask(ts)
            if window_mask == 0:
                continue

            line = normalize_line_name(str(raw_line))
            platform_raw = row[platform_col] if platform_col is not None else None
            if platform_raw is None or not str(platform_raw).strip():
                platform_raw = row[direction_col] if direction_col is not None else ""
            platform_key = str(platform_raw or "").strip()
            vehicle_raw = row[vehicle_col] if vehicle_col is not None else None
            vehicle_id = (
                str(vehicle_raw).strip()
                if vehicle_raw is not None and str(vehicle_raw).strip()
                else None
            )

            poll_groups[
                line, window_mask, ts, str(raw_stop).strip(), platform_key
            ].append((vehicle_id, tts))

    headways_by_lw: defaultdict[
        tuple[str, int], defaultdict[tuple[str, str], list[int]]
    ] = defaultdict(lambda: defaultdict(list))
    waits_by_lw: defaultdict[
        tuple[str, int], defaultdict[tuple[str, str], list[int]]
    ] = defaultdict(lambda: defaultdict(list))

    for (line, window_mask, _, stop_id, platform_key), entries in poll_groups.items():
        # Deduplicate repeated vehicle predictions within one poll snapshot.
        by_vehicle: dict[str, int] = {}
        anon_times: list[int] = []
        for vehicle_id, tts in entries:
            if vehicle_id is None:
                anon_times.append(tts)
            else:
                prev = by_vehicle.get(vehicle_id)
                if prev is None or tts < prev:
                    by_vehicle[vehicle_id] = tts

        times = sorted([*by_vehicle.values(), *anon_times])
        if not times:
            continue
        waits_by_lw[line, window_mask][stop_id, platform_key].append(times[0])
        for first, second in zip(times, times[1:], strict=False):
            gap = second - first
            if 0 < gap <= _MAX_HEADWAY_S:
                headways_by_lw[line, window_mask][stop_id, platform_key].append(gap)

    stats: dict[tuple[str, int], _LiveArrivalStats] = {}
    all_keys = set(headways_by_lw) | set(waits_by_lw)
    for key in all_keys:
        headway_excess = (
            _compute_excess_samples(headways_by_lw[key])
            if key in headways_by_lw
            else []
        )
        if len(headway_excess) >= min_live_samples:
            excess = headway_excess
        else:
            wait_excess = (
                _compute_excess_samples(waits_by_lw[key]) if key in waits_by_lw else []
            )
            excess = (
                wait_excess
                if len(wait_excess) >= min_live_samples
                else (headway_excess or wait_excess)
            )
        if not excess:
            continue
        severe_frac = sum(1 for val in excess if val >= _SEVERE_HEADWAY_EXCESS_S) / len(
            excess
        )
        stats[key] = _LiveArrivalStats(
            sample_count=len(excess),
            fallback_cancel_bps=_clamp_cancel_bps(severe_frac * 0.5 * MAX_CANCEL_BPS),
            quantiles_s=_quantiles_from_sorted(excess),
        )
    return stats


def profiles_to_dataframe(profiles: Sequence[DelayProfile]) -> pl.DataFrame:
    """Convert DelayProfile entries into the metadata Parquet/JSON table.

    Args:
        profiles: Ordered DelayProfile entries; index is profile_id.

    Returns:
        DataFrame conforming to PROFILES_SCHEMA.
    """
    rows = [
        {
            "profile_id": profile_id,
            "line": profile.line,
            "window_mask": profile.window_mask,
            "p_cancel_bps": profile.p_cancel_bps,
            "p50_s": profile.delay_quantiles_s[2],
            "p90_s": profile.delay_quantiles_s[6],
            "source": profile.source,
        }
        for profile_id, profile in enumerate(profiles)
    ]
    return pl.DataFrame(rows, schema=PROFILES_SCHEMA)


def load_delay_profiles(path: Path) -> dict[tuple[str, int], int]:
    """Load a Parquet or JSON profile mapping emitted by `delays build`.

    Args:
        path: Path to a `.parquet`, `.pq`, or `.json` profiles file.

    Returns:
        Mapping from `(line, window_mask)` to `profile_id` (`0 <= id < 65535`).

    Raises:
        ValueError: If the file cannot be read, has missing columns, contains
            invalid IDs or window masks, or has conflicting duplicate keys.
    """
    if not path.exists():
        raise ValueError(f"Delay profiles file does not exist: {path}")
    if path.is_dir():
        raise ValueError(f"Delay profiles path is a directory: {path}")

    suffix = path.suffix.lower()
    rows: Sequence[Any]
    if suffix in {".parquet", ".pq"}:
        try:
            df = pl.read_parquet(path)
        except (OSError, pl.exceptions.PolarsError) as exc:
            raise ValueError(f"Could not read delay profiles {path}: {exc}") from exc
        rows = df.to_dicts()
    elif suffix == ".json":
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise ValueError(f"Could not read delay profiles {path}: {exc}") from exc
        if not isinstance(payload, list):
            raise ValueError(f"Delay profiles JSON {path} must be a list of objects")
        rows = payload
    else:
        raise ValueError(
            f"Unsupported delay profiles format {path.suffix!r}: "
            "expected .parquet or .json"
        )

    mapping: dict[tuple[str, int], int] = {}
    for row_idx, row in enumerate(rows):
        if not isinstance(row, Mapping):
            raise ValueError(f"Delay profiles {path} row {row_idx} must be an object")
        if "profile_id" not in row or "line" not in row:
            raise ValueError(
                f"Delay profiles {path} row {row_idx} is missing required "
                "'profile_id' or 'line' field"
            )
        raw_line = row["line"]
        if raw_line is None or not str(raw_line).strip():
            raise ValueError(f"Delay profiles {path} row {row_idx} has empty line name")
        line = normalize_line_name(str(raw_line))
        window_mask = _validate_int_in_range(
            row.get("window_mask", WINDOW_ALL),
            low=0,
            high=255,
            label=f"window_mask (row {row_idx})",
        )
        profile_id = _validate_int_in_range(
            row["profile_id"],
            low=0,
            high=NO_DELAY_PROFILE - 1,
            label=f"profile_id (row {row_idx})",
        )
        key = (line, window_mask)
        existing = mapping.get(key)
        if existing is not None and existing != profile_id:
            raise ValueError(
                f"Conflicting profile_id for {key} in {path}: "
                f"{existing} vs {profile_id}"
            )
        mapping[key] = profile_id

    return mapping


def _validate_output_paths(
    *,
    out_path: Path,
    profiles_out_path: Path | None,
    input_paths: Sequence[Path],
) -> None:
    """Reject directory outputs and colliding input/output paths."""
    outputs = [out_path]
    if profiles_out_path is not None:
        if profiles_out_path.suffix.lower() not in {".parquet", ".pq", ".json"}:
            raise ValueError(
                f"Unsupported --profiles-out format "
                f"{profiles_out_path.suffix!r}: expected .parquet or .json"
            )
        outputs.append(profiles_out_path)
        if _is_same_file(out_path, profiles_out_path):
            raise ValueError("--out and --profiles-out must be different files")

    for output in outputs:
        if output.is_dir():
            raise ValueError(f"Output path is a directory: {output}")
        for input_path in input_paths:
            if not input_path.is_dir() and _is_same_file(output, input_path):
                raise ValueError(f"Output path would overwrite an input file: {output}")


def _write_profiles_file(
    profiles: Sequence[DelayProfile], target_path: Path, staged_path: Path
) -> None:
    """Write the profiles metadata table to a staged Parquet or JSON path."""
    df = profiles_to_dataframe(profiles)
    if target_path.suffix.lower() == ".json":
        staged_path.write_text(
            json.dumps(df.to_dicts(), indent=2) + "\n", encoding="utf-8"
        )
    else:
        df.write_parquet(staged_path, compression="zstd")


def build_tfl_delays(
    *,
    out_path: Path,
    ejt_path: Path | None = None,
    tfl_statuses_path: Path | Sequence[Path] | None = None,
    tfl_arrivals_path: Path | Sequence[Path] | None = None,
    profiles_out_path: Path | None = None,
    min_live_samples: int = DEFAULT_MIN_LIVE_SAMPLES,
    recent_ejt_periods: int = DEFAULT_RECENT_EJT_PERIODS,
) -> DelaysBuildResult:
    """Build `delays.bin` (LCMD v1) from TfL EJT tables and/or live Parquet.

    When `--ejt` is supplied alongside live `tfl poll` Parquet archives, each
    `(line, window)` meeting `min_live_samples` emits a `source='live'` profile
    while lines/windows below the threshold fall back to their line-wide
    `source='ejt'` profile (`window_mask=0`).

    Args:
        out_path: Destination path for `delays.bin`.
        ejt_path: Optional CSV or Parquet TfL EJT / Lost Customer Hours table.
        tfl_statuses_path: Optional live `tfl poll` statuses Parquet file/dir.
        tfl_arrivals_path: Optional live `tfl poll` arrivals Parquet file/dir.
        profiles_out_path: Optional `.parquet` or `.json` profile mapping path.
        min_live_samples: Minimum observations per `(line, window)` required
            before emitting a live profile.
        recent_ejt_periods: Maximum recent periods to aggregate per line in
            multi-period EJT tables.

    Returns:
        DelaysBuildResult with written paths, profiles, and byte count.

    Raises:
        ValueError: If no inputs are given, parameters or data are invalid,
            paths collide, or zero profiles are produced.
    """
    if ejt_path is None and tfl_statuses_path is None and tfl_arrivals_path is None:
        raise ValueError(
            "Provide at least one of --ejt, --tfl-statuses, or --tfl-arrivals"
        )
    if min_live_samples < 1:
        raise ValueError(f"min_live_samples must be >= 1, got {min_live_samples}")

    input_paths: list[Path] = []
    if ejt_path is not None:
        input_paths.append(ejt_path)

    status_files: list[Path] = []
    if tfl_statuses_path is not None:
        status_files = _resolve_parquet_files(tfl_statuses_path, label="--tfl-statuses")
        input_paths.extend(status_files)

    arrival_files: list[Path] = []
    if tfl_arrivals_path is not None:
        arrival_files = _resolve_parquet_files(
            tfl_arrivals_path, label="--tfl-arrivals"
        )
        input_paths.extend(arrival_files)

    _validate_output_paths(
        out_path=out_path,
        profiles_out_path=profiles_out_path,
        input_paths=input_paths,
    )

    ejt_profiles: dict[str, DelayProfile] = (
        load_ejt_profiles(ejt_path, recent_periods=recent_ejt_periods)
        if ejt_path is not None
        else {}
    )
    status_stats = _load_live_status_stats(status_files) if status_files else {}
    arrival_stats = (
        _load_live_arrival_stats(arrival_files, min_live_samples=min_live_samples)
        if arrival_files
        else {}
    )

    combined: dict[tuple[str, int], DelayProfile] = {
        (line, WINDOW_ALL): profile for line, profile in ejt_profiles.items()
    }

    for line, window_mask in sorted(set(status_stats) | set(arrival_stats)):
        s_stat = status_stats.get((line, window_mask))
        a_stat = arrival_stats.get((line, window_mask))
        status_ok = s_stat is not None and s_stat.sample_count >= min_live_samples
        arrival_ok = a_stat is not None and a_stat.sample_count >= min_live_samples
        if not status_ok and not arrival_ok:
            continue

        if status_ok and arrival_ok:
            assert s_stat is not None and a_stat is not None
            p_cancel_bps = s_stat.p_cancel_bps
            quantiles_s = _enforce_monotonic(
                max(a_q, s_q)
                for a_q, s_q in zip(a_stat.quantiles_s, s_stat.quantiles_s, strict=True)
            )
        elif status_ok:
            assert s_stat is not None
            p_cancel_bps = s_stat.p_cancel_bps
            quantiles_s = s_stat.quantiles_s
        else:
            assert a_stat is not None
            ejt_fallback = ejt_profiles.get(line)
            p_cancel_bps = (
                ejt_fallback.p_cancel_bps
                if ejt_fallback is not None
                else a_stat.fallback_cancel_bps
            )
            quantiles_s = a_stat.quantiles_s

        window_name = _WINDOW_NAMES.get(window_mask, f"window_{window_mask}")
        combined[line, window_mask] = DelayProfile(
            key=f"{line}:{window_name}",
            line=line,
            window_mask=window_mask,
            p_cancel_bps=p_cancel_bps,
            delay_quantiles_s=quantiles_s,
            source="live",
        )

    ordered = tuple(
        profile for _, profile in sorted(combined.items(), key=lambda kv: kv[0])
    )
    if not ordered:
        raise ValueError(
            "No delay profiles produced (no EJT lines and no live "
            f"(line, window) reached min_live_samples={min_live_samples})"
        )

    payload = serialize_delays(ordered)

    with contextlib.ExitStack() as stack:
        staged_bin = stack.enter_context(_staged_output(out_path))
        staged_profiles = (
            stack.enter_context(_staged_output(profiles_out_path))
            if profiles_out_path is not None
            else None
        )
        staged_bin.write_bytes(payload)
        if profiles_out_path is not None and staged_profiles is not None:
            _write_profiles_file(ordered, profiles_out_path, staged_profiles)

    return DelaysBuildResult(
        out_path=out_path,
        profiles_path=profiles_out_path,
        profiles=ordered,
        bytes_written=len(payload),
    )


def _print_subparser_help(parser: argparse.ArgumentParser) -> int:
    """Print help for a subcommand group invoked without an action."""
    parser.print_help()
    return 0


def _run_delays_build(args: argparse.Namespace) -> int:
    """Execute the `commute-etl delays build` CLI subcommand.

    Args:
        args: Parsed argparse namespace for `delays build`.

    Returns:
        Exit status code (0 on success, 2 on input or validation error).
    """
    try:
        result = build_tfl_delays(
            out_path=args.out,
            ejt_path=args.ejt,
            tfl_statuses_path=args.tfl_statuses,
            tfl_arrivals_path=args.tfl_arrivals,
            profiles_out_path=args.profiles_out,
            min_live_samples=args.min_live_samples,
        )
    except (ValueError, OSError, pl.exceptions.PolarsError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    live_count = sum(1 for p in result.profiles if p.source == "live")
    ejt_count = len(result.profiles) - live_count
    summary = (
        f"Built {result.out_path}: {len(result.profiles)} profiles "
        f"({ejt_count} ejt, {live_count} live, {result.bytes_written} bytes)"
    )
    if result.profiles_path is not None:
        summary += f", profiles -> {result.profiles_path}"
    print(summary)
    return 0


def register_delays_commands(subparsers: Any) -> None:
    """Register the `delays` subcommand group on the top-level CLI parser.

    Args:
        subparsers: Subparsers action from ArgumentParser.add_subparsers.
    """
    delays_parser = subparsers.add_parser(
        "delays",
        help="Build the delays.bin reliability snapshot from TfL data.",
        description=(
            "Build the LCMD v1 delays.bin snapshot from TfL Excess Journey "
            "Time (EJT) tables and optional live `tfl poll` Parquet archives."
        ),
    )
    delays_parser.set_defaults(
        handler=lambda _args: _print_subparser_help(delays_parser)
    )
    delays_subparsers = delays_parser.add_subparsers(dest="delays_command")

    build_parser = delays_subparsers.add_parser(
        "build",
        help="Build delays.bin (LCMD v1) and optional profile mapping table.",
        description=(
            "Build LCMD v1 delays.bin from TfL EJT / Lost Customer Hours "
            "tables and/or live `tfl poll` statuses and arrivals Parquet."
        ),
    )
    build_parser.add_argument(
        "--ejt",
        type=Path,
        default=None,
        help="Optional CSV or Parquet TfL EJT / Lost Customer Hours table.",
    )
    build_parser.add_argument(
        "--tfl-statuses",
        type=Path,
        default=None,
        help="Optional Parquet file or directory from `tfl poll` statuses.",
    )
    build_parser.add_argument(
        "--tfl-arrivals",
        type=Path,
        default=None,
        help="Optional Parquet file or directory from `tfl poll` arrivals.",
    )
    build_parser.add_argument(
        "--min-live-samples",
        type=int,
        default=DEFAULT_MIN_LIVE_SAMPLES,
        help=(
            "Minimum live observations per (line, window) before overriding "
            f"EJT (default: {DEFAULT_MIN_LIVE_SAMPLES})."
        ),
    )
    build_parser.add_argument(
        "--out",
        type=Path,
        required=True,
        help="Output path for the LCMD v1 delays.bin snapshot.",
    )
    build_parser.add_argument(
        "--profiles-out",
        type=Path,
        default=None,
        help=(
            "Optional .parquet or .json profile mapping table for "
            "`commute-etl timetable build --delay-profiles`."
        ),
    )
    build_parser.set_defaults(handler=_run_delays_build)
