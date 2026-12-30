"""Greater London neighbourhood data to H3 Res-9 ETL (LCMN v1)."""

from __future__ import annotations

import argparse
import csv
import hashlib
import io
import math
import os
import posixpath
import re
import shutil
import statistics
import struct
import sys
import tempfile
import urllib.parse
import xml.etree.ElementTree as ET
import zipfile
import zlib
from collections import defaultdict
from collections.abc import Callable, Iterable, Iterator, Sequence
from dataclasses import dataclass
from decimal import ROUND_HALF_EVEN, Decimal, InvalidOperation
from pathlib import Path
from typing import Any

import httpx
import osmium
import polars as pl
from h3.api import basic_int as h3_int
from pyproj import Transformer

from commute_etl.crime import GREATER_LONDON_LOCAL_AUTHORITIES
from commute_etl.housing_prep import (
    DEFAULT_LONDON_BBOX,
    _filename_from_url,
    _has_parquet_magic,
    _read_parquet_file,
    _select_onspd_zip_members,
    download_file,
)
from commute_etl.rents import (
    H3_RESOLUTION,
    U16_MAX,
    _is_parquet_path,
    _is_same_file,
    _is_valid_h3_int,
    _resolve_column,
    _resolve_lad_column,
    _staged_output,
    _write_parquet_atomic,
    normalize_postcode,
    read_hex_filter,
)
from commute_etl.walks import MAX_HEXES, haversine_m

NEIGHBOURHOOD_BIN_MAGIC = b"LCMN"
NEIGHBOURHOOD_BIN_VERSION = 1
NEIGHBOURHOOD_BIN_FLAGS = 0
NEIGHBOURHOOD_HEADER_STRUCT = struct.Struct("<4sHHII")
NEIGHBOURHOOD_HEADER_SIZE = NEIGHBOURHOOD_HEADER_STRUCT.size
NEIGHBOURHOOD_BYTES_PER_HEX = 24
NO_DATA_U8 = 255
MAX_WALK_MINS_U8 = 254
MAX_GIGABIT_PCT = 100

DEFAULT_COUNCIL_TAX_URL = (
    "https://assets.publishing.service.gov.uk/media/"
    "6a02eeeccd2e0e8b5b20b449/Table_10_2026-27.ods"
)
DEFAULT_NO2_URL = "https://uk-air.defra.gov.uk/datastore/pcm/mapno22024.csv"
DEFAULT_PM25_URL = "https://uk-air.defra.gov.uk/datastore/pcm/mappm252024g.csv"
_OFCOM_BASE = (
    "https://www.ofcom.org.uk/siteassets/resources/documents/"
    "research-and-data/multi-sector/infrastructure-research/connected-nations-2026/"
)
DEFAULT_BROADBAND_COVERAGE_URL = f"{_OFCOM_BASE}202607-fixed-broadband-coverage.zip"
# Ofcom Connected Nations 2026 only publishes tier-conditioned averages without
# line counts or overall postcode medians; leave unset by default.
DEFAULT_BROADBAND_PERFORMANCE_URL: str | None = None

MAX_ODS_CONTENT_BYTES = 50 * 1024 * 1024
MAX_OFCOM_NESTED_ZIP_BYTES = 200 * 1024 * 1024
MAX_OFCOM_CSV_BYTES = 200 * 1024 * 1024
MAX_ONSPD_CSV_BYTES = 512 * 1024 * 1024

# 32 London Boroughs + City of London in ONS E09000001..E09000033 order.
LONDON_LAD_CODE_TO_NAME: dict[str, str] = {
    f"E090000{i:02d}": name
    for i, name in enumerate(
        (
            "City of London",
            "Barking and Dagenham",
            "Barnet",
            "Bexley",
            "Brent",
            "Bromley",
            "Camden",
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
        ),
        start=1,
    )
}
LONDON_POSTCODE_AREAS: frozenset[str] = frozenset(
    {
        "BR",
        "CR",
        "DA",
        "E",
        "EC",
        "EN",
        "HA",
        "IG",
        "KT",
        "N",
        "NW",
        "RM",
        "SE",
        "SM",
        "SW",
        "TW",
        "UB",
        "W",
        "WC",
    }
)

DEFRA_LONDON_X_MIN, DEFRA_LONDON_X_MAX = 495_000.0, 565_000.0
DEFRA_LONDON_Y_MIN, DEFRA_LONDON_Y_MAX = 150_000.0, 205_000.0
PARK_MIN_AREA_M2, PARK_SAMPLE_STEP_M = 20_000.0, 100.0
OSM_MAX_DIST_M, DEFRA_MAX_DIST_M = 5_000.0, 1_500.0
POSTCODE_MAX_DIST_M, BROADBAND_FALLBACK_DIST_M = 1_500.0, 500.0
WALK_DETOUR_FACTOR, WALK_SPEED_MPM = 1.25, 75.0
_EARTH_RADIUS_M = 6_371_008.8

NEIGHBOURHOOD_SCHEMA: dict[str, pl.DataType] = {
    "hex_h3": pl.UInt64(),
    "borough_name": pl.Utf8(),
    "outcode": pl.Utf8(),
    "council_tax_band_d_gbp": pl.UInt16(),
    "park_walk_mins": pl.UInt8(),
    "supermarket_walk_mins": pl.UInt8(),
    "gym_walk_mins": pl.UInt8(),
    "gigabit_pct": pl.UInt8(),
    "median_download_mbps": pl.UInt16(),
    "no2_ugm3_x10": pl.UInt16(),
    "pm25_ugm3_x10": pl.UInt16(),
}

_BOROUGH_BY_LOWER = {n.lower(): n for n in GREATER_LONDON_LOCAL_AUTHORITIES}
_OUTCODE_RE = re.compile(r"^[A-Z]{1,2}\d[A-Z\d]?$")
_POSTCODE_AREA_RE = re.compile(r"^([A-Z]{1,2})\d")
_OFCOM_AREA_FILE_RE = re.compile(r"_([A-Z]{1,2})\.csv$", re.IGNORECASE)
_BOROUGH_PREFIX_RE = re.compile(
    r"^(?:london\s+borough\s+of|royal\s+borough\s+of|borough\s+of)\s+", re.IGNORECASE
)
_WHITESPACE_RE = re.compile(r"\s+")
_ODS_T = "{urn:oasis:names:tc:opendocument:xmlns:table:1.0}"
_ODS_X = "{urn:oasis:names:tc:opendocument:xmlns:text:1.0}"
_ODS_O = "{urn:oasis:names:tc:opendocument:xmlns:office:1.0}"
_PARSE_ERRORS: tuple[type[BaseException], ...] = (
    zipfile.BadZipFile,
    ET.ParseError,
    csv.Error,
    UnicodeDecodeError,
    ValueError,
    zlib.error,
)
_COL_UNPACK_SPECS: tuple[tuple[str, int], ...] = (
    ("Q", 8),
    ("H", 2),
    ("H", 2),
    ("H", 2),
    ("B", 1),
    ("B", 1),
    ("B", 1),
    ("B", 1),
    ("H", 2),
    ("H", 2),
    ("H", 2),
)


class NeighbourhoodSourceError(RuntimeError):
    """Raised when a remote neighbourhood data source fails or is invalid."""


@dataclass(frozen=True, slots=True)
class NeighbourhoodTable:
    """In-memory LCMN v1 H3 Res-9 neighbourhood snapshot table."""

    hex_h3_indices: tuple[int, ...]
    borough_name_idx: tuple[int, ...]
    outcode_idx: tuple[int, ...]
    council_tax_band_d_gbp: tuple[int, ...]
    park_walk_mins: tuple[int, ...]
    supermarket_walk_mins: tuple[int, ...]
    gym_walk_mins: tuple[int, ...]
    gigabit_pct: tuple[int, ...]
    median_download_mbps: tuple[int, ...]
    no2_ugm3_x10: tuple[int, ...]
    pm25_ugm3_x10: tuple[int, ...]
    string_table: tuple[str, ...]

    @classmethod
    def empty(cls) -> NeighbourhoodTable:
        """Return a valid 0-hex LCMN v1 NeighbourhoodTable."""
        return cls((), (), (), (), (), (), (), (), (), (), (), ("",))

    @property
    def num_hexes(self) -> int:
        """Return total number of H3 cells stored in the table."""
        return len(self.hex_h3_indices)

    def to_dataframe(self) -> pl.DataFrame:
        """Convert the neighbourhood table into a decoded Polars DataFrame."""
        if not self.hex_h3_indices:
            return pl.DataFrame(schema=NEIGHBOURHOOD_SCHEMA)
        st = self.string_table
        return pl.DataFrame(
            {
                "hex_h3": self.hex_h3_indices,
                "borough_name": [st[i] for i in self.borough_name_idx],
                "outcode": [st[i] for i in self.outcode_idx],
                "council_tax_band_d_gbp": self.council_tax_band_d_gbp,
                "park_walk_mins": self.park_walk_mins,
                "supermarket_walk_mins": self.supermarket_walk_mins,
                "gym_walk_mins": self.gym_walk_mins,
                "gigabit_pct": self.gigabit_pct,
                "median_download_mbps": self.median_download_mbps,
                "no2_ugm3_x10": self.no2_ugm3_x10,
                "pm25_ugm3_x10": self.pm25_ugm3_x10,
            },
            schema=NEIGHBOURHOOD_SCHEMA,
        )


