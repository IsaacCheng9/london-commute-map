"""Build the `delays.bin` (LCMD v1) reliability snapshot from TfL data."""

import argparse
import bisect
import contextlib
import json
import math
import re
import struct
import sys
from collections import Counter, defaultdict
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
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
DEFAULT_MIN_HSP_SERVICES = 30
DEFAULT_RECENT_EJT_PERIODS = 13

# Window bitmasks matching engine/router-core/src/snapshot.rs and timetable.py.
WINDOW_ALL = 0
WINDOW_WEEKDAY_AM = 1 << 0
WINDOW_SATURDAY_LATE = 1 << 1
WINDOW_WEEKDAY_PM = 1 << 2
# No delays are known for this window, so only its timetabled times are used.
WINDOW_SATURDAY_AFTERNOON = 1 << 3
_ALL_COMMUTE_WINDOWS: frozenset[int] = frozenset(
    {WINDOW_WEEKDAY_AM, WINDOW_SATURDAY_LATE, WINDOW_WEEKDAY_PM}
)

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
# Conservative EJT proxy when only Service Operated % is available (e.g. DLR):
# 0.5 EJT minutes per percentage point unoperated, capped at 15 minutes.
_OPERATED_EJT_MINS_PER_UNOPERATED_PCT = 0.5
_OPERATED_MAX_EJT_MINS = 15.0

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
    "overground": "Overground",
    "london overground": "Overground",
    "london-overground": "Overground",
    "liberty": "Liberty",
    "lioness": "Lioness",
    "mildmay": "Mildmay",
    "suffragette": "Suffragette",
    "weaver": "Weaver",
    "windrush": "Windrush",
    "bus": "Bus",
    "buses": "Bus",
    "london bus": "Bus",
    "london buses": "Bus",
    "tram": "Tram",
    "trams": "Tram",
    "trm": "Tram",
    "tramlink": "Tram",
    "london tram": "Tram",
    "london trams": "Tram",
    "london tramlink": "Tram",
    "croydon tramlink": "Tram",
    "river bus": "River Bus",
    "river_bus": "River Bus",
    "river-bus": "River Bus",
    "riverbus": "River Bus",
    "thames clippers": "River Bus",
    "uber boat": "River Bus",
    "uber boat by thames clippers": "River Bus",
    "rb1": "River Bus",
    "rb1x": "River Bus",
    "rb2": "River Bus",
    "rb3": "River Bus",
    "rb4": "River Bus",
    "rb5": "River Bus",
    "rb6": "River Bus",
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
    "service_operated_for_period_all_week",
    "service_operated_for_period_weekday",
    "service_operated_for_period_weekend",
    "service_operated_pct",
    "scheduled_operated_pct",
    "pct_scheduled_operated",
    "operated_pct",
    "service_operated",
)
_EJT_YEAR_ALIASES: tuple[str, ...] = ("financial_year", "year")
_EJT_PERIOD_ALIASES: tuple[str, ...] = (
    "period",
    "reporting_period",
    "period_and_financial_year",
    "financial_year_and_period",
    "date",
)

_SERVICE_STATUS_LINE_ALIASES: tuple[str, ...] = ("line", "line_name")
_SERVICE_STATUS_START_ALIASES: tuple[str, ...] = (
    "start_date_time",
    "start_datetime",
    "start_time",
    "start",
)
_SERVICE_STATUS_END_ALIASES: tuple[str, ...] = (
    "end_date_time",
    "end_datetime",
    "end_time",
    "end",
)
_SERVICE_STATUS_TEXT_ALIASES: tuple[str, ...] = (
    "service_status",
    "status",
    "status_description",
    "severity",
)

_STATUS_SEVERITY_ALIASES: tuple[str, ...] = ("severity_code", "status_severity")
_LINE_SUFFIX_RE = re.compile(r"(?:^|\s+)lines?$", re.IGNORECASE)
_SPACE_RE = re.compile(r"\s+")
_NATURAL_TOKEN_RE = re.compile(r"(\d+)")
_PERIOD_BEFORE_YEAR_PREFIX_RE = re.compile(
    r"^(?:period|p)\s*[-_.]?\s*(\d{1,2})\s*[\s/_,-]+\s*\(?(\d{2,4})"
    r"(?:\s*([/\-])\s*(\d{2,4}))?\)?$",
    re.IGNORECASE,
)
_BARE_PERIOD_BEFORE_FY_RE = re.compile(
    r"^(\d{1,2})([\s_-]+)(\d{2,4})\s*([/\-])\s*(\d{2,4})$"
)
_UK_DATE_RE = re.compile(r"^(\d{1,2})([/\-])(\d{1,2})\2(\d{4})$")
# Skip open-ended placeholder intervals (e.g. 31/12/9999) in status logs.
_MAX_SERVICE_STATUS_INTERVAL_DAYS = 366
_MAX_SERVICE_STATUS_INTERVAL_S = _MAX_SERVICE_STATUS_INTERVAL_DAYS * 86_400
_TABULAR_SUFFIXES: frozenset[str] = frozenset({".csv", ".parquet", ".pq"})
_KNOWN_TFL_LINES: frozenset[str] = frozenset(_LINE_ALIASES.values())
_COMBINED_CIRCLE_HC_LINES: tuple[str, str] = ("Circle", "Hammersmith & City")
_COMBINED_CIRCLE_HC_ALIASES: frozenset[str] = frozenset(
    {"c&h", "c & h", "c and h", "c/h", "c / h"}
)
_SUMMARY_LINE_KEYS: frozenset[str] = frozenset(
    {
        "all_underground",
        "all_lines",
        "all_lu",
        "network",
        "network_total",
        "total",
        "lu_total",
        "underground",
        "underground_total",
        "london_underground",
        "london_underground_total",
        "grand_total",
    }
)
_SUPPRESSED_CELL_TOKENS: frozenset[str] = frozenset(
    {"", "-", "--", "..", "...", "n/a", "na", "null", "none", "*"}
)
_LOCAL_TIMESTAMP_FORMATS: tuple[str, ...] = (
    "%d/%m/%Y %H:%M:%S",
    "%d/%m/%Y %H:%M",
    "%Y-%m-%d %H:%M:%S",
    "%Y-%m-%d %H:%M",
    "%d-%m-%Y %H:%M:%S",
    "%d-%m-%Y %H:%M",
    "%Y/%m/%d %H:%M:%S",
    "%Y/%m/%d %H:%M",
)

# Non-operating TfL statusSeverity codes (normal overnight closures) excluded
# from live reliability samples so closed hours do not dilute active service.
_NON_OPERATING_SEVERITIES = frozenset({20})  # Service Closed
_NON_OPERATING_STATUS_TEXTS: frozenset[str] = frozenset({"service closed"})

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

