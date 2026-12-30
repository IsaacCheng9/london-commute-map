"""LSOA-normalised street crime to H3 Res-9 ETL (LCMC v1)."""

from __future__ import annotations

import argparse
import bisect
import contextlib
import hashlib
import io
import logging
import math
import re
import shutil
import struct
import sys
import tempfile
import time
import urllib.parse
import zipfile
import zlib
from collections import defaultdict
from collections.abc import Callable, Collection, Iterable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import partial
from pathlib import Path
from typing import Any

import httpx
import polars as pl
from h3.api import basic_int as h3_int

from commute_etl.housing_prep import (
    DEFAULT_DOWNLOAD_CHUNK_BYTES,
    DEFAULT_DOWNLOAD_TIMEOUT_S,
    DEFAULT_USER_AGENT,
)
from commute_etl.http import (
    RETRYABLE_STATUS_CODES,
    _compute_delay,
    _default_jitter,
    _parse_retry_after,
    request_with_retry,
)
from commute_etl.rents import (
    H3_RESOLUTION,
    U16_MAX,
    _is_parquet_path,
    _is_same_file,
    _is_valid_h3_int,
    _resolve_column,
    _staged_output,
    _write_parquet_atomic,
    read_hex_filter,
)
from commute_etl.walks import haversine_m

logger = logging.getLogger(__name__)

CRIME_BIN_MAGIC = b"LCMC"
CRIME_BIN_VERSION = 1
CRIME_BIN_FLAGS = 0
CRIME_BIN_HEADER_STRUCT = struct.Struct("<4sHHIHH")
CRIME_BIN_HEADER_SIZE = CRIME_BIN_HEADER_STRUCT.size
CRIME_BYTES_PER_HEX = 22
MAX_HEXES = 65535
LCMC_MIN_YEAR_MONTH = 2000 * 12
LCMC_MAX_YEAR_MONTH = 2999 * 12 + 11

CRIME_FLAG_HIGH_FOOTFALL = 1 << 0
CRIME_VALID_FLAGS_MASK = CRIME_FLAG_HIGH_FOOTFALL

DEFAULT_POLICE_URL = "https://data.police.uk/data/archive/latest.zip"
DEFAULT_POPULATION_URL = (
    "https://www.nomisweb.co.uk/output/census/2021/census2021-ts001.zip"
)
DEFAULT_CRIME_MONTHS = 12
FALLBACK_RADIUS_M = 1000.0
HIGH_FOOTFALL_RESIDENTIAL_RATE = 250
HIGH_FOOTFALL_MIN_POPULATION = 500
# Real districts record at least 5 crimes a month for every 1,000 residents.
# Where a force publishes nothing, neighbouring forces still record a few there,
# at most 0.4, which would look like very low crime.
MIN_MONTHLY_CRIMES_PER_1000 = 1
# Skip a month with under half of a force's usual crimes, as part of it is
# missing. Then require most of the year, because summer has far more anti-social
# behaviour than winter.
MIN_USUAL_MONTH_SHARE = 0.5
MIN_MONTHS_SHARE = 0.75
# Read a few files to learn which force covers each district, as the newest one
# can be unreadable or missing most of its crimes.
NEWEST_FILES_PER_FORCE = 3

# 8 of 14 data.police.uk categories partitioned into 4 residential buckets.
VIOLENCE_CRIME_TYPES: frozenset[str] = frozenset(
    {
        "violence and sexual offences",
        "possession of weapons",
    }
)
ASB_ORDER_CRIME_TYPES: frozenset[str] = frozenset(
    {
        "anti-social behaviour",
        "public order",
        "criminal damage and arson",
    }
)
BURGLARY_ROBBERY_CRIME_TYPES: frozenset[str] = frozenset(
    {
        "burglary",
        "robbery",
    }
)
VEHICLE_CRIME_TYPES: frozenset[str] = frozenset({"vehicle crime"})

CRIME_SCHEMA: dict[str, pl.DataType] = {
    "hex_h3": pl.UInt64(),
    "residential_rate_x10": pl.UInt16(),
    "total_rate_x10": pl.UInt16(),
    "violence_rate_x10": pl.UInt16(),
    "asb_order_rate_x10": pl.UInt16(),
    "burglary_robbery_rate_x10": pl.UInt16(),
    "vehicle_rate_x10": pl.UInt16(),
    "percentile_rank": pl.UInt8(),
    "hex_flags": pl.UInt8(),
}

_LONDON_POLICE_CSV_RE = re.compile(
    r"(?:^|/)(\d{4})-(\d{2})-(metropolitan|city-of-london)-street\.csv$",
    re.IGNORECASE,
)
_NATIONAL_POLICE_CSV_RE = re.compile(
    r"(?:^|/)(\d{4})-(\d{2})-([a-z0-9-]+)-street\.csv$",
    re.IGNORECASE,
)
_EXPECTED_LONDON_FORCES: frozenset[str] = frozenset({"metropolitan", "city-of-london"})
_LONDON_FORCE_REPORTED_BY: dict[str, str] = {
    "metropolitan": "Metropolitan Police Service",
    "city-of-london": "City of London Police",
}
_ALLOWED_LONDON_REPORTED_BY: frozenset[str] = frozenset(
    value.lower() for value in _LONDON_FORCE_REPORTED_BY.values()
)
_YEAR_MONTH_RE = re.compile(r"^(\d{4})-(\d{2})$")
_CONTENT_RANGE_RE = re.compile(r"^bytes\s+\d+-\d+/(\d+)$", re.IGNORECASE)

_ZIP_EOCD_SIG = b"PK\x05\x06"
_ZIP_EOCD_STRUCT = struct.Struct("<4sHHHHIIH")
_ZIP64_LOCATOR_SIG = b"PK\x06\x07"
_ZIP64_LOCATOR_STRUCT = struct.Struct("<4sIQI")
_ZIP64_EOCD_SIG = b"PK\x06\x06"
_ZIP64_EOCD_STRUCT = struct.Struct("<4sQHHIIQQQQ")
_ZIP_CD_SIG = b"PK\x01\x02"
_ZIP_CD_STRUCT = struct.Struct("<4sHHHHHHIIIHHHHHII")
_ZIP_LFH_SIG = b"PK\x03\x04"
_ZIP_LFH_STRUCT = struct.Struct("<4sHHHHHIIIHH")
_ZIP_INITIAL_TAIL_BYTES = 512 * 1024
_ZIP_LFH_EXTRA_SLACK_BYTES = 512

# Spatial grid steps guaranteeing 3x3 cells cover >= 1.0 km south of 60 deg N.
_GRID_LAT_STEP_DEG = 0.01
_GRID_LON_STEP_DEG = 0.02

_POP_CODE_CANDIDATES: tuple[str, ...] = (
    "geography code",
    "lsoa21cd",
    "lsoa21",
    "lsoa_code",
    "lsoa code",
    "lsoa",
)
_POP_NAME_CANDIDATES: tuple[str, ...] = (
    "geography",
    "lsoa name",
    "lsoa_name",
    "lsoa21nm",
)
_POP_VALUE_CANDIDATES: tuple[str, ...] = (
    "residence type: total; measures: value",
    "usual_residents",
    "population",
    "total",
    "value",
)
_LSOA_SUFFIX_RE = r"\s+\d{3}[A-Z]$"

# 32 London Boroughs + City of London (4,994 Census 2021 LSOAs). Filtering to
# these prevents cross-border Met Police spillovers in Surrey/Kent/Herts/Essex
# from creating artificially low (~1/1k) rates outside Met primary jurisdiction.
GREATER_LONDON_LOCAL_AUTHORITIES: frozenset[str] = frozenset(
    {
        "Barking and Dagenham",
        "Barnet",
        "Bexley",
        "Brent",
        "Bromley",
        "Camden",
        "City of London",
        "Croydon",
        "Ealing",
        "Enfield",
        "Greenwich",
        "Hackney",
        "Hammersmith and Fulham",
        "Haringey",
        "Harrow",
        "Havering",
        "Hillingdon",
        "Hounslow",
        "Islington",
        "Kensington and Chelsea",
        "Kingston upon Thames",
        "Lambeth",
        "Lewisham",
        "Merton",
        "Newham",
        "Redbridge",
        "Richmond upon Thames",
        "Southwark",
        "Sutton",
        "Tower Hamlets",
        "Waltham Forest",
        "Wandsworth",
        "Westminster",
    }
)


type PoliceFileSelector = Callable[[Sequence[str]], list[str]]


class CrimeSourceError(RuntimeError):
    """Raised when a remote crime or population source fails or is invalid."""


@dataclass(frozen=True, slots=True)
class CrimeSourceData:
    """Validated LSOA crime and population inputs ready for H3 projection."""

    months_covered: int
    latest_year_month: int
    lsoa_population: dict[str, int]
    lsoa_counts: dict[str, tuple[int, int, int, int, int]]
    spatial_grid: dict[tuple[int, int], list[tuple[str, float, float]]]
    unique_points: tuple[tuple[str, float, float], ...]


@dataclass(frozen=True, slots=True)
class CrimeTable:
    """In-memory representation of an LCMC v1 H3 Res-9 crime snapshot.

    Attributes:
        months_covered: Count of calendar months aggregated (0 if empty).
        latest_year_month: Latest calendar month encoded as
            `year * 12 + (month - 1)` (0 allowed only when `num_hexes == 0`).
        hex_h3_indices: Strictly ascending valid H3 Res-9 u64 indices.
        residential_rate_x10: Annualised residential-relevant crime rate per
            1,000 residents x 10 (0 = no data, clamped to 65535).
        total_rate_x10: Annualised all-category crime rate per 1,000
            residents x 10 (clamped to 65535).
        violence_rate_x10: Annualised violence & weapons rate per 1k x 10.
        asb_order_rate_x10: Annualised ASB, public order & damage rate x 10.
        burglary_robbery_rate_x10: Annualised burglary & robbery rate x 10.
        vehicle_rate_x10: Annualised vehicle crime rate per 1k x 10.
        percentile_rank: Percentile in 1..=100 of the residential rate
            compared with London hexes (0 = no data).
        hex_flags: Per-hex bitmask (`CRIME_FLAG_HIGH_FOOTFALL = 1 << 0`).
    """

    months_covered: int
    latest_year_month: int
    hex_h3_indices: tuple[int, ...]
    residential_rate_x10: tuple[int, ...]
    total_rate_x10: tuple[int, ...]
    violence_rate_x10: tuple[int, ...]
    asb_order_rate_x10: tuple[int, ...]
    burglary_robbery_rate_x10: tuple[int, ...]
    vehicle_rate_x10: tuple[int, ...]
    percentile_rank: tuple[int, ...]
    hex_flags: tuple[int, ...]

    @classmethod
    def empty(cls) -> CrimeTable:
        """Return a valid 0-hex LCMC v1 CrimeTable."""
        return cls(
            months_covered=0,
            latest_year_month=0,
            hex_h3_indices=(),
            residential_rate_x10=(),
            total_rate_x10=(),
            violence_rate_x10=(),
            asb_order_rate_x10=(),
            burglary_robbery_rate_x10=(),
            vehicle_rate_x10=(),
            percentile_rank=(),
            hex_flags=(),
        )

    @property
    def num_hexes(self) -> int:
        """Return total number of H3 cells stored in the table."""
        return len(self.hex_h3_indices)

    @property
    def served_hexes(self) -> int:
        """Return count of H3 cells with non-zero residential crime data."""
        return sum(1 for res in self.residential_rate_x10 if res > 0)

    def to_dataframe(self) -> pl.DataFrame:
        """Convert the crime table to a Polars DataFrame."""
        if not self.hex_h3_indices:
            return pl.DataFrame(schema=CRIME_SCHEMA)
        return pl.DataFrame(
            {
                "hex_h3": pl.Series("hex_h3", self.hex_h3_indices, dtype=pl.UInt64),
                "residential_rate_x10": pl.Series(
                    "residential_rate_x10", self.residential_rate_x10, dtype=pl.UInt16
                ),
                "total_rate_x10": pl.Series(
                    "total_rate_x10", self.total_rate_x10, dtype=pl.UInt16
                ),
                "violence_rate_x10": pl.Series(
                    "violence_rate_x10", self.violence_rate_x10, dtype=pl.UInt16
                ),
                "asb_order_rate_x10": pl.Series(
                    "asb_order_rate_x10", self.asb_order_rate_x10, dtype=pl.UInt16
                ),
                "burglary_robbery_rate_x10": pl.Series(
                    "burglary_robbery_rate_x10",
                    self.burglary_robbery_rate_x10,
                    dtype=pl.UInt16,
                ),
                "vehicle_rate_x10": pl.Series(
                    "vehicle_rate_x10", self.vehicle_rate_x10, dtype=pl.UInt16
                ),
                "percentile_rank": pl.Series(
                    "percentile_rank", self.percentile_rank, dtype=pl.UInt8
                ),
                "hex_flags": pl.Series("hex_flags", self.hex_flags, dtype=pl.UInt8),
            }
        )


@dataclass(frozen=True, slots=True)
class CrimeBuildResult:
    """Summary returned after building and writing `crime.bin`."""

    table: CrimeTable
    out_path: Path
    parquet_path: Path | None
    bytes_written: int
    total_hexes: int
    served_hexes: int
    direct_hexes: int
    fallback_hexes: int
    high_footfall_hexes: int
    months_covered: int
    latest_year_month: int
    matched_lsoas: int


@dataclass(frozen=True, slots=True)
class _ZipCentralDirEntry:
    """Parsed Central Directory entry from a ZIP or ZIP64 archive."""

    filename: str
    compress_type: int
    crc32: int
    comp_size: int
    uncomp_size: int
    local_header_offset: int
    name_len: int


@dataclass(frozen=True, slots=True)
class _RemoteValidators:
    """HTTP validators captured from a probed HEAD response."""

    etag: str | None = None
    last_modified: str | None = None

    @property
    def has_validator(self) -> bool:
        """Return True when ETag or Last-Modified is present."""
        return bool(self.etag or self.last_modified)

    @property
    def if_match_header(self) -> str | None:
        """Return a strong ETag suitable for HTTP If-Match, else None."""
        if self.etag and not self.etag.startswith(("W/", "w/")):
            return self.etag
        return None

    def to_cache_meta(self, *, content_length: int | None) -> str | None:
        """Format cache identity token when a validator is available."""
        if not self.has_validator:
            return None
        length_str = str(content_length) if content_length is not None else ""
        return f"etag={self.etag or ''}|lm={self.last_modified or ''}|len={length_str}"