@dataclass(frozen=True, slots=True)
class NeighbourhoodBuildResult:
    """Summary returned after building and writing `neighbourhood.bin`."""

    table: NeighbourhoodTable
    out_path: Path
    parquet_path: Path | None
    bytes_written: int
    total_hexes: int
    borough_hexes: int
    council_tax_hexes: int
    park_hexes: int
    supermarket_hexes: int
    gym_hexes: int
    broadband_hexes: int
    air_quality_hexes: int


@dataclass(frozen=True, slots=True)
class ParkPolygon:
    """Major park outer ring with bounding box and optional interior holes."""

    min_lat: float
    max_lat: float
    min_lon: float
    max_lon: float
    outer_ring: tuple[tuple[float, float], ...]
    inner_rings: tuple[tuple[tuple[float, float], ...], ...]


@dataclass(frozen=True, slots=True)
class OsmAmenities:
    """Extracted OSM amenity point sets and major park polygons."""

    park_points: tuple[tuple[float, float], ...]
    park_polygons: tuple[ParkPolygon, ...]
    supermarket_points: tuple[tuple[float, float], ...]
    gym_points: tuple[tuple[float, float], ...]


@dataclass(frozen=True, slots=True)
class _PostcodeRow:
    """Normalised London postcode centroid and geography attributes."""

    postcode_norm: str
    outcode: str
    lat: float
    lon: float
    borough_name: str | None
    ladcd: str | None
    oa21: str | None


class _SpatialPointGrid[T]:
    """Lightweight 2D angular bucket index for bounded nearest-point lookup."""

    def __init__(self, max_dist_m: float) -> None:
        self._max_dist_m = max_dist_m
        self._lat_step = math.degrees(max(max_dist_m, 1.0) / _EARTH_RADIUS_M)
        # Widen longitude buckets conservatively for London (~51.5 deg N).
        self._lon_step = self._lat_step * 1.7
        self._buckets: dict[tuple[int, int], list[tuple[float, float, T]]] = (
            defaultdict(list)
        )

    def add(self, lat: float, lon: float, payload: T) -> None:
        """Insert a point and payload into the spatial grid."""
        self._buckets[
            (math.floor(lat / self._lat_step), math.floor(lon / self._lon_step))
        ].append((lat, lon, payload))

    def nearest(self, lat: float, lon: float) -> tuple[float, T] | None:
        """Return `(distance_m, payload)` for the closest point in range."""
        if not self._buckets:
            return None
        gx, gy = math.floor(lat / self._lat_step), math.floor(lon / self._lon_step)
        best: tuple[float, T] | None = None
        best_dist = self._max_dist_m
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for p_lat, p_lon, payload in self._buckets.get((gx + dx, gy + dy), ()):
                    dist = haversine_m(lat, lon, p_lat, p_lon)
                    if dist <= best_dist:
                        best_dist = dist
                        best = (dist, payload)
        return best


def _is_int(value: Any) -> bool:
    """Return True for a non-bool Python int."""
    return isinstance(value, int) and not isinstance(value, bool)


def _validate_neighbourhood_table(table: NeighbourhoodTable) -> list[bytes]:
    """Validate all LCMN v1 invariants and return UTF-8 encoded strings."""
    n = len(table.hex_h3_indices)
    if n > MAX_HEXES:
        raise ValueError(f"LCMN num_hexes exceeds maximum {MAX_HEXES}: got {n}")
    st = table.string_table
    if not (1 <= len(st) <= U16_MAX):
        raise ValueError(f"LCMN string_table count out of 1..={U16_MAX}: {len(st)}")
    if st[0] != "":
        raise ValueError(f"LCMN string_table[0] must be empty, got {st[0]!r}")

    encoded_strings: list[bytes] = [b""]
    for i in range(1, len(st)):
        entry = st[i]
        if not isinstance(entry, str) or not entry:
            raise ValueError(f"LCMN string_table[{i}] must be non-empty: {entry!r}")
        if i > 1 and entry <= st[i - 1]:
            raise ValueError(f"LCMN string_table must be unique and sorted at {i}")
        enc = entry.encode("utf-8")
        if len(enc) > 255:
            raise ValueError(f"LCMN string_table[{i}] exceeds 255 UTF-8 bytes")
        encoded_strings.append(enc)

    hi_idx = len(st) - 1
    for name, col, hi in (
        ("borough_name_idx", table.borough_name_idx, hi_idx),
        ("outcode_idx", table.outcode_idx, hi_idx),
        ("council_tax_band_d_gbp", table.council_tax_band_d_gbp, U16_MAX),
        ("park_walk_mins", table.park_walk_mins, NO_DATA_U8),
        ("supermarket_walk_mins", table.supermarket_walk_mins, NO_DATA_U8),
        ("gym_walk_mins", table.gym_walk_mins, NO_DATA_U8),
        ("gigabit_pct", table.gigabit_pct, NO_DATA_U8),
        ("median_download_mbps", table.median_download_mbps, U16_MAX),
        ("no2_ugm3_x10", table.no2_ugm3_x10, U16_MAX),
        ("pm25_ugm3_x10", table.pm25_ugm3_x10, U16_MAX),
    ):
        if len(col) != n:
            raise ValueError(f"LCMN {name!r} length ({len(col)}) != num_hexes ({n})")
        for i, val in enumerate(col):
            if not _is_int(val) or not (0 <= val <= hi):
                raise ValueError(f"LCMN {name}[{i}]={val!r} out of range 0..={hi}")

    for i, pct in enumerate(table.gigabit_pct):
        if pct > MAX_GIGABIT_PCT and pct != NO_DATA_U8:
            raise ValueError(f"LCMN gigabit_pct[{i}]={pct!r} must be 0..=100 or 255")

    prev = -1
    for i, cell in enumerate(table.hex_h3_indices):
        if not _is_int(cell) or not _is_valid_h3_int(cell):
            raise ValueError(f"Invalid H3 Res-9 cell in LCMN at {i}: {cell!r}")
        if cell <= prev:
            raise ValueError(f"Non-ascending hex_h3 in LCMN at {i}: {cell} <= {prev}")
        prev = cell
    return encoded_strings


def serialize_neighbourhood_binary(table: NeighbourhoodTable) -> bytes:
    """Serialise and validate a NeighbourhoodTable into LCMN v1 bytes.

    Args:
        table: In-memory NeighbourhoodTable to serialise.

    Returns:
        Exact little-endian LCMN v1 binary payload.

    Raises:
        ValueError: If any LCMN v1 invariant is violated.
    """
    encoded_strings = _validate_neighbourhood_table(table)
    n = len(table.hex_h3_indices)
    str_buf = bytearray(struct.pack("<H", len(encoded_strings)))
    for enc in encoded_strings:
        str_buf.append(len(enc))
        str_buf.extend(enc)

    out = bytearray(
        NEIGHBOURHOOD_HEADER_STRUCT.pack(
            NEIGHBOURHOOD_BIN_MAGIC,
            NEIGHBOURHOOD_BIN_VERSION,
            NEIGHBOURHOOD_BIN_FLAGS,
            n,
            len(str_buf),
        )
    )
    if n:
        cols: tuple[tuple[int, ...], ...] = (
            table.hex_h3_indices,
            table.borough_name_idx,
            table.outcode_idx,
            table.council_tax_band_d_gbp,
            table.park_walk_mins,
            table.supermarket_walk_mins,
            table.gym_walk_mins,
            table.gigabit_pct,
            table.median_download_mbps,
            table.no2_ugm3_x10,
            table.pm25_ugm3_x10,
        )
        for (code, _sz), col in zip(_COL_UNPACK_SPECS, cols, strict=True):
            out.extend(bytes(col) if code == "B" else struct.pack(f"<{n}{code}", *col))
    out.extend(str_buf)
    return bytes(out)