# Map normalised TfL Service Status text to the same impact scale as
# _SEVERITY_IMPACTS.
_STATUS_TEXT_IMPACTS: dict[str, tuple[float, int]] = {
    "good service": (0.0, 0),
    "no issues": (0.0, 0),
    "information": (0.0, 0),
    "minor delays": (0.03, 300),
    "severe delays": (0.15, 900),
    "reduced service": (0.25, 720),
    "bus service": (0.25, 720),
    "replacement bus": (0.25, 720),
    "part suspended": (0.50, 1200),
    "part closure": (0.50, 1200),
    "part closed": (0.50, 1200),
    "planned closure": (0.50, 1200),
    "planned work": (0.50, 1200),
    "planned works": (0.50, 1200),
    "suspended": (1.00, 1800),
    "closed": (1.00, 1800),
    "not running": (1.00, 1800),
    "no service": (1.00, 1800),
    "special service": (0.10, 480),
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


# Calibrated London Bus delay profiles matching TfL published Excess Wait Time
# and peak congestion patterns:
# - Weekday AM: 2.5% cancel, p50 +2m (120s), p90 +7m (420s)
# - Saturday late: 1.5% cancel, p50 +1m (60s), p90 +4m (240s)
# - Weekday PM: 2.5% cancel, p50 +2m (120s), p90 +6m (360s)
_BUS_DELAY_PROFILES: tuple[DelayProfile, ...] = (
    DelayProfile(
        key="Bus:weekday_am",
        line="Bus",
        window_mask=WINDOW_WEEKDAY_AM,
        p_cancel_bps=250,
        delay_quantiles_s=(0, 45, 120, 165, 225, 300, 420, 540, 780),
        source="tfl_bus_calibrated",
    ),
    DelayProfile(
        key="Bus:saturday_late",
        line="Bus",
        window_mask=WINDOW_SATURDAY_LATE,
        p_cancel_bps=150,
        delay_quantiles_s=(0, 20, 60, 85, 120, 170, 240, 330, 510),
        source="tfl_bus_calibrated",
    ),
    DelayProfile(
        key="Bus:weekday_pm",
        line="Bus",
        window_mask=WINDOW_WEEKDAY_PM,
        p_cancel_bps=250,
        delay_quantiles_s=(0, 45, 120, 155, 205, 270, 360, 480, 720),
        source="tfl_bus_calibrated",
    ),
)


def bus_delay_profiles() -> tuple[DelayProfile, ...]:
    """Return calibrated London Bus delay profiles for all commute windows.

    Returns:
        Tuple of calibrated DelayProfile entries for `"Bus"` covering
        `WINDOW_WEEKDAY_AM`, `WINDOW_SATURDAY_LATE`, and `WINDOW_WEEKDAY_PM`.
    """
    return _BUS_DELAY_PROFILES


def append_bus_delay_profiles(
    profiles: Sequence[DelayProfile],
) -> tuple[DelayProfile, ...]:
    """Append calibrated `"Bus"` delay profiles missing from an existing list.

    Preserves the order and profile IDs of all existing rail profiles while
    appending any missing `(Bus, window_mask)` profiles at the end.

    Args:
        profiles: Existing ordered DelayProfile sequence.

    Returns:
        New tuple containing `profiles` followed by any missing calibrated
        bus profiles.
    """
    existing_keys = {(profile.line, profile.window_mask) for profile in profiles}
    additions = tuple(
        profile
        for profile in _BUS_DELAY_PROFILES
        if (profile.line, profile.window_mask) not in existing_keys
    )
    return (*profiles, *additions)


# Conservative EJT priors for London Trams (Tramlink) and River Bus (Thames
# Clippers / Uber Boat) used when no TfL EJT or operated-service row exists.
_TRAM_PRIOR_EJT_MINS = 1.8
_TRAM_PRIOR_CANCEL_BPS = 150
_RIVER_BUS_PRIOR_EJT_MINS = 2.5
_RIVER_BUS_PRIOR_CANCEL_BPS = 200


def tram_delay_profile() -> DelayProfile:
    """Return a conservative line-wide EJT prior for London Trams.

    Returns:
        Line-wide (`WINDOW_ALL`) DelayProfile for `"Tram"` fitted from
        `_TRAM_PRIOR_EJT_MINS` and `_TRAM_PRIOR_CANCEL_BPS`.
    """
    return DelayProfile(
        key=f"Tram:{_WINDOW_NAMES[WINDOW_ALL]}",
        line="Tram",
        window_mask=WINDOW_ALL,
        p_cancel_bps=_TRAM_PRIOR_CANCEL_BPS,
        delay_quantiles_s=fit_ejt_quantiles(_TRAM_PRIOR_EJT_MINS),
        source="tfl_tram_prior",
    )


def river_bus_delay_profile() -> DelayProfile:
    """Return a conservative line-wide EJT prior for River Bus services.

    Returns:
        Line-wide (`WINDOW_ALL`) DelayProfile for `"River Bus"` fitted from
        `_RIVER_BUS_PRIOR_EJT_MINS` and `_RIVER_BUS_PRIOR_CANCEL_BPS`.
    """
    return DelayProfile(
        key=f"River Bus:{_WINDOW_NAMES[WINDOW_ALL]}",
        line="River Bus",
        window_mask=WINDOW_ALL,
        p_cancel_bps=_RIVER_BUS_PRIOR_CANCEL_BPS,
        delay_quantiles_s=fit_ejt_quantiles(_RIVER_BUS_PRIOR_EJT_MINS),
        source="tfl_river_bus_prior",
    )


def tram_and_river_bus_delay_profiles() -> tuple[DelayProfile, ...]:
    """Return conservative line-wide EJT priors for Tram and River Bus.

    Returns:
        Two-element tuple `(tram_delay_profile(), river_bus_delay_profile())`.
    """
    return (tram_delay_profile(), river_bus_delay_profile())


def append_tram_and_river_bus_delay_profiles(
    profiles: Sequence[DelayProfile],
    *,
    include_trams: bool = True,
    include_river_bus: bool = True,
) -> tuple[DelayProfile, ...]:
    """Append fallback Tram and River Bus priors when windows are uncovered.

    Preserves the order and profile IDs of all existing profiles. A mode's
    line-wide (`WINDOW_ALL`) fallback prior is skipped only when
    `(line, WINDOW_ALL)` is already present or all three commute windows
    (`WINDOW_WEEKDAY_AM`, `WINDOW_SATURDAY_LATE`, `WINDOW_WEEKDAY_PM`)
    already have profiles for that line.

    Args:
        profiles: Existing ordered DelayProfile sequence.
        include_trams: Whether to include the Tram fallback prior.
        include_river_bus: Whether to include the River Bus fallback prior.

    Returns:
        New tuple containing `profiles` followed by any missing fallback
        priors for `"Tram"` and `"River Bus"`.
    """
    return _append_uncovered(
        profiles,
        [
            prior
            for include, prior in (
                (include_trams, tram_delay_profile()),
                (include_river_bus, river_bus_delay_profile()),
            )
            if include
        ],
    )


def _append_uncovered(
    profiles: Sequence[DelayProfile], priors: Iterable[DelayProfile]
) -> tuple[DelayProfile, ...]:
    """Append line-wide priors for lines that lack a profile in some window."""
    windows_by_line: dict[str, set[int]] = defaultdict(set)
    for profile in profiles:
        windows_by_line[profile.line].add(profile.window_mask)
    additions = [
        prior
        for prior in priors
        if WINDOW_ALL not in windows_by_line[prior.line]
        and not windows_by_line[prior.line] >= _ALL_COMMUTE_WINDOWS
    ]
    return (*profiles, *additions)


# Office of Rail and Road figures for each operator in the year to September
# 2026, published on 10 December 2026. The columns are the percentage of
# station stops reached within 1, 3 and 15 minutes of the timetable (Table
# 3133), then the percentage of trains cancelled (Table 3123). A train counts
# as half cancelled if it ran at least half of its journey, or finished it but
# skipped a stop, and as fully cancelled if it ran less. They cover all of
# each operator's trains, at every time of day. Source:
# https://dataportal.orr.gov.uk/statistics/performance/passenger-rail-performance/
# Check again by 2027-12-31: train punctuality and cancellations
_GREATER_THAMESLINK = (65.9, 83.2, 97.9, 5.6)
_LONDON_OVERGROUND = (67.7, 89.4, 99.5, 5.5)
_GREAT_BRITAIN = (65.6, 83.7, 98.0, 4.0)
_ORR_PERFORMANCE: dict[str, tuple[float, float, float, float]] = {
    "Chiltern": (75.3, 87.9, 98.4, 1.8),
    "Elizabeth": (77.0, 89.5, 99.0, 3.9),
    "Gatwick Express": _GREATER_THAMESLINK,
    "Great Northern": _GREATER_THAMESLINK,
    "Great Western Railway": (58.4, 75.8, 95.9, 4.6),
    "Greater Anglia": (78.5, 90.5, 98.9, 2.1),
    "Heathrow Express": (74.9, 89.5, 99.1, 4.0),
    "Liberty": _LONDON_OVERGROUND,
    "Lioness": _LONDON_OVERGROUND,
    # ORR reports this brand as part of West Midlands Trains.
    "London Northwestern": (64.2, 81.3, 98.0, 4.7),
    "Mildmay": _LONDON_OVERGROUND,
    "Overground": _LONDON_OVERGROUND,
    "South Western Railway": (65.1, 82.7, 97.8, 4.3),
    "Southeastern": (65.9, 84.3, 98.5, 2.2),
    "Southern": _GREATER_THAMESLINK,
    "Suffragette": _LONDON_OVERGROUND,
    "Thameslink": _GREATER_THAMESLINK,
    "Weaver": _LONDON_OVERGROUND,
    "Windrush": _LONDON_OVERGROUND,
    "c2c": (73.6, 89.8, 99.3, 2.6),
}


def _punctuality_quantiles(
    within_1: float, within_3: float, within_15: float
) -> tuple[int, ...]:
    """Estimate delay quantiles from published punctuality percentages.

    Assume that the share of trains running later than a given delay shrinks
    at a steady rate between two published points, and keeps shrinking at the
    last rate beyond 15 minutes. Count trains within the first minute as on
    time.

    Args:
        within_1: Percentage of stops reached within 1 minute.
        within_3: Percentage of stops reached within 3 minutes.
        within_15: Percentage of stops reached within 15 minutes.

    Returns:
        Delays in seconds at each of `DELAY_PERCENTILES`.
    """
    points = ((1.0, within_1), (3.0, within_3), (15.0, within_15))
    quantiles: list[int] = []
    for percentile in DELAY_PERCENTILES:
        if percentile <= within_1:
            quantiles.append(0)
            continue
        (start, share_a), (end, share_b) = (
            points[:2] if percentile <= within_3 else points[1:]
        )
        late_a, late_b, late = 100 - share_a, 100 - share_b, 100 - percentile
        progress = math.log(late_a / late) / math.log(late_a / late_b)
        quantiles.append(_clamp_quantile_s((start + progress * (end - start)) * 60))
    return tuple(quantiles)


def append_rail_operator_delay_profiles(
    profiles: Sequence[DelayProfile], lines: Iterable[str]
) -> tuple[DelayProfile, ...]:
    """Append operator-level estimates for rail lines without their own data.

    Use the average for Great Britain when a line's operator is not listed,
    because a line without a profile would never appear to run late.

    Args:
        profiles: Existing ordered DelayProfile sequence.
        lines: National Rail, Overground, and Elizabeth line names in use.

    Returns:
        New tuple containing `profiles`, with their IDs unchanged, followed by
        a line-wide profile for each line that lacks one in some window.
    """
    priors: list[DelayProfile] = []
    for line in sorted(set(lines)):
        *punctuality, cancelled = _ORR_PERFORMANCE.get(line, _GREAT_BRITAIN)
        priors.append(
            DelayProfile(
                key=f"{line}:{_WINDOW_NAMES[WINDOW_ALL]}",
                line=line,
                window_mask=WINDOW_ALL,
                p_cancel_bps=_clamp_cancel_bps(cancelled * 100),
                delay_quantiles_s=_punctuality_quantiles(*punctuality),
                source="orr_operator_average",
            )
        )
    return _append_uncovered(profiles, priors)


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

    separator_free = _SPACE_RE.sub(" ", lower.replace("-", " ").replace("_", " "))
    if separator_free in _LINE_ALIASES:
        return _LINE_ALIASES[separator_free]

    return stripped


def _expand_line_names(raw: str) -> tuple[str, ...]:
    """Expand combined TfL line labels into canonical line names.

    TfL performance tables often report Circle and Hammersmith & City jointly
    (e.g. 'C&H', 'Circle & Hammersmith', 'Circle Hammersmith & City',
    'H&C / Circle', or 'Circle and Hammersmith & City'). Single line labels
    resolve via `normalize_line_name`.

    Args:
        raw: Raw line label from a TfL table or column header.

    Returns:
        Non-empty tuple of canonical line names.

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
    if lower in _COMBINED_CIRCLE_HC_ALIASES:
        return _COMBINED_CIRCLE_HC_LINES
    if "circle" in lower and (
        "hammersmith" in lower
        or "h&c" in lower
        or "h & c" in lower
        or "h and c" in lower
    ):
        return _COMBINED_CIRCLE_HC_LINES
    return (normalize_line_name(stripped),)


def _is_summary_line_label(raw: str) -> bool:
    """Return True when a line label or wide column represents a network total."""
    key = _normalize_col_key(raw)
    return key in _SUMMARY_LINE_KEYS or key.startswith("all_") or key.endswith("_total")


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


def _normalize_financial_year(raw_start: str, raw_end: str) -> tuple[int, int] | None:
    """Normalise a financial year pair like '2025/26' or '25/26' to 4 digits."""
    if len(raw_start) == 2 and len(raw_end) == 4:
        return None
    if len(raw_start) not in {2, 4} or len(raw_end) not in {2, 4}:
        return None
    start = int(raw_start)
    if len(raw_start) == 2:
        start += 2000
    end = int(raw_end)
    if len(raw_end) == 2:
        century = (start // 100) * 100
        end = century + end
        if end < start:
            end += 100
    if end != start + 1:
        return None
    return start, end


def _period_sort_key(value: Any) -> tuple[tuple[int, int | str], ...]:
    """Build a chronological sort key for period and date labels.

    Normalises period-before-year labels (e.g. 'P01 2025/26', '01 2025/26',
    '01_25/26', 'P1 2025-26', 'Period 1 2025/26') and UK 'DD/MM/YYYY' dates
    so the 4-digit year sorts first, while delegating year-first and plain
    labels (e.g. '2025/26 P01', '2026-01-15', 'P1'..'P13') to
    `_natural_sort_key`.
    """
    if value is None:
        return ()
    text = str(value).strip()
    if not text:
        return ()

    match = _PERIOD_BEFORE_YEAR_PREFIX_RE.match(text)
    if match is not None:
        period_num = int(match.group(1))
        raw_start, raw_end = match.group(2), match.group(4)
        if raw_end is None:
            if len(raw_start) == 4:
                year = int(raw_start)
                return ((0, year), (0, year), (0, period_num))
        else:
            fy = _normalize_financial_year(raw_start, raw_end)
            if fy is not None:
                return ((0, fy[0]), (0, fy[1]), (0, period_num))

    match = _BARE_PERIOD_BEFORE_FY_RE.match(text)
    if match is not None:
        period_num = int(match.group(1))
        sep, raw_start, fy_sep, raw_end = (
            match.group(2),
            match.group(3),
            match.group(4),
            match.group(5),
        )
        # Avoid mistaking hyphenated DD-MM-YY dates (e.g. '01-02-03') for FYs.
        if not (len(raw_start) == 2 and sep == "-" and fy_sep == "-"):
            fy = _normalize_financial_year(raw_start, raw_end)
            if fy is not None:
                return ((0, fy[0]), (0, fy[1]), (0, period_num))

    match = _UK_DATE_RE.match(text)
    if match is not None:
        day, month, year = (
            int(match.group(1)),
            int(match.group(3)),
            int(match.group(4)),
        )
        try:
            date(year, month, day)
        except ValueError:
            pass
        else:
            return ((0, year), (0, month), (0, day))

    return _natural_sort_key(text)


def _build_period_order_key(
    row: Mapping[str, Any],
    *,
    year_col: str | None,
    period_col: str | None,
    row_idx: int,
) -> tuple[Any, ...]:
    """Build a deterministic chronological sort key for one period row."""
    order_key: list[Any] = []
    if year_col is not None:
        order_key.append(_natural_sort_key(row[year_col]))
    if period_col is not None:
        order_key.append(
            _natural_sort_key(row[period_col])
            if year_col is not None
            else _period_sort_key(row[period_col])
        )
    order_key.append(row_idx)
    return tuple(order_key)


def _read_tabular(path: Path) -> pl.DataFrame:
    """Read a CSV or Parquet table, raising ValueError on I/O or format errors.

    For CSV inputs, drops empty/BOM-empty or `_duplicated_*` all-null columns
    (such as Excel-exported TfL CSVs with thousands of trailing blank columns)
    and removes all-null or whitespace-only rows.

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
            df = pl.read_csv(path, infer_schema_length=None)
            keep_cols = [
                col
                for col in df.columns
                if not (
                    (not col.lstrip("\ufeff").strip() or col.startswith("_duplicated_"))
                    and df.get_column(col).null_count() == df.height
                )
            ]
            if len(keep_cols) != len(df.columns):
                df = df.select(keep_cols)
            bom_renames = {
                col: col.lstrip("\ufeff")
                for col in df.columns
                if col.startswith("\ufeff")
            }
            if bom_renames:
                df = df.rename(bom_renames)
            if not df.is_empty():
                blank_checks = [
                    (
                        pl.col(name).is_null() | (pl.col(name).str.strip_chars() == "")
                        if dtype == pl.String
                        else pl.col(name).is_null()
                    )
                    for name, dtype in df.schema.items()
                ]
                df = df.filter(~pl.all_horizontal(blank_checks))
            return df
    except (OSError, UnicodeError, pl.exceptions.PolarsError) as exc:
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

        key_tuple = _build_period_order_key(
            row, year_col=year_col, period_col=period_col, row_idx=row_idx
        )
        records_by_line[line].append((key_tuple, ejt_mins, operated_pct))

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


def _resolve_tabular_files(source: Path | Sequence[Path], *, label: str) -> list[Path]:
    """Expand one or more CSV/Parquet files or directories into sorted paths.

    Args:
        source: Single file/directory path or sequence of paths.
        label: Option label for error messages.

    Returns:
        Sorted list of `.csv`, `.parquet`, or `.pq` file paths.

    Raises:
        ValueError: If a path does not exist, has an unsupported extension, or
            a directory contains no CSV/Parquet files.
    """
    roots = [source] if isinstance(source, Path) else list(source)
    files: list[Path] = []
    for root in roots:
        if not root.exists():
            raise ValueError(f"{label} path does not exist: {root}")
        if root.is_dir():
            matched = sorted(
                p
                for p in root.rglob("*")
                if p.is_file() and p.suffix.lower() in _TABULAR_SUFFIXES
            )
            if not matched:
                raise ValueError(
                    f"No CSV or Parquet files found under {label} directory: {root}"
                )
            files.extend(matched)
        else:
            if root.suffix.lower() not in _TABULAR_SUFFIXES:
                raise ValueError(
                    f"Unsupported input format for {root}: expected .csv or .parquet"
                )
            files.append(root)
    if not files:
        raise ValueError(f"No CSV or Parquet files provided for {label}")
    return files


def _parse_london_timestamp(raw: Any) -> tuple[datetime, bool] | None:
    """Parse a CSV/Parquet timestamp into Europe/London time.

    Naive timestamps are assumed to be Europe/London local time. Returns
    `(dt_london, was_naive)` or None if raw is blank or malformed.
    """
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, datetime):
        if raw.tzinfo is None:
            return raw.replace(tzinfo=_LONDON_TZ), True
        return raw.astimezone(_LONDON_TZ), False
    if not isinstance(raw, str):
        return None

    text = raw.strip()
    if not text:
        return None

    parsed: datetime | None = None
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        for fmt in _LOCAL_TIMESTAMP_FORMATS:
            try:
                parsed = datetime.strptime(text, fmt)
                break
            except ValueError:
                continue
    if parsed is None:
        return None

    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=_LONDON_TZ), True
    return parsed.astimezone(_LONDON_TZ), False