def encode_year_month(year: int, month: int) -> int:
    """Encode `(year, month)` as `uint16` `year * 12 + (month - 1)`.

    Args:
        year: Calendar year in 2000..=2999.
        month: Calendar month in 1..=12.

    Returns:
        Encoded u16 year-month integer (e.g. 2026-10 -> 24321).

    Raises:
        ValueError: If year or month is out of the supported LCMC range.
    """
    if isinstance(year, bool) or not isinstance(year, int):
        raise ValueError(f"Invalid year for LCMC year-month: {year!r}")
    if isinstance(month, bool) or not isinstance(month, int) or not (1 <= month <= 12):
        raise ValueError(f"Invalid month for LCMC year-month: {month!r}")
    code = year * 12 + (month - 1)
    if not (LCMC_MIN_YEAR_MONTH <= code <= LCMC_MAX_YEAR_MONTH):
        raise ValueError(
            f"Year-month {year:04d}-{month:02d} out of supported LCMC range "
            "2000-01..=2999-12"
        )
    return code


def decode_year_month(code: int) -> tuple[int, int]:
    """Decode a non-zero LCMC `latest_year_month` code into `(year, month)`.

    Args:
        code: Encoded `uint16` year-month integer in
            `LCMC_MIN_YEAR_MONTH..=LCMC_MAX_YEAR_MONTH`.

    Returns:
        Tuple of `(year, month)` with `month` in 1..=12.

    Raises:
        ValueError: If code is outside valid non-zero year-month bounds.
    """
    if (
        isinstance(code, bool)
        or not isinstance(code, int)
        or not (LCMC_MIN_YEAR_MONTH <= code <= LCMC_MAX_YEAR_MONTH)
    ):
        raise ValueError(
            "Invalid LCMC latest_year_month code: "
            f"expected {LCMC_MIN_YEAR_MONTH}..={LCMC_MAX_YEAR_MONTH}, got {code!r}"
        )
    return code // 12, (code % 12) + 1


def format_year_month(code: int) -> str:
    """Format a non-zero LCMC `latest_year_month` code as `YYYY-MM`."""
    year, month = decode_year_month(code)
    return f"{year:04d}-{month:02d}"


def _validate_crime_table(table: CrimeTable) -> None:
    """Validate all LCMC v1 structural invariants on an in-memory CrimeTable."""
    num_hexes = len(table.hex_h3_indices)
    if num_hexes > MAX_HEXES:
        raise ValueError(f"LCMC num_hexes exceeds maximum {MAX_HEXES}: got {num_hexes}")

    columns: tuple[tuple[str, Sequence[int]], ...] = (
        ("residential_rate_x10", table.residential_rate_x10),
        ("total_rate_x10", table.total_rate_x10),
        ("violence_rate_x10", table.violence_rate_x10),
        ("asb_order_rate_x10", table.asb_order_rate_x10),
        ("burglary_robbery_rate_x10", table.burglary_robbery_rate_x10),
        ("vehicle_rate_x10", table.vehicle_rate_x10),
        ("percentile_rank", table.percentile_rank),
        ("hex_flags", table.hex_flags),
    )
    for col_name, values in columns:
        if len(values) != num_hexes:
            raise ValueError(
                f"LCMC column {col_name!r} length ({len(values)}) does not "
                f"match num_hexes ({num_hexes})"
            )

    if (
        isinstance(table.months_covered, bool)
        or not isinstance(table.months_covered, int)
        or not (0 <= table.months_covered <= U16_MAX)
    ):
        raise ValueError(f"Invalid LCMC months_covered: {table.months_covered!r}")
    if (
        isinstance(table.latest_year_month, bool)
        or not isinstance(table.latest_year_month, int)
        or not (0 <= table.latest_year_month <= U16_MAX)
    ):
        raise ValueError(f"Invalid LCMC latest_year_month: {table.latest_year_month!r}")

    if num_hexes > 0:
        if table.months_covered < 1:
            raise ValueError("LCMC months_covered must be >= 1 when num_hexes > 0")
        if not (LCMC_MIN_YEAR_MONTH <= table.latest_year_month <= LCMC_MAX_YEAR_MONTH):
            raise ValueError(
                f"Invalid LCMC latest_year_month ({table.latest_year_month}): "
                f"expected {LCMC_MIN_YEAR_MONTH}..={LCMC_MAX_YEAR_MONTH} "
                "when num_hexes > 0"
            )
    elif table.latest_year_month != 0 and not (
        LCMC_MIN_YEAR_MONTH <= table.latest_year_month <= LCMC_MAX_YEAR_MONTH
    ):
        raise ValueError(
            f"Invalid LCMC latest_year_month ({table.latest_year_month}): "
            f"expected 0 or {LCMC_MIN_YEAR_MONTH}..={LCMC_MAX_YEAR_MONTH}"
        )

    prev_hex: int | None = None
    for idx, cell in enumerate(table.hex_h3_indices):
        if isinstance(cell, bool) or not isinstance(cell, int):
            raise ValueError(f"Invalid H3 cell type at index {idx}: {cell!r}")
        if not _is_valid_h3_int(cell):
            raise ValueError(f"Invalid H3 Res-9 cell in LCMC at index {idx}: {cell}")
        if prev_hex is not None and cell <= prev_hex:
            raise ValueError(
                f"Non-ascending hex_h3 in LCMC at index {idx}: {cell} <= {prev_hex}"
            )
        prev_hex = cell

    for col_name, values in columns[:6]:
        for idx, value in enumerate(values):
            if (
                isinstance(value, bool)
                or not isinstance(value, int)
                or not (0 <= value <= U16_MAX)
            ):
                raise ValueError(f"LCMC {col_name}[{idx}]={value!r} out of u16 range")

    for idx, rank in enumerate(table.percentile_rank):
        if (
            isinstance(rank, bool)
            or not isinstance(rank, int)
            or not (0 <= rank <= 100)
        ):
            raise ValueError(
                f"LCMC percentile_rank[{idx}]={rank!r} out of range 0..=100"
            )

    for idx, flag in enumerate(table.hex_flags):
        if (
            isinstance(flag, bool)
            or not isinstance(flag, int)
            or flag < 0
            or flag > 255
            or (flag & ~CRIME_VALID_FLAGS_MASK) != 0
        ):
            raise ValueError(
                f"LCMC hex_flags[{idx}]={flag!r} has unknown flag bits "
                f"(valid mask: 0x{CRIME_VALID_FLAGS_MASK:02x})"
            )


def serialize_crime_binary(table: CrimeTable) -> bytes:
    """Serialise and validate a CrimeTable into deterministic LCMC v1 bytes.

    Args:
        table: In-memory CrimeTable to serialise.

    Returns:
        Exact little-endian LCMC v1 binary payload.

    Raises:
        ValueError: If any header field or columnar array fails validation.
    """
    _validate_crime_table(table)
    num_hexes = len(table.hex_h3_indices)
    header = CRIME_BIN_HEADER_STRUCT.pack(
        CRIME_BIN_MAGIC,
        CRIME_BIN_VERSION,
        CRIME_BIN_FLAGS,
        num_hexes,
        table.months_covered,
        table.latest_year_month,
    )
    payload = bytearray(header)
    payload.extend(struct.pack(f"<{num_hexes}Q", *table.hex_h3_indices))
    payload.extend(struct.pack(f"<{num_hexes}H", *table.residential_rate_x10))
    payload.extend(struct.pack(f"<{num_hexes}H", *table.total_rate_x10))
    payload.extend(struct.pack(f"<{num_hexes}H", *table.violence_rate_x10))
    payload.extend(struct.pack(f"<{num_hexes}H", *table.asb_order_rate_x10))
    payload.extend(struct.pack(f"<{num_hexes}H", *table.burglary_robbery_rate_x10))
    payload.extend(struct.pack(f"<{num_hexes}H", *table.vehicle_rate_x10))
    payload.extend(bytes(table.percentile_rank))
    payload.extend(bytes(table.hex_flags))
    return bytes(payload)


def parse_crime_binary(data: bytes) -> CrimeTable:
    """Parse and strictly validate an LCMC v1 `crime.bin` binary payload.

    Args:
        data: Raw bytes of `crime.bin`.

    Returns:
        Validated CrimeTable dataclass.

    Raises:
        ValueError: If header fields, byte length, H3 cells, ordering,
            percentiles, or flag bits are invalid.
    """
    if len(data) < CRIME_BIN_HEADER_SIZE:
        raise ValueError(
            f"Truncated LCMC header: expected at least {CRIME_BIN_HEADER_SIZE} "
            f"bytes, got {len(data)}"
        )

    (
        magic,
        version,
        flags,
        num_hexes,
        months_covered,
        latest_year_month,
    ) = CRIME_BIN_HEADER_STRUCT.unpack_from(data, 0)

    if magic != CRIME_BIN_MAGIC:
        raise ValueError(
            f"Invalid LCMC magic: expected {CRIME_BIN_MAGIC!r}, got {magic!r}"
        )
    if version != CRIME_BIN_VERSION:
        raise ValueError(
            f"Unsupported LCMC version: expected {CRIME_BIN_VERSION}, got {version}"
        )
    if flags != CRIME_BIN_FLAGS:
        raise ValueError(
            f"Unsupported LCMC flags: expected {CRIME_BIN_FLAGS}, got {flags}"
        )
    if num_hexes > MAX_HEXES:
        raise ValueError(f"LCMC num_hexes exceeds maximum {MAX_HEXES}: got {num_hexes}")

    expected_bytes = CRIME_BIN_HEADER_SIZE + num_hexes * CRIME_BYTES_PER_HEX
    if len(data) != expected_bytes:
        raise ValueError(
            f"Invalid LCMC length for {num_hexes} hexes: "
            f"expected {expected_bytes} bytes, got {len(data)}"
        )

    pos = CRIME_BIN_HEADER_SIZE
    hex_h3_indices = struct.unpack_from(f"<{num_hexes}Q", data, pos)
    pos += num_hexes * 8
    residential_rate_x10 = struct.unpack_from(f"<{num_hexes}H", data, pos)
    pos += num_hexes * 2
    total_rate_x10 = struct.unpack_from(f"<{num_hexes}H", data, pos)
    pos += num_hexes * 2
    violence_rate_x10 = struct.unpack_from(f"<{num_hexes}H", data, pos)
    pos += num_hexes * 2
    asb_order_rate_x10 = struct.unpack_from(f"<{num_hexes}H", data, pos)
    pos += num_hexes * 2
    burglary_robbery_rate_x10 = struct.unpack_from(f"<{num_hexes}H", data, pos)
    pos += num_hexes * 2
    vehicle_rate_x10 = struct.unpack_from(f"<{num_hexes}H", data, pos)
    pos += num_hexes * 2
    percentile_rank = struct.unpack_from(f"<{num_hexes}B", data, pos)
    pos += num_hexes
    hex_flags = struct.unpack_from(f"<{num_hexes}B", data, pos)

    table = CrimeTable(
        months_covered=months_covered,
        latest_year_month=latest_year_month,
        hex_h3_indices=hex_h3_indices,
        residential_rate_x10=residential_rate_x10,
        total_rate_x10=total_rate_x10,
        violence_rate_x10=violence_rate_x10,
        asb_order_rate_x10=asb_order_rate_x10,
        burglary_robbery_rate_x10=burglary_robbery_rate_x10,
        vehicle_rate_x10=vehicle_rate_x10,
        percentile_rank=percentile_rank,
        hex_flags=hex_flags,
    )
    _validate_crime_table(table)
    return table


def read_crime_bin(path: Path) -> CrimeTable:
    """Read and validate an LCMC v1 `crime.bin` file from disk."""
    return parse_crime_binary(path.read_bytes())


def _is_http_url(spec: str | Path) -> bool:
    """Return True when spec is an HTTP or HTTPS URL string."""
    if not isinstance(spec, str):
        return False
    return urllib.parse.urlparse(spec.strip()).scheme.lower() in {"http", "https"}


