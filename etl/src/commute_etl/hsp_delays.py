"""Fit National Rail HSP serviceMetrics Parquet into LCMD v1 DelayProfiles."""

import math
from collections import defaultdict
from collections.abc import Iterable, Sequence
from datetime import date, datetime
from pathlib import Path
from typing import Any

import polars as pl

from commute_etl.cif import TOC_NAMES
from commute_etl.delays import (
    DELAY_PERCENTILES,
    DELAY_QUANTILE_COUNT,
    MAX_CANCEL_BPS,
    WINDOW_ALL,
    WINDOW_SATURDAY_LATE,
    WINDOW_WEEKDAY_AM,
    WINDOW_WEEKDAY_PM,
    DelayProfile,
    _clamp_cancel_bps,
    _clamp_quantile_s,
    _enforce_monotonic,
)

DEFAULT_MIN_MATCHED_SERVICES = 30

# Exponential back-projection rate (per minute) used to infer F(0) when only a
# single tolerance threshold or a flat empirical CDF is available.
_ON_TIME_DECAY_PER_MIN = 0.08

# Physical bounds on exponential right-tail decay rate lambda (1 / seconds):
# mean extra tail delay above T_max is bounded to [60s, 1800s].
_MIN_TAIL_LAMBDA = 1.0 / 1800.0
_MAX_TAIL_LAMBDA = 1.0 / 60.0
_DEFAULT_TAIL_LAMBDA = 1.0 / 600.0

# Conservative cancellation floor weight applied to P(delay > T_max) when HSP
# reports matched_services == num_tolerance + num_not_tolerance for every row.
_TAIL_CANCEL_FRACTION = 0.25
_MAX_FALLBACK_CANCEL_BPS = 1500

_REQUIRED_COLUMNS: frozenset[str] = frozenset(
    {
        "from_loc",
        "to_loc",
        "chunk_from_date",
        "chunk_to_date",
        "from_time",
        "to_time",
        "days",
        "origin_location",
        "destination_location",
        "gbtt_ptd",
        "gbtt_pta",
        "toc_code",
        "matched_services",
        "tolerance_value",
        "num_tolerance",
        "num_not_tolerance",
    }
)

type _ServiceObsKey = tuple[
    Any,
    Any,
    Any,
    Any,
    Any,
    Any,
    Any,
    Any,
    Any,
    Any,
    Any,
    str,
]
type _ServiceBaseKey = tuple[
    Any,
    Any,
    Any,
    Any,
    Any,
    Any,
    Any,
    str,
]


def toc_to_line_name(toc_code: str) -> str:
    """Map an ATOC two-letter TOC code to its canonical `cif.py` line name.

    Matches `commute_etl.cif._map_atoc_code` exactly so HSP delay profiles join
    cleanly onto National Rail, Overground, and Elizabeth timetable trips:
    ``XR`` -> ``Elizabeth``, ``LO`` -> ``Overground``, known codes via
    ``TOC_NAMES``, and unknown non-empty codes preserved uppercase.

    Args:
        toc_code: Raw two-letter National Rail TOC code.

    Returns:
        Canonical operator line name matching `cif.py`.

    Raises:
        ValueError: If toc_code is empty or whitespace-only.
    """
    code = toc_code.strip().upper()
    if not code:
        raise ValueError("toc_code must not be empty")
    if code == "XR":
        return "Elizabeth"
    if code == "LO":
        return "Overground"
    return TOC_NAMES.get(code, code)


def _parse_hhmm_minutes(value: Any) -> int | None:
    """Parse a 4-digit 24-hour HHMM string into minutes since midnight."""
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    if len(cleaned) != 4 or not (cleaned.isascii() and cleaned.isdigit()):
        return None
    hour = int(cleaned[:2])
    minute = int(cleaned[2:])
    if not (0 <= hour <= 23 and 0 <= minute <= 59):
        return None
    return hour * 60 + minute