def _parse_service_status_impact(raw: Any) -> tuple[float, int] | str | None:
    """Map a Service Status cell to an impact tuple, 'closed', or None."""
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, int):
        if raw in _NON_OPERATING_SEVERITIES:
            return "closed"
        return _severity_impact(raw)

    text = str(raw).strip()
    if not text:
        return None
    if text.isdigit():
        code = int(text)
        if code in _NON_OPERATING_SEVERITIES:
            return "closed"
        return _severity_impact(code)

    normalised = re.sub(r"[^a-z0-9]+", " ", text.lower()).strip()
    if not normalised:
        return None
    if normalised in _NON_OPERATING_STATUS_TEXTS:
        return "closed"
    return _STATUS_TEXT_IMPACTS.get(normalised)


def _interval_local_dates(start_ts: float, end_ts: float) -> tuple[date, date]:
    """Return inclusive Europe/London (start_date, end_date) for an interval.

    Intervals starting in Sunday 00:00-03:00 local time belong to Saturday's
    late-night commute window, so their start date shifts back to Saturday.
    """
    start_local = datetime.fromtimestamp(start_ts, tz=UTC).astimezone(_LONDON_TZ)
    # Subtract 1 us so an interval ending at 00:00:00 stays on the prior day.
    end_local = datetime.fromtimestamp(max(start_ts, end_ts - 1e-6), tz=UTC).astimezone(
        _LONDON_TZ
    )
    start_day = start_local.date()
    if start_local.weekday() == 6 and start_local.hour < 3:
        start_day -= timedelta(days=1)
    end_day = end_local.date()
    return start_day, max(start_day, end_day)