def parse_neighbourhood_binary(data: bytes) -> NeighbourhoodTable:
    """Parse and strictly validate an LCMN v1 `neighbourhood.bin` payload.

    Args:
        data: Raw bytes of `neighbourhood.bin`.

    Returns:
        Validated NeighbourhoodTable instance.

    Raises:
        ValueError: If header, length, ordering, bounds, or UTF-8 is invalid.
    """
    if len(data) < NEIGHBOURHOOD_HEADER_SIZE:
        raise ValueError(f"Truncated LCMN header: got {len(data)} bytes")
    magic, ver, flags, n, str_bytes = NEIGHBOURHOOD_HEADER_STRUCT.unpack_from(data, 0)
    if magic != NEIGHBOURHOOD_BIN_MAGIC:
        raise ValueError(f"Invalid LCMN magic: {magic!r}")
    if ver != NEIGHBOURHOOD_BIN_VERSION:
        raise ValueError(f"Unsupported LCMN version: {ver}")
    if flags != NEIGHBOURHOOD_BIN_FLAGS:
        raise ValueError(f"Unsupported LCMN flags: {flags}")
    if n > MAX_HEXES:
        raise ValueError(f"LCMN num_hexes exceeds maximum {MAX_HEXES}: {n}")

    expected = NEIGHBOURHOOD_HEADER_SIZE + n * NEIGHBOURHOOD_BYTES_PER_HEX + str_bytes
    if len(data) != expected:
        raise ValueError(f"Invalid LCMN length: expected {expected}, got {len(data)}")

    pos = NEIGHBOURHOOD_HEADER_SIZE
    unpacked: list[tuple[int, ...]] = []
    for code, sz in _COL_UNPACK_SPECS:
        if not n:
            unpacked.append(())
        elif code == "B":
            unpacked.append(tuple(data[pos : pos + n]))
            pos += n
        else:
            unpacked.append(struct.unpack_from(f"<{n}{code}", data, pos))
            pos += n * sz

    if str_bytes < 2:
        raise ValueError(f"Truncated LCMN string table: {str_bytes} bytes")
    (str_count,) = struct.unpack_from("<H", data, pos)
    pos += 2
    if str_count < 1:
        raise ValueError("LCMN string table count must be >= 1")

    strings: list[str] = []
    for i in range(str_count):
        if pos >= len(data):
            raise ValueError(f"Truncated LCMN string table at entry {i}")
        blen = data[pos]
        pos += 1
        if pos + blen > len(data):
            raise ValueError(f"Truncated LCMN string entry {i}")
        try:
            strings.append(data[pos : pos + blen].decode("utf-8"))
        except UnicodeDecodeError as exc:
            raise ValueError(f"Invalid UTF-8 in LCMN string {i}: {exc}") from exc
        pos += blen
    if pos != len(data):
        raise ValueError(f"LCMN string table has {len(data) - pos} trailing bytes")

    table = NeighbourhoodTable(
        unpacked[0],
        unpacked[1],
        unpacked[2],
        unpacked[3],
        unpacked[4],
        unpacked[5],
        unpacked[6],
        unpacked[7],
        unpacked[8],
        unpacked[9],
        unpacked[10],
        tuple(strings),
    )
    _validate_neighbourhood_table(table)
    return table


def read_neighbourhood_bin(path: Path) -> NeighbourhoodTable:
    """Read and validate an LCMN v1 `neighbourhood.bin` file from disk."""
    return parse_neighbourhood_binary(path.read_bytes())


def _is_http_url(spec: str | Path) -> bool:
    """Return True when spec is an HTTP or HTTPS URL string."""
    return isinstance(spec, str) and urllib.parse.urlparse(
        spec.strip()
    ).scheme.lower() in {"http", "https"}


def _canonicalize_borough_name(raw: str | None) -> str | None:
    """Normalise an ONS LAD code or authority name to a London borough."""
    if not raw:
        return None
    cleaned = _WHITESPACE_RE.sub(" ", raw.strip())
    if not cleaned:
        return None
    if cleaned.upper() in LONDON_LAD_CODE_TO_NAME:
        return LONDON_LAD_CODE_TO_NAME[cleaned.upper()]
    lower = cleaned.lower()
    if lower in _BOROUGH_BY_LOWER:
        return _BOROUGH_BY_LOWER[lower]
    norm = _WHITESPACE_RE.sub(
        " ", _BOROUGH_PREFIX_RE.sub("", lower).replace("&", " and ").replace("-", " ")
    ).strip()
    if norm in _BOROUGH_BY_LOWER:
        return _BOROUGH_BY_LOWER[norm]
    if norm.startswith("city of ") and norm != "city of london":
        return _BOROUGH_BY_LOWER.get(norm.removeprefix("city of ").strip())
    return None


def extract_outcode(postcode: str) -> str | None:
    """Extract the uppercase UK postcode outcode (e.g. 'SW4', 'N1', 'EC1A')."""
    norm = normalize_postcode(postcode)
    out = norm[:-3] if 5 <= len(norm) <= 7 else ""
    return out if _OUTCODE_RE.fullmatch(out) else None


def _postcode_area(postcode_norm: str) -> str | None:
    """Extract the leading 1-2 letter UK postcode area (e.g. 'SW', 'E')."""
    m = _POSTCODE_AREA_RE.match(postcode_norm)
    return m.group(1) if m is not None else None


class _BoundedZipStream(io.RawIOBase):
    """Wrap a ZIP member stream and reject reads exceeding a byte limit."""

    def __init__(self, raw: Any, *, max_bytes: int, label: str) -> None:
        self._raw = raw
        self._max_bytes = max_bytes
        self._label = label
        self._bytes_read = 0

    def readable(self) -> bool:
        """Return True because this stream supports reading."""
        return True

    def _check_limit(self, count: int) -> None:
        self._bytes_read += count
        if self._bytes_read > self._max_bytes:
            raise ValueError(
                f"Decompressed {self._label} exceeds limit of {self._max_bytes} bytes"
            )

    def read(self, size: int = -1) -> bytes:
        """Read bytes from the member stream while enforcing max_bytes."""
        if size == 0:
            return b""
        if size < 0:
            chunks: list[bytes] = []
            while True:
                remaining = self._max_bytes - self._bytes_read
                chunk = self._raw.read(min(65_536, remaining + 1))
                if not chunk:
                    break
                self._check_limit(len(chunk))
                chunks.append(chunk)
            return b"".join(chunks)
        remaining = self._max_bytes - self._bytes_read
        chunk = self._raw.read(min(size, remaining + 1))
        self._check_limit(len(chunk))
        return chunk

    def readinto(self, b: Any) -> int:
        """Read into buffer b while enforcing max_bytes."""
        view = memoryview(b).cast("B")
        if not len(view):
            return 0
        remaining = self._max_bytes - self._bytes_read
        chunk = self._raw.read(min(len(view), remaining + 1))
        count = len(chunk)
        self._check_limit(count)
        view[:count] = chunk
        return count

    def close(self) -> None:
        """Close the underlying ZIP member stream."""
        try:
            self._raw.close()
        finally:
            super().close()


def _open_bounded_zip_member(
    zf: zipfile.ZipFile,
    member: str,
    max_bytes: int,
    label: str,
) -> io.BufferedReader:
    """Open a ZIP member with header and streamed uncompressed size caps.

    Args:
        zf: Open ZipFile archive.
        member: Member name within the archive.
        max_bytes: Maximum allowed uncompressed bytes.
        label: Human-readable label for error messages.

    Returns:
        Buffered binary stream enforcing the uncompressed byte limit.

    Raises:
        ValueError: If declared or streamed uncompressed size exceeds limit.
    """
    info = zf.getinfo(member)
    if info.file_size > max_bytes:
        raise ValueError(
            f"Decompressed {label} {member!r} size ({info.file_size} bytes) "
            f"exceeds limit of {max_bytes} bytes"
        )
    raw = zf.open(info, "r")
    return io.BufferedReader(
        _BoundedZipStream(raw, max_bytes=max_bytes, label=f"{label} {member!r}")
    )


def _load_source[T](
    source: str | Path,
    parser: Callable[[Path], T],
    *,
    fallback_name: str,
    label: str,
    cache_dir: Path | None,
    client: httpx.Client | None,
) -> T:
    """Resolve a local or remote source, parse it, and manage safe caching.

    For remote sources with `cache_dir`, downloads are staged to a temporary
    file in `cache_dir` and promoted atomically only after `parser` succeeds.
    If an existing cached file fails to parse, it is removed and re-fetched
    once from the remote URL before raising `NeighbourhoodSourceError`.
    """
    if not _is_http_url(source):
        path = Path(source)
        if not path.exists():
            raise FileNotFoundError(f"Source file not found: {path}")
        if path.is_dir():
            raise ValueError(f"Expected a file, got a directory: {path}")
        try:
            return parser(path)
        except NeighbourhoodSourceError:
            raise
        except _PARSE_ERRORS as exc:
            raise ValueError(f"Could not parse {label} source {source}: {exc}") from exc

    url = str(source).strip()
    digest = hashlib.sha256(url.encode("utf-8")).hexdigest()[:16]
    name = _filename_from_url(url, fallback_name)
    suffix = Path(name).suffix

    def _download_or_raise(dest: Path) -> None:
        try:
            download_file(url, dest, force=True, client=client)
        except (httpx.HTTPError, httpx.InvalidURL, ValueError, RuntimeError) as exc:
            raise NeighbourhoodSourceError(
                f"Failed to download {label} {url}: {exc}"
            ) from exc

    def _parse_remote(path: Path) -> T:
        try:
            return parser(path)
        except NeighbourhoodSourceError:
            raise
        except _PARSE_ERRORS as exc:
            raise NeighbourhoodSourceError(
                f"Could not parse {label} source {source}: {exc}"
            ) from exc

    if cache_dir is None:
        with tempfile.TemporaryDirectory(prefix="lcm_nb_") as tmp_str:
            dest = Path(tmp_str) / f"{digest}_{name}"
            _download_or_raise(dest)
            return _parse_remote(dest)

    cache_dir.mkdir(parents=True, exist_ok=True)
    cache_path = cache_dir / f"{digest}_{name}"

    def _fetch_stage_and_commit() -> T:
        fd, tmp_name = tempfile.mkstemp(
            dir=cache_dir,
            prefix=f".{digest}_",
            suffix=f".tmp{suffix}",
        )
        os.close(fd)
        tmp_path = Path(tmp_name)
        try:
            _download_or_raise(tmp_path)
            parsed = _parse_remote(tmp_path)
            os.replace(tmp_path, cache_path)
            return parsed
        except BaseException:
            tmp_path.unlink(missing_ok=True)
            raise

    if cache_path.exists():
        if cache_path.is_dir():
            raise NeighbourhoodSourceError(
                f"Cache destination for {label} is a directory: {cache_path}"
            )
        try:
            return parser(cache_path)
        except NeighbourhoodSourceError:
            raise
        except _PARSE_ERRORS:
            cache_path.unlink(missing_ok=True)
            return _fetch_stage_and_commit()

    return _fetch_stage_and_commit()