def classify_hsp_window(
    days: str | None,
    from_time: str | None,
    to_time: str | None,
) -> int | None:
    """Classify an HSP query `(days, from_time, to_time)` into a window mask.

    Classification rules:
      - ``WEEKDAY`` with ``0600 <= from_time <= to_time <= 1000`` ->
        ``WINDOW_WEEKDAY_AM`` (1).
      - ``WEEKDAY`` with ``1600 <= from_time <= to_time <= 2100`` ->
        ``WINDOW_WEEKDAY_PM`` (4).
      - ``SATURDAY`` with ``2100 <= from_time <= to_time <= 2359`` or
        ``SUNDAY`` with ``0000 <= from_time <= to_time <= 0300`` ->
        ``WINDOW_SATURDAY_LATE`` (2).
      - Any other valid ``WEEKDAY`` / ``SATURDAY`` / ``SUNDAY`` query with
        ``from_time <= to_time`` (e.g. an all-day ``0000-2359`` probe) ->
        ``WINDOW_ALL`` (0).
      - Missing or invalid fields return ``None``.

    Args:
        days: HSP day-type string (WEEKDAY, SATURDAY, or SUNDAY).
        from_time: Start time in 24-hour HHMM format.
        to_time: End time in 24-hour HHMM format.

    Returns:
        Routing window bitmask (0, 1, 2, or 4), or None if unparseable.
    """
    if not isinstance(days, str):
        return None
    day_norm = days.strip().upper()
    if day_norm not in {"WEEKDAY", "SATURDAY", "SUNDAY"}:
        return None

    start_min = _parse_hhmm_minutes(from_time)
    end_min = _parse_hhmm_minutes(to_time)
    if start_min is None or end_min is None or start_min > end_min:
        return None

    if day_norm == "WEEKDAY":
        if start_min >= 6 * 60 and end_min <= 10 * 60:
            return WINDOW_WEEKDAY_AM
        if start_min >= 16 * 60 and end_min <= 21 * 60:
            return WINDOW_WEEKDAY_PM
        return WINDOW_ALL

    if day_norm == "SATURDAY":
        if start_min >= 21 * 60 and end_min <= 23 * 60 + 59:
            return WINDOW_SATURDAY_LATE
        return WINDOW_ALL

    # SUNDAY: early-morning 00:00-03:00 services belong to Saturday late night.
    if end_min <= 3 * 60:
        return WINDOW_SATURDAY_LATE
    return WINDOW_ALL


def _isotonic_non_decreasing(
    probs: Sequence[float],
    weights: Sequence[float],
) -> list[float]:
    """Enforce a non-decreasing CDF via weighted Pool-Adjacent-Violators.

    Leaves already-monotonic CDF sequences unchanged while resolving inversions
    from mixed corridor subsets by observation-weighted pooling.

    Args:
        probs: Raw empirical cumulative probabilities in [0, 1].
        weights: Positive observation weights for each threshold.

    Returns:
        Monotonically non-decreasing list of probabilities clamped to [0, 1].
    """
    blocks: list[list[float]] = []
    for prob, weight in zip(probs, weights, strict=True):
        clamped_p = max(0.0, min(1.0, prob))
        w = max(float(weight), 1.0)
        blocks.append([clamped_p * w, w, 1.0])
        while len(blocks) >= 2 and (
            blocks[-2][0] / blocks[-2][1] > blocks[-1][0] / blocks[-1][1]
        ):
            tail = blocks.pop()
            blocks[-1][0] += tail[0]
            blocks[-1][1] += tail[1]
            blocks[-1][2] += tail[2]

    result: list[float] = []
    for w_sum, w_tot, count in blocks:
        val = max(0.0, min(1.0, w_sum / w_tot))
        result.extend([val] * int(count))
    return result


def _infer_on_time_mass(knots: Sequence[tuple[int, float]]) -> float:
    """Infer F(0) on-time probability when threshold 0 is not directly observed.

    Back-projects linearly from the first positive-slope segment above T_1;
    falls back to a gentle exponential decay when all observed knots share the
    same cumulative probability or only one knot is present.

    Args:
        knots: Non-empty sorted (threshold_min, prob) pairs with T_1 > 0.

    Returns:
        Inferred F(0) probability clamped to [0.0, F(T_1)].
    """
    t1, f1 = knots[0]
    if f1 <= 0.0:
        return 0.0

    for tj, fj in knots[1:]:
        if tj > t1 and fj > f1:
            slope = (fj - f1) / (tj - t1)
            projected = f1 - slope * t1
            return max(0.0, min(f1, projected))

    return max(0.0, min(f1, f1 * math.exp(-_ON_TIME_DECAY_PER_MIN * t1)))