def _merge_date_spans(
    spans: Sequence[tuple[date, date]],
) -> list[tuple[date, date]]:
    """Merge overlapping or adjacent inclusive (start, end) date spans."""
    if not spans:
        return []
    ordered = sorted(spans)
    merged: list[tuple[date, date]] = [ordered[0]]
    for start_d, end_d in ordered[1:]:
        prev_start, prev_end = merged[-1]
        if (start_d - prev_end).days <= 1:
            merged[-1] = (prev_start, max(prev_end, end_d))
        else:
            merged.append((start_d, end_d))
    return merged


def _build_window_slices(
    date_spans: Sequence[tuple[date, date]],
) -> dict[int, list[tuple[date, float, float]]]:
    """Build exact UTC (day, start, end) slices for commute windows over spans.

    Computes weekday AM (06:00-10:00), weekday PM (16:00-21:00, although later
    trains use its delays too), and Saturday late (Sat 22:30-Sun 03:00)
    boundaries in Europe/London time before converting to UTC so spring-forward
    and fall-back DST nights have exact elapsed durations.
    """
    slices: dict[int, list[tuple[date, float, float]]] = {
        WINDOW_WEEKDAY_AM: [],
        WINDOW_WEEKDAY_PM: [],
        WINDOW_SATURDAY_LATE: [],
    }
    for span_start, span_end in _merge_date_spans(date_spans):
        day: date = span_start
        while day <= span_end:
            wd = day.weekday()
            if wd < 5:
                am_start = datetime(
                    day.year, day.month, day.day, 6, 0, tzinfo=_LONDON_TZ
                ).astimezone(UTC)
                am_end = datetime(
                    day.year, day.month, day.day, 10, 0, tzinfo=_LONDON_TZ
                ).astimezone(UTC)
                pm_start = datetime(
                    day.year, day.month, day.day, 16, 0, tzinfo=_LONDON_TZ
                ).astimezone(UTC)
                pm_end = datetime(
                    day.year, day.month, day.day, 21, 0, tzinfo=_LONDON_TZ
                ).astimezone(UTC)
                slices[WINDOW_WEEKDAY_AM].append(
                    (day, am_start.timestamp(), am_end.timestamp())
                )
                slices[WINDOW_WEEKDAY_PM].append(
                    (day, pm_start.timestamp(), pm_end.timestamp())
                )
            elif wd == 5:
                next_day = day + timedelta(days=1)
                sat_start = datetime(
                    day.year, day.month, day.day, 22, 30, tzinfo=_LONDON_TZ
                ).astimezone(UTC)
                sat_end = datetime(
                    next_day.year,
                    next_day.month,
                    next_day.day,
                    3,
                    0,
                    tzinfo=_LONDON_TZ,
                ).astimezone(UTC)
                slices[WINDOW_SATURDAY_LATE].append(
                    (day, sat_start.timestamp(), sat_end.timestamp())
                )
            if day == span_end:
                break
            day += timedelta(days=1)

    return slices