def _parse_gbp_round_u16(raw: str) -> int | None:
    """Parse a currency string and round half-to-even to positive u16 GBP."""
    cleaned = raw.strip().replace("\u00a3", "").replace(",", "").strip()
    if not cleaned:
        return None
    try:
        dec = Decimal(cleaned)
    except InvalidOperation:
        return None
    if not dec.is_finite() or dec <= 0:
        return None
    rounded = int(dec.quantize(Decimal("1"), rounding=ROUND_HALF_EVEN))
    return min(U16_MAX, rounded) if rounded > 0 else None


def _iter_ods_sheets(path: Path) -> Iterator[tuple[str, list[list[str]]]]:
    """Yield `(sheet_name, rows)` from an ODS workbook via stdlib XML."""
    with zipfile.ZipFile(path, "r") as zf:
        if "content.xml" not in zf.namelist():
            raise ValueError("ODS archive missing content.xml")
        with _open_bounded_zip_member(
            zf, "content.xml", MAX_ODS_CONTENT_BYTES, "ODS content.xml"
        ) as stream:
            root = ET.parse(stream).getroot()

    t_tbl, t_row = f"{_ODS_T}table", f"{_ODS_T}table-row"
    t_cell, t_cov, t_p = (
        f"{_ODS_T}table-cell",
        f"{_ODS_T}covered-table-cell",
        f"{_ODS_X}p",
    )
    a_name, a_crep, a_rrep = (
        f"{_ODS_T}name",
        f"{_ODS_T}number-columns-repeated",
        f"{_ODS_T}number-rows-repeated",
    )
    a_vt, a_val = f"{_ODS_O}value-type", f"{_ODS_O}value"

    for tbl in root.iter(t_tbl):
        rows: list[list[str]] = []
        for row_el in tbl.findall(t_row):
            rrep_s = row_el.attrib.get(a_rrep, "1")
            rrep = int(rrep_s) if rrep_s.isdigit() else 1
            runs: list[tuple[str, int]] = []
            for cell in row_el:
                if cell.tag not in (t_cell, t_cov):
                    continue
                crep_s = cell.attrib.get(a_crep, "1")
                crep = int(crep_s) if crep_s.isdigit() else 1
                if cell.tag == t_cov:
                    val = ""
                else:
                    oval = cell.attrib.get(a_val)
                    if cell.attrib.get(a_vt) in {"float", "currency"} and oval:
                        val = oval.strip()
                    else:
                        val = " ".join(
                            "".join(p.itertext()) for p in cell.findall(t_p)
                        ).strip() or (oval.strip() if oval else "")
                runs.append((val, crep))
            while runs and runs[-1][0] == "":
                runs.pop()
            if runs:
                exp = [v for v, rep in runs for _ in range(min(rep, 256))]
                rows.extend([exp] * min(rrep, 64))
        yield tbl.attrib.get(a_name, ""), rows


def _extract_council_tax_from_rows(rows: Sequence[Sequence[str]]) -> dict[str, int]:
    """Detect header columns and parse London borough -> Band D GBP."""
    found: tuple[int, int | None, int | None, int] | None = None
    for ri, row in enumerate(rows[:40]):
        ci = ni = None
        best_b: tuple[int, int] | None = None
        for idx, raw in enumerate(row):
            c = _WHITESPACE_RE.sub(" ", raw.strip().lower())
            if not c:
                continue
            if ci is None and c in {
                "ons code",
                "ons_code",
                "ladcd",
                "lad_code",
                "area_code",
            }:
                ci = idx
            if ni is None and c in {
                "authority",
                "local authority",
                "borough",
                "borough_name",
                "name",
            }:
                ni = idx
            if any(
                b in c for b in ("previous year", "precept element", "percentage", "%")
            ):
                continue
            score = (
                120
                if "band d" in c
                and (
                    "including both local and major precepts" in c
                    or c.startswith("17.")
                )
                else 100
                if c in {"council_tax_band_d_gbp", "band_d_gbp", "band_d", "band d"}
                else 70
                if "band d" in c and ("current year" in c or "council tax" in c)
                else 0
            )
            if score and (best_b is None or score > best_b[0]):
                best_b = (score, idx)
        if (ci is not None or ni is not None) and best_b is not None:
            found = (ri, ci, ni, best_b[1])
            break
    if found is None:
        return {}
    hi, ci, ni, bi = found
    out: dict[str, int] = {}
    for row in rows[hi + 1 :]:
        if bi >= len(row):
            continue
        b = (
            _canonicalize_borough_name(row[ci])
            if ci is not None and ci < len(row)
            else None
        )
        if b is None and ni is not None and ni < len(row):
            b = _canonicalize_borough_name(row[ni])
        if b is not None and (gbp := _parse_gbp_round_u16(row[bi])) is not None:
            out[b] = gbp
    return out


def load_council_tax(
    source: str | Path = DEFAULT_COUNCIL_TAX_URL,
    *,
    cache_dir: Path | None = None,
    client: httpx.Client | None = None,
) -> dict[str, int]:
    """Load Greater London Council Tax Band D annual GBP by canonical borough.

    Remote sources must include all 33 Greater London boroughs; local files
    may contain a subset for targeted fixtures.

    Args:
        source: Local `.ods`/`.csv` path or HTTP(S) URL.
        cache_dir: Optional directory for caching remote downloads.
        client: Optional httpx.Client for dependency injection.

    Returns:
        Mapping from canonical borough name to annual Band D GBP integer.
    """
    is_remote = _is_http_url(source)

    def _parse(path: Path) -> dict[str, int]:
        best: dict[str, int] = {}
        if path.suffix.lower() == ".ods" or zipfile.is_zipfile(path):
            for name, rows in _iter_ods_sheets(path):
                if name.startswith("'"):
                    continue
                parsed = _extract_council_tax_from_rows(rows)
                if name.strip().lower() == "data_billing" and parsed:
                    best = parsed
                    break
                if len(parsed) > len(best):
                    best = parsed
        else:
            with path.open("r", encoding="utf-8-sig", newline="") as f:
                best = _extract_council_tax_from_rows(list(csv.reader(f)))
        if not best:
            raise ValueError("contained no Greater London Band D rows")
        if is_remote:
            missing = sorted(set(LONDON_LAD_CODE_TO_NAME.values()) - set(best))
            if missing:
                raise ValueError(
                    f"missing {len(missing)} Greater London boroughs: "
                    f"{', '.join(missing)}"
                )
        return best

    return _load_source(
        source,
        _parse,
        fallback_name="council_tax.ods",
        label="Council Tax",
        cache_dir=cache_dir,
        client=client,
    )


def _build_postcode_row(
    pc: Any, lat_v: Any, lon_v: Any, lad: Any, brg: Any, oa: Any, dt: Any
) -> _PostcodeRow | None:
    """Validate and normalise one raw ONSPD postcode row inside London bbox."""
    if (
        (dt is not None and str(dt).strip())
        or pc is None
        or lat_v is None
        or lon_v is None
    ):
        return None
    try:
        lat, lon = float(str(lat_v).strip()), float(str(lon_v).strip())
    except ValueError:
        return None
    bb = DEFAULT_LONDON_BBOX
    if not (
        math.isfinite(lat)
        and math.isfinite(lon)
        and bb.min_lat <= lat <= bb.max_lat
        and bb.min_lon <= lon <= bb.max_lon
    ):
        return None
    pc_norm = normalize_postcode(str(pc))
    outcode = extract_outcode(pc_norm)
    if not pc_norm or outcode is None:
        return None
    lad_s = str(lad).strip().upper() or None if lad is not None else None
    brg_s = str(brg).strip() or None if brg is not None else None
    oa_s = str(oa).strip().upper() or None if oa is not None else None
    return _PostcodeRow(
        pc_norm,
        outcode,
        lat,
        lon,
        _canonicalize_borough_name(lad_s) or _canonicalize_borough_name(brg_s),
        lad_s,
        oa_s,
    )


def _resolve_onspd_cols(
    cols: Sequence[str], label: str
) -> tuple[str, str, str, str | None, str | None, str | None, str | None]:
    """Resolve required and optional ONSPD columns from a header sequence."""
    pc = _resolve_column(cols, ("pcds", "postcode", "pcd", "pcd8", "pcd7"))
    lat = _resolve_column(cols, ("lat", "latitude"))
    lon = _resolve_column(cols, ("lon", "long", "longitude", "lng"))
    if pc is None or lat is None or lon is None:
        raise ValueError(f"ONSPD input {label} missing postcode/lat/lon")
    return (
        pc,
        lat,
        lon,
        _resolve_lad_column(cols),
        _resolve_column(cols, ("borough_name", "borough", "laua_name")),
        _resolve_column(cols, ("oa21", "oa21cd", "output_area", "oa11")),
        _resolve_column(cols, ("doterm",)),
    )