def _estimate_tail_lambda(knots_s: Sequence[tuple[float, float]]) -> float:
    """Estimate exponential right-tail decay rate (1/s) above the top knot.

    Uses the survival ratio across the highest distinct increasing CDF segment
    when available, clamped to physical bounds [_MIN_TAIL_LAMBDA,
    _MAX_TAIL_LAMBDA].

    Args:
        knots_s: Full sorted (threshold_s, prob) knots starting at t=0.

    Returns:
        Exponential decay rate lambda in 1/seconds.
    """
    t_max, f_max = knots_s[-1]
    if f_max <= 0.0 or f_max >= 1.0:
        return _DEFAULT_TAIL_LAMBDA

    s_max = 1.0 - f_max
    for t_prev, f_prev in reversed(knots_s[:-1]):
        if t_prev < t_max and f_prev < f_max:
            s_prev = 1.0 - f_prev
            raw_lambda = math.log(s_prev / s_max) / (t_max - t_prev)
            return max(_MIN_TAIL_LAMBDA, min(_MAX_TAIL_LAMBDA, raw_lambda))

    return _DEFAULT_TAIL_LAMBDA


def fit_hsp_quantiles(cdf_knots: Sequence[tuple[int, float]]) -> tuple[int, ...]:
    """Fit 9 monotonic LCMD delay quantiles (s) from empirical CDF knots.

    Constructs knots ``(0s -> F(0), T_1 -> F(T_1), ..., T_k -> F(T_k))``,
    interpolates piecewise-linearly between adjacent knots, and extrapolates
    a smooth exponential right tail above ``T_max``.

    Args:
        cdf_knots: Non-empty sequence of ``(threshold_min, prob)`` pairs with
            ``threshold_min >= 0`` and ``0.0 <= prob <= 1.0``.

    Returns:
        Monotonic 9-tuple of delay quantiles in seconds matching
        ``DELAY_PERCENTILES`` (p10..p99), clamped to signed i16 bounds.

    Raises:
        ValueError: If cdf_knots is empty, contains negative thresholds, or
            contains non-finite probabilities.
    """
    if not cdf_knots:
        raise ValueError("cdf_knots must not be empty")

    ordered = sorted(cdf_knots, key=lambda pair: pair[0])
    if ordered[0][0] < 0:
        raise ValueError(
            f"Tolerance thresholds must be non-negative, got {ordered[0][0]}"
        )

    # Deduplicate identical thresholds and enforce monotonic non-decreasing CDF.
    dedup_thresholds: list[int] = []
    dedup_probs: list[float] = []
    for tol_min, prob in ordered:
        prob_f = float(prob)
        if isinstance(prob, bool) or not math.isfinite(prob_f):
            raise ValueError(f"CDF probabilities must be finite, got {prob!r}")
        clamped_p = max(0.0, min(1.0, prob_f))
        if dedup_thresholds and dedup_thresholds[-1] == tol_min:
            dedup_probs[-1] = clamped_p
        else:
            dedup_thresholds.append(tol_min)
            dedup_probs.append(clamped_p)

    mono_probs = _isotonic_non_decreasing(dedup_probs, [1.0] * len(dedup_probs))
    clean_knots = list(zip(dedup_thresholds, mono_probs, strict=True))

    if clean_knots[0][0] == 0:
        knots_s: list[tuple[float, float]] = [
            (float(t * 60), p) for t, p in clean_knots
        ]
    else:
        f0 = _infer_on_time_mass(clean_knots)
        knots_s = [(0.0, f0)] + [(float(t * 60), p) for t, p in clean_knots]

    t_max, f_max = knots_s[-1]
    tail_lambda = _estimate_tail_lambda(knots_s)

    raw_quantiles: list[int] = []
    for pct in DELAY_PERCENTILES:
        q = pct / 100.0
        if q <= knots_s[0][1]:
            delay_s = 0.0
        elif q <= f_max:
            delay_s = t_max
            for (t_lo, f_lo), (t_hi, f_hi) in zip(knots_s, knots_s[1:], strict=False):
                if f_lo < q <= f_hi:
                    frac = (q - f_lo) / (f_hi - f_lo)
                    delay_s = t_lo + (t_hi - t_lo) * frac
                    break
        else:
            # Smooth exponential right tail: S(t) = (1 - f_max) * exp(-lam*(t - t_max)).
            delay_s = t_max + math.log((1.0 - f_max) / (1.0 - q)) / tail_lambda
        raw_quantiles.append(_clamp_quantile_s(delay_s))

    quantiles = _enforce_monotonic(raw_quantiles)
    assert len(quantiles) == DELAY_QUANTILE_COUNT
    return quantiles