def _weighted_quantiles(duration_by_delay: Mapping[int, float]) -> tuple[int, ...]:
    """Compute the 9 LCMD delay quantiles from a duration-weighted distribution."""
    items = sorted(
        (delay_s, dur) for delay_s, dur in duration_by_delay.items() if dur > 0.0
    )
    total = sum(dur for _, dur in items)
    if total <= 0.0:
        return (0,) * DELAY_QUANTILE_COUNT

    quantiles: list[int] = []
    for pct in DELAY_PERCENTILES:
        target = (pct / 100.0) * total
        cumulative = 0.0
        chosen = items[-1][0]
        for delay_s, dur in items:
            cumulative += dur
            if cumulative >= target - 1e-9:
                chosen = delay_s
                break
        quantiles.append(_clamp_quantile_s(chosen))
    return _enforce_monotonic(quantiles)


def _aggregate_window_intervals(
    *,
    window_slices: Sequence[tuple[float, float]],
    window_ends: Sequence[float],
    disruptions: Sequence[tuple[float, float, tuple[float, int]]],
    closed_intervals: Sequence[tuple[float, float]],
) -> tuple[int, tuple[int, ...]] | None:
    """Sweep overlapping intervals inside one window to compute cancel & delays.

    Overlapping disruptions take the worst (highest-impact) status per instant
    so concurrent alerts never double-count duration. Overnight `Service Closed`
    intervals are excluded from the operating-window denominator when no active
    disruption covers the same instant.

    Returns:
        `(p_cancel_bps, delay_quantiles_s)` or None if no operating minutes
        remain in the window.
    """
    if not window_slices:
        return None
    total_window_duration = sum(end - start for start, end in window_slices)
    if total_window_duration <= 0.0:
        return None

    events: list[tuple[float, int, tuple[float, int] | None]] = []
    for start_ts, end_ts, impact in disruptions:
        idx = bisect.bisect_right(window_ends, start_ts)
        while idx < len(window_slices):
            w_start, w_end = window_slices[idx]
            if w_start >= end_ts:
                break
            clip_start = max(start_ts, w_start)
            clip_end = min(end_ts, w_end)
            if clip_end > clip_start:
                events.append((clip_start, 1, impact))
                events.append((clip_end, -1, impact))
            idx += 1

    for start_ts, end_ts in closed_intervals:
        idx = bisect.bisect_right(window_ends, start_ts)
        while idx < len(window_slices):
            w_start, w_end = window_slices[idx]
            if w_start >= end_ts:
                break
            clip_start = max(start_ts, w_start)
            clip_end = min(end_ts, w_end)
            if clip_end > clip_start:
                events.append((clip_start, 1, None))
                events.append((clip_end, -1, None))
            idx += 1

    events.sort(key=lambda ev: ev[0])
    active_impacts: Counter[tuple[float, int]] = Counter()
    active_closed = 0
    duration_by_impact: defaultdict[tuple[float, int], float] = defaultdict(float)
    disrupted_duration = 0.0
    closed_duration = 0.0
    prev_t: float | None = None

    ev_idx = 0
    num_events = len(events)
    while ev_idx < num_events:
        t = events[ev_idx][0]
        if prev_t is not None and t > prev_t:
            dt = t - prev_t
            if active_impacts:
                worst = max(active_impacts)
                duration_by_impact[worst] += dt
                disrupted_duration += dt
            elif active_closed > 0:
                closed_duration += dt
        while ev_idx < num_events and events[ev_idx][0] == t:
            _, delta, impact = events[ev_idx]
            if impact is None:
                active_closed += delta
            else:
                new_count = active_impacts[impact] + delta
                if new_count <= 0:
                    active_impacts.pop(impact, None)
                else:
                    active_impacts[impact] = new_count
            ev_idx += 1
        prev_t = t

    operating_duration = total_window_duration - closed_duration
    if operating_duration <= 1e-9:
        return None

    good_duration = max(0.0, operating_duration - disrupted_duration)
    if good_duration > 0.0:
        duration_by_impact[(0.0, 0)] += good_duration

    weighted_cancel = (
        sum(cancel_w * dur for (cancel_w, _), dur in duration_by_impact.items())
        / operating_duration
    )
    duration_by_delay: defaultdict[int, float] = defaultdict(float)
    for (_, delay_s), dur in duration_by_impact.items():
        duration_by_delay[delay_s] += dur

    return (
        _clamp_cancel_bps(weighted_cancel * MAX_CANCEL_BPS),
        _weighted_quantiles(duration_by_delay),
    )