def _read_onspd_csv(
    stream: io.TextIOBase, label: str, seen: set[str], out: list[_PostcodeRow]
) -> None:
    """Append deduplicated London postcode rows from a CSV text stream."""
    reader = csv.reader(stream)
    header = next(reader, None)
    if header is None:
        raise ValueError(f"ONSPD CSV {label} is empty")
    pc_c, lat_c, lon_c, lad_c, b_c, oa_c, dt_c = _resolve_onspd_cols(header, label)
    idx = {c: i for i, c in enumerate(header)}
    pi, lati, loni = idx[pc_c], idx[lat_c], idx[lon_c]
    opt = [idx[c] if c else None for c in (lad_c, b_c, oa_c, dt_c)]
    min_w = max(pi, lati, loni) + 1
    for row in reader:
        if len(row) < min_w:
            continue
        vals = [row[i] if i is not None and i < len(row) else None for i in opt]
        rec = _build_postcode_row(row[pi], row[lati], row[loni], *vals)
        if rec is not None and rec.postcode_norm not in seen:
            seen.add(rec.postcode_norm)
            out.append(rec)


def load_onspd_postcodes(path: Path) -> list[_PostcodeRow]:
    """Load live Greater London postcode centroids from ONSPD CSV/ZIP/Parquet.

    Args:
        path: Local path to an ONSPD `.parquet`, `.zip`, or `.csv` file.

    Returns:
        Deduplicated list of `_PostcodeRow` records inside Greater London bbox.
    """
    if not path.exists():
        raise FileNotFoundError(f"ONSPD file not found: {path}")
    if path.is_dir():
        raise ValueError(f"Expected an ONSPD file, got a directory: {path}")

    out: list[_PostcodeRow] = []
    seen: set[str] = set()
    is_zip = path.suffix.lower() == ".zip" or (
        not _is_parquet_path(path) and zipfile.is_zipfile(path)
    )
    if _is_parquet_path(path) or (not is_zip and _has_parquet_magic(path)):
        df = _read_parquet_file(path)
        pc_c, lat_c, lon_c, lad_c, b_c, oa_c, dt_c = _resolve_onspd_cols(
            df.columns, str(path)
        )
        cols = list(
            dict.fromkeys(c for c in (pc_c, lat_c, lon_c, lad_c, b_c, oa_c, dt_c) if c)
        )
        for r in df.select(cols).iter_rows(named=True):
            rec = _build_postcode_row(
                r[pc_c],
                r[lat_c],
                r[lon_c],
                r[lad_c] if lad_c else None,
                r[b_c] if b_c else None,
                r[oa_c] if oa_c else None,
                r[dt_c] if dt_c else None,
            )
            if rec is not None and rec.postcode_norm not in seen:
                seen.add(rec.postcode_norm)
                out.append(rec)
        return out

    try:
        if is_zip:
            with zipfile.ZipFile(path, "r") as zf:
                for member in _select_onspd_zip_members(zf):
                    with (
                        _open_bounded_zip_member(
                            zf, member, MAX_ONSPD_CSV_BYTES, "ONSPD CSV"
                        ) as rs,
                        io.TextIOWrapper(rs, encoding="utf-8-sig", newline="") as txt,
                    ):
                        _read_onspd_csv(txt, f"{path}:{member}", seen, out)
        else:
            with path.open("r", encoding="utf-8-sig", newline="") as txt:
                _read_onspd_csv(txt, str(path), seen, out)
    except (zipfile.BadZipFile, csv.Error, UnicodeDecodeError, zlib.error) as exc:
        raise ValueError(f"Could not read ONSPD source {path}: {exc}") from exc
    return out


def _ring_area_m2(ring: Sequence[tuple[float, float]]) -> float:
    """Compute polygon ring area in m^2 via local tangent-plane shoelace."""
    if len(ring) < 3:
        return 0.0
    m_lat = _EARTH_RADIUS_M * math.pi / 180.0
    m_lon = m_lat * math.cos(math.radians(sum(p[0] for p in ring) / len(ring)))
    area2 = sum(
        (ring[i][1] * m_lon) * (ring[(i + 1) % len(ring)][0] * m_lat)
        - (ring[(i + 1) % len(ring)][1] * m_lon) * (ring[i][0] * m_lat)
        for i in range(len(ring))
    )
    return abs(area2) * 0.5