def _resolve_hsp_parquet_files(hsp_path: Path) -> list[Path]:
    """Expand a Parquet file or directory tree into sorted Parquet paths.

    Args:
        hsp_path: Single ``.parquet``/``.pq`` file or directory containing
            HSP checkpoint Parquet files.

    Returns:
        Sorted list of Parquet file paths.

    Raises:
        ValueError: If hsp_path does not exist, has an unsupported extension,
            or is a directory containing no Parquet files.
    """
    if not hsp_path.exists():
        raise ValueError(f"HSP path does not exist: {hsp_path}")
    if hsp_path.is_dir():
        files = sorted(
            p
            for p in hsp_path.rglob("*")
            if p.is_file() and p.suffix.lower() in {".parquet", ".pq"}
        )
        if not files:
            raise ValueError(f"No Parquet files found under HSP directory: {hsp_path}")
        return files

    if hsp_path.suffix.lower() not in {".parquet", ".pq"}:
        raise ValueError(
            f"Unsupported HSP file format {hsp_path.suffix!r}: expected .parquet or .pq"
        )
    return [hsp_path]


def _estimate_cancel_bps(
    *,
    service_matched: dict[_ServiceObsKey, int],
    service_reported: dict[_ServiceObsKey, int],
    t_max_min: int,
    f_max: float,
) -> int:
    """Estimate `p_cancel_bps` from HSP unreported services or late tail floor.

    In HSP ``serviceMetrics``, cancelled or unreported runs are omitted from
    arrival tolerance counts, leaving ``num_tolerance + num_not_tolerance <
    matched_services``. When any unreported shortfall is observed across
    deduplicated services, this returns ``unreported / matched`` in basis
    points. When ``matched == num_tolerance + num_not_tolerance`` everywhere
    (or exact counts are absent), this derives a conservative floor from the
    severe-lateness tail ``P(delay > T_max) = 1 - F(T_max)`` scaled by
    ``0.25 * min(1, max(T_max, 1) / 10)`` (capped at 1500 bps) so
    cancellations are never understated.

    Args:
        service_matched: Deduplicated matched service counts per service key.
        service_reported: Maximum reported arrival count
            (``num_tolerance + num_not_tolerance``) per service key.
        t_max_min: Largest observed tolerance threshold in minutes.
        f_max: Empirical CDF value at ``t_max_min``.

    Returns:
        Cancellation rate in basis points in ``[0, 10000]``.
    """
    total_matched_with_counts = 0
    total_unreported = 0
    for svc_key, reported in service_reported.items():
        matched = service_matched.get(svc_key, 0)
        if matched <= 0:
            continue
        total_matched_with_counts += matched
        observed = min(matched, reported)
        total_unreported += max(0, matched - observed)

    if total_matched_with_counts > 0 and total_unreported > 0:
        unreported_rate = total_unreported / total_matched_with_counts
        return _clamp_cancel_bps(unreported_rate * MAX_CANCEL_BPS)

    # Conservative floor when matched == num_tolerance + num_not_tolerance.
    tail_late_prob = max(0.0, 1.0 - f_max)
    if tail_late_prob <= 0.0:
        return 0
    scale = _TAIL_CANCEL_FRACTION * min(1.0, max(t_max_min, 1) / 10.0)
    return min(
        _MAX_FALLBACK_CANCEL_BPS,
        _clamp_cancel_bps(tail_late_prob * scale * MAX_CANCEL_BPS),
    )