def load_tfl_service_status_profiles(
    source: Path | Sequence[Path],
) -> dict[tuple[str, int], DelayProfile]:
    """Load TfL Trains Service Status Messages into per-window DelayProfiles.

    Reads one or more CSV or Parquet files (or directories of files) containing
    historical TfL status intervals, expands combined labels such as 'C&H' into
    both 'Circle' and 'Hammersmith & City', excludes 'Service Closed' overnight
    closures, and computes duration-weighted disruption statistics per
    `(line, window_mask)` across the operating days spanned by the dataset.

    Args:
        source: Single CSV/Parquet file, directory of files, or sequence of
            paths.

    Returns:
        Mapping from `(line, window_mask)` to DelayProfile with
        `source='tfl_service_status'`.

    Raises:
        ValueError: If paths are missing/unsupported, required columns are
            missing, or zero valid operating intervals exist across the input.
    """
    files = _resolve_tabular_files(source, label="--tfl-service-status")
    disruptions_by_line: defaultdict[
        str, list[tuple[float, float, tuple[float, int]]]
    ] = defaultdict(list)
    closed_by_line: defaultdict[str, list[tuple[float, float]]] = defaultdict(list)
    file_spans: list[tuple[date, date]] = []
    line_date_spans: dict[str, tuple[date, date]] = {}
    valid_intervals = 0
    extreme_interval_count = 0
    unknown_status_count = 0
    unknown_status_samples: list[str] = []
    unknown_status_seen: set[str] = set()

    for path in files:
        df = _read_tabular(path)
        if df.is_empty():
            continue

        line_col = _find_column(df.columns, _SERVICE_STATUS_LINE_ALIASES)
        start_col = _find_column(df.columns, _SERVICE_STATUS_START_ALIASES)
        end_col = _find_column(df.columns, _SERVICE_STATUS_END_ALIASES)
        status_col = _find_column(df.columns, _SERVICE_STATUS_TEXT_ALIASES)
        if (
            line_col is None
            or start_col is None
            or end_col is None
            or status_col is None
        ):
            raise ValueError(
                f"TfL service status table {path} is missing required columns "
                f"(need line, start, end, and service_status; got {df.columns})"
            )

        file_min_date: date | None = None
        file_max_date: date | None = None

        for row in df.iter_rows(named=True):
            raw_line = row[line_col]
            if raw_line is None or not str(raw_line).strip():
                continue
            raw_line_str = str(raw_line).strip()
            if _is_summary_line_label(raw_line_str):
                continue

            raw_status = row[status_col]
            impact = _parse_service_status_impact(raw_status)
            if impact is None:
                if raw_status is not None and not isinstance(raw_status, bool):
                    label = str(raw_status).strip()
                    if label:
                        unknown_status_count += 1
                        if (
                            label not in unknown_status_seen
                            and len(unknown_status_samples) < 5
                        ):
                            unknown_status_seen.add(label)
                            unknown_status_samples.append(label)
                continue

            start_parsed = _parse_london_timestamp(row[start_col])
            end_parsed = _parse_london_timestamp(row[end_col])
            if start_parsed is None or end_parsed is None:
                continue
            start_dt, _ = start_parsed
            end_dt, end_naive = end_parsed
            start_ts = start_dt.astimezone(UTC).timestamp()
            end_ts = end_dt.astimezone(UTC).timestamp()
            if end_ts <= start_ts and end_naive:
                folded_end = end_dt.replace(fold=1).astimezone(UTC).timestamp()
                if folded_end > start_ts:
                    end_ts = folded_end
            if end_ts <= start_ts:
                continue
            if end_ts - start_ts > _MAX_SERVICE_STATUS_INTERVAL_S:
                extreme_interval_count += 1
                continue

            try:
                lines = _expand_line_names(raw_line_str)
            except ValueError:
                continue

            if impact == "closed":
                for line in lines:
                    closed_by_line[line].append((start_ts, end_ts))
                continue

            assert isinstance(impact, tuple)
            valid_intervals += 1
            start_day, end_day = _interval_local_dates(start_ts, end_ts)
            if file_min_date is None or start_day < file_min_date:
                file_min_date = start_day
            if file_max_date is None or end_day > file_max_date:
                file_max_date = end_day
            for line in lines:
                prev_span = line_date_spans.get(line)
                if prev_span is None:
                    line_date_spans[line] = (start_day, end_day)
                else:
                    line_date_spans[line] = (
                        min(prev_span[0], start_day),
                        max(prev_span[1], end_day),
                    )
                if impact != (0.0, 0):
                    disruptions_by_line[line].append((start_ts, end_ts, impact))

        if file_min_date is not None and file_max_date is not None:
            file_spans.append((file_min_date, file_max_date))

    if unknown_status_count > 0:
        samples = ", ".join(repr(label) for label in unknown_status_samples)
        print(
            f"warning: skipped {unknown_status_count} TfL service status "
            f"row(s) with unrecognised status labels (samples: {samples})",
            file=sys.stderr,
        )
    if extreme_interval_count > 0:
        print(
            f"warning: skipped {extreme_interval_count} TfL service status "
            f"row(s) longer than {_MAX_SERVICE_STATUS_INTERVAL_DAYS} days",
            file=sys.stderr,
        )

    if valid_intervals == 0 or not file_spans:
        raise ValueError(
            "TfL service status input contains zero valid operating intervals"
        )

    all_window_slices = _build_window_slices(file_spans)

    profiles: dict[tuple[str, int], DelayProfile] = {}
    for line in sorted(line_date_spans):
        line_min_date, line_max_date = line_date_spans[line]
        line_disruptions = disruptions_by_line.get(line, ())
        line_closed = closed_by_line.get(line, ())
        for window_mask in (
            WINDOW_WEEKDAY_AM,
            WINDOW_SATURDAY_LATE,
            WINDOW_WEEKDAY_PM,
        ):
            line_slices = [
                (start_ts, end_ts)
                for day, start_ts, end_ts in all_window_slices[window_mask]
                if line_min_date <= day <= line_max_date
            ]
            if not line_slices:
                continue
            line_ends = [end_ts for _, end_ts in line_slices]
            agg = _aggregate_window_intervals(
                window_slices=line_slices,
                window_ends=line_ends,
                disruptions=line_disruptions,
                closed_intervals=line_closed,
            )
            if agg is None:
                continue
            p_cancel_bps, quantiles_s = agg
            profiles[line, window_mask] = DelayProfile(
                key=f"{line}:{_WINDOW_NAMES[window_mask]}",
                line=line,
                window_mask=window_mask,
                p_cancel_bps=p_cancel_bps,
                delay_quantiles_s=quantiles_s,
                source="tfl_service_status",
            )

    return profiles


def _parse_optional_operated_pct(value: Any, *, field: str) -> float | None:
    """Parse an optional percentage in [0, 100], skipping suppressed cells."""
    if value is None:
        return None
    if isinstance(value, str) and value.strip().lower() in _SUPPRESSED_CELL_TOKENS:
        return None
    parsed = _parse_float(value, field=field, allow_percent=True)
    if parsed < 0.0 or parsed > 100.0:
        raise ValueError(f"{field} out of [0, 100]: {parsed}")
    return parsed