def _sample_ring_points(
    ring: Sequence[tuple[float, float]], step_m: float = PARK_SAMPLE_STEP_M
) -> list[tuple[float, float]]:
    """Subsample perimeter points along a polygon ring."""
    if not ring:
        return []
    sampled, (p_lat, p_lon) = [ring[0]], ring[0]
    for lat, lon in ring[1:]:
        seg_m = haversine_m(p_lat, p_lon, lat, lon)
        if seg_m > step_m:
            steps = int(seg_m // step_m)
            for k in range(1, steps + 1):
                f = k / (steps + 1)
                sampled.append((p_lat + f * (lat - p_lat), p_lon + f * (lon - p_lon)))
        if seg_m >= step_m * 0.5:
            sampled.append((lat, lon))
            p_lat, p_lon = lat, lon
    return sampled


def _point_in_ring(lat: float, lon: float, ring: Sequence[tuple[float, float]]) -> bool:
    """Return True when (lat, lon) lies inside a polygon ring."""
    inside = False
    if len(ring) < 3:
        return False
    y1, x1 = ring[-1]
    for y2, x2 in ring:
        if (y2 > lat) != (y1 > lat) and lon < x1 + (lat - y1) * (x2 - x1) / (y2 - y1):
            inside = not inside
        y1, x1 = y2, x2
    return inside


def _is_gym_tags(tags: Any) -> bool:
    """Return True when OSM tags describe a gym or fitness centre."""
    leisure = tags.get("leisure")
    if leisure == "fitness_centre":
        return True
    if leisure == "sports_centre":
        sport, name = (
            (tags.get("sport") or "").lower(),
            (tags.get("name") or "").lower(),
        )
        return (
            tags.get("fitness_centre") == "yes"
            or any(t in sport for t in ("fitness", "gym", "weightlifting"))
            or any(t in name for t in ("gym", "fitness"))
        )
    return False


class _OsmAmenityHandler(osmium.SimpleHandler):
    """Extract OSM major parks (>= 2 ha), supermarkets, and gyms."""

    def __init__(self) -> None:
        super().__init__()
        self.park_points: list[tuple[float, float]] = []
        self.park_polygons: list[ParkPolygon] = []
        self.supermarket_points: list[tuple[float, float]] = []
        self.gym_points: list[tuple[float, float]] = []

    def node(self, n: Any) -> None:
        """Collect supermarket and gym OSM nodes."""
        if not n.location.valid():
            return
        pt = (float(n.location.lat), float(n.location.lon))
        if n.tags.get("shop") == "supermarket":
            self.supermarket_points.append(pt)
        if _is_gym_tags(n.tags):
            self.gym_points.append(pt)

    def area(self, a: Any) -> None:
        """Collect qualifying park polygons, plus supermarket and gym areas."""
        access = (a.tags.get("access") or "").strip().lower()
        is_park = (
            a.tags.get("leisure") in {"park", "nature_reserve"}
            or a.tags.get("landuse") == "recreation_ground"
        ) and access not in {"private", "no"}
        is_super, is_gym = a.tags.get("shop") == "supermarket", _is_gym_tags(a.tags)
        if not (is_park or is_super or is_gym):
            return
        ring_groups: list[
            tuple[list[tuple[float, float]], list[list[tuple[float, float]]]]
        ] = []
        net_area = 0.0
        for outer in a.outer_rings():
            ring = [
                (float(nd.location.lat), float(nd.location.lon))
                for nd in outer
                if nd.location.valid()
            ]
            if len(ring) < 3:
                continue
            inner_rings: list[list[tuple[float, float]]] = []
            if is_park:
                for inner in a.inner_rings(outer):
                    pts = [
                        (float(nd.location.lat), float(nd.location.lon))
                        for nd in inner
                        if nd.location.valid()
                    ]
                    if len(pts) >= 3:
                        inner_rings.append(pts)
                hole_area = sum(_ring_area_m2(hole) for hole in inner_rings)
                net_area += max(0.0, _ring_area_m2(ring) - hole_area)
            ring_groups.append((ring, inner_rings))
        if not ring_groups:
            return
        if is_park and net_area >= PARK_MIN_AREA_M2:
            for ring, inner_rings in ring_groups:
                self.park_points.extend(_sample_ring_points(ring))
                for hole in inner_rings:
                    self.park_points.extend(_sample_ring_points(hole))
                lats, lons = [p[0] for p in ring], [p[1] for p in ring]
                self.park_polygons.append(
                    ParkPolygon(
                        min_lat=min(lats),
                        max_lat=max(lats),
                        min_lon=min(lons),
                        max_lon=max(lons),
                        outer_ring=tuple(ring),
                        inner_rings=tuple(tuple(hole) for hole in inner_rings),
                    )
                )
        if is_super or is_gym:
            first_outer = ring_groups[0][0]
            core = (
                first_outer[:-1]
                if len(first_outer) > 1 and first_outer[0] == first_outer[-1]
                else first_outer
            )
            c = (
                sum(p[0] for p in core) / len(core),
                sum(p[1] for p in core) / len(core),
            )
            if is_super:
                self.supermarket_points.append(c)
            if is_gym:
                self.gym_points.append(c)


def extract_osm_amenities(osm_path: Path) -> OsmAmenities:
    """Extract major parks (>= 2 ha), supermarkets, and gyms from OSM.

    Args:
        osm_path: Path to an `.osm.pbf` or `.osm` XML extract.

    Returns:
        OsmAmenities with park boundary points/polygons, supermarkets, gyms.
    """
    if not osm_path.exists():
        raise FileNotFoundError(f"OSM file not found: {osm_path}")
    if osm_path.is_dir():
        raise ValueError(f"Expected an OSM file, got a directory: {osm_path}")
    h = _OsmAmenityHandler()
    try:
        h.apply_file(str(osm_path), locations=True)
    except RuntimeError as exc:
        raise ValueError(f"Could not parse OSM file {osm_path}: {exc}") from exc
    return OsmAmenities(
        tuple(h.park_points),
        tuple(h.park_polygons),
        tuple(h.supermarket_points),
        tuple(h.gym_points),
    )


def load_defra_pcm_grid(
    source: str | Path,
    *,
    cache_dir: Path | None = None,
    client: httpx.Client | None = None,
) -> list[tuple[float, float, float]]:
    """Load Defra PCM 1 km OSGB cells within Greater London as WGS84 tuples.

    Args:
        source: Local CSV path or HTTP(S) URL.
        cache_dir: Optional cache directory for remote downloads.
        client: Optional httpx.Client for dependency injection.

    Returns:
        List of `(lat, lon, value)` tuples for valid Greater London cells.
    """

    def _parse(path: Path) -> tuple[list[float], list[float], list[float]]:
        xs: list[float] = []
        ys: list[float] = []
        vals: list[float] = []
        with path.open("r", encoding="utf-8-sig", newline="") as handle:
            reader = csv.reader(handle)
            header = next(
                (
                    low
                    for _, row in zip(range(30), reader, strict=False)
                    if "x" in (low := [c.strip().lower() for c in row])
                    and "y" in low
                    and len(low) >= 3
                ),
                None,
            )
            if header is None:
                raise ValueError("missing x/y header")
            xi, yi = header.index("x"), header.index("y")
            vi = next(
                (
                    i
                    for i, c in enumerate(header)
                    if c and c not in {"gridcode", "x", "y"}
                ),
                None,
            )
            if vi is None:
                raise ValueError("missing pollutant value column")
            req = max(xi, yi, vi) + 1
            for row in reader:
                if (
                    len(row) < req
                    or not (rv := row[vi].strip())
                    or rv.upper() == "MISSING"
                ):
                    continue
                try:
                    x, y, v = float(row[xi]), float(row[yi]), float(rv)
                except ValueError:
                    continue
                if (
                    DEFRA_LONDON_X_MIN <= x <= DEFRA_LONDON_X_MAX
                    and DEFRA_LONDON_Y_MIN <= y <= DEFRA_LONDON_Y_MAX
                    and math.isfinite(v)
                    and v >= 0.0
                ):
                    xs.append(x)
                    ys.append(y)
                    vals.append(v)
        if not vals:
            raise ValueError("contained no valid Greater London cells")
        return xs, ys, vals

    xs, ys, vals = _load_source(
        source,
        _parse,
        fallback_name="defra_pcm.csv",
        label="Defra PCM",
        cache_dir=cache_dir,
        client=client,
    )
    lons, lats = Transformer.from_crs(
        "EPSG:27700", "EPSG:4326", always_xy=True
    ).transform(xs, ys)
    return [
        (float(la), float(lo), v) for la, lo, v in zip(lats, lons, vals, strict=True)
    ]


def _parse_optional_float(raw: str) -> float | None:
    """Parse a finite float string, returning None for blanks or markers."""
    s = raw.strip().replace("%", "")
    if not s or s.upper() in {"N/A", "NA", "-", "..", "NULL"}:
        return None
    try:
        v = float(s)
    except ValueError:
        return None
    return v if math.isfinite(v) else None


def _iter_ofcom_csv_streams(path: Path) -> Iterator[io.TextIOBase]:
    """Yield London-filtered CSV text streams from an Ofcom ZIP or CSV."""

    def _select(names: Sequence[str]) -> list[str]:
        csvs = [
            n
            for n in sorted(names)
            if n.lower().endswith(".csv")
            and not n.startswith("__MACOSX/")
            and not posixpath.basename(n).startswith("._")
        ]
        has_all = any(
            "postcode_files/" in n.lower() and "res" not in n.lower() for n in csvs
        )
        matched, saw_area = [], False
        for n in csvs:
            if (m := _OFCOM_AREA_FILE_RE.search(posixpath.basename(n))) is not None:
                saw_area = True
                if m.group(1).upper() in LONDON_POSTCODE_AREAS and not (
                    has_all and "postcode_res_files/" in n.lower()
                ):
                    matched.append(n)
        return matched if saw_area else csvs

    if path.suffix.lower() == ".zip" or zipfile.is_zipfile(path):
        with zipfile.ZipFile(path, "r") as zf:
            nested = [
                n
                for n in zf.namelist()
                if n.lower().endswith(".zip") and "postcode" in n.lower()
            ]
            if nested:
                with (
                    _open_bounded_zip_member(
                        zf,
                        nested[0],
                        MAX_OFCOM_NESTED_ZIP_BYTES,
                        "Ofcom nested ZIP",
                    ) as rz,
                    tempfile.TemporaryFile() as spooled,
                ):
                    shutil.copyfileobj(rz, spooled, length=65_536)
                    spooled.seek(0)
                    with zipfile.ZipFile(spooled, "r") as nzf:
                        for m in _select(nzf.namelist()):
                            with (
                                _open_bounded_zip_member(
                                    nzf, m, MAX_OFCOM_CSV_BYTES, "Ofcom CSV"
                                ) as rc,
                                io.TextIOWrapper(
                                    rc, encoding="utf-8-sig", newline=""
                                ) as t,
                            ):
                                yield t
            else:
                for m in _select(zf.namelist()):
                    with (
                        _open_bounded_zip_member(
                            zf, m, MAX_OFCOM_CSV_BYTES, "Ofcom CSV"
                        ) as rc,
                        io.TextIOWrapper(rc, encoding="utf-8-sig", newline="") as t,
                    ):
                        yield t
    else:
        with path.open("r", encoding="utf-8-sig", newline="") as t:
            yield t


def load_ofcom_broadband_coverage(
    source: str | Path = DEFAULT_BROADBAND_COVERAGE_URL,
    *,
    cache_dir: Path | None = None,
    client: httpx.Client | None = None,
) -> dict[str, float]:
    """Load London postcode gigabit broadband coverage from Ofcom ZIP or CSV.

    Args:
        source: Local ZIP/CSV path or HTTP(S) URL.
        cache_dir: Optional directory for caching remote downloads.
        client: Optional httpx.Client for dependency injection.

    Returns:
        Mapping from normalised London postcode to gigabit availability %.
    """

    def _parse(path: Path) -> dict[str, float]:
        gig_by_pc: dict[str, float] = {}
        for txt in _iter_ofcom_csv_streams(path):
            reader = csv.reader(txt)
            header = next(reader, None)
            if not header:
                continue
            pc_c = _resolve_column(header, ("postcode", "postcode_space", "pcds"))
            gig_c = _resolve_column(
                header, ("gigabit availability (% premises)", "gigabit_pct", "gigabit")
            )
            if pc_c is None or gig_c is None:
                raise ValueError("missing postcode or Gigabit availability column")
            idx = {c: i for i, c in enumerate(header)}
            pi, gi = idx[pc_c], idx[gig_c]
            req = max(pi, gi) + 1
            for row in reader:
                if (
                    len(row) < req
                    or _postcode_area(pc := normalize_postcode(row[pi]))
                    not in LONDON_POSTCODE_AREAS
                ):
                    continue
                if (gig := _parse_optional_float(row[gi])) is None or not (
                    0.0 <= gig <= 100.0
                ):
                    continue
                gig_by_pc[pc] = gig
        if not gig_by_pc:
            raise ValueError("contained no London postcode rows")
        return gig_by_pc

    return _load_source(
        source,
        _parse,
        fallback_name="broadband_coverage.zip",
        label="Ofcom coverage",
        cache_dir=cache_dir,
        client=client,
    )


def load_ofcom_broadband_performance(
    source: str | Path,
    *,
    cache_dir: Path | None = None,
    client: httpx.Client | None = None,
) -> dict[str, float]:
    """Load postcode-level Ofcom median download speeds from ZIP or CSV.

    Only accepts sources providing a postcode column alongside a real median
    download speed column (`Median download speed (Mbit/s)`).

    Args:
        source: Local ZIP/CSV path or HTTP(S) URL.
        cache_dir: Optional directory for caching remote downloads.
        client: Optional httpx.Client for dependency injection.

    Returns:
        Mapping from normalised London postcode to median download Mbps.
    """

    def _parse(path: Path) -> dict[str, float]:
        by_pc: dict[str, float] = {}
        saw_median_col = False
        for txt in _iter_ofcom_csv_streams(path):
            reader = csv.reader(txt)
            header = next(reader, None)
            if not header:
                continue
            idx = {c: i for i, c in enumerate(header)}
            pc_c = _resolve_column(header, ("postcode", "postcode_space", "pcds"))
            med_c = _resolve_column(
                header,
                (
                    "median download speed (mbit/s)",
                    "median_download_mbps",
                    "median download speed",
                ),
            )
            if pc_c is None or med_c is None:
                continue
            saw_median_col = True
            pi, mi, req = idx[pc_c], idx[med_c], max(idx[pc_c], idx[med_c]) + 1
            for row in reader:
                if (
                    len(row) >= req
                    and _postcode_area(pc := normalize_postcode(row[pi]))
                    in LONDON_POSTCODE_AREAS
                    and (v := _parse_optional_float(row[mi])) is not None
                    and v > 0.0
                ):
                    by_pc[pc] = v
        if not saw_median_col:
            raise ValueError("missing postcode median download speed column")
        if not by_pc:
            raise ValueError("contained no usable London postcode speed data")
        return by_pc

    return _load_source(
        source,
        _parse,
        fallback_name="broadband_performance.zip",
        label="Ofcom performance",
        cache_dir=cache_dir,
        client=client,
    )


def _distance_to_walk_mins(dist_m: float) -> int:
    """Convert crow-flies metres to capped u8 walk minutes (0..=254)."""
    return min(
        MAX_WALK_MINS_U8, max(0, round(dist_m * WALK_DETOUR_FACTOR / WALK_SPEED_MPM))
    )


def _build_point_grid[T](
    items: Iterable[tuple[float, float, T]], max_dist_m: float
) -> _SpatialPointGrid[T]:
    """Build a bounded spatial grid from `(lat, lon, payload)` triples."""
    grid: _SpatialPointGrid[T] = _SpatialPointGrid(max_dist_m)
    for lat, lon, payload in items:
        grid.add(lat, lon, payload)
    return grid


def build_neighbourhood_table(
    *,
    target_hexes: Iterable[int],
    council_tax_source: str | Path | None = DEFAULT_COUNCIL_TAX_URL,
    onspd_path: Path | None = None,
    osm_path: Path | None = None,
    no2_source: str | Path | None = DEFAULT_NO2_URL,
    pm25_source: str | Path | None = DEFAULT_PM25_URL,
    broadband_coverage_source: str | Path | None = DEFAULT_BROADBAND_COVERAGE_URL,
    broadband_performance_source: str | Path | None = DEFAULT_BROADBAND_PERFORMANCE_URL,
    cache_dir: Path | None = None,
    client: httpx.Client | None = None,
) -> tuple[NeighbourhoodTable, dict[str, int]]:
    """Build an LCMN v1 NeighbourhoodTable for target H3 Res-9 hexes.

    Args:
        target_hexes: Target H3 Res-9 integer cell indices.
        council_tax_source: MHCLG Council Tax ODS/CSV path or URL (or None).
        onspd_path: Optional ONSPD CSV/ZIP/Parquet path.
        osm_path: Optional OSM PBF/XML path.
        no2_source: Defra PCM NO2 CSV path or URL (or None).
        pm25_source: Defra PCM PM2.5 CSV path or URL (or None).
        broadband_coverage_source: Ofcom coverage ZIP/CSV path or URL.
        broadband_performance_source: Ofcom performance ZIP/CSV path or URL.
        cache_dir: Optional local cache directory for remote downloads.
        client: Optional httpx.Client for dependency injection.

    Returns:
        Tuple of `(NeighbourhoodTable, coverage_stats)`.
    """
    sorted_hexes = sorted(set(target_hexes))
    if len(sorted_hexes) > MAX_HEXES:
        raise ValueError(f"Target hex grid exceeds LCMN maximum {MAX_HEXES}")
    for cell in sorted_hexes:
        if not _is_int(cell) or not _is_valid_h3_int(cell):
            raise ValueError(f"Invalid H3 Res-9 cell in target hex grid: {cell!r}")

    stats = {
        k: 0
        for k in (
            "borough_hexes",
            "council_tax_hexes",
            "park_hexes",
            "supermarket_hexes",
            "gym_hexes",
            "broadband_hexes",
            "air_quality_hexes",
        )
    }
    if not sorted_hexes:
        return NeighbourhoodTable.empty(), stats

    postcodes = load_onspd_postcodes(onspd_path) if onspd_path is not None else []
    pc_grid = _build_point_grid(
        ((p.lat, p.lon, p) for p in postcodes), POSTCODE_MAX_DIST_M
    )

    def _should_load(src: str | Path | None) -> bool:
        return src is not None and (onspd_path is not None or not _is_http_url(src))

    council_tax = (
        load_council_tax(council_tax_source, cache_dir=cache_dir, client=client)
        if council_tax_source is not None and _should_load(council_tax_source)
        else {}
    )
    amenities = extract_osm_amenities(osm_path) if osm_path is not None else None
    park_grid = _build_point_grid(
        ((p[0], p[1], None) for p in (amenities.park_points if amenities else ())),
        OSM_MAX_DIST_M,
    )
    super_grid = _build_point_grid(
        (
            (p[0], p[1], None)
            for p in (amenities.supermarket_points if amenities else ())
        ),
        OSM_MAX_DIST_M,
    )
    gym_grid = _build_point_grid(
        ((p[0], p[1], None) for p in (amenities.gym_points if amenities else ())),
        OSM_MAX_DIST_M,
    )
    park_polys = amenities.park_polygons if amenities else ()

    no2_grid = _build_point_grid(
        load_defra_pcm_grid(no2_source, cache_dir=cache_dir, client=client)
        if no2_source is not None
        else (),
        DEFRA_MAX_DIST_M,
    )
    pm25_grid = _build_point_grid(
        load_defra_pcm_grid(pm25_source, cache_dir=cache_dir, client=client)
        if pm25_source is not None
        else (),
        DEFRA_MAX_DIST_M,
    )

    gig_by_pc = (
        load_ofcom_broadband_coverage(
            broadband_coverage_source, cache_dir=cache_dir, client=client
        )
        if broadband_coverage_source is not None
        and _should_load(broadband_coverage_source)
        else {}
    )
    spd_by_pc = (
        load_ofcom_broadband_performance(
            broadband_performance_source, cache_dir=cache_dir, client=client
        )
        if broadband_performance_source is not None
        and _should_load(broadband_performance_source)
        else {}
    )

    target_set = set(sorted_hexes)
    hex_gigs: dict[int, list[float]] = defaultdict(list)
    hex_spds: dict[int, list[float]] = defaultdict(list)
    bb_gig_grid: _SpatialPointGrid[float] = _SpatialPointGrid(BROADBAND_FALLBACK_DIST_M)
    bb_spd_grid: _SpatialPointGrid[float] = _SpatialPointGrid(BROADBAND_FALLBACK_DIST_M)
    for pc in postcodes:
        if not (gig_by_pc or spd_by_pc):
            break
        cell = h3_int.latlng_to_cell(pc.lat, pc.lon, H3_RESOLUTION)
        if (gig := gig_by_pc.get(pc.postcode_norm)) is not None:
            bb_gig_grid.add(pc.lat, pc.lon, gig)
            if cell in target_set:
                hex_gigs[cell].append(gig)
        if (spd := spd_by_pc.get(pc.postcode_norm)) is not None:
            bb_spd_grid.add(pc.lat, pc.lon, spd)
            if cell in target_set:
                hex_spds[cell].append(spd)

    raw_b: list[str] = []
    raw_o: list[str] = []
    ct_vals: list[int] = []
    park_m: list[int] = []
    super_m: list[int] = []
    gym_m: list[int] = []
    gig_p: list[int] = []
    med_s: list[int] = []
    no2_v: list[int] = []
    pm25_v: list[int] = []

    for cell in sorted_hexes:
        lat, lon = h3_int.cell_to_latlng(cell)
        borough = outcode = ""
        ct_gbp = 0
        if (npc := pc_grid.nearest(lat, lon)) is not None:
            outcode = npc[1].outcode
            if npc[1].borough_name is not None:
                borough = npc[1].borough_name
                stats["borough_hexes"] += 1
                ct_gbp = council_tax.get(borough, 0)
                stats["council_tax_hexes"] += int(ct_gbp > 0)
        raw_b.append(borough)
        raw_o.append(outcode)
        ct_vals.append(ct_gbp)

        in_park = any(
            poly.min_lat <= lat <= poly.max_lat
            and poly.min_lon <= lon <= poly.max_lon
            and _point_in_ring(lat, lon, poly.outer_ring)
            and not any(_point_in_ring(lat, lon, hole) for hole in poly.inner_rings)
            for poly in park_polys
        )
        if in_park:
            park_m.append(0)
            stats["park_hexes"] += 1
        elif (np := park_grid.nearest(lat, lon)) is not None:
            park_m.append(_distance_to_walk_mins(np[0]))
            stats["park_hexes"] += 1
        else:
            park_m.append(NO_DATA_U8)

        for grid, dest, skey in (
            (super_grid, super_m, "supermarket_hexes"),
            (gym_grid, gym_m, "gym_hexes"),
        ):
            if (hit := grid.nearest(lat, lon)) is not None:
                dest.append(_distance_to_walk_mins(hit[0]))
                stats[skey] += 1
            else:
                dest.append(NO_DATA_U8)

        gv = (
            statistics.fmean(hex_gigs[cell])
            if cell in hex_gigs
            else (fg[1] if (fg := bb_gig_grid.nearest(lat, lon)) is not None else None)
        )
        sv = (
            float(statistics.median(hex_spds[cell]))
            if cell in hex_spds
            else (fs[1] if (fs := bb_spd_grid.nearest(lat, lon)) is not None else None)
        )
        eg = min(MAX_GIGABIT_PCT, max(0, round(gv))) if gv is not None else NO_DATA_U8
        es = min(U16_MAX, max(0, round(sv))) if sv is not None else 0
        gig_p.append(eg)
        med_s.append(es)
        stats["broadband_hexes"] += int(eg != NO_DATA_U8 or es > 0)

        n2 = no2_grid.nearest(lat, lon)
        p25 = pm25_grid.nearest(lat, lon)
        n2_x10 = min(U16_MAX, max(0, round(n2[1] * 10.0))) if n2 is not None else 0
        p25_x10 = min(U16_MAX, max(0, round(p25[1] * 10.0))) if p25 is not None else 0
        no2_v.append(n2_x10)
        pm25_v.append(p25_x10)
        stats["air_quality_hexes"] += int(n2_x10 > 0 or p25_x10 > 0)

    string_table = ("", *sorted({s for s in (*raw_b, *raw_o) if s}))
    st_idx = {s: i for i, s in enumerate(string_table)}
    return (
        NeighbourhoodTable(
            tuple(sorted_hexes),
            tuple(st_idx[s] for s in raw_b),
            tuple(st_idx[s] for s in raw_o),
            tuple(ct_vals),
            tuple(park_m),
            tuple(super_m),
            tuple(gym_m),
            tuple(gig_p),
            tuple(med_s),
            tuple(no2_v),
            tuple(pm25_v),
            string_table,
        ),
        stats,
    )


def build_neighbourhood_snapshot(
    *,
    out_path: Path,
    walks_path: Path | None = None,
    buses_walks_path: Path | None = None,
    cycles_walks_path: Path | None = None,
    target_hexes: Iterable[int] | None = None,
    council_tax_source: str | Path | None = DEFAULT_COUNCIL_TAX_URL,
    onspd_path: Path | None = None,
    osm_path: Path | None = None,
    no2_source: str | Path | None = DEFAULT_NO2_URL,
    pm25_source: str | Path | None = DEFAULT_PM25_URL,
    broadband_coverage_source: str | Path | None = DEFAULT_BROADBAND_COVERAGE_URL,
    broadband_performance_source: str | Path | None = DEFAULT_BROADBAND_PERFORMANCE_URL,
    cache_dir: Path | None = None,
    parquet_out_path: Path | None = None,
    client: httpx.Client | None = None,
) -> NeighbourhoodBuildResult:
    """Build and atomically write an LCMN v1 `neighbourhood.bin` snapshot.

    Args:
        out_path: Destination path for `neighbourhood.bin`.
        walks_path: Path to `h3_walks.bin` or hex filter file.
        buses_walks_path: Optional `h3_walks_buses.bin` unioned with walks.
        cycles_walks_path: Optional `h3_cycles.bin` unioned with walks.
        target_hexes: Optional explicit H3 Res-9 integer indices.
        council_tax_source: Council Tax ODS/CSV path or URL (or None).
        onspd_path: Optional ONSPD CSV/ZIP/Parquet path.
        osm_path: Optional OSM PBF/XML path.
        no2_source: Defra PCM NO2 CSV path or URL (or None).
        pm25_source: Defra PCM PM2.5 CSV path or URL (or None).
        broadband_coverage_source: Ofcom coverage ZIP/CSV path or URL.
        broadband_performance_source: Ofcom performance ZIP/CSV path or URL.
        cache_dir: Optional directory for caching remote downloads.
        parquet_out_path: Optional ZSTD Parquet inspection output path.
        client: Optional httpx.Client for dependency injection.

    Returns:
        NeighbourhoodBuildResult with byte count and per-layer coverage.
    """
    if (walks_path is None) == (target_hexes is None):
        raise ValueError("Provide exactly one of walks_path or target_hexes")
    if parquet_out_path is not None and _is_same_file(out_path, parquet_out_path):
        raise ValueError("Binary and Parquet output paths must be different")

    local_inputs = [
        p
        for p in (walks_path, buses_walks_path, cycles_walks_path, onspd_path, osm_path)
        if p is not None
    ] + [
        Path(s)
        for s in (
            council_tax_source,
            no2_source,
            pm25_source,
            broadband_coverage_source,
            broadband_performance_source,
        )
        if s is not None and not _is_http_url(s)
    ]
    for output in (out_path, parquet_out_path):
        if output is None:
            continue
        if output.is_dir():
            raise ValueError(f"Neighbourhood output path is a directory: {output}")
        if any(_is_same_file(output, src) for src in local_inputs):
            raise ValueError(f"Output path would overwrite an input: {output}")

    if target_hexes is not None:
        hex_union = set(target_hexes)
    else:
        assert walks_path is not None
        hex_union = read_hex_filter(walks_path)
        for extra in (buses_walks_path, cycles_walks_path):
            if extra is not None:
                hex_union.update(read_hex_filter(extra))

    table, stats = build_neighbourhood_table(
        target_hexes=hex_union,
        council_tax_source=council_tax_source,
        onspd_path=onspd_path,
        osm_path=osm_path,
        no2_source=no2_source,
        pm25_source=pm25_source,
        broadband_coverage_source=broadband_coverage_source,
        broadband_performance_source=broadband_performance_source,
        cache_dir=cache_dir,
        client=client,
    )
    payload = serialize_neighbourhood_binary(table)
    with _staged_output(out_path) as staged_bin:
        staged_bin.write_bytes(payload)
        if parquet_out_path is not None:
            _write_parquet_atomic(table.to_dataframe(), parquet_out_path)

    return NeighbourhoodBuildResult(
        table=table,
        out_path=out_path,
        parquet_path=parquet_out_path,
        bytes_written=len(payload),
        total_hexes=table.num_hexes,
        **stats,
    )


def _run_neighbourhood_build(args: argparse.Namespace) -> int:
    """Execute the `commute-etl neighbourhood build` CLI subcommand."""
    try:
        res = build_neighbourhood_snapshot(
            out_path=args.output,
            walks_path=args.walks_bin,
            buses_walks_path=args.buses_walks_bin,
            cycles_walks_path=args.cycles_walks_bin,
            council_tax_source=args.council_tax_source,
            onspd_path=args.onspd_path,
            osm_path=args.osm_path,
            no2_source=args.no2_source,
            pm25_source=args.pm25_source,
            broadband_coverage_source=args.broadband_coverage_source,
            broadband_performance_source=args.broadband_performance_source,
            cache_dir=args.cache_dir,
            parquet_out_path=args.parquet_output,
        )
    except (ValueError, pl.exceptions.PolarsError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    except (OSError, NeighbourhoodSourceError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    msg = (
        f"Built {res.out_path}: {res.total_hexes} hexes "
        f"(borough={res.borough_hexes}, ct={res.council_tax_hexes}, "
        f"park={res.park_hexes}, super={res.supermarket_hexes}, "
        f"gym={res.gym_hexes}, bb={res.broadband_hexes}, "
        f"aq={res.air_quality_hexes}, {res.bytes_written} bytes)"
    )
    if res.parquet_path is not None:
        msg += f", parquet -> {res.parquet_path}"
    print(msg)
    return 0


def register_neighbourhood_commands(subparsers: Any) -> None:
    """Register the `neighbourhood` subcommand group on the top-level CLI.

    Args:
        subparsers: Subparsers action from ArgumentParser.add_subparsers.
    """
    nb = subparsers.add_parser(
        "neighbourhood",
        help="Build H3 Res-9 Greater London neighbourhood snapshots.",
    )
    nb.set_defaults(handler=lambda _args: (nb.print_help(), 0)[1])
    p = nb.add_subparsers(dest="neighbourhood_command").add_parser(
        "build",
        help="Build neighbourhood.bin (LCMN v1) from public London datasets.",
    )
    p.add_argument("--walks-bin", type=Path, required=True, help="Input h3_walks.bin.")
    p.add_argument(
        "--buses-walks-bin", type=Path, default=None, help="Optional bus walks."
    )
    p.add_argument(
        "--cycles-walks-bin", type=Path, default=None, help="Optional cycle walks."
    )
    p.add_argument(
        "--output", type=Path, required=True, help="Output neighbourhood.bin."
    )
    p.add_argument(
        "--parquet-output", type=Path, default=None, help="Optional Parquet path."
    )
    p.add_argument(
        "--council-tax-source",
        type=str,
        default=DEFAULT_COUNCIL_TAX_URL,
        help="Council Tax ODS/CSV or URL.",
    )
    p.add_argument("--onspd-path", type=Path, default=None, help="Optional ONSPD file.")
    p.add_argument("--osm-path", type=Path, default=None, help="Optional OSM PBF/XML.")
    p.add_argument(
        "--no2-source", type=str, default=DEFAULT_NO2_URL, help="Defra NO2 CSV/URL."
    )
    p.add_argument(
        "--pm25-source", type=str, default=DEFAULT_PM25_URL, help="Defra PM2.5 CSV/URL."
    )
    p.add_argument(
        "--broadband-coverage-source",
        type=str,
        default=DEFAULT_BROADBAND_COVERAGE_URL,
        help="Ofcom coverage ZIP/CSV/URL.",
    )
    p.add_argument(
        "--broadband-performance-source",
        type=str,
        default=DEFAULT_BROADBAND_PERFORMANCE_URL,
        help="Ofcom performance ZIP/CSV/URL.",
    )
    p.add_argument(
        "--cache-dir", type=Path, default=None, help="Optional download cache."
    )
    p.set_defaults(handler=_run_neighbourhood_build)