def _as_non_neg_int(value: Any) -> int | None:
    """Convert a non-bool integer value to int when non-negative, else None."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value >= 0 else None
    try:
        parsed = int(value)
    except TypeError, ValueError:
        return None
    return parsed if parsed >= 0 else None


def _as_finite_float(value: Any) -> float | None:
    """Convert a numeric value to finite float, else None."""
    if value is None or isinstance(value, bool):
        return None
    try:
        parsed = float(value)
    except TypeError, ValueError:
        return None
    return parsed if math.isfinite(parsed) else None


def _parse_chunk_date(value: Any) -> date | None:
    """Convert a Parquet chunk date cell into a datetime.date if valid."""
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    if isinstance(value, str):
        try:
            return date.fromisoformat(value.strip())
        except ValueError:
            return None
    return None


def _extract_rids(value: Any) -> list[str]:
    """Extract non-empty stripped RID strings from a Parquet rids cell."""
    if value is None:
        return []
    if isinstance(value, str):
        cleaned = value.strip()
        return [cleaned] if cleaned else []
    if isinstance(value, Sequence) and not isinstance(value, (bytes, bytearray)):
        out: list[str] = []
        for item in value:
            if isinstance(item, str):
                cleaned = item.strip()
                if cleaned:
                    out.append(cleaned)
        return out
    return []


def _surviving_service_keys(
    keys: Iterable[_ServiceObsKey],
) -> set[_ServiceObsKey]:
    """Select non-overlapping date chunks greedily for each service identity.

    Groups observations by service identity excluding ``chunk_from_date``,
    ``chunk_to_date``, ``from_time``, and ``to_time``. Within each group,
    sorts valid date intervals by earliest start then longest span, and keeps
    a chunk only when its start date is strictly after the previous kept
    chunk's end date. This drops contained chunks, partially overlapping
    staggered chunks, and overlapping time-window probes for the same service.
    """
    grouped: defaultdict[
        _ServiceBaseKey, list[tuple[_ServiceObsKey, tuple[date, date] | None]]
    ] = defaultdict(list)
    for key in keys:
        days_norm = key[6].strip().upper() if isinstance(key[6], str) else key[6]
        base_key: _ServiceBaseKey = (
            key[0],
            key[1],
            days_norm,
            key[7],
            key[8],
            key[9],
            key[10],
            key[11],
        )
        start = _parse_chunk_date(key[2])
        end = _parse_chunk_date(key[3])
        date_range = (
            (start, end)
            if start is not None and end is not None and start <= end
            else None
        )
        grouped[base_key].append((key, date_range))

    surviving: set[_ServiceObsKey] = set()
    for entries in grouped.values():
        dated_entries: list[tuple[_ServiceObsKey, tuple[date, date]]] = []
        for key, rng in entries:
            if rng is None:
                surviving.add(key)
            else:
                dated_entries.append((key, rng))

        dated_entries.sort(
            key=lambda item: (
                item[1][0],
                -(item[1][1] - item[1][0]).days,
                "" if item[0][4] is None else str(item[0][4]),
                "" if item[0][5] is None else str(item[0][5]),
                str(item[0][2]),
                str(item[0][3]),
            )
        )

        last_kept_end: date | None = None
        for key, (c_from, c_to) in dated_entries:
            if last_kept_end is None or c_from > last_kept_end:
                surviving.add(key)
                last_kept_end = c_to
    return surviving


def load_hsp_delay_profiles(
    hsp_path: Path,
    *,
    min_matched_services: int = DEFAULT_MIN_MATCHED_SERVICES,
) -> dict[tuple[str, int], DelayProfile]:
    """Fit HSP `serviceMetrics` Parquet files into LCMD v1 `DelayProfile`s.

    Reads a single Parquet file or recursively scans a directory tree emitted
    by ``commute-etl hsp probe`` or ``commute-etl hsp backfill``. Service
    observations are deduplicated across tolerance rows and overlapping files
    by ``(from_loc, to_loc, chunk_from_date, chunk_to_date, from_time,
    to_time, days, origin_location, destination_location, gbtt_ptd, gbtt_pta,
    toc_code)`` so ``matched_services`` is never double-counted.

    Args:
        hsp_path: Path to a single `.parquet`/`.pq` file or a directory tree
            of HSP checkpoint Parquet files.
        min_matched_services: Minimum total deduplicated matched services per
            ``(operator_line, window_mask)`` required to emit a profile.

    Returns:
        Mapping from ``(operator_line, window_mask)`` to fitted
        ``DelayProfile`` with ``source='hsp'``.

    Raises:
        ValueError: If min_matched_services < 1, hsp_path is invalid or has no
            Parquet files, or a Parquet file cannot be read or lacks required
            columns.
    """
    if (
        isinstance(min_matched_services, bool)
        or not isinstance(min_matched_services, int)
        or min_matched_services < 1
    ):
        raise ValueError(
            "min_matched_services must be an integer >= 1, "
            f"got {min_matched_services!r}"
        )

    files = _resolve_hsp_parquet_files(hsp_path)

    # Per (line, window_mask):
    # - service_matched: svc_key -> deduplicated matched_services
    # - service_reported: svc_key -> max observed (num_tol + num_not_tol)
    # - service_rids: svc_key -> distinct non-empty RIDs observed
    # - tol_counts: tol_min -> {svc_key: (num_tol, num_not_tol)}
    # - tol_percents: tol_min -> {svc_key: (percent_tolerance, matched)}
    service_matched_by_lw: defaultdict[tuple[str, int], dict[_ServiceObsKey, int]] = (
        defaultdict(dict)
    )
    service_reported_by_lw: defaultdict[tuple[str, int], dict[_ServiceObsKey, int]] = (
        defaultdict(dict)
    )
    service_rids_by_lw: defaultdict[
        tuple[str, int], defaultdict[_ServiceObsKey, set[str]]
    ] = defaultdict(lambda: defaultdict(set))
    tol_counts_by_lw: defaultdict[
        tuple[str, int], defaultdict[int, dict[_ServiceObsKey, tuple[int, int]]]
    ] = defaultdict(lambda: defaultdict(dict))
    tol_pcts_by_lw: defaultdict[
        tuple[str, int],
        defaultdict[int, dict[_ServiceObsKey, tuple[float, int]]],
    ] = defaultdict(lambda: defaultdict(dict))

    for path in files:
        try:
            df = pl.read_parquet(path)
        except (OSError, pl.exceptions.PolarsError) as exc:
            raise ValueError(f"Could not read HSP Parquet {path}: {exc}") from exc

        if df.is_empty():
            continue

        missing = _REQUIRED_COLUMNS - set(df.columns)
        if missing:
            missing_list = ", ".join(sorted(missing))
            raise ValueError(
                f"HSP Parquet {path} is missing required columns: {missing_list}"
            )

        has_pct_col = "percent_tolerance" in df.columns
        has_rids_col = "rids" in df.columns
        for row in df.iter_rows(named=True):
            raw_toc = row["toc_code"]
            if not isinstance(raw_toc, str) or not raw_toc.strip():
                continue
            toc_norm = raw_toc.strip().upper()
            line = toc_to_line_name(toc_norm)

            window_mask = classify_hsp_window(
                row["days"], row["from_time"], row["to_time"]
            )
            if window_mask is None:
                continue

            matched = _as_non_neg_int(row["matched_services"])
            if matched is None or matched <= 0:
                continue

            svc_key: _ServiceObsKey = (
                row["from_loc"],
                row["to_loc"],
                row["chunk_from_date"],
                row["chunk_to_date"],
                row["from_time"],
                row["to_time"],
                row["days"],
                row["origin_location"],
                row["destination_location"],
                row["gbtt_ptd"],
                row["gbtt_pta"],
                toc_norm,
            )
            lw_key = (line, window_mask)

            prev_matched = service_matched_by_lw[lw_key].get(svc_key)
            if prev_matched is None or matched > prev_matched:
                service_matched_by_lw[lw_key][svc_key] = matched

            if has_rids_col:
                row_rids = _extract_rids(row["rids"])
                if row_rids:
                    service_rids_by_lw[lw_key][svc_key].update(row_rids)

            tol_min = _as_non_neg_int(row["tolerance_value"])
            if tol_min is None:
                continue

            num_tol = _as_non_neg_int(row["num_tolerance"])
            num_not_tol = _as_non_neg_int(row["num_not_tolerance"])
            if num_tol is not None and num_not_tol is not None:
                tol_counts_by_lw[lw_key][tol_min][svc_key] = (
                    num_tol,
                    num_not_tol,
                )
                reported = num_tol + num_not_tol
                prev_rep = service_reported_by_lw[lw_key].get(svc_key)
                if prev_rep is None or reported > prev_rep:
                    service_reported_by_lw[lw_key][svc_key] = reported
            elif has_pct_col:
                pct = _as_finite_float(row["percent_tolerance"])
                if pct is not None:
                    tol_pcts_by_lw[lw_key][tol_min][svc_key] = (pct, matched)

    profiles: dict[tuple[str, int], DelayProfile] = {}
    for lw_key in sorted(service_matched_by_lw):
        line, window_mask = lw_key
        raw_svc_matched = service_matched_by_lw[lw_key]
        surviving_keys = _surviving_service_keys(raw_svc_matched)
        svc_matched = {k: v for k, v in raw_svc_matched.items() if k in surviving_keys}
        svc_reported = {
            k: v
            for k, v in service_reported_by_lw[lw_key].items()
            if k in surviving_keys
        }

        distinct_rids: set[str] = set()
        fallback_matched = 0
        svc_rids = service_rids_by_lw[lw_key]
        for svc_key, matched in svc_matched.items():
            rids = svc_rids.get(svc_key)
            if rids:
                distinct_rids.update(rids)
            else:
                fallback_matched += matched
        total_matched = len(distinct_rids) + fallback_matched
        if total_matched < min_matched_services:
            continue

        tol_counts = tol_counts_by_lw[lw_key]
        tol_pcts = tol_pcts_by_lw[lw_key]
        thresholds = sorted(set(tol_counts) | set(tol_pcts))
        if not thresholds:
            continue

        valid_thresholds: list[int] = []
        raw_probs: list[float] = []
        weights: list[float] = []

        for tol_min in thresholds:
            count_entries = tol_counts.get(tol_min)
            pct_entries = tol_pcts.get(tol_min)
            eff_in = 0.0
            eff_obs = 0.0
            counted_keys: set[_ServiceObsKey] = set()
            if count_entries:
                for svc_key, (num_tol, num_not_tol) in count_entries.items():
                    if svc_key not in surviving_keys:
                        continue
                    counted_keys.add(svc_key)
                    eff_in += num_tol
                    eff_obs += num_tol + num_not_tol

            if pct_entries:
                for svc_key, (pct, weight) in pct_entries.items():
                    if svc_key not in surviving_keys or svc_key in counted_keys:
                        continue
                    eff_in += max(0.0, min(1.0, pct / 100.0)) * weight
                    eff_obs += weight

            if eff_obs > 0.0:
                valid_thresholds.append(tol_min)
                raw_probs.append(eff_in / eff_obs)
                weights.append(eff_obs)

        if not valid_thresholds:
            continue

        mono_probs = _isotonic_non_decreasing(raw_probs, weights)
        cdf_knots = list(zip(valid_thresholds, mono_probs, strict=True))
        quantiles_s = fit_hsp_quantiles(cdf_knots)
        p_cancel_bps = _estimate_cancel_bps(
            service_matched=svc_matched,
            service_reported=svc_reported,
            t_max_min=valid_thresholds[-1],
            f_max=mono_probs[-1],
        )

        profiles[lw_key] = DelayProfile(
            key=f"{line}:{window_mask}",
            line=line,
            window_mask=window_mask,
            p_cancel_bps=p_cancel_bps,
            delay_quantiles_s=quantiles_s,
            source="hsp",
        )

    return profiles