def load_tfl_operated_pct(
    operated_path: Path,
    *,
    recent_periods: int = DEFAULT_RECENT_EJT_PERIODS,
) -> dict[str, float]:
    """Load TfL Service Operated % from a long or wide CSV/Parquet table.

    Supports both long tables (line + operated_pct columns with optional
    financial_year/period/date columns) and wide tables (period/date columns
    plus one column per line, ignoring summary columns like 'All Underground',
    'Network', 'Total', or 'LU Total'). Aggregates the most recent
    `recent_periods` non-suppressed periods per line via median.

    Args:
        operated_path: Path to a `.csv`, `.parquet`, or `.pq` file.
        recent_periods: Maximum most-recent periods to aggregate per line.

    Returns:
        Mapping from canonical line name to median operated percentage in
        `[0.0, 100.0]`.

    Raises:
        ValueError: If the table is empty, unrecognised, has out-of-range
            percentages, or yields zero valid values.
    """
    if recent_periods < 1:
        raise ValueError(f"recent_periods must be >= 1, got {recent_periods}")

    df = _read_tabular(operated_path)
    if df.is_empty():
        raise ValueError(f"Service Operated table is empty: {operated_path}")

    line_col = _find_column(df.columns, _EJT_LINE_ALIASES)
    operated_col = _find_column(df.columns, _EJT_OPERATED_ALIASES)
    year_col = _find_column(df.columns, _EJT_YEAR_ALIASES)
    period_col = _find_column(df.columns, _EJT_PERIOD_ALIASES)

    records_by_line: defaultdict[str, list[tuple[tuple[Any, ...], float]]] = (
        defaultdict(list)
    )

    if line_col is not None and operated_col is not None:
        # Long format: one row per (line, period).
        for row_idx, row in enumerate(df.iter_rows(named=True)):
            raw_line = row[line_col]
            if raw_line is None or not str(raw_line).strip():
                continue
            raw_line_str = str(raw_line).strip()
            if _is_summary_line_label(raw_line_str):
                continue
            operated_pct = _parse_optional_operated_pct(
                row[operated_col], field=f"{operated_col} (row {row_idx})"
            )
            if operated_pct is None:
                continue

            key_tuple = _build_period_order_key(
                row, year_col=year_col, period_col=period_col, row_idx=row_idx
            )
            for line in _expand_line_names(raw_line_str):
                records_by_line[line].append((key_tuple, operated_pct))
    else:
        # Wide format: columns correspond to individual TfL lines.
        reserved_cols = {col for col in (year_col, period_col) if col is not None}
        wide_line_cols: list[tuple[str, tuple[str, ...]]] = []
        for col in df.columns:
            if col in reserved_cols or _is_summary_line_label(col):
                continue
            try:
                expanded = _expand_line_names(col)
            except ValueError:
                continue
            if all(name in _KNOWN_TFL_LINES for name in expanded):
                wide_line_cols.append((col, expanded))

        if not wide_line_cols:
            raise ValueError(
                f"Service Operated table {operated_path} matches neither long "
                f"format (line + operated_pct) nor wide format (TfL line "
                f"columns); got {df.columns}"
            )

        for row_idx, row in enumerate(df.iter_rows(named=True)):
            key_tuple = _build_period_order_key(
                row, year_col=year_col, period_col=period_col, row_idx=row_idx
            )

            for col, lines in wide_line_cols:
                operated_pct = _parse_optional_operated_pct(
                    row[col], field=f"{col} (row {row_idx})"
                )
                if operated_pct is None:
                    continue
                for line in lines:
                    records_by_line[line].append((key_tuple, operated_pct))

    if not records_by_line:
        raise ValueError(
            f"Service Operated table {operated_path} contains no valid "
            "percentage values"
        )

    positive_values = [
        val for items in records_by_line.values() for _, val in items if val > 0.0
    ]
    if positive_values and all(val <= 1.0 for val in positive_values):
        raise ValueError(
            f"Service Operated table {operated_path} appears to use fractional "
            "proportions in [0, 1] instead of percentages on a 0..100 scale"
        )

    has_period_cols = year_col is not None or period_col is not None
    result: dict[str, float] = {}
    for line, items in sorted(records_by_line.items()):
        if has_period_cols:
            items.sort(key=lambda item: item[0])
            items = items[-recent_periods:]
        values = sorted(item[1] for item in items)
        result[line] = _percentile(values, 50.0)
    return result