def _select_london_police_names(
    names: Sequence[str],
    *,
    months: int,
) -> list[str]:
    """Select the latest `months` consecutive calendar months of London CSVs.

    Matches national-format `YYYY-MM-<force>-street.csv` entries. Rejects
    national archives containing other forces with zero Metropolitan or City
    of London files, duplicate force-month entries, and any calendar month in
    the trailing consecutive window missing either Metropolitan Police or City
    of London coverage. Returns `[]` only when no national-format
    `*-street.csv` files exist so callers can keep generic custom CSV support.
    """
    by_month_force: dict[tuple[int, int], dict[str, list[str]]] = defaultdict(
        lambda: defaultdict(list)
    )
    other_national_forces: set[str] = set()
    all_national_months: set[tuple[int, int]] = set()
    for name in names:
        match = _NATIONAL_POLICE_CSV_RE.search(name)
        if match is None:
            continue
        year = int(match.group(1))
        month = int(match.group(2))
        force = match.group(3).lower()
        if not (1 <= month <= 12):
            continue
        all_national_months.add((year, month))
        if force in _EXPECTED_LONDON_FORCES:
            by_month_force[(year, month)][force].append(name)
        else:
            other_national_forces.add(force)

    if not by_month_force:
        if other_national_forces:
            raise ValueError(
                "Police archive contains national *-street.csv files for "
                "non-London forces "
                f"({', '.join(sorted(other_national_forces))}) and no "
                "Metropolitan or City of London street CSVs"
            )
        return []

    earliest_year, earliest_month = min(all_national_months)
    latest_year, latest_month = max(all_national_months)
    earliest_ym_idx = earliest_year * 12 + (earliest_month - 1)
    latest_ym_idx = latest_year * 12 + (latest_month - 1)
    available_span = (latest_ym_idx - earliest_ym_idx) + 1
    target_count = min(months, available_span)
    window_start_idx = latest_ym_idx - target_count + 1
    expected_months = [
        (ym_idx // 12, (ym_idx % 12) + 1)
        for ym_idx in range(window_start_idx, latest_ym_idx + 1)
    ]

    selected: list[str] = []
    for year, month in expected_months:
        force_map = by_month_force.get((year, month), {})
        for force, matched_names in sorted(force_map.items()):
            if len(matched_names) > 1:
                raise ValueError(
                    f"Duplicate London police CSVs for {year:04d}-{month:02d} "
                    f"({force}): {', '.join(sorted(matched_names))}"
                )
        missing_forces = sorted(_EXPECTED_LONDON_FORCES - set(force_map))
        if missing_forces:
            raise ValueError(
                f"Incomplete London police force coverage for "
                f"{year:04d}-{month:02d}: missing {', '.join(missing_forces)}"
            )
        month_names = [matched_names[0] for matched_names in force_map.values()]
        selected.extend(sorted(month_names))
    return selected


def _select_nearby_police_names(
    names: Sequence[str],
    *,
    first: int,
    last: int,
    forces: Collection[str] | None = None,
) -> list[str]:
    """Select files from `first` to `last` for forces outside London.

    Leave out `forces` to take only the newest few files from every force.
    """
    by_force: dict[str, dict[int, str]] = defaultdict(dict)
    for name in sorted(names):
        match = _NATIONAL_POLICE_CSV_RE.search(name)
        if match is None or not 1 <= int(match.group(2)) <= 12:
            continue
        month = int(match.group(1)) * 12 + int(match.group(2)) - 1
        force = match.group(3).lower()
        if force in _EXPECTED_LONDON_FORCES or not first <= month <= last:
            continue
        if month in by_force[force]:
            raise ValueError(f"Duplicate police CSVs: {by_force[force][month]}, {name}")
        by_force[force][month] = name
    if forces is None:
        return [
            files[month]
            for _, files in sorted(by_force.items())
            for month in sorted(files)[-NEWEST_FILES_PER_FORCE:]
        ]
    return [
        name
        for force in sorted(forces)
        for _, name in sorted(by_force.get(force, {}).items())
    ]


def _parse_eocd_and_locator(
    tail: bytes,
) -> tuple[int, int, int, int | None]:
    """Parse ZIP EOCD from an archive tail buffer.

    Returns:
        Tuple of `(cd_offset, cd_size, eocd_pos_in_tail, zip64_eocd_offset)`
        where `zip64_eocd_offset` is non-None when ZIP64 headers are present.

    Raises:
        zipfile.BadZipFile: If no valid EOCD record exists in `tail`.
    """
    search_end = len(tail)
    while True:
        pos = tail.rfind(_ZIP_EOCD_SIG, 0, search_end)
        if pos < 0:
            raise zipfile.BadZipFile("Could not find ZIP End of Central Directory")
        if pos + _ZIP_EOCD_STRUCT.size <= len(tail):
            (
                _sig,
                _disk_num,
                _cd_disk,
                disk_entries,
                total_entries,
                cd_size,
                cd_offset,
                comment_len,
            ) = _ZIP_EOCD_STRUCT.unpack_from(tail, pos)
            if pos + _ZIP_EOCD_STRUCT.size + comment_len == len(tail):
                needs_zip64 = (
                    cd_size == 0xFFFFFFFF
                    or cd_offset == 0xFFFFFFFF
                    or total_entries == 0xFFFF
                    or disk_entries == 0xFFFF
                )
                zip64_eocd_offset: int | None = None
                if needs_zip64:
                    loc_pos = pos - _ZIP64_LOCATOR_STRUCT.size
                    if loc_pos < 0:
                        raise zipfile.BadZipFile(
                            "Truncated ZIP64 End of Central Directory Locator"
                        )
                    (
                        loc_sig,
                        _loc_disk,
                        zip64_eocd_offset,
                        _total_disks,
                    ) = _ZIP64_LOCATOR_STRUCT.unpack_from(tail, loc_pos)
                    if loc_sig != _ZIP64_LOCATOR_SIG:
                        raise zipfile.BadZipFile(
                            "Missing ZIP64 End of Central Directory Locator"
                        )
                return cd_offset, cd_size, pos, zip64_eocd_offset
        search_end = pos


def _parse_zip64_eocd(data: bytes) -> tuple[int, int]:
    """Parse `(cd_offset, cd_size)` from a ZIP64 EOCD record."""
    if len(data) < _ZIP64_EOCD_STRUCT.size:
        raise zipfile.BadZipFile("Truncated ZIP64 End of Central Directory record")
    (
        sig,
        _record_size,
        _ver_made,
        _ver_needed,
        _disk_num,
        _cd_disk,
        _disk_entries,
        _total_entries,
        cd_size,
        cd_offset,
    ) = _ZIP64_EOCD_STRUCT.unpack_from(data, 0)
    if sig != _ZIP64_EOCD_SIG:
        raise zipfile.BadZipFile("Invalid ZIP64 End of Central Directory signature")
    return cd_offset, cd_size


def _parse_zip64_extra(
    extra: bytes,
    *,
    uncomp_size: int,
    comp_size: int,
    local_header_offset: int,
) -> tuple[int, int, int]:
    """Resolve ZIP64 extended information extra-field u64 overrides."""
    pos = 0
    while pos + 4 <= len(extra):
        header_id, data_size = struct.unpack_from("<HH", extra, pos)
        pos += 4
        end = pos + data_size
        if end > len(extra):
            break
        if header_id == 0x0001:
            cursor = pos
            if uncomp_size == 0xFFFFFFFF and cursor + 8 <= end:
                (uncomp_size,) = struct.unpack_from("<Q", extra, cursor)
                cursor += 8
            if comp_size == 0xFFFFFFFF and cursor + 8 <= end:
                (comp_size,) = struct.unpack_from("<Q", extra, cursor)
                cursor += 8
            if local_header_offset == 0xFFFFFFFF and cursor + 8 <= end:
                (local_header_offset,) = struct.unpack_from("<Q", extra, cursor)
            break
        pos = end
    return uncomp_size, comp_size, local_header_offset


def _parse_central_directory(cd_bytes: bytes) -> list[_ZipCentralDirEntry]:
    """Parse all Central Directory file headers from raw CD bytes."""
    entries: list[_ZipCentralDirEntry] = []
    pos = 0
    total = len(cd_bytes)
    while pos < total:
        if pos + _ZIP_CD_STRUCT.size > total:
            raise zipfile.BadZipFile("Truncated ZIP Central Directory entry")
        (
            sig,
            _ver_made,
            _ver_needed,
            flags,
            compress_type,
            _mod_time,
            _mod_date,
            crc32,
            comp_size,
            uncomp_size,
            name_len,
            extra_len,
            comment_len,
            _disk_start,
            _int_attr,
            _ext_attr,
            local_header_offset,
        ) = _ZIP_CD_STRUCT.unpack_from(cd_bytes, pos)
        if sig != _ZIP_CD_SIG:
            raise zipfile.BadZipFile(
                f"Invalid ZIP Central Directory signature at offset {pos}"
            )
        pos += _ZIP_CD_STRUCT.size
        meta_end = pos + name_len + extra_len + comment_len
        if meta_end > total:
            raise zipfile.BadZipFile("Truncated ZIP Central Directory metadata")
        name_bytes = cd_bytes[pos : pos + name_len]
        pos += name_len
        extra_bytes = cd_bytes[pos : pos + extra_len]
        pos += extra_len + comment_len

        encoding = "utf-8" if (flags & 0x800) else "cp437"
        filename = name_bytes.decode(encoding)

        if (
            uncomp_size == 0xFFFFFFFF
            or comp_size == 0xFFFFFFFF
            or local_header_offset == 0xFFFFFFFF
        ):
            uncomp_size, comp_size, local_header_offset = _parse_zip64_extra(
                extra_bytes,
                uncomp_size=uncomp_size,
                comp_size=comp_size,
                local_header_offset=local_header_offset,
            )

        entries.append(
            _ZipCentralDirEntry(
                filename=filename,
                compress_type=compress_type,
                crc32=crc32,
                comp_size=comp_size,
                uncomp_size=uncomp_size,
                local_header_offset=local_header_offset,
                name_len=name_len,
            )
        )
    return entries


def _utc_now() -> datetime:
    """Return the current UTC datetime."""
    return datetime.now(UTC)


def _extract_validators(headers: httpx.Headers) -> _RemoteValidators:
    """Extract stripped ETag and Last-Modified headers from an HTTP response."""
    etag = headers.get("ETag", "").strip() or None
    last_modified = headers.get("Last-Modified", "").strip() or None
    return _RemoteValidators(etag=etag, last_modified=last_modified)


def _build_conditional_headers(
    validators: _RemoteValidators | None,
    *,
    extra: dict[str, str] | None = None,
) -> dict[str, str]:
    """Build GET headers including If-Match when HEAD gave a strong ETag."""
    headers = dict(extra) if extra is not None else {}
    if validators is not None and validators.if_match_header is not None:
        headers["If-Match"] = validators.if_match_header
    return headers


def _verify_response_validators(
    response_headers: httpx.Headers,
    expected: _RemoteValidators | None,
    *,
    url: str,
) -> bool:
    """Verify GET response ETag/Last-Modified against probed HEAD headers.

    Returns True when caching is safe for this response: either strong
    `If-Match` protected the request, or the response echoed a matching
    validator (`ETag` when HEAD advertised one, otherwise `Last-Modified`).
    Raises `CrimeSourceError` on conflicting validators.
    """
    if expected is None or not expected.has_validator:
        return False
    resp_etag = response_headers.get("ETag", "").strip() or None
    if (
        expected.etag is not None
        and resp_etag is not None
        and resp_etag != expected.etag
    ):
        raise CrimeSourceError(
            f"Remote resource {url} changed between HEAD and GET: "
            f"ETag mismatch ({expected.etag!r} != {resp_etag!r})"
        )
    resp_lm = response_headers.get("Last-Modified", "").strip() or None
    if (
        expected.last_modified is not None
        and resp_lm is not None
        and resp_lm != expected.last_modified
    ):
        raise CrimeSourceError(
            f"Remote resource {url} changed between HEAD and GET: "
            f"Last-Modified mismatch ({expected.last_modified!r} != {resp_lm!r})"
        )
    if expected.if_match_header is not None:
        return True
    if expected.etag is not None:
        return resp_etag == expected.etag
    return expected.last_modified is not None and resp_lm == expected.last_modified


def _stream_range_or_spool(
    client: httpx.Client,
    url: str,
    range_header: str,
    *,
    validators: _RemoteValidators | None,
    stack: contextlib.ExitStack,
    max_retries: int = 3,
    base_backoff_s: float = 0.5,
    max_backoff_s: float = 30.0,
) -> tuple[int, str, httpx.Headers, bytes | None, Path | None, bool]:
    """Stream an HTTP Range GET, spooling ignored-Range 200 responses to disk.

    Inspects the response status code and verifies HEAD validators before
    reading the body. When the server honours Range (`206`), returns the
    bounded slice in memory; when the server ignores Range (`200`), streams
    the body straight into a temporary file registered on `stack` so large
    archives never buffer in RAM or get fetched twice. The trailing boolean
    reports whether the response was confirmed cacheable against HEAD.
    """
    req_headers = _build_conditional_headers(
        validators,
        extra={"Range": range_header},
    )
    for attempt in range(max_retries + 1):
        spooled_path: Path | None = None
        try:
            with client.stream("GET", url, headers=req_headers) as response:
                if response.status_code in RETRYABLE_STATUS_CODES:
                    if attempt == max_retries:
                        response.raise_for_status()
                    retry_after_s = _parse_retry_after(
                        response.headers.get("Retry-After"),
                        _utc_now,
                    )
                    delay = _compute_delay(
                        attempt,
                        base_backoff_s,
                        max_backoff_s,
                        retry_after_s,
                        _default_jitter,
                    )
                    time.sleep(delay)
                    continue
                if response.status_code == 412:
                    raise CrimeSourceError(
                        f"Remote resource {response.url} changed between HEAD "
                        "and GET (HTTP 412 Precondition Failed)"
                    )
                response.raise_for_status()
                cacheable = _verify_response_validators(
                    response.headers,
                    validators,
                    url=str(response.url),
                )
                if response.status_code == 206:
                    return (
                        206,
                        str(response.url),
                        response.headers,
                        response.read(),
                        None,
                        cacheable,
                    )
                if response.status_code == 200:
                    with tempfile.NamedTemporaryFile(
                        prefix="crime-zip-",
                        suffix=".zip",
                        delete=False,
                    ) as tmp_file:
                        spooled_path = Path(tmp_file.name)
                        for chunk in response.iter_bytes(
                            chunk_size=DEFAULT_DOWNLOAD_CHUNK_BYTES
                        ):
                            if chunk:
                                tmp_file.write(chunk)
                    stack.callback(spooled_path.unlink, missing_ok=True)
                    return (
                        200,
                        str(response.url),
                        response.headers,
                        None,
                        spooled_path,
                        cacheable,
                    )
                raise RuntimeError(
                    f"Unexpected HTTP status {response.status_code} for "
                    f"Range request on {response.url}"
                )
        except httpx.TransportError:
            if spooled_path is not None:
                spooled_path.unlink(missing_ok=True)
            if attempt == max_retries:
                raise
            delay = _compute_delay(
                attempt,
                base_backoff_s,
                max_backoff_s,
                None,
                _default_jitter,
            )
            time.sleep(delay)
        except BaseException:
            if spooled_path is not None:
                spooled_path.unlink(missing_ok=True)
            raise
    raise RuntimeError(f"Exhausted HTTP retries fetching {url}")


def _download_verified_to_file(
    client: httpx.Client,
    url: str,
    dest: Path,
    *,
    validators: _RemoteValidators | None = None,
    max_retries: int = 3,
    base_backoff_s: float = 0.5,
    max_backoff_s: float = 30.0,
) -> bool:
    """Stream an HTTP(S) resource to `dest` atomically, verifying validators.

    Returns True when the response is confirmed safe to publish to cache
    (strong `If-Match` or matching validator echoed on GET).
    """
    req_headers = _build_conditional_headers(
        validators,
        extra={"User-Agent": DEFAULT_USER_AGENT},
    )
    for attempt in range(max_retries + 1):
        try:
            with client.stream("GET", url, headers=req_headers) as response:
                if response.status_code in RETRYABLE_STATUS_CODES:
                    if attempt == max_retries:
                        response.raise_for_status()
                    retry_after_s = _parse_retry_after(
                        response.headers.get("Retry-After"),
                        _utc_now,
                    )
                    delay = _compute_delay(
                        attempt,
                        base_backoff_s,
                        max_backoff_s,
                        retry_after_s,
                        _default_jitter,
                    )
                    time.sleep(delay)
                    continue
                if response.status_code == 412:
                    raise CrimeSourceError(
                        f"Remote resource {response.url} changed between HEAD "
                        "and GET (HTTP 412 Precondition Failed)"
                    )
                response.raise_for_status()
                cacheable = _verify_response_validators(
                    response.headers,
                    validators,
                    url=str(response.url),
                )
                with (
                    _staged_output(dest) as staged_path,
                    staged_path.open("wb") as out_file,
                ):
                    for chunk in response.iter_bytes(
                        chunk_size=DEFAULT_DOWNLOAD_CHUNK_BYTES
                    ):
                        if chunk:
                            out_file.write(chunk)
                return cacheable
        except httpx.TransportError:
            if attempt == max_retries:
                raise
            delay = _compute_delay(
                attempt,
                base_backoff_s,
                max_backoff_s,
                None,
                _default_jitter,
            )
            time.sleep(delay)
    raise RuntimeError(f"Exhausted HTTP retries fetching {url}")


def _extract_entry_from_remote_zip(
    client: httpx.Client,
    url: str,
    total_size: int,
    entry: _ZipCentralDirEntry,
    *,
    validators: _RemoteValidators | None,
    stack: contextlib.ExitStack,
) -> tuple[bytes | None, Path | None, bool]:
    """Fetch and decompress one ZIP member via HTTP Range requests.

    Returns `(member_bytes, None, cacheable)` on a normal `206` Range read, or
    `(None, spooled_zip_path, cacheable)` if the server ignored Range and
    returned a full `200 OK` archive spooled to disk.
    """
    if entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
        raise zipfile.BadZipFile(
            f"Unsupported ZIP compression method {entry.compress_type} "
            f"for {entry.filename}"
        )

    fetch_start = entry.local_header_offset
    estimated_end = min(
        total_size - 1,
        fetch_start
        + _ZIP_LFH_STRUCT.size
        + entry.name_len
        + _ZIP_LFH_EXTRA_SLACK_BYTES
        + entry.comp_size
        - 1,
    )
    status, _url, _hdrs, chunk, spooled_path, cacheable = _stream_range_or_spool(
        client,
        url,
        f"bytes={fetch_start}-{estimated_end}",
        validators=validators,
        stack=stack,
    )
    if status == 200 and spooled_path is not None:
        return None, spooled_path, cacheable
    assert chunk is not None

    if len(chunk) < _ZIP_LFH_STRUCT.size:
        raise zipfile.BadZipFile(f"Truncated local file header for {entry.filename}")
    lfh = _ZIP_LFH_STRUCT.unpack_from(chunk, 0)
    if lfh[0] != _ZIP_LFH_SIG:
        raise zipfile.BadZipFile(
            f"Invalid local file header signature for {entry.filename}"
        )
    lfh_name_len = lfh[9]
    lfh_extra_len = lfh[10]
    data_offset = _ZIP_LFH_STRUCT.size + lfh_name_len + lfh_extra_len
    data_end = data_offset + entry.comp_size

    if data_end > len(chunk):
        missing_start = fetch_start + len(chunk)
        missing_end = fetch_start + data_end - 1
        (
            extra_status,
            _eurl,
            _ehdrs,
            extra_chunk,
            extra_spooled,
            extra_cacheable,
        ) = _stream_range_or_spool(
            client,
            url,
            f"bytes={missing_start}-{missing_end}",
            validators=validators,
            stack=stack,
        )
        cacheable = cacheable and extra_cacheable
        if extra_status == 200 and extra_spooled is not None:
            return None, extra_spooled, cacheable
        assert extra_chunk is not None
        chunk = chunk + extra_chunk

    compressed = chunk[data_offset:data_end]
    if len(compressed) != entry.comp_size:
        raise zipfile.BadZipFile(
            f"Truncated compressed payload for {entry.filename}: "
            f"expected {entry.comp_size} bytes, got {len(compressed)}"
        )

    if entry.compress_type == zipfile.ZIP_STORED:
        raw = compressed
    else:
        try:
            raw = zlib.decompress(compressed, -15)
        except zlib.error as exc:
            raise zipfile.BadZipFile(
                f"Corrupt deflate stream in {entry.filename}: {exc}"
            ) from exc

    if len(raw) != entry.uncomp_size:
        raise zipfile.BadZipFile(
            f"Uncompressed size mismatch for {entry.filename}: "
            f"expected {entry.uncomp_size}, got {len(raw)}"
        )
    actual_crc = zlib.crc32(raw) & 0xFFFFFFFF
    if actual_crc != entry.crc32:
        raise zipfile.BadZipFile(
            f"CRC-32 mismatch for {entry.filename}: "
            f"expected 0x{entry.crc32:08x}, got 0x{actual_crc:08x}"
        )
    return raw, None, cacheable


def _read_local_zip_police_csvs(
    zip_path: Path,
    *,
    months: int,
    require_london_names: bool = False,
    select: PoliceFileSelector | None = None,
) -> list[tuple[str, bytes]]:
    """Read selected London (or generic CSV) entries from a local ZIP file.

    Pass `select` to choose other files by name, which may match nothing.
    """
    try:
        with zipfile.ZipFile(zip_path) as zf:
            all_names = [
                info.filename
                for info in zf.infolist()
                if not info.is_dir() and info.filename.lower().endswith(".csv")
            ]
            if select is not None:
                return [(name, zf.read(name)) for name in select(all_names)]
            selected = _select_london_police_names(all_names, months=months)
            if not selected:
                if require_london_names:
                    raise ValueError(
                        "Remote police ZIP archive contains no recognised "
                        "London YYYY-MM-<force>-street.csv entries"
                    )
                selected = sorted(all_names)
            if not selected:
                raise ValueError(f"No CSV files found in ZIP archive: {zip_path}")
            return [(name, zf.read(name)) for name in selected]
    except zlib.error as exc:
        raise zipfile.BadZipFile(
            f"Corrupt deflate stream in ZIP archive {zip_path}: {exc}"
        ) from exc


def _write_trimmed_police_cache(
    payloads: Sequence[tuple[str, bytes]],
    cache_path: Path,
) -> None:
    """Persist selected London street CSVs into an atomic trimmed local ZIP."""
    with (
        _staged_output(cache_path) as tmp_path,
        zipfile.ZipFile(
            tmp_path,
            mode="w",
            compression=zipfile.ZIP_DEFLATED,
            compresslevel=6,
        ) as zf,
    ):
        for name, content in payloads:
            zf.writestr(name, content)


def _cache_identity_hash(url: str, metadata: str) -> str:
    """Return a short SHA-256 hex digest for a remote source version."""
    raw = f"{url}\n{metadata}".encode()
    return hashlib.sha256(raw).hexdigest()[:16]


def _resolve_remote_zip_metadata(
    client: httpx.Client,
    url: str,
    *,
    stack: contextlib.ExitStack,
) -> tuple[str, int, _RemoteValidators, Path | None, bool]:
    """Resolve redirected URL, archive byte length, and HEAD validators.

    When HEAD omits Content-Length or returns 405/501, probes `bytes=0-0` via
    streaming GET. If the server ignores Range and returns `200 OK`, spools
    that single response to disk and returns its path so the archive is never
    buffered in RAM or downloaded twice. The trailing boolean reports whether
    probing so far remains safe to publish to cache.
    """
    head_validators = _RemoteValidators()
    final_url = url
    try:
        head = request_with_retry(client, "HEAD", url)
        head_validators = _extract_validators(head.headers)
        final_url = str(head.url)
        content_length = head.headers.get("Content-Length")
        if content_length is not None and content_length.strip().isdigit():
            size = int(content_length.strip())
            if size > 0:
                return (
                    final_url,
                    size,
                    head_validators,
                    None,
                    head_validators.has_validator,
                )
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code not in {405, 501}:
            raise

    # Fallback when HEAD omits Content-Length or returns 405/501: stream-probe
    # 1 byte to read Content-Range, or spool a 200 OK body once to disk.
    status, final_url, probe_headers, _body, spooled_path, cacheable = (
        _stream_range_or_spool(
            client,
            final_url,
            "bytes=0-0",
            validators=head_validators if head_validators.has_validator else None,
            stack=stack,
        )
    )
    if status == 206:
        content_range = probe_headers.get("Content-Range", "")
        match = _CONTENT_RANGE_RE.fullmatch(content_range.strip())
        if match is not None:
            size = int(match.group(1))
            if size > 0:
                return final_url, size, head_validators, None, cacheable
    if status == 200 and spooled_path is not None:
        size = spooled_path.stat().st_size
        if size > 0:
            return final_url, size, head_validators, spooled_path, cacheable
    raise RuntimeError(f"Could not determine byte length of remote ZIP {url}")


def _safe_cache_stem(url: str) -> str:
    """Derive a filesystem-safe stem from a resolved archive URL."""
    name = Path(urllib.parse.urlparse(url).path).name or "archive.zip"
    stem = Path(name).stem or "archive"
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", stem).strip("._")
    return cleaned or "archive"


def _fetch_remote_police_csvs(
    url: str,
    *,
    months: int,
    cache_dir: Path | None,
    client: httpx.Client | None,
    timeout_s: float = DEFAULT_DOWNLOAD_TIMEOUT_S,
    select: PoliceFileSelector | None = None,
    cache_label: str = "london",
) -> list[tuple[str, bytes]]:
    """Fetch only the latest London street CSVs from a remote Police UK ZIP.

    Pass `select` to choose other files by name, with a `cache_label` that
    keeps their cached copy apart.

    Uses HTTP Range requests to read the ZIP Central Directory and download
    only the selected Metropolitan Police and City of London street CSV
    entries (~48 MB) instead of the full multi-gigabyte archive. Falls back
    cleanly to a single disk-spooled stream if the remote server ignores Range
    headers.
    """
    owns_client = client is None
    active_client = (
        client
        if client is not None
        else httpx.Client(
            follow_redirects=True,
            timeout=timeout_s,
            headers={"User-Agent": DEFAULT_USER_AGENT},
        )
    )
    try:
        try:
            with contextlib.ExitStack() as stack:
                final_url, total_size, head_validators, spooled_zip, can_cache = (
                    _resolve_remote_zip_metadata(active_client, url, stack=stack)
                )
                validators = head_validators if head_validators.has_validator else None
                remote_meta = head_validators.to_cache_meta(content_length=total_size)
                cache_zip: Path | None = None
                if cache_dir is not None and remote_meta is not None:
                    stem = _safe_cache_stem(final_url)
                    identity = _cache_identity_hash(final_url, remote_meta)
                    cache_zip = (
                        cache_dir
                        / "police"
                        / f"{stem}-{identity}-{cache_label}-{months}m.zip"
                    )
                    if (
                        spooled_zip is None
                        and cache_zip.is_file()
                        and cache_zip.stat().st_size > 0
                    ):
                        try:
                            return _read_local_zip_police_csvs(
                                cache_zip,
                                months=months,
                                require_london_names=True,
                                select=select,
                            )
                        except zipfile.BadZipFile, zlib.error, OSError, ValueError:
                            cache_zip.unlink(missing_ok=True)

                def _finish_from_spooled(
                    path: Path, *, publish_cache: bool
                ) -> list[tuple[str, bytes]]:
                    payloads = _read_local_zip_police_csvs(
                        path,
                        months=months,
                        require_london_names=True,
                        select=select,
                    )
                    if cache_zip is not None and publish_cache:
                        _write_trimmed_police_cache(payloads, cache_zip)
                    return payloads

                if spooled_zip is not None:
                    return _finish_from_spooled(spooled_zip, publish_cache=can_cache)

                tail_len = min(total_size, _ZIP_INITIAL_TAIL_BYTES)
                tail_start = total_size - tail_len
                status, _turl, _thdrs, tail, tail_spooled, tail_cacheable = (
                    _stream_range_or_spool(
                        active_client,
                        final_url,
                        f"bytes={tail_start}-{total_size - 1}",
                        validators=validators,
                        stack=stack,
                    )
                )
                can_cache = can_cache and tail_cacheable
                if status == 200 and tail_spooled is not None:
                    return _finish_from_spooled(tail_spooled, publish_cache=can_cache)
                assert tail is not None

                cd_offset, cd_size, _eocd_pos, zip64_eocd_offset = (
                    _parse_eocd_and_locator(tail)
                )
                if zip64_eocd_offset is not None:
                    if zip64_eocd_offset >= tail_start:
                        rel = zip64_eocd_offset - tail_start
                        z64_bytes = tail[rel : rel + _ZIP64_EOCD_STRUCT.size]
                    else:
                        (
                            z64_status,
                            _zu,
                            _zh,
                            z64_bytes,
                            z64_spooled,
                            z64_cacheable,
                        ) = _stream_range_or_spool(
                            active_client,
                            final_url,
                            f"bytes={zip64_eocd_offset}-"
                            f"{zip64_eocd_offset + _ZIP64_EOCD_STRUCT.size - 1}",
                            validators=validators,
                            stack=stack,
                        )
                        can_cache = can_cache and z64_cacheable
                        if z64_status == 200 and z64_spooled is not None:
                            return _finish_from_spooled(
                                z64_spooled, publish_cache=can_cache
                            )
                        assert z64_bytes is not None
                    cd_offset, cd_size = _parse_zip64_eocd(z64_bytes)

                if cd_offset >= tail_start and cd_offset + cd_size <= total_size:
                    rel_start = cd_offset - tail_start
                    cd_bytes = tail[rel_start : rel_start + cd_size]
                else:
                    cd_status, _cu, _ch, cd_bytes, cd_spooled, cd_cacheable = (
                        _stream_range_or_spool(
                            active_client,
                            final_url,
                            f"bytes={cd_offset}-{cd_offset + cd_size - 1}",
                            validators=validators,
                            stack=stack,
                        )
                    )
                    can_cache = can_cache and cd_cacheable
                    if cd_status == 200 and cd_spooled is not None:
                        return _finish_from_spooled(cd_spooled, publish_cache=can_cache)
                    assert cd_bytes is not None

                entries = _parse_central_directory(cd_bytes)
                entry_by_name = {entry.filename: entry for entry in entries}
                csv_names = [
                    entry.filename
                    for entry in entries
                    if not entry.filename.endswith("/")
                    and entry.filename.lower().endswith(".csv")
                ]
                selected_names = (
                    select(csv_names)
                    if select is not None
                    else _select_london_police_names(csv_names, months=months)
                )
                if not selected_names and select is None:
                    raise ValueError(
                        f"Remote police ZIP archive {final_url} contains no "
                        "recognised London YYYY-MM-<force>-street.csv entries"
                    )

                payloads: list[tuple[str, bytes]] = []
                for name in selected_names:
                    member_bytes, entry_spooled, entry_cacheable = (
                        _extract_entry_from_remote_zip(
                            active_client,
                            final_url,
                            total_size,
                            entry_by_name[name],
                            validators=validators,
                            stack=stack,
                        )
                    )
                    can_cache = can_cache and entry_cacheable
                    if entry_spooled is not None:
                        return _finish_from_spooled(
                            entry_spooled, publish_cache=can_cache
                        )
                    assert member_bytes is not None
                    payloads.append((name, member_bytes))
                if cache_zip is not None and can_cache:
                    _write_trimmed_police_cache(payloads, cache_zip)
                return payloads
        except CrimeSourceError:
            raise
        except (
            httpx.HTTPError,
            httpx.InvalidURL,
            zipfile.BadZipFile,
            zlib.error,
            RuntimeError,
            ValueError,
        ) as exc:
            raise CrimeSourceError(
                f"Failed to load remote police archive {url}: {exc}"
            ) from exc
    finally:
        if owns_client:
            active_client.close()


def _load_police_csv_payloads(
    source: str | Path,
    *,
    months: int,
    cache_dir: Path | None = None,
    client: httpx.Client | None = None,
    select: PoliceFileSelector | None = None,
    cache_label: str = "london",
) -> list[tuple[str, bytes]]:
    """Load London Police UK street CSV byte payloads from URL, ZIP, dir, or CSV.

    Pass `select` to choose other files by name from an archive or directory.
    """
    if _is_http_url(source):
        assert isinstance(source, str)
        return _fetch_remote_police_csvs(
            source.strip(),
            months=months,
            cache_dir=cache_dir,
            client=client,
            select=select,
            cache_label=cache_label,
        )

    local_path = Path(source)
    if not local_path.exists():
        raise FileNotFoundError(f"Police crime source does not exist: {local_path}")
    if local_path.is_dir():
        csv_files = sorted(
            p
            for p in local_path.rglob("*")
            if p.is_file() and p.suffix.lower() == ".csv"
        )
        if not csv_files:
            raise ValueError(f"No CSV files found in directory: {local_path}")
        rel_map = {p.relative_to(local_path).as_posix(): p for p in csv_files}
        if select is not None:
            return [(key, rel_map[key].read_bytes()) for key in select(list(rel_map))]
        selected_rel = _select_london_police_names(list(rel_map.keys()), months=months)
        chosen_keys = selected_rel if selected_rel else sorted(rel_map.keys())
        return [(key, rel_map[key].read_bytes()) for key in chosen_keys]
    if local_path.suffix.lower() == ".zip":
        try:
            return _read_local_zip_police_csvs(local_path, months=months, select=select)
        except (zipfile.BadZipFile, zlib.error) as exc:
            raise ValueError(
                f"Invalid local police ZIP archive {local_path}: {exc}"
            ) from exc
    if local_path.suffix.lower() == ".csv":
        if select is not None:
            return []
        match = _NATIONAL_POLICE_CSV_RE.search(local_path.name)
        if match is not None and 1 <= int(match.group(2)) <= 12:
            force = match.group(3).lower()
            if force not in _EXPECTED_LONDON_FORCES:
                raise ValueError(
                    f"Police CSV {local_path.name!r} is for non-London force "
                    f"{force!r}; expected Metropolitan or City of London"
                )
        return [(local_path.name, local_path.read_bytes())]
    raise ValueError(
        f"Unsupported police source format {local_path}: "
        "expected HTTP(S) URL, .zip archive, .csv file, or directory of CSVs"
    )


def _read_population_dataframe(path: Path) -> pl.DataFrame:
    """Read ONS Census 2021 TS001 population table from ZIP, CSV, or Parquet."""
    if not path.exists():
        raise FileNotFoundError(f"Population source does not exist: {path}")
    if path.is_dir():
        raise ValueError(f"Population source is a directory, expected a file: {path}")

    suffix = path.suffix.lower()
    if suffix == ".zip":
        try:
            with zipfile.ZipFile(path) as zf:
                csv_names = [
                    info.filename
                    for info in zf.infolist()
                    if not info.is_dir() and info.filename.lower().endswith(".csv")
                ]
                lsoa_matches = [
                    name
                    for name in csv_names
                    if Path(name).name.lower() == "census2021-ts001-lsoa.csv"
                ]
                if not lsoa_matches:
                    lsoa_matches = [
                        name for name in csv_names if "lsoa" in Path(name).name.lower()
                    ]
                if lsoa_matches:
                    target = sorted(lsoa_matches)[0]
                elif len(csv_names) == 1:
                    target = csv_names[0]
                else:
                    raise ValueError(
                        f"Could not identify LSOA CSV inside population ZIP: {path}"
                    )
                raw = zf.read(target)
        except zlib.error as exc:
            raise zipfile.BadZipFile(
                f"Corrupt deflate stream in population ZIP {path}: {exc}"
            ) from exc
        return pl.read_csv(io.BytesIO(raw), infer_schema=False)

    if _is_parquet_path(path):
        return pl.read_parquet(path.absolute(), glob=False)
    if suffix == ".csv":
        return pl.read_csv(path.absolute(), infer_schema=False, glob=False)
    raise ValueError(
        f"Unsupported population source format {path}: expected .zip, .csv, or .parquet"
    )


def _population_url_extension(url: str) -> str:
    """Return the supported tabular/ZIP file suffix from a population URL."""
    suffix = Path(urllib.parse.urlparse(url).path).suffix.lower()
    if suffix in {".zip", ".csv", ".parquet", ".pq"}:
        return suffix
    return ".zip"


def _probe_remote_population_identity(
    client: httpx.Client,
    url: str,
) -> tuple[str, _RemoteValidators, int | None]:
    """Resolve redirected URL, HEAD validators, and length for population."""
    try:
        head = request_with_retry(client, "HEAD", url)
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code in {405, 501}:
            return url, _RemoteValidators(), None
        raise
    raw_len = head.headers.get("Content-Length", "").strip()
    content_length = int(raw_len) if raw_len.isdigit() else None
    return str(head.url), _extract_validators(head.headers), content_length


def _load_population_frame(
    source: str | Path,
    *,
    cache_dir: Path | None,
    client: httpx.Client | None,
) -> pl.DataFrame:
    """Read the raw population table from a local file or a cached download."""
    if not _is_http_url(source):
        return _read_population_dataframe(Path(source))
    url = str(source).strip()
    owns_client = client is None
    active_client = (
        client
        if client is not None
        else httpx.Client(
            follow_redirects=True,
            timeout=DEFAULT_DOWNLOAD_TIMEOUT_S,
            headers={"User-Agent": DEFAULT_USER_AGENT},
        )
    )
    try:
        final_url = url
        head_validators = _RemoteValidators()
        remote_meta: str | None = None
        if cache_dir is not None:
            final_url, head_validators, head_len = _probe_remote_population_identity(
                active_client, url
            )
            remote_meta = head_validators.to_cache_meta(content_length=head_len)
        validators = head_validators if head_validators.has_validator else None
        stem = _safe_cache_stem(final_url)
        ext = _population_url_extension(final_url)
        cache_path: Path | None = None
        df: pl.DataFrame | None = None
        if cache_dir is not None and remote_meta is not None:
            identity = _cache_identity_hash(final_url, remote_meta)
            cache_path = cache_dir / "population" / f"{stem}-{identity}{ext}"
            if cache_path.is_file() and cache_path.stat().st_size > 0:
                try:
                    df = _read_population_dataframe(cache_path)
                except (
                    zipfile.BadZipFile,
                    zlib.error,
                    OSError,
                    ValueError,
                    pl.exceptions.PolarsError,
                ):
                    cache_path.unlink(missing_ok=True)
        if df is None:
            with tempfile.TemporaryDirectory(prefix="crime-pop-") as tmp_str:
                tmp_file = Path(tmp_str) / f"{stem}{ext}"
                can_cache = _download_verified_to_file(
                    active_client,
                    final_url,
                    tmp_file,
                    validators=validators,
                )
                df = _read_population_dataframe(tmp_file)
                if cache_path is not None and can_cache:
                    with _staged_output(cache_path) as staged_path:
                        shutil.copyfile(tmp_file, staged_path)
    finally:
        if owns_client:
            active_client.close()
    return df


def _load_lsoa_population_with_meta(
    source: str | Path = DEFAULT_POPULATION_URL,
    *,
    cache_dir: Path | None = None,
    client: httpx.Client | None = None,
) -> tuple[dict[str, int], bool]:
    """Load LSOA populations and report if London name filtering applied."""
    is_remote = _is_http_url(source)
    try:
        df = _load_population_frame(source, cache_dir=cache_dir, client=client)
        code_col = _resolve_column(df.columns, _POP_CODE_CANDIDATES)
        value_col = _resolve_column(df.columns, _POP_VALUE_CANDIDATES)
        name_col = _resolve_column(df.columns, _POP_NAME_CANDIDATES)
        if code_col is None or value_col is None:
            raise ValueError(
                f"Population table must contain LSOA code and population columns "
                f"(found: {', '.join(df.columns)})"
            )

        filtered_by_london_name = False
        if name_col is not None:
            name_expr = pl.col(name_col).cast(pl.Utf8).str.strip_chars()
            has_usable_names = not df.filter(
                name_expr.is_not_null() & (name_expr.str.len_chars() > 0)
            ).is_empty()
            if has_usable_names:
                lad_expr = name_expr.str.replace(_LSOA_SUFFIX_RE, "")
                df = df.filter(lad_expr.is_in(GREATER_LONDON_LOCAL_AUTHORITIES))
                if df.is_empty():
                    raise ValueError(
                        f"No Greater London LSOA population records matched in {source}"
                    )
                filtered_by_london_name = True

        cleaned = df.select(
            pl.col(code_col)
            .cast(pl.Utf8)
            .str.strip_chars()
            .str.to_uppercase()
            .alias("lsoa"),
            pl.col(value_col)
            .cast(pl.Utf8)
            .str.strip_chars()
            .str.replace_all(",", "")
            .cast(pl.Float64, strict=False)
            .alias("pop"),
        ).filter(
            pl.col("lsoa").is_not_null()
            & (pl.col("lsoa").str.len_chars() > 0)
            & pl.col("pop").is_not_null()
            & pl.col("pop").is_finite()
            & (pl.col("pop") > 0)
        )

        population: dict[str, int] = {}
        for lsoa_code, pop_val in cleaned.iter_rows():
            pop_int = round(float(pop_val))
            if pop_int > 0:
                code_str = str(lsoa_code)
                existing = population.get(code_str)
                if existing is not None and existing != pop_int:
                    raise ValueError(
                        f"Conflicting duplicate population values for LSOA "
                        f"{code_str}: {existing} vs {pop_int}"
                    )
                population[code_str] = pop_int

        if not population:
            raise ValueError(f"No positive LSOA population records found in {source}")
        return population, filtered_by_london_name
    except CrimeSourceError:
        raise
    except (
        httpx.HTTPError,
        httpx.InvalidURL,
        zipfile.BadZipFile,
        zlib.error,
        RuntimeError,
        ValueError,
        pl.exceptions.PolarsError,
    ) as exc:
        if is_remote:
            raise CrimeSourceError(
                f"Failed to load remote population source {source}: {exc}"
            ) from exc
        if isinstance(exc, (zipfile.BadZipFile, zlib.error, pl.exceptions.PolarsError)):
            raise ValueError(
                f"Invalid local population source {source}: {exc}"
            ) from exc
        raise


def load_lsoa_population(
    source: str | Path = DEFAULT_POPULATION_URL,
    *,
    cache_dir: Path | None = None,
    client: httpx.Client | None = None,
) -> dict[str, int]:
    """Load ONS Census 2021 LSOA usual-resident population counts (> 0).

    Args:
        source: Local `.zip`/`.csv`/`.parquet` file or HTTP(S) URL.
        cache_dir: Optional directory used to cache downloaded files keyed by
            URL and remote HTTP validators (`ETag` or `Last-Modified`).
        client: Optional httpx.Client for dependency injection.

    Returns:
        Mapping of uppercase LSOA code to positive integer resident count.

    Raises:
        CrimeSourceError: If a remote HTTP population source fails or is
            invalid.
        ValueError: If local inputs are corrupt or unparseable, lack required
            columns, match zero Greater London LSOAs, or contain no valid
            positive rows.
        OSError: If a local input file cannot be read.
    """
    population, _ = _load_lsoa_population_with_meta(
        source,
        cache_dir=cache_dir,
        client=client,
    )
    return population


def _parse_police_csv_frame(name: str, payload: bytes) -> pl.DataFrame:
    """Parse one Police UK street CSV payload into normalised crime columns."""
    if not payload.strip():
        return pl.DataFrame(
            schema={
                "month": pl.Utf8(),
                "reported_by": pl.Utf8(),
                "lsoa": pl.Utf8(),
                "lsoa_name": pl.Utf8(),
                "crime_type": pl.Utf8(),
                "lat": pl.Float64(),
                "lon": pl.Float64(),
            }
        )

    df = pl.read_csv(
        io.BytesIO(payload),
        infer_schema=False,
        truncate_ragged_lines=True,
    )
    month_col = _resolve_column(df.columns, ("month",))
    reported_by_col = _resolve_column(df.columns, ("reported by", "reported_by"))
    lsoa_col = _resolve_column(df.columns, ("lsoa code", "lsoa_code", "lsoa21cd"))
    lsoa_name_col = _resolve_column(df.columns, ("lsoa name", "lsoa_name", "lsoa21nm"))
    type_col = _resolve_column(df.columns, ("crime type", "crime_type"))
    lat_col = _resolve_column(df.columns, ("latitude", "lat"))
    lon_col = _resolve_column(df.columns, ("longitude", "lon", "lng"))
    missing = [
        label
        for label, col in (
            ("Month", month_col),
            ("LSOA code", lsoa_col),
            ("Crime type", type_col),
            ("Latitude", lat_col),
            ("Longitude", lon_col),
        )
        if col is None
    ]
    if missing:
        raise ValueError(
            f"Police CSV {name!r} missing required columns: {', '.join(missing)}"
        )

    assert month_col is not None
    assert lsoa_col is not None
    assert type_col is not None
    assert lat_col is not None
    assert lon_col is not None

    return df.select(
        pl.col(month_col).cast(pl.Utf8).str.strip_chars().alias("month"),
        (
            pl.col(reported_by_col).cast(pl.Utf8).str.strip_chars().alias("reported_by")
            if reported_by_col is not None
            else pl.lit(None, dtype=pl.Utf8).alias("reported_by")
        ),
        pl.col(lsoa_col)
        .cast(pl.Utf8)
        .str.strip_chars()
        .str.to_uppercase()
        .alias("lsoa"),
        (
            pl.col(lsoa_name_col).cast(pl.Utf8).str.strip_chars().alias("lsoa_name")
            if lsoa_name_col is not None
            else pl.lit(None, dtype=pl.Utf8).alias("lsoa_name")
        ),
        pl.col(type_col)
        .cast(pl.Utf8)
        .str.strip_chars()
        .str.to_lowercase()
        .alias("crime_type"),
        pl.col(lat_col)
        .cast(pl.Utf8)
        .str.strip_chars()
        .cast(pl.Float64, strict=False)
        .alias("lat"),
        pl.col(lon_col)
        .cast(pl.Utf8)
        .str.strip_chars()
        .cast(pl.Float64, strict=False)
        .alias("lon"),
    )


def _encode_rate_x10(
    raw_count: int,
    *,
    months_covered: int,
    matched_pop: int,
    min_positive: int = 0,
) -> int:
    """Encode an annualised rate per 1,000 residents as exact `u16` tenths.

    Preserves exact round-half-to-even (ties-to-even) clamped to `U16_MAX`.
    Pass `min_positive=1` only for `residential_rate_x10`, where `0` is
    reserved as the `no data` sentinel in LCMC v1 so a served hex with `> 0`
    residential crimes never collapses into unserved.
    """
    if raw_count <= 0:
        return 0
    num = raw_count * 120_000
    den = months_covered * matched_pop
    q, r = divmod(num, den)
    twice_r = 2 * r
    rounded = q + 1 if (twice_r > den or (twice_r == den and (q & 1) == 1)) else q
    return min(U16_MAX, max(min_positive, rounded))


def _compute_percentiles(
    residential_rates_x10: Sequence[int],
    london_rates_x10: Sequence[int] | None = None,
) -> tuple[int, ...]:
    """Compute deterministic 1..=100 empirical CDF percentiles for served hexes.

    Rank every hex against `london_rates_x10`, or against each other if it is
    left out. Among those with a rate above 0 (count `n`), each hex with rate
    `r` receives `ceil(100 * count_le(r) / n)` computed via exact integer
    arithmetic `(100 * count_le + n - 1) // n`, where `count_le(r)` is the
    number of served hexes with rate `<= r`. Ties receive identical ranks; a
    hex below every London one receives 1, and hexes with
    `residential_rate_x10 == 0` receive `0`.
    """
    compared = residential_rates_x10 if london_rates_x10 is None else london_rates_x10
    served_sorted = sorted(rate for rate in compared if rate > 0)
    n = len(served_sorted)
    if n == 0:
        return (0,) * len(residential_rates_x10)

    ranks: list[int] = []
    for rate in residential_rates_x10:
        if rate <= 0:
            ranks.append(0)
            continue
        count_le = bisect.bisect_right(served_sorted, rate)
        ranks.append(max(1, (100 * count_le + n - 1) // n))
    return tuple(ranks)


def _nearest_lsoa_within_radius(
    hex_lat: float,
    hex_lon: float,
    spatial_grid: dict[tuple[int, int], list[tuple[str, float, float]]],
    *,
    max_radius_m: float = FALLBACK_RADIUS_M,
) -> str | None:
    """Find the closest LSOA centroid within `max_radius_m` (deterministic ties)."""
    gx = math.floor(hex_lat / _GRID_LAT_STEP_DEG)
    gy = math.floor(hex_lon / _GRID_LON_STEP_DEG)

    best_lsoa: str | None = None
    best_dist_m = max_radius_m
    for dx in (-1, 0, 1):
        for dy in (-1, 0, 1):
            bucket = spatial_grid.get((gx + dx, gy + dy))
            if not bucket:
                continue
            for lsoa_code, c_lat, c_lon in bucket:
                dist_m = haversine_m(hex_lat, hex_lon, c_lat, c_lon)
                if dist_m <= max_radius_m and (
                    best_lsoa is None
                    or dist_m < best_dist_m
                    or (dist_m == best_dist_m and lsoa_code < best_lsoa)
                ):
                    best_dist_m = dist_m
                    best_lsoa = lsoa_code
    return best_lsoa


_VALID_COORD = (
    pl.col("lat").is_not_null()
    & pl.col("lon").is_not_null()
    & pl.col("lat").is_finite()
    & pl.col("lon").is_finite()
    & (pl.col("lat") >= -90.0)
    & (pl.col("lat") <= 90.0)
    & (pl.col("lon") >= -180.0)
    & (pl.col("lon") <= 180.0)
    & ~((pl.col("lat") == 0.0) & (pl.col("lon") == 0.0))
)


def _summarise_lsoas(
    crimes: pl.DataFrame,
) -> tuple[
    dict[str, tuple[int, int, int, int, int]],
    dict[tuple[int, int], list[tuple[str, float, float]]],
]:
    """Count crimes by type and index the typical location of each LSOA."""
    lsoa_agg = crimes.group_by("lsoa").agg(
        pl.len().alias("total"),
        pl.col("crime_type").is_in(VIOLENCE_CRIME_TYPES).sum().alias("violence"),
        pl.col("crime_type").is_in(ASB_ORDER_CRIME_TYPES).sum().alias("asb_order"),
        pl.col("crime_type")
        .is_in(BURGLARY_ROBBERY_CRIME_TYPES)
        .sum()
        .alias("burglary_robbery"),
        pl.col("crime_type").is_in(VEHICLE_CRIME_TYPES).sum().alias("vehicle"),
        pl.col("lat").filter(_VALID_COORD).median().alias("med_lat"),
        pl.col("lon").filter(_VALID_COORD).median().alias("med_lon"),
    )

    lsoa_counts: dict[str, tuple[int, int, int, int, int]] = {}
    spatial_grid: dict[tuple[int, int], list[tuple[str, float, float]]] = defaultdict(
        list
    )
    for (
        lsoa_code,
        total_cnt,
        viol_cnt,
        asb_cnt,
        burg_cnt,
        veh_cnt,
        med_lat,
        med_lon,
    ) in lsoa_agg.iter_rows():
        code = str(lsoa_code)
        lsoa_counts[code] = (
            int(total_cnt),
            int(viol_cnt),
            int(asb_cnt),
            int(burg_cnt),
            int(veh_cnt),
        )
        if med_lat is not None and med_lon is not None:
            lat_f = float(med_lat)
            lon_f = float(med_lon)
            if math.isfinite(lat_f) and math.isfinite(lon_f):
                gx = math.floor(lat_f / _GRID_LAT_STEP_DEG)
                gy = math.floor(lon_f / _GRID_LON_STEP_DEG)
                spatial_grid[(gx, gy)].append((code, lat_f, lon_f))
    return lsoa_counts, dict(spatial_grid)


def load_crime_inputs(
    *,
    police_source: str | Path = DEFAULT_POLICE_URL,
    population_source: str | Path = DEFAULT_POPULATION_URL,
    months: int = DEFAULT_CRIME_MONTHS,
    cache_dir: Path | None = None,
    client: httpx.Client | None = None,
) -> CrimeSourceData:
    """Load, validate, and aggregate LSOA crime and population inputs.

    Validates remote HTTP sources and wraps remote transport, ZIP, deflate,
    schema, coverage, and date-mismatch failures in `CrimeSourceError` while
    letting local file `OSError` and invalid argument `ValueError` propagate.

    Args:
        police_source: HTTP(S) URL, local `.zip`, `.csv`, or directory of CSVs.
        population_source: HTTP(S) URL or local TS001 `.zip`/`.csv`/`.parquet`.
        months: Number of latest calendar months to aggregate (>= 1).
        cache_dir: Optional directory for caching remote downloads.
        client: Optional httpx.Client for dependency injection.

    Returns:
        Aggregated `CrimeSourceData` ready to project onto H3 Res-9 hexes.

    Raises:
        CrimeSourceError: If a remote HTTP crime or population source fails
            download, decompression, schema, coverage, or date validation.
        ValueError: If options or local sources are invalid.
        OSError: If a local input file cannot be read.
    """
    if isinstance(months, bool) or not isinstance(months, int) or months < 1:
        raise ValueError(f"months must be an integer >= 1, got {months!r}")

    police_is_remote = _is_http_url(police_source)
    pop_is_remote = _is_http_url(population_source)

    # Read local police files before remote population so local I/O errors
    # never get masked by a remote population outage.
    if not police_is_remote and pop_is_remote:
        payloads = _load_police_csv_payloads(
            police_source,
            months=months,
            cache_dir=cache_dir,
            client=client,
        )
        lsoa_population, pop_filtered_by_london = _load_lsoa_population_with_meta(
            population_source,
            cache_dir=cache_dir,
            client=client,
        )
    else:
        lsoa_population, pop_filtered_by_london = _load_lsoa_population_with_meta(
            population_source,
            cache_dir=cache_dir,
            client=client,
        )
        payloads = _load_police_csv_payloads(
            police_source,
            months=months,
            cache_dir=cache_dir,
            client=client,
        )

    named_london_files: list[tuple[str, str]] = []
    frames: list[pl.DataFrame] = []
    try:
        for name, data in payloads:
            frame = _parse_police_csv_frame(name, data)
            match = _LONDON_POLICE_CSV_RE.search(name)
            if match is not None and 1 <= int(match.group(2)) <= 12:
                advertised_ym = f"{int(match.group(1)):04d}-{int(match.group(2)):02d}"
                advertised_force = match.group(3).lower()
                expected_reported_by = _LONDON_FORCE_REPORTED_BY[advertised_force]
                if frame.is_empty():
                    raise ValueError(
                        f"Police CSV {name!r} advertised for {advertised_ym} "
                        "contains no rows"
                    )
                misdated_df = frame.filter(
                    pl.col("month").is_null() | (pl.col("month") != advertised_ym)
                )
                if not misdated_df.is_empty():
                    bad_months = sorted(
                        {
                            str(val) if val is not None else "<empty>"
                            for val in misdated_df.select("month")
                            .unique()
                            .to_series()
                            .to_list()
                        }
                    )
                    raise ValueError(
                        f"Police CSV {name!r} advertised for {advertised_ym} "
                        f"contains misdated rows: {', '.join(bad_months)}"
                    )
                reported_by_expr = pl.col("reported_by")
                wrong_force_df = frame.filter(
                    reported_by_expr.is_null()
                    | (reported_by_expr.str.len_chars() == 0)
                    | (
                        reported_by_expr.str.to_lowercase()
                        != expected_reported_by.lower()
                    )
                )
                if not wrong_force_df.is_empty():
                    bad_forces = sorted(
                        {
                            str(val) if val else "<empty>"
                            for val in wrong_force_df.select("reported_by")
                            .unique()
                            .to_series()
                            .to_list()
                        }
                    )
                    raise ValueError(
                        f"Police CSV {name!r} advertised for "
                        f"{expected_reported_by!r} contains mismatched "
                        f"Reported by values: {', '.join(bad_forces)}"
                    )
                named_london_files.append((name, advertised_ym))
            else:
                reported_by_expr = pl.col("reported_by")
                has_reported_by = not frame.filter(
                    reported_by_expr.is_not_null()
                    & (reported_by_expr.str.len_chars() > 0)
                ).is_empty()
                if has_reported_by:
                    wrong_force_df = frame.filter(
                        reported_by_expr.is_null()
                        | (reported_by_expr.str.len_chars() == 0)
                        | ~reported_by_expr.str.to_lowercase().is_in(
                            _ALLOWED_LONDON_REPORTED_BY
                        )
                    )
                    if not wrong_force_df.is_empty():
                        bad_forces = sorted(
                            {
                                str(val) if val else "<empty>"
                                for val in wrong_force_df.select("reported_by")
                                .unique()
                                .to_series()
                                .to_list()
                            }
                        )
                        raise ValueError(
                            f"Police CSV {name!r} contains non-London "
                            f"Reported by values: {', '.join(bad_forces)}"
                        )
            frames.append(frame.with_columns(pl.lit(name, dtype=pl.Utf8).alias("_src")))

        crimes_df = pl.concat(frames, how="vertical") if frames else pl.DataFrame()
        if crimes_df.is_empty():
            raise ValueError("Police crime source contains no rows")

        # When population input is code-only, enforce the fail-closed London
        # borough filter against police LSOA names.
        if not pop_filtered_by_london:
            lsoa_name_expr = pl.col("lsoa_name").cast(pl.Utf8).str.strip_chars()
            has_usable_police_names = not crimes_df.filter(
                lsoa_name_expr.is_not_null() & (lsoa_name_expr.str.len_chars() > 0)
            ).is_empty()
            if not has_usable_police_names:
                raise ValueError(
                    "Cannot enforce Greater London LSOA filter: neither "
                    "population nor police inputs contain usable LSOA names"
                )
            lad_expr = lsoa_name_expr.str.replace(_LSOA_SUFFIX_RE, "")
            crimes_df = crimes_df.filter(
                lad_expr.is_in(GREATER_LONDON_LOCAL_AUTHORITIES)
            )
            if crimes_df.is_empty():
                raise ValueError(
                    "No Greater London LSOA crime records matched the 33 "
                    "London boroughs"
                )

        # Determine valid calendar months and keep the latest `months` months.
        raw_months = (
            crimes_df.select("month").drop_nulls().unique().to_series().to_list()
        )
        parsed_months: list[tuple[int, int, str]] = []
        for raw_month in raw_months:
            match = _YEAR_MONTH_RE.fullmatch(str(raw_month))
            if match is None:
                continue
            year = int(match.group(1))
            month_num = int(match.group(2))
            if 1 <= month_num <= 12:
                parsed_months.append((year, month_num, f"{year:04d}-{month_num:02d}"))

        if not parsed_months:
            raise ValueError("Police crime source contains no valid YYYY-MM months")

        parsed_months.sort()
        selected_month_tuples = parsed_months[-months:]
        selected_month_strs = [m[2] for m in selected_month_tuples]
        months_covered = len(selected_month_tuples)
        latest_year, latest_month, _ = selected_month_tuples[-1]
        latest_year_month = encode_year_month(latest_year, latest_month)

        # Validate non-empty Crime type and LSOA code before joining against
        # population so local police defects raise ValueError even when
        # population is remote.
        valid_police = crimes_df.filter(
            pl.col("month").is_in(selected_month_strs)
            & pl.col("crime_type").is_not_null()
            & (pl.col("crime_type").str.len_chars() > 0)
        )
        if valid_police.is_empty():
            raise ValueError(
                "Police crime source contains no rows with a valid Crime type"
            )
        months_with_valid_crime_type = set(
            valid_police.select("month").unique().to_series().to_list()
        )
        missing_crime_type_months = [
            month_str
            for month_str in selected_month_strs
            if month_str not in months_with_valid_crime_type
        ]
        if missing_crime_type_months:
            raise ValueError(
                "Police crime source contains selected months with no valid "
                f"Crime type rows: {', '.join(missing_crime_type_months)}"
            )
        valid_lsoa = valid_police.filter(
            pl.col("lsoa").is_not_null() & (pl.col("lsoa").str.len_chars() > 0)
        )
        if valid_lsoa.is_empty():
            raise ValueError(
                "Police crime source contains no rows with a valid LSOA code"
            )
        covered_lsoa_months = set(
            valid_lsoa.select("month").unique().to_series().to_list()
        )
        missing_lsoa_months = [
            month_str
            for month_str in selected_month_strs
            if month_str not in covered_lsoa_months
        ]
        if missing_lsoa_months:
            raise ValueError(
                "Police crime source contains months with no valid LSOA code "
                f"rows: {', '.join(missing_lsoa_months)}"
            )
    except (ValueError, pl.exceptions.PolarsError) as exc:
        if police_is_remote:
            raise CrimeSourceError(
                f"Invalid remote police crime feed {police_source}: {exc}"
            ) from exc
        if isinstance(exc, pl.exceptions.PolarsError):
            raise ValueError(
                f"Invalid local police crime source {police_source}: {exc}"
            ) from exc
        raise

    pop_lsoa_series = pl.Series("lsoa", list(lsoa_population.keys()), dtype=pl.Utf8)
    filtered = valid_lsoa.filter(pl.col("lsoa").is_in(pop_lsoa_series.implode()))
    if filtered.is_empty():
        msg = "No Police UK crime rows matched any LSOA in the population table"
        if police_is_remote or pop_is_remote:
            raise CrimeSourceError(f"Invalid remote crime inputs: {msg}")
        raise ValueError(msg)

    try:
        if named_london_files:
            present_sources = set(filtered.select("_src", "month").unique().iter_rows())
            for name, advertised_ym in named_london_files:
                if (name, advertised_ym) not in present_sources:
                    raise ValueError(
                        f"Police CSV {name!r} contributed no usable rows for "
                        f"{advertised_ym}"
                    )

        unique_points_df = (
            filtered.filter(_VALID_COORD).select("lsoa", "lat", "lon").unique()
        )
        unique_points = tuple(
            (str(lsoa_code), float(lat_f), float(lon_f))
            for lsoa_code, lat_f, lon_f in unique_points_df.iter_rows()
        )
        if not unique_points:
            raise ValueError(
                "Matched Police UK crime rows contain no valid coordinates"
            )
    except ValueError as exc:
        if police_is_remote:
            raise CrimeSourceError(
                f"Invalid remote police crime feed {police_source}: {exc}"
            ) from exc
        raise

    lsoa_counts, spatial_grid = _summarise_lsoas(filtered)
    return CrimeSourceData(
        months_covered=months_covered,
        latest_year_month=latest_year_month,
        lsoa_population=lsoa_population,
        lsoa_counts=lsoa_counts,
        spatial_grid=spatial_grid,
        unique_points=unique_points,
    )


def _join_nearby_crimes(
    payloads: Sequence[tuple[str, bytes]],
    areas: pl.DataFrame,
    *,
    skip_unreadable: bool,
) -> pl.DataFrame | None:
    """Combine police files, keeping rows in known areas and the right month.

    Return None if there is nothing to combine.
    """
    frames = []
    for name, data in payloads:
        match = _NATIONAL_POLICE_CSV_RE.search(name)
        assert match is not None
        try:
            frame = _parse_police_csv_frame(name, data)
        except (ValueError, pl.exceptions.PolarsError) as exc:
            if not skip_unreadable:
                raise
            logger.warning("Skipping unreadable police file %s: %s", name, exc)
            continue
        frames.append(
            frame.filter(pl.col("month") == f"{match.group(1)}-{match.group(2)}")
            .join(areas.select("lsoa", "lad"), on="lsoa")
            .select("lsoa", "lad", "month", "crime_type", "lat", "lon")
            .with_columns(pl.lit(match.group(3).lower()).alias("force"))
        )
    return pl.concat(frames) if frames else None


def load_nearby_crime_inputs(
    *,
    target_hexes: Collection[int],
    london: CrimeSourceData,
    police_source: str | Path = DEFAULT_POLICE_URL,
    population_source: str | Path = DEFAULT_POPULATION_URL,
    months: int = DEFAULT_CRIME_MONTHS,
    cache_dir: Path | None = None,
    client: httpx.Client | None = None,
) -> CrimeSourceData | None:
    """Load crime outside London from every force that covers a target hex.

    Read the newest few files from each force first, to learn which districts it
    covers, then the whole year only for forces with a crime in a target hex.
    Skip an unreadable file in the first step, as it can come from a force far
    from the map, but fail in the second, where the map needs it.

    Count each district from its own force alone, so the few crimes that
    neighbours record there never stand in for a force that publishes nothing.

    Leave a force out if too many of its months are missing or incomplete.
    Otherwise scale its counts up to the full period.

    Args:
        target_hexes: H3 Res-9 cells on the map.
        london: Loaded London inputs, which set the period to cover.
        police_source: Same source as `load_crime_inputs`.
        population_source: Same source as `load_crime_inputs`.
        months: Number of months requested, used to name cached files.
        cache_dir: Optional directory for caching remote downloads.
        client: Optional httpx.Client for dependency injection.

    Returns:
        Crime and population by LSOA, or None if no force covers a target hex
        or the inputs don't say which district each LSOA is in.

    Raises:
        CrimeSourceError: If a remote source fails or is invalid.
        ValueError: If a local source is invalid.
        OSError: If a local input file cannot be read.
    """
    last = london.latest_year_month
    first = last - london.months_covered + 1

    def read(label: str, forces: Collection[str] | None = None) -> pl.DataFrame | None:
        payloads = _load_police_csv_payloads(
            police_source,
            months=months,
            cache_dir=cache_dir,
            client=client,
            select=partial(
                _select_nearby_police_names, first=first, last=last, forces=forces
            ),
            cache_label=label,
        )
        return _join_nearby_crimes(payloads, areas, skip_unreadable=forces is None)

    try:
        table = _load_population_frame(
            population_source, cache_dir=cache_dir, client=client
        )
        code_col = _resolve_column(table.columns, _POP_CODE_CANDIDATES)
        name_col = _resolve_column(table.columns, _POP_NAME_CANDIDATES)
        value_col = _resolve_column(table.columns, _POP_VALUE_CANDIDATES)
        if code_col is None or name_col is None or value_col is None:
            return None
        areas = table.select(
            pl.col(code_col).str.strip_chars().str.to_uppercase().alias("lsoa"),
            pl.col(name_col)
            .str.strip_chars()
            .str.replace(_LSOA_SUFFIX_RE, "")
            .alias("lad"),
            pl.col(value_col).cast(pl.Int64, strict=False).alias("pop"),
        ).filter(
            (pl.col("pop") > 0) & ~pl.col("lad").is_in(GREATER_LONDON_LOCAL_AUTHORITIES)
        )
        newest = read("newest")
        if newest is None:
            return None
        # Judge each district by its fullest month, so one poor file can't hide
        # its force.
        home_forces = (
            newest.group_by("lad", "force", "month")
            .len()
            .join(areas.group_by("lad").agg(pl.col("pop").sum()), on="lad")
            .filter(pl.col("len") * 1000 >= pl.col("pop") * MIN_MONTHLY_CRIMES_PER_1000)
            .sort("len", "force", descending=[True, False])
            .unique("lad", keep="first", maintain_order=True)
            .select("lad", "force")
        )
        points = (
            newest.join(home_forces, on=["lad", "force"], how="semi")
            .filter(_VALID_COORD)
            .select("force", "lat", "lon")
            .unique()
        )
        targets = set(target_hexes)
        forces = {
            force
            for force, lat, lon in points.iter_rows()
            if h3_int.latlng_to_cell(lat, lon, H3_RESOLUTION) in targets
        }
        crimes = read("-".join(sorted(forces)), forces) if forces else None
        if crimes is None:
            return None
        crimes = crimes.join(home_forces, on=["lad", "force"], how="semi")
        usable = (
            crimes.group_by("force", "month")
            .len()
            .filter(
                pl.col("len")
                >= pl.col("len").median().over("force") * MIN_USUAL_MONTH_SHARE
            )
        )
        month_counts = dict(usable.group_by("force").len().iter_rows())
        needed = london.months_covered * MIN_MONTHS_SHARE
        kept = [force for force, count in month_counts.items() if count >= needed]
        for force in sorted(forces):
            if (count := month_counts.get(force, 0)) < london.months_covered:
                logger.warning(
                    "Police data for %s has %d usable months of %d, so its areas "
                    "are %s.",
                    force,
                    count,
                    london.months_covered,
                    "scaled up" if force in kept else "left out",
                )
        crimes = crimes.join(usable, on=["force", "month"], how="semi").filter(
            pl.col("force").is_in(kept)
        )
        if crimes.is_empty():
            return None
        raw_counts, spatial_grid = _summarise_lsoas(crimes)
        scales = {
            lsoa: london.months_covered / month_counts[force]
            for lsoa, force in crimes.select("lsoa", "force").unique().iter_rows()
        }
        total, violence, asb_order, burglary, vehicle = range(5)
        lsoa_counts = {
            lsoa: (
                round(counts[total] * scales[lsoa]),
                round(counts[violence] * scales[lsoa]),
                round(counts[asb_order] * scales[lsoa]),
                round(counts[burglary] * scales[lsoa]),
                round(counts[vehicle] * scales[lsoa]),
            )
            for lsoa, counts in raw_counts.items()
        }
    except (
        httpx.HTTPError,
        httpx.InvalidURL,
        zipfile.BadZipFile,
        zlib.error,
        ValueError,
        pl.exceptions.PolarsError,
    ) as exc:
        if _is_http_url(police_source) or _is_http_url(population_source):
            raise CrimeSourceError(
                f"Could not load police data outside London: {exc}"
            ) from exc
        raise ValueError(f"Invalid police data outside London: {exc}") from exc
    return CrimeSourceData(
        months_covered=london.months_covered,
        latest_year_month=last,
        lsoa_population=dict(areas.select("lsoa", "pop").iter_rows()),
        lsoa_counts=lsoa_counts,
        spatial_grid=spatial_grid,
        unique_points=tuple(
            crimes.filter(_VALID_COORD)
            .select("lsoa", "lat", "lon")
            .unique()
            .iter_rows()
        ),
    )


def build_crime_table(
    *,
    target_hexes: Iterable[int],
    police_source: str | Path = DEFAULT_POLICE_URL,
    population_source: str | Path = DEFAULT_POPULATION_URL,
    months: int = DEFAULT_CRIME_MONTHS,
    cache_dir: Path | None = None,
    client: httpx.Client | None = None,
    preloaded_inputs: CrimeSourceData | None = None,
) -> tuple[CrimeTable, dict[str, int]]:
    """Aggregate Police UK street crime normalised by ONS TS001 onto H3 Res-9.

    Args:
        target_hexes: Target H3 Res-9 integer cell indices.
        police_source: HTTP(S) URL, local `.zip`, `.csv`, or directory of CSVs.
        population_source: HTTP(S) URL or local `.zip`/`.csv`/`.parquet` TS001
            LSOA usual-resident population file.
        months: Number of latest calendar months to aggregate (>= 1).
        cache_dir: Optional directory for caching remote downloads.
        client: Optional httpx.Client for dependency injection.
        preloaded_inputs: Optional validated `CrimeSourceData` from
            `load_crime_inputs` to avoid repeating source loading.

    Returns:
        Tuple of `(CrimeTable, stats_dict)` where `stats_dict` contains
        `direct_hexes`, `fallback_hexes`, `high_footfall_hexes`, and
        `matched_lsoas`.

    Raises:
        CrimeSourceError: If a remote HTTP crime or population source fails.
        ValueError: If inputs are invalid, `target_hexes` exceeds 65,535, or
            no valid crime rows match the population table.
    """
    if isinstance(months, bool) or not isinstance(months, int) or months < 1:
        raise ValueError(f"months must be an integer >= 1, got {months!r}")

    sorted_hexes = sorted(set(target_hexes))
    if len(sorted_hexes) > MAX_HEXES:
        raise ValueError(
            f"Target hex grid has {len(sorted_hexes)} cells, exceeding LCMC "
            f"maximum {MAX_HEXES}"
        )
    for cell in sorted_hexes:
        if not _is_valid_h3_int(cell):
            raise ValueError(f"Invalid H3 Res-9 cell in target hex grid: {cell}")

    if not sorted_hexes:
        return CrimeTable.empty(), {
            "direct_hexes": 0,
            "fallback_hexes": 0,
            "high_footfall_hexes": 0,
            "matched_lsoas": 0,
        }

    crime_data = (
        preloaded_inputs
        if preloaded_inputs is not None
        else load_crime_inputs(
            police_source=police_source,
            population_source=population_source,
            months=months,
            cache_dir=cache_dir,
            client=client,
        )
    )
    months_covered = crime_data.months_covered
    latest_year_month = crime_data.latest_year_month
    target_hex_set = set(sorted_hexes)
    nearby = load_nearby_crime_inputs(
        target_hexes=target_hex_set,
        london=crime_data,
        police_source=police_source,
        population_source=population_source,
        months=months,
        cache_dir=cache_dir,
        client=client,
    )
    sources = [crime_data] if nearby is None else [crime_data, nearby]
    lsoa_population: dict[str, int] = {}
    lsoa_counts: dict[str, tuple[int, int, int, int, int]] = {}
    spatial_grid: dict[tuple[int, int], list[tuple[str, float, float]]] = defaultdict(
        list
    )
    # Deduplicate (lsoa, lat, lon) snap points before H3 projection.
    source_hex_lsoas: list[dict[int, set[str]]] = []
    for source in sources:
        lsoa_population |= source.lsoa_population
        lsoa_counts |= source.lsoa_counts
        for bucket, centroids in source.spatial_grid.items():
            spatial_grid[bucket] += centroids
        hex_lsoas: dict[int, set[str]] = defaultdict(set)
        for lsoa_code, lat_f, lon_f in source.unique_points:
            cell = h3_int.latlng_to_cell(lat_f, lon_f, H3_RESOLUTION)
            if cell in target_hex_set:
                hex_lsoas[cell].add(lsoa_code)
        source_hex_lsoas.append(hex_lsoas)

    res_rates_x10: list[int] = []
    tot_rates_x10: list[int] = []
    viol_rates_x10: list[int] = []
    asb_rates_x10: list[int] = []
    burg_rates_x10: list[int] = []
    veh_rates_x10: list[int] = []
    flags_list: list[int] = []
    london_rates_x10: list[int] = []

    direct_hexes = 0
    fallback_hexes = 0
    high_footfall_hexes = 0

    def residential_rate_x10(lsoas: Collection[str]) -> int:
        # Reserve 0 as the LCMC v1 `no data` sentinel, so a served hex with > 0
        # residential crimes never collapses to 0.
        return _encode_rate_x10(
            sum(sum(lsoa_counts[code][1:]) for code in lsoas),
            months_covered=months_covered,
            matched_pop=sum(lsoa_population[code] for code in lsoas),
            min_positive=1,
        )

    for cell in sorted_hexes:
        # Prefer London LSOAs, so recorded crimes there don't depend on other
        # forces.
        matched = next(
            (lsoas[cell] for lsoas in source_hex_lsoas if cell in lsoas), None
        )
        direct_hexes += int(matched is not None)

        # Compare with every hex that a London LSOA can describe, including the
        # few at the edge that use another force, so the comparison doesn't
        # depend on those forces.
        london = source_hex_lsoas[0].get(cell)
        if london is None:
            hex_lat, hex_lon = h3_int.cell_to_latlng(cell)
            nearest = _nearest_lsoa_within_radius(
                hex_lat, hex_lon, crime_data.spatial_grid
            )
            london = {nearest} if nearest is not None else None
            if matched is None:
                # Use the nearest LSOA on either side of the boundary.
                nearest = _nearest_lsoa_within_radius(hex_lat, hex_lon, spatial_grid)
                if nearest is not None:
                    matched = {nearest}
                    fallback_hexes += 1
        if london is not None:
            london_rates_x10.append(residential_rate_x10(london))

        if not matched:
            res_rates_x10.append(0)
            tot_rates_x10.append(0)
            viol_rates_x10.append(0)
            asb_rates_x10.append(0)
            burg_rates_x10.append(0)
            veh_rates_x10.append(0)
            flags_list.append(0)
            continue

        matched_pop = sum(lsoa_population[code] for code in matched)
        raw_total = 0
        raw_viol = 0
        raw_asb = 0
        raw_burg = 0
        raw_veh = 0
        for code in matched:
            tot_c, viol_c, asb_c, burg_c, veh_c = lsoa_counts[code]
            raw_total += tot_c
            raw_viol += viol_c
            raw_asb += asb_c
            raw_burg += burg_c
            raw_veh += veh_c
        raw_res = raw_viol + raw_asb + raw_burg + raw_veh

        res_rates_x10.append(residential_rate_x10(matched))
        tot_rates_x10.append(
            _encode_rate_x10(
                raw_total, months_covered=months_covered, matched_pop=matched_pop
            )
        )
        viol_rates_x10.append(
            _encode_rate_x10(
                raw_viol, months_covered=months_covered, matched_pop=matched_pop
            )
        )
        asb_rates_x10.append(
            _encode_rate_x10(
                raw_asb, months_covered=months_covered, matched_pop=matched_pop
            )
        )
        burg_rates_x10.append(
            _encode_rate_x10(
                raw_burg, months_covered=months_covered, matched_pop=matched_pop
            )
        )
        veh_rates_x10.append(
            _encode_rate_x10(
                raw_veh, months_covered=months_covered, matched_pop=matched_pop
            )
        )

        # Use exact integer arithmetic for the 40% non-residential share and
        # 250/1k/yr residential rate thresholds to avoid float rounding drift.
        commercial_share_high = (
            raw_total > 0 and 5 * (raw_total - raw_res) >= 2 * raw_total
        )
        residential_rate_high = (
            raw_res * 12_000
            >= HIGH_FOOTFALL_RESIDENTIAL_RATE * months_covered * matched_pop
        )
        is_high_footfall = (
            commercial_share_high
            or residential_rate_high
            or matched_pop < HIGH_FOOTFALL_MIN_POPULATION
        )
        if is_high_footfall:
            flags_list.append(CRIME_FLAG_HIGH_FOOTFALL)
            high_footfall_hexes += 1
        else:
            flags_list.append(0)

    percentiles = _compute_percentiles(res_rates_x10, london_rates_x10)
    table = CrimeTable(
        months_covered=months_covered,
        latest_year_month=latest_year_month,
        hex_h3_indices=tuple(sorted_hexes),
        residential_rate_x10=tuple(res_rates_x10),
        total_rate_x10=tuple(tot_rates_x10),
        violence_rate_x10=tuple(viol_rates_x10),
        asb_order_rate_x10=tuple(asb_rates_x10),
        burglary_robbery_rate_x10=tuple(burg_rates_x10),
        vehicle_rate_x10=tuple(veh_rates_x10),
        percentile_rank=percentiles,
        hex_flags=tuple(flags_list),
    )
    stats = {
        "direct_hexes": direct_hexes,
        "fallback_hexes": fallback_hexes,
        "high_footfall_hexes": high_footfall_hexes,
        "matched_lsoas": len(lsoa_counts),
    }
    return table, stats


def build_crime_snapshot(
    *,
    out_path: Path,
    walks_path: Path | None = None,
    buses_walks_path: Path | None = None,
    cycles_walks_path: Path | None = None,
    target_hexes: Iterable[int] | None = None,
    police_source: str | Path = DEFAULT_POLICE_URL,
    population_source: str | Path = DEFAULT_POPULATION_URL,
    months: int = DEFAULT_CRIME_MONTHS,
    cache_dir: Path | None = None,
    parquet_out_path: Path | None = None,
    client: httpx.Client | None = None,
    preloaded_inputs: CrimeSourceData | None = None,
) -> CrimeBuildResult:
    """Run the street crime ETL and write `crime.bin` (and Parquet).

    Args:
        out_path: Destination path for the LCMC v1 `crime.bin` binary.
        walks_path: Path to `h3_walks.bin` (or any hex filter accepted by
            `read_hex_filter`). Required when `target_hexes` is omitted.
        buses_walks_path: Optional `h3_walks_buses.bin` whose cells are
            unioned with `walks_path`.
        cycles_walks_path: Optional `h3_cycles.bin` whose cells are unioned
            with `walks_path`.
        target_hexes: Optional pre-loaded H3 Res-9 integer indices (mutually
            exclusive with `walks_path`).
        police_source: HTTP(S) URL, local `.zip`, `.csv`, or directory of CSVs.
        population_source: HTTP(S) URL or local TS001 `.zip`/`.csv`/`.parquet`.
        months: Number of latest calendar months to aggregate (default 12).
        cache_dir: Optional local cache directory for remote downloads.
        parquet_out_path: Optional ZSTD Parquet export path.
        client: Optional httpx.Client for dependency injection.
        preloaded_inputs: Optional validated `CrimeSourceData` from
            `load_crime_inputs` to avoid repeating source loading.

    Returns:
        CrimeBuildResult with coverage statistics and byte count.

    Raises:
        CrimeSourceError: If a remote HTTP crime or population source fails.
        ValueError: If inputs/outputs conflict or fail validation.
        OSError: If a local input file cannot be read or output fails to
            write.
    """
    if walks_path is not None and target_hexes is not None:
        raise ValueError("Cannot specify both walks_path and target_hexes")
    if walks_path is None and target_hexes is None:
        raise ValueError("Provide either walks_path or target_hexes")
    if parquet_out_path is not None and _is_same_file(out_path, parquet_out_path):
        raise ValueError("Binary and Parquet output paths must be different")

    local_inputs: list[Path] = []
    for candidate in (walks_path, buses_walks_path, cycles_walks_path):
        if candidate is not None:
            local_inputs.append(candidate)
    for source in (police_source, population_source):
        if not _is_http_url(source):
            src_path = Path(source)
            local_inputs.append(src_path)
            if src_path.is_dir():
                local_inputs.extend(
                    sorted(
                        p
                        for p in src_path.rglob("*")
                        if p.is_file() and p.suffix.lower() == ".csv"
                    )
                )

    for output in (out_path, parquet_out_path):
        if output is not None and output.is_dir():
            raise ValueError(f"Crime output path is a directory: {output}")
        if output is not None:
            for src in local_inputs:
                if _is_same_file(output, src):
                    raise ValueError(
                        f"Crime output path would overwrite an input: {output}"
                    )

    if target_hexes is not None:
        hex_union: set[int] = set(target_hexes)
    else:
        assert walks_path is not None
        hex_union = read_hex_filter(walks_path)
        if buses_walks_path is not None:
            hex_union.update(read_hex_filter(buses_walks_path))
        if cycles_walks_path is not None:
            hex_union.update(read_hex_filter(cycles_walks_path))

    table, stats = build_crime_table(
        target_hexes=hex_union,
        police_source=police_source,
        population_source=population_source,
        months=months,
        cache_dir=cache_dir,
        client=client,
        preloaded_inputs=preloaded_inputs,
    )

    # Replace crime.bin last so a failed Parquet write leaves it untouched.
    payload = serialize_crime_binary(table)
    with _staged_output(out_path) as staged_bin:
        staged_bin.write_bytes(payload)
        if parquet_out_path is not None:
            _write_parquet_atomic(table.to_dataframe(), parquet_out_path)
    bytes_written = len(payload)

    return CrimeBuildResult(
        table=table,
        out_path=out_path,
        parquet_path=parquet_out_path,
        bytes_written=bytes_written,
        total_hexes=table.num_hexes,
        served_hexes=table.served_hexes,
        direct_hexes=stats["direct_hexes"],
        fallback_hexes=stats["fallback_hexes"],
        high_footfall_hexes=stats["high_footfall_hexes"],
        months_covered=table.months_covered,
        latest_year_month=table.latest_year_month,
        matched_lsoas=stats["matched_lsoas"],
    )


def _print_subparser_help(parser: argparse.ArgumentParser) -> int:
    """Print help for a subcommand group invoked without an action."""
    parser.print_help()
    return 0


def _run_crime_build(args: argparse.Namespace) -> int:
    """Execute the `commute-etl crime build` CLI subcommand.

    Args:
        args: Parsed argparse namespace for `crime build`.

    Returns:
        Exit status code (0 on success, 2 on input/validation error, 1 on HTTP
        or runtime error).
    """
    try:
        result = build_crime_snapshot(
            out_path=args.out,
            walks_path=args.walks,
            buses_walks_path=args.buses_walks,
            cycles_walks_path=args.cycles_walks,
            police_source=args.police_source,
            population_source=args.population_source,
            months=args.months,
            cache_dir=args.cache_dir,
            parquet_out_path=args.parquet_out,
        )
    except (ValueError, OSError, pl.exceptions.PolarsError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    except (
        CrimeSourceError,
        httpx.HTTPError,
        httpx.InvalidURL,
        zipfile.BadZipFile,
        zlib.error,
        RuntimeError,
    ) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    latest_str = (
        format_year_month(result.latest_year_month)
        if result.latest_year_month > 0
        else "none"
    )
    pct = (
        100.0 * result.served_hexes / result.total_hexes
        if result.total_hexes > 0
        else 0.0
    )
    summary = (
        f"Built {result.out_path}: {result.served_hexes}/{result.total_hexes} "
        f"hexes served ({pct:.1f}%, {result.direct_hexes} direct, "
        f"{result.fallback_hexes} fallback, "
        f"{result.high_footfall_hexes} high-footfall, "
        f"{result.months_covered}m ending {latest_str}, "
        f"{result.bytes_written} bytes)"
    )
    if result.parquet_path is not None:
        summary += f", parquet -> {result.parquet_path}"
    print(summary)
    return 0


def register_crime_commands(subparsers: Any) -> None:
    """Register the `crime` subcommand group on the top-level CLI parser.

    Args:
        subparsers: Subparsers action from ArgumentParser.add_subparsers.
    """
    crime_parser = subparsers.add_parser(
        "crime",
        help="Build H3 Res-9 normalised crime snapshots.",
        description=(
            "Aggregate data.police.uk street crime normalised by ONS Census "
            "2021 TS001 LSOA usual-resident population onto H3 Res-9 hexes."
        ),
    )
    crime_parser.set_defaults(handler=lambda _args: _print_subparser_help(crime_parser))
    crime_subparsers = crime_parser.add_subparsers(dest="crime_command")

    build_parser = crime_subparsers.add_parser(
        "build",
        help="Build crime.bin (LCMC v1) from data.police.uk and ONS TS001.",
        description=(
            "Fetch or read street crime CSVs for each force and ONS Census "
            "2021 LSOA populations, compute residential-normalised rates, and "
            "write an LCMC v1 crime.bin binary."
        ),
    )
    build_parser.add_argument(
        "--walks",
        type=Path,
        required=True,
        help="Path to h3_walks.bin (LCMW) or Parquet/CSV target H3 Res-9 grid.",
    )
    build_parser.add_argument(
        "--buses-walks",
        type=Path,
        default=None,
        help="Optional h3_walks_buses.bin whose H3 cells are unioned with --walks.",
    )
    build_parser.add_argument(
        "--cycles-walks",
        type=Path,
        default=None,
        help="Optional h3_cycles.bin whose H3 cells are unioned with --walks.",
    )
    build_parser.add_argument(
        "--out",
        type=Path,
        required=True,
        help="Output path for the LCMC v1 crime.bin binary snapshot.",
    )
    build_parser.add_argument(
        "--parquet-out",
        type=Path,
        default=None,
        help="Optional output path for ZSTD Parquet export.",
    )
    build_parser.add_argument(
        "--police-source",
        type=str,
        default=DEFAULT_POLICE_URL,
        help=(
            "Police UK archive URL, local .zip, .csv, or directory of CSVs "
            f"(default: {DEFAULT_POLICE_URL})."
        ),
    )
    build_parser.add_argument(
        "--population-source",
        type=str,
        default=DEFAULT_POPULATION_URL,
        help=(
            "ONS Census 2021 TS001 URL or local .zip/.csv/.parquet "
            f"(default: {DEFAULT_POPULATION_URL})."
        ),
    )
    build_parser.add_argument(
        "--cache-dir",
        type=Path,
        default=None,
        help=(
            "Optional directory to cache remote downloads when upstream "
            "responses supply ETag or Last-Modified validators."
        ),
    )
    build_parser.add_argument(
        "--months",
        type=int,
        default=DEFAULT_CRIME_MONTHS,
        help=(
            "Number of latest calendar months to aggregate "
            f"(default: {DEFAULT_CRIME_MONTHS})."
        ),
    )
    build_parser.set_defaults(handler=_run_crime_build)