def _build_operated_profile(line: str, operated_pct: float) -> DelayProfile:
    """Build a conservative line-wide DelayProfile from Service Operated %."""
    unoperated_pct = max(0.0, 100.0 - operated_pct)
    p_cancel_bps = _clamp_cancel_bps(unoperated_pct * 100.0)
    implied_ejt_mins = min(
        unoperated_pct * _OPERATED_EJT_MINS_PER_UNOPERATED_PCT,
        _OPERATED_MAX_EJT_MINS,
    )
    return DelayProfile(
        key=f"{line}:{_WINDOW_NAMES[WINDOW_ALL]}",
        line=line,
        window_mask=WINDOW_ALL,
        p_cancel_bps=p_cancel_bps,
        delay_quantiles_s=fit_ejt_quantiles(implied_ejt_mins),
        source="tfl_operated",
    )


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

    Matches the weekday AM (06:00-10:00) and Saturday late (Sat 22:30-24:00, Sun
    00:00-03:00) windows in `timetable.py`. Weekday PM ends at 21:00, although
    trains until 22:30 use its delays, so that quieter hours don't dilute them.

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
    tfl_service_status_path: Path | Sequence[Path] | None = None,
    tfl_operated_path: Path | None = None,
    tfl_statuses_path: Path | Sequence[Path] | None = None,
    tfl_arrivals_path: Path | Sequence[Path] | None = None,
    hsp_path: Path | None = None,
    profiles_out_path: Path | None = None,
    min_live_samples: int = DEFAULT_MIN_LIVE_SAMPLES,
    min_hsp_services: int = DEFAULT_MIN_HSP_SERVICES,
    recent_ejt_periods: int = DEFAULT_RECENT_EJT_PERIODS,
) -> DelaysBuildResult:
    """Build `delays.bin` (LCMD v1) from TfL and National Rail HSP datasets.

    Precedence per `(line, window_mask)` from highest empirical fidelity to
    coarsest prior:
      1. Live `tfl poll` statuses/arrivals (`source='live'`), when sample count
         reaches `min_live_samples`.
      2. National Rail HSP `serviceMetrics` (`source='hsp'`), per
         `(operator_line, window_mask)` when distinct matched services reach
         `min_hsp_services`.
      3. Historical `--tfl-service-status` (`source='tfl_service_status'`), per
         `(line, window_mask)`. When `--tfl-operated` also supplies an operated
         percentage for the same line, `p_cancel_bps` is floored at
         `max(status_cancel_bps, operated_cancel_bps)`.
      4. `--ejt` (`source='ejt'`), emitted as a line-wide `window_mask=0`
         profile.
      5. `--tfl-operated` alone (`source='tfl_operated'`), emitted as a
         line-wide `window_mask=0` profile only for lines lacking both EJT and
         historical service-status profiles (e.g. DLR).

    Args:
        out_path: Destination path for `delays.bin`.
        ejt_path: Optional CSV or Parquet TfL EJT / Lost Customer Hours table.
        tfl_service_status_path: Optional CSV/Parquet file or directory of TfL
            Trains Service Status Messages.
        tfl_operated_path: Optional long or wide CSV/Parquet TfL Service
            Operated % table.
        tfl_statuses_path: Optional live `tfl poll` statuses Parquet file/dir.
        tfl_arrivals_path: Optional live `tfl poll` arrivals Parquet file/dir.
        hsp_path: Optional HSP `serviceMetrics` Parquet file or directory tree.
        profiles_out_path: Optional `.parquet` or `.json` profile mapping path.
        min_live_samples: Minimum observations per `(line, window)` required
            before emitting a live profile.
        min_hsp_services: Minimum distinct matched services per
            `(operator, window)` required before emitting an HSP profile.
        recent_ejt_periods: Maximum recent periods to aggregate per line in
            multi-period EJT and Service Operated % tables.

    Returns:
        DelaysBuildResult with written paths, profiles, and byte count.

    Raises:
        ValueError: If no inputs are given, parameters or data are invalid,
            paths collide, or zero profiles are produced.
    """
    if (
        ejt_path is None
        and tfl_service_status_path is None
        and tfl_operated_path is None
        and tfl_statuses_path is None
        and tfl_arrivals_path is None
        and hsp_path is None
    ):
        raise ValueError(
            "Provide at least one of --ejt, --tfl-service-status, "
            "--tfl-operated, --tfl-statuses, --tfl-arrivals, or --hsp"
        )
    if min_live_samples < 1:
        raise ValueError(f"min_live_samples must be >= 1, got {min_live_samples}")
    if (
        isinstance(min_hsp_services, bool)
        or not isinstance(min_hsp_services, int)
        or min_hsp_services < 1
    ):
        raise ValueError(
            f"min_hsp_services must be an integer >= 1, got {min_hsp_services!r}"
        )

    input_paths: list[Path] = []
    if ejt_path is not None:
        input_paths.append(ejt_path)

    service_status_files: list[Path] = []
    if tfl_service_status_path is not None:
        service_status_files = _resolve_tabular_files(
            tfl_service_status_path, label="--tfl-service-status"
        )
        input_paths.extend(service_status_files)

    if tfl_operated_path is not None:
        input_paths.append(tfl_operated_path)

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

    load_hsp_profiles = None
    if hsp_path is not None:
        # Import lazily to avoid a circular import because hsp_delays imports delays.
        from commute_etl.hsp_delays import (
            _resolve_hsp_parquet_files,
            load_hsp_delay_profiles,
        )

        input_paths.extend(_resolve_hsp_parquet_files(hsp_path))
        load_hsp_profiles = load_hsp_delay_profiles

    _validate_output_paths(
        out_path=out_path,
        profiles_out_path=profiles_out_path,
        input_paths=input_paths,
    )

    operated_pct_by_line: dict[str, float] = (
        load_tfl_operated_pct(tfl_operated_path, recent_periods=recent_ejt_periods)
        if tfl_operated_path is not None
        else {}
    )
    operated_cancel_bps: dict[str, int] = {
        line: _clamp_cancel_bps((100.0 - pct) * 100.0)
        for line, pct in operated_pct_by_line.items()
    }
    ejt_profiles: dict[str, DelayProfile] = (
        load_ejt_profiles(ejt_path, recent_periods=recent_ejt_periods)
        if ejt_path is not None
        else {}
    )
    service_status_profiles: dict[tuple[str, int], DelayProfile] = (
        load_tfl_service_status_profiles(service_status_files)
        if service_status_files
        else {}
    )
    hsp_profiles: dict[tuple[str, int], DelayProfile] = (
        load_hsp_profiles(
            hsp_path,
            min_matched_services=min_hsp_services,
        )
        if hsp_path is not None and load_hsp_profiles is not None
        else {}
    )
    status_stats = _load_live_status_stats(status_files) if status_files else {}
    arrival_stats = (
        _load_live_arrival_stats(arrival_files, min_live_samples=min_live_samples)
        if arrival_files
        else {}
    )

    service_status_lines = {line for line, _ in service_status_profiles}
    combined: dict[tuple[str, int], DelayProfile] = {}

    # 5. Coarsest prior: Service Operated % alone for lines without EJT or
    # historical service-status data (e.g. DLR).
    for line, operated_pct in operated_pct_by_line.items():
        if line not in ejt_profiles and line not in service_status_lines:
            combined[line, WINDOW_ALL] = _build_operated_profile(line, operated_pct)

    # 4. EJT line-wide priors.
    for line, profile in ejt_profiles.items():
        combined[line, WINDOW_ALL] = profile

    # 3. Historical TfL Service Status Messages per (line, window_mask),
    # flooring cancellation probability with Service Operated % when available.
    calibrated_status_profiles: dict[tuple[str, int], DelayProfile] = {}
    for (line, window_mask), profile in service_status_profiles.items():
        op_bps = operated_cancel_bps.get(line)
        if op_bps is not None and op_bps > profile.p_cancel_bps:
            profile = DelayProfile(
                key=profile.key,
                line=profile.line,
                window_mask=profile.window_mask,
                p_cancel_bps=op_bps,
                delay_quantiles_s=profile.delay_quantiles_s,
                source=profile.source,
            )
        calibrated_status_profiles[line, window_mask] = profile
        combined[line, window_mask] = profile

    # 2. National Rail HSP serviceMetrics profiles per (operator, window_mask).
    # Supplies all National Rail TOC profiles and any non-live-poll overlaps.
    for (line, window_mask), profile in hsp_profiles.items():
        combined[line, window_mask] = profile

    # 1. Live `tfl poll` statuses and arrivals override when >= min_live_samples.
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
            hsp_fallback = hsp_profiles.get((line, window_mask)) or hsp_profiles.get(
                (line, WINDOW_ALL)
            )
            hist_status = calibrated_status_profiles.get((line, window_mask))
            ejt_fallback = ejt_profiles.get(line)
            op_fallback = operated_cancel_bps.get(line)
            if hsp_fallback is not None:
                p_cancel_bps = hsp_fallback.p_cancel_bps
            elif hist_status is not None:
                p_cancel_bps = hist_status.p_cancel_bps
            elif ejt_fallback is not None:
                p_cancel_bps = ejt_fallback.p_cancel_bps
            elif op_fallback is not None:
                p_cancel_bps = op_fallback
            else:
                p_cancel_bps = a_stat.fallback_cancel_bps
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
            "No delay profiles produced (no historical/HSP profiles reached "
            f"minimum thresholds and no live (line, window) reached "
            f"min_live_samples={min_live_samples})"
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
            tfl_service_status_path=args.tfl_service_status,
            tfl_operated_path=args.tfl_operated,
            tfl_statuses_path=args.tfl_statuses,
            tfl_arrivals_path=args.tfl_arrivals,
            hsp_path=args.hsp,
            profiles_out_path=args.profiles_out,
            min_live_samples=args.min_live_samples,
            min_hsp_services=args.min_hsp_services,
        )
    except (ValueError, OSError, pl.exceptions.PolarsError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    counts = Counter(p.source for p in result.profiles)
    live_count = counts.get("live", 0)
    ejt_count = counts.get("ejt", 0)
    status_count = counts.get("tfl_service_status", 0)
    operated_count = counts.get("tfl_operated", 0)
    hsp_count = counts.get("hsp", 0)
    if status_count == 0 and operated_count == 0 and hsp_count == 0:
        breakdown = f"{ejt_count} ejt, {live_count} live"
    else:
        parts: list[str] = []
        if ejt_count:
            parts.append(f"{ejt_count} ejt")
        if status_count:
            parts.append(f"{status_count} tfl_service_status")
        if operated_count:
            parts.append(f"{operated_count} tfl_operated")
        if hsp_count:
            parts.append(f"{hsp_count} hsp")
        parts.append(f"{live_count} live")
        breakdown = ", ".join(parts)

    summary = (
        f"Built {result.out_path}: {len(result.profiles)} profiles "
        f"({breakdown}, {result.bytes_written} bytes)"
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
        help="Build the delays.bin reliability snapshot from TfL and HSP data.",
        description=(
            "Build the LCMD v1 delays.bin snapshot from TfL performance "
            "datasets (Service Status Messages, Service Operated %, EJT), "
            "National Rail HSP serviceMetrics, and optional live `tfl poll` "
            "Parquet archives."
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
            "Build LCMD v1 delays.bin from TfL performance datasets "
            "(Service Status Messages, Service Operated %, EJT), National "
            "Rail HSP serviceMetrics, and/or live `tfl poll` statuses and "
            "arrivals Parquet."
        ),
    )
    build_parser.add_argument(
        "--ejt",
        type=Path,
        default=None,
        help="Optional CSV or Parquet TfL EJT / Lost Customer Hours table.",
    )
    build_parser.add_argument(
        "--tfl-service-status",
        type=Path,
        default=None,
        help=(
            "Optional CSV/Parquet file or directory of TfL Trains Service "
            "Status Messages."
        ),
    )
    build_parser.add_argument(
        "--tfl-operated",
        type=Path,
        default=None,
        help="Optional long or wide CSV/Parquet TfL Service Operated %% table.",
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
        "--hsp",
        type=Path,
        default=None,
        help=(
            "Optional HSP serviceMetrics Parquet file or directory for "
            "National Rail delay profiles."
        ),
    )
    build_parser.add_argument(
        "--min-live-samples",
        type=int,
        default=DEFAULT_MIN_LIVE_SAMPLES,
        help=(
            "Minimum live observations per (line, window) before overriding "
            f"historical priors (default: {DEFAULT_MIN_LIVE_SAMPLES})."
        ),
    )
    build_parser.add_argument(
        "--min-hsp-services",
        type=int,
        default=DEFAULT_MIN_HSP_SERVICES,
        help=(
            "Minimum distinct matched services per (operator, window) for "
            f"HSP profiles (default: {DEFAULT_MIN_HSP_SERVICES})."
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
