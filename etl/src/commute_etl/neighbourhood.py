"""Neighbourhood data for London and nearby towns to H3 Res-9 ETL (LCMN v8)."""

from __future__ import annotations

import argparse
import csv
import hashlib
import io
import logging
import math
import os
import posixpath
import re
import shutil
import statistics
import struct
import sys
import tempfile
import unicodedata
import urllib.parse
import xml.etree.ElementTree as ET
import zipfile
import zlib
from collections import Counter, defaultdict
from collections.abc import Callable, Collection, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, replace
from decimal import ROUND_HALF_EVEN, Decimal, InvalidOperation
from functools import partial
from itertools import accumulate
from pathlib import Path
from typing import IO, Any, NamedTuple

import httpx
import osmium
import polars as pl
from h3.api import basic_int as h3_int

from commute_etl.crime import GREATER_LONDON_LOCAL_AUTHORITIES
from commute_etl.crs import osgb_to_wgs84
from commute_etl.green_space import green_space_shares
from commute_etl.housing_prep import (
    DEFAULT_LONDON_BBOX,
    BBox,
    _filename_from_url,
    _has_parquet_magic,
    _read_parquet_file,
    _select_onspd_zip_members,
    download_file,
)
from commute_etl.nhs import (
    GP_BRANCHES_URL,
    GP_PRACTICES_URL,
    HOSPITALS_URL,
    NhsLists,
    parse_gp_branches,
    parse_gp_practices,
    parse_hospitals,
)
from commute_etl.noise_flood import load_noise_flood
from commute_etl.places import (
    NUM_NEAREST,
    SCHOOL_PHASES,
    Place,
    PlaceTable,
    clean_name,
    osm_place,
    serialize_places,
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
from commute_etl.thames import crossing_distance_m, is_south_of_thames
from commute_etl.walks import MAX_HEXES, haversine_m

logger = logging.getLogger(__name__)

NEIGHBOURHOOD_BIN_MAGIC = b"LCMN"
NEIGHBOURHOOD_BIN_VERSION_V1 = 1
NEIGHBOURHOOD_BIN_VERSION_V2 = 2
NEIGHBOURHOOD_BIN_VERSION_V3 = 3
NEIGHBOURHOOD_BIN_VERSION_V4 = 4
NEIGHBOURHOOD_BIN_VERSION_V5 = 5
NEIGHBOURHOOD_BIN_VERSION_V6 = 6
NEIGHBOURHOOD_BIN_VERSION_V7 = 7
NEIGHBOURHOOD_BIN_VERSION_V8 = 8
NEIGHBOURHOOD_BIN_VERSION = NEIGHBOURHOOD_BIN_VERSION_V8
NEIGHBOURHOOD_BIN_FLAGS = 0
NEIGHBOURHOOD_HEADER_STRUCT = struct.Struct("<4sHHII")
NEIGHBOURHOOD_HEADER_SIZE = NEIGHBOURHOOD_HEADER_STRUCT.size
NEIGHBOURHOOD_BYTES_PER_HEX_V1 = 24
NEIGHBOURHOOD_BYTES_PER_HEX_V2 = 27
NEIGHBOURHOOD_BYTES_PER_HEX_V3 = 35
NEIGHBOURHOOD_BYTES_PER_HEX_V4 = 37
NEIGHBOURHOOD_BYTES_PER_HEX_V5 = 38
NEIGHBOURHOOD_BYTES_PER_HEX_V6 = 40
NEIGHBOURHOOD_BYTES_PER_HEX_V7 = 46
NEIGHBOURHOOD_BYTES_PER_HEX_V8 = 47
NEIGHBOURHOOD_BYTES_PER_HEX = NEIGHBOURHOOD_BYTES_PER_HEX_V8
_BYTES_PER_HEX_BY_VERSION: dict[int, int] = {
    NEIGHBOURHOOD_BIN_VERSION_V1: NEIGHBOURHOOD_BYTES_PER_HEX_V1,
    NEIGHBOURHOOD_BIN_VERSION_V2: NEIGHBOURHOOD_BYTES_PER_HEX_V2,
    NEIGHBOURHOOD_BIN_VERSION_V3: NEIGHBOURHOOD_BYTES_PER_HEX_V3,
    NEIGHBOURHOOD_BIN_VERSION_V4: NEIGHBOURHOOD_BYTES_PER_HEX_V4,
    NEIGHBOURHOOD_BIN_VERSION_V5: NEIGHBOURHOOD_BYTES_PER_HEX_V5,
    NEIGHBOURHOOD_BIN_VERSION_V6: NEIGHBOURHOOD_BYTES_PER_HEX_V6,
    NEIGHBOURHOOD_BIN_VERSION_V7: NEIGHBOURHOOD_BYTES_PER_HEX_V7,
    NEIGHBOURHOOD_BIN_VERSION_V8: NEIGHBOURHOOD_BYTES_PER_HEX_V8,
}
NEIGHBOURHOOD_BIN_SUPPORTED_VERSIONS: frozenset[int] = frozenset(
    _BYTES_PER_HEX_BY_VERSION
)
NO_DATA_U8 = 255
NO_DATA_U16 = 65_535
MAX_WALK_MINS_U8 = 254

# Published each March, and sometimes corrected in May:
# https://www.gov.uk/government/collections/council-tax-statistics
# Check again by 2027-04-10: council tax link
DEFAULT_COUNCIL_TAX_URL = (
    "https://assets.publishing.service.gov.uk/media/"
    "6a02eeeccd2e0e8b5b20b449/Table_10_2026-27.ods"
)
# Defra published 2025 only as map files, from a new model, in October 2026:
# https://uk-air.defra.gov.uk/data/pcm-data
# Check again by 2027-10-31: air quality links
DEFAULT_NO2_URL = "https://uk-air.defra.gov.uk/datastore/pcm/mapno22024.csv"
DEFAULT_PM25_URL = "https://uk-air.defra.gov.uk/datastore/pcm/mappm252024g.csv"
# Published each December, with an update each May:
# https://www.ofcom.org.uk/phones-and-broadband/coverage-and-speeds/infrastructure-research
# If the download fails, the weekly refresh keeps the published figures.
# Check again by 2027-05-31: broadband link, then publish from your own machine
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
# ONSPD November 2026 UK CSV is 1.48 GB uncompressed; cap at 2 GiB.
MAX_ONSPD_CSV_BYTES = 2 * 1024 * 1024 * 1024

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
        "CM",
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
        "TN",
        "TW",
        "UB",
        "W",
        "WC",
        "WD",
    }
)

PARK_MIN_AREA_M2, PARK_SAMPLE_STEP_M = 20_000.0, 100.0
OSM_MAX_DIST_M, DEFRA_MAX_DIST_M = 5_000.0, 1_500.0
GP_BRANCH_CONFIRM_DIST_M = 150.0
POSTCODE_MAX_DIST_M, BROADBAND_FALLBACK_DIST_M = 1_500.0, 500.0
WALK_DETOUR_FACTOR, WALK_SPEED_MPM = 1.25, 75.0
# How far away a walk still rounds down to 15 minutes.
GOING_OUT_MAX_DIST_M = 15.5 * WALK_SPEED_MPM / WALK_DETOUR_FACTOR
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
    "school_walk_mins": pl.UInt8(),
    "gp_walk_mins": pl.UInt8(),
    "hospital_walk_mins": pl.UInt8(),
    "school_good_primary_walk_mins": pl.UInt8(),
    "school_good_secondary_walk_mins": pl.UInt8(),
    "school_outstanding_walk_mins": pl.UInt8(),
    "school_outstanding_primary_walk_mins": pl.UInt8(),
    "school_outstanding_secondary_walk_mins": pl.UInt8(),
    "school_expected_walk_mins": pl.UInt8(),
    "school_expected_primary_walk_mins": pl.UInt8(),
    "school_expected_secondary_walk_mins": pl.UInt8(),
    "noise_db": pl.UInt8(),
    "flood_pct": pl.UInt8(),
    "convenience_walk_mins": pl.UInt8(),
    "broadband_100_pct": pl.UInt8(),
    "broadband_30_pct": pl.UInt8(),
    "pubs_within_15_mins": pl.UInt16(),
    "restaurants_within_15_mins": pl.UInt16(),
    "cafes_within_15_mins": pl.UInt16(),
    "green_space_pct": pl.UInt8(),
}
# Map each v3 column, in file order, to its (minimum rating, school type). The
# v2 `school_walk_mins` column already covers Good or better of any type.
_SCHOOL_V3_COLUMNS: dict[str, tuple[str, str | None]] = {
    "school_good_primary_walk_mins": ("good", "primary"),
    "school_good_secondary_walk_mins": ("good", "secondary"),
    "school_outstanding_walk_mins": ("outstanding", None),
    "school_outstanding_primary_walk_mins": ("outstanding", "primary"),
    "school_outstanding_secondary_walk_mins": ("outstanding", "secondary"),
    "school_expected_walk_mins": ("expected", None),
    "school_expected_primary_walk_mins": ("expected", "primary"),
    "school_expected_secondary_walk_mins": ("expected", "secondary"),
}
_V2_WALK_COLUMNS = ("school_walk_mins", "gp_walk_mins", "hospital_walk_mins")
# Typical road and rail noise in dB Lden (0 means below 40), and the
# percentage of land with at least a 1 in 100 chance of flooding each year.
_V4_COLUMNS = ("noise_db", "flood_pct")
# From v5, `supermarket_walk_mins` only counts the big shops of major chains.
_V5_COLUMNS = ("convenience_walk_mins",)
# Homes and businesses that can get 100 Mbps and 30 Mbps, like `gigabit_pct`.
_V6_COLUMNS = ("broadband_100_pct", "broadband_30_pct")
# Counts of places to eat or drink. Soho has more than fit in one byte.
_V7_COLUMNS = (
    "pubs_within_15_mins",
    "restaurants_within_15_mins",
    "cafes_within_15_mins",
)
# Share of the land within a 15-minute walk that is public green space.
_V8_COLUMNS = ("green_space_pct",)
_AFTER_V2_COLUMNS = (
    *_SCHOOL_V3_COLUMNS,
    *_V4_COLUMNS,
    *_V5_COLUMNS,
    *_V6_COLUMNS,
    *_V7_COLUMNS,
    *_V8_COLUMNS,
)
# What an area without a figure has in each column that later versions added.
_NO_DATA_BY_COLUMN: dict[str, int] = {
    name: NO_DATA_U16 if name in _V7_COLUMNS else NO_DATA_U8
    for name in (*_V2_WALK_COLUMNS, *_AFTER_V2_COLUMNS)
}

# Match English councils that set council tax: unitary authorities, districts,
# metropolitan boroughs and London boroughs.
_COUNCIL_CODE_RE = re.compile(r"E0[6-9]\d{6}")
_BOROUGH_BY_LOWER = {name.lower(): name for name in GREATER_LONDON_LOCAL_AUTHORITIES}
_OUTCODE_RE = re.compile(r"^[A-Z]{1,2}\d[A-Z\d]?$")
_POSTCODE_AREA_RE = re.compile(r"^([A-Z]{1,2})\d")
_OFCOM_AREA_FILE_RE = re.compile(r"_([A-Z]{1,2})\.csv$", re.IGNORECASE)
_OFCOM_RES_TOKEN_RE = re.compile(r"(?:^|[_\-/])res(?:$|[_\-/.])", re.IGNORECASE)
_GYM_KEYWORD_RE = re.compile(r"\b(?:gym|fitness|weightlifting)\b", re.IGNORECASE)
_BOROUGH_PREFIX_RE = re.compile(
    r"^(?:london\s+borough\s+of|royal\s+borough\s+of|borough\s+of)\s+", re.IGNORECASE
)
_WHITESPACE_RE = re.compile(r"\s+")
_ODS_TABLE_NS = "{urn:oasis:names:tc:opendocument:xmlns:table:1.0}"
_ODS_TEXT_NS = "{urn:oasis:names:tc:opendocument:xmlns:text:1.0}"
_ODS_OFFICE_NS = "{urn:oasis:names:tc:opendocument:xmlns:office:1.0}"
_PARSE_ERRORS: tuple[type[BaseException], ...] = (
    zipfile.BadZipFile,
    ET.ParseError,
    csv.Error,
    UnicodeDecodeError,
    ValueError,
    zlib.error,
    RuntimeError,
)
_COL_UNPACK_SPECS_V1: tuple[tuple[str, int], ...] = (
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
_COL_UNPACK_SPECS_V2_EXTRA: tuple[tuple[str, int], ...] = (
    ("B", 1),
    ("B", 1),
    ("B", 1),
)
_COL_UNPACK_SPECS: tuple[tuple[str, int], ...] = (
    *_COL_UNPACK_SPECS_V1,
    *_COL_UNPACK_SPECS_V2_EXTRA,
    *(("H", 2) if name in _V7_COLUMNS else ("B", 1) for name in _AFTER_V2_COLUMNS),
)
# Later versions only append columns, so each version reads a prefix.
_NUM_COLS_BY_VERSION: dict[int, int] = dict(
    enumerate(
        accumulate(
            len(columns)
            for columns in (
                _COL_UNPACK_SPECS_V1,
                _V2_WALK_COLUMNS,
                _SCHOOL_V3_COLUMNS,
                _V4_COLUMNS,
                _V5_COLUMNS,
                _V6_COLUMNS,
                _V7_COLUMNS,
                _V8_COLUMNS,
            )
        ),
        start=NEIGHBOURHOOD_BIN_VERSION_V1,
    )
)
_OFSTED_GOOD_VALUES: frozenset[str] = frozenset({"1", "2", "outstanding", "good"})
_OFSTED_QUALITY_GOOD_VALUES: frozenset[str] = frozenset(
    {"1", "2", "outstanding", "good", "exceptional", "strong standard"}
)
_OFSTED_UNJUDGED_VALUES: frozenset[str] = frozenset(
    {
        "",
        "not judged",
        "not applicable",
        "n/a",
        "na",
        "null",
        "none",
        "-",
        "8",
        "9",
    }
)
_OFSTED_UNGRADED_GOOD_EXACT: frozenset[str] = frozenset(
    {"standards maintained", "improved significantly"}
)
_OFSTED_UNGRADED_GOOD_PREFIXES: tuple[str, ...] = (
    "school remains good",
    "school remains outstanding",
)
_OFSTED_OUTSTANDING_VALUES: frozenset[str] = frozenset(
    {"1", "outstanding", "exceptional"}
)
# Ofsted files all-through schools and sixth forms under Secondary, so use the
# youngest age to tell them apart. Junior schools start at 7.
_MAX_PRIMARY_START_AGE = 7
_SIXTH_FORM_START_AGE = 16
_USUAL_SECONDARY_START_AGE = 11
_OFSTED_PLACEMENT_PHASES = frozenset({"special", "alternative provision"})
_OFSTED_PHASES = _OFSTED_PLACEMENT_PHASES | {"nursery", "primary", "secondary"}
# A cut-off file can keep enough London schools, so count all 21,920 rows too.
_MIN_NEWEST_OFSTED_ROWS = 20_000
# The November 2026 file has 5,043 schools, of which the rarest kind,
# Outstanding, has 797. Far fewer means the layout changed.
_MIN_NEWEST_SCHOOLS = 4_400
_MIN_NEWEST_SCHOOLS_PER_KIND = 300


class _UnsetColumn(tuple[int, ...]):
    """Distinct empty tuple subclass marking an omitted column default."""


_UNSET_COLUMN: tuple[int, ...] = _UnsetColumn()


class NeighbourhoodSourceError(RuntimeError):
    """Raised when a remote neighbourhood data source fails or is invalid."""


@dataclass(frozen=True, slots=True)
class NeighbourhoodTable:
    """In-memory LCMN v8 H3 Res-9 neighbourhood snapshot table."""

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
    school_walk_mins: tuple[int, ...] = _UNSET_COLUMN
    gp_walk_mins: tuple[int, ...] = _UNSET_COLUMN
    hospital_walk_mins: tuple[int, ...] = _UNSET_COLUMN
    string_table: tuple[str, ...] = ("",)
    school_good_primary_walk_mins: tuple[int, ...] = _UNSET_COLUMN
    school_good_secondary_walk_mins: tuple[int, ...] = _UNSET_COLUMN
    school_outstanding_walk_mins: tuple[int, ...] = _UNSET_COLUMN
    school_outstanding_primary_walk_mins: tuple[int, ...] = _UNSET_COLUMN
    school_outstanding_secondary_walk_mins: tuple[int, ...] = _UNSET_COLUMN
    school_expected_walk_mins: tuple[int, ...] = _UNSET_COLUMN
    school_expected_primary_walk_mins: tuple[int, ...] = _UNSET_COLUMN
    school_expected_secondary_walk_mins: tuple[int, ...] = _UNSET_COLUMN
    noise_db: tuple[int, ...] = _UNSET_COLUMN
    flood_pct: tuple[int, ...] = _UNSET_COLUMN
    convenience_walk_mins: tuple[int, ...] = _UNSET_COLUMN
    broadband_100_pct: tuple[int, ...] = _UNSET_COLUMN
    broadband_30_pct: tuple[int, ...] = _UNSET_COLUMN
    pubs_within_15_mins: tuple[int, ...] = _UNSET_COLUMN
    restaurants_within_15_mins: tuple[int, ...] = _UNSET_COLUMN
    cafes_within_15_mins: tuple[int, ...] = _UNSET_COLUMN
    green_space_pct: tuple[int, ...] = _UNSET_COLUMN

    def __post_init__(self) -> None:
        """Fill omitted later columns with their no-data value."""
        for name, no_data in _NO_DATA_BY_COLUMN.items():
            if getattr(self, name) is _UNSET_COLUMN:
                object.__setattr__(self, name, (no_data,) * len(self.hex_h3_indices))

    @classmethod
    def empty(cls) -> NeighbourhoodTable:
        """Return a valid 0-hex LCMN NeighbourhoodTable."""
        return cls((), (), (), (), (), (), (), (), (), (), ())

    @property
    def num_hexes(self) -> int:
        """Return total number of H3 cells stored in the table."""
        return len(self.hex_h3_indices)

    def to_dataframe(self) -> pl.DataFrame:
        """Convert the neighbourhood table into a decoded Polars DataFrame."""
        if not self.hex_h3_indices:
            return pl.DataFrame(schema=NEIGHBOURHOOD_SCHEMA)
        strings = self.string_table
        return pl.DataFrame(
            {
                "hex_h3": self.hex_h3_indices,
                "borough_name": [strings[idx] for idx in self.borough_name_idx],
                "outcode": [strings[idx] for idx in self.outcode_idx],
                "council_tax_band_d_gbp": self.council_tax_band_d_gbp,
                "park_walk_mins": self.park_walk_mins,
                "supermarket_walk_mins": self.supermarket_walk_mins,
                "gym_walk_mins": self.gym_walk_mins,
                "gigabit_pct": self.gigabit_pct,
                "median_download_mbps": self.median_download_mbps,
                "no2_ugm3_x10": self.no2_ugm3_x10,
                "pm25_ugm3_x10": self.pm25_ugm3_x10,
                "school_walk_mins": self.school_walk_mins,
                "gp_walk_mins": self.gp_walk_mins,
                "hospital_walk_mins": self.hospital_walk_mins,
                **{name: getattr(self, name) for name in _AFTER_V2_COLUMNS},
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
    school_hexes: int = 0
    gp_hexes: int = 0
    hospital_hexes: int = 0


@dataclass(frozen=True, slots=True)
class ParkPolygon:
    """Major park outer ring with bounding box and optional interior holes."""

    min_lat: float
    max_lat: float
    min_lon: float
    max_lon: float
    outer_ring: tuple[tuple[float, float], ...]
    inner_rings: tuple[tuple[tuple[float, float], ...], ...]
    place: Place
    # Shared by the parts of a park that is mapped as one.
    osm_id: int


@dataclass(frozen=True, slots=True)
class OsmAmenities:
    """Extracted OSM amenities and major parks, with park edge points."""

    park_points: tuple[tuple[float, float, Place], ...]
    park_polygons: tuple[ParkPolygon, ...]
    supermarkets: tuple[Place, ...]
    convenience_stores: tuple[Place, ...]
    gyms: tuple[Place, ...]
    gps: tuple[Place, ...] = ()
    # Where each place to eat or drink is, and the column that counts it.
    going_out: tuple[tuple[float, float, str], ...] = ()


@dataclass(frozen=True, slots=True)
class _PostcodeRow:
    """Normalised postcode centroid and geography attributes."""

    postcode_norm: str
    outcode: str
    lat: float
    lon: float
    borough_name: str | None
    lad_code: str | None = None
    ended: bool = False


class _Authority(NamedTuple):
    """A council that sets council tax, with its average Band D bill."""

    code: str
    name: str
    band_d_gbp: int


class _SpatialPointGrid[T]:
    """Lightweight 2D angular bucket index for bounded nearest-point lookup."""

    def __init__(self, max_dist_m: float, *, thames_aware: bool = False) -> None:
        self._max_dist_m = max_dist_m
        self._thames_aware = thames_aware
        self._lat_step = math.degrees(max(max_dist_m, 1.0) / _EARTH_RADIUS_M)
        # Widen longitude buckets conservatively for up to 53.9 deg N.
        self._lon_step = self._lat_step * 1.7
        self._buckets: dict[tuple[int, int], list[tuple[float, float, bool, T]]] = (
            defaultdict(list)
        )

    def add(self, lat: float, lon: float, payload: T) -> None:
        """Insert a point and payload into the spatial grid."""
        south = is_south_of_thames(lat, lon) if self._thames_aware else False
        self._buckets[
            (math.floor(lat / self._lat_step), math.floor(lon / self._lon_step))
        ].append((lat, lon, south, payload))

    def payloads(self) -> list[T]:
        """Return every payload, in the order added for those at one point."""
        return [payload for points in self._buckets.values() for *_, payload in points]

    def nearest_each(self, lat: float, lon: float) -> list[tuple[T, float]]:
        """Return each payload in range with its distance, nearest first."""
        gx, gy = math.floor(lat / self._lat_step), math.floor(lon / self._lon_step)
        query_south = is_south_of_thames(lat, lon) if self._thames_aware else False
        best: dict[T, float] = {}
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for p_lat, p_lon, p_south, payload in self._buckets.get(
                    (gx + dx, gy + dy), ()
                ):
                    limit = best.get(payload, self._max_dist_m)
                    dist = haversine_m(lat, lon, p_lat, p_lon)
                    if dist > limit:
                        continue
                    if self._thames_aware and p_south != query_south:
                        dist = crossing_distance_m(lat, lon, p_lat, p_lon)
                        if dist > limit:
                            continue
                    # Move it to the end, as `nearest` prefers later points.
                    best.pop(payload, None)
                    best[payload] = dist
        return sorted(reversed(best.items()), key=lambda item: item[1])

    def nearest(self, lat: float, lon: float) -> tuple[float, T] | None:
        """Return `(distance_m, payload)` for the closest point in range."""
        if not self._buckets:
            return None
        gx, gy = math.floor(lat / self._lat_step), math.floor(lon / self._lon_step)
        query_south = is_south_of_thames(lat, lon) if self._thames_aware else False
        best: tuple[float, T] | None = None
        best_dist = self._max_dist_m
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for p_lat, p_lon, p_south, payload in self._buckets.get(
                    (gx + dx, gy + dy), ()
                ):
                    dist = haversine_m(lat, lon, p_lat, p_lon)
                    if dist > best_dist:
                        continue
                    if self._thames_aware and p_south != query_south:
                        dist = crossing_distance_m(lat, lon, p_lat, p_lon)
                        if dist > best_dist:
                            continue
                    best_dist = dist
                    best = (dist, payload)
        return best

    def nearest_same_bank(self, lat: float, lon: float) -> tuple[float, T] | None:
        """Return closest same-bank point in range, else closest opposite-bank."""
        if not self._buckets:
            return None
        gx, gy = math.floor(lat / self._lat_step), math.floor(lon / self._lon_step)
        query_south = is_south_of_thames(lat, lon)
        best_same: tuple[float, T] | None = None
        best_same_dist = self._max_dist_m
        best_other: tuple[float, T] | None = None
        best_other_dist = self._max_dist_m
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for p_lat, p_lon, p_south, payload in self._buckets.get(
                    (gx + dx, gy + dy), ()
                ):
                    dist = haversine_m(lat, lon, p_lat, p_lon)
                    if p_south == query_south:
                        if dist <= best_same_dist:
                            best_same_dist = dist
                            best_same = (dist, payload)
                    elif best_same is None and dist <= best_other_dist:
                        best_other_dist = dist
                        best_other = (dist, payload)
        return best_same if best_same is not None else best_other

    def within_range(self, lat: float, lon: float) -> Iterator[T]:
        """Yield the payload of every point in range."""
        gx, gy = math.floor(lat / self._lat_step), math.floor(lon / self._lon_step)
        query_south = is_south_of_thames(lat, lon) if self._thames_aware else False
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for p_lat, p_lon, p_south, payload in self._buckets.get(
                    (gx + dx, gy + dy), ()
                ):
                    if haversine_m(lat, lon, p_lat, p_lon) > self._max_dist_m:
                        continue
                    if (
                        self._thames_aware
                        and p_south != query_south
                        and crossing_distance_m(lat, lon, p_lat, p_lon)
                        > self._max_dist_m
                    ):
                        continue
                    yield payload


def _is_int(value: Any) -> bool:
    """Return True for a non-bool Python int."""
    return isinstance(value, int) and not isinstance(value, bool)


def _validate_neighbourhood_table(table: NeighbourhoodTable) -> list[bytes]:
    """Validate all LCMN invariants and return UTF-8 encoded strings."""
    num_hexes = len(table.hex_h3_indices)
    if num_hexes > MAX_HEXES:
        raise ValueError(f"LCMN num_hexes exceeds maximum {MAX_HEXES}: got {num_hexes}")
    string_table = table.string_table
    if not (1 <= len(string_table) <= U16_MAX):
        raise ValueError(
            f"LCMN string_table count out of 1..={U16_MAX}: {len(string_table)}"
        )
    if string_table[0] != "":
        raise ValueError(f"LCMN string_table[0] must be empty, got {string_table[0]!r}")

    encoded_strings: list[bytes] = [b""]
    for idx in range(1, len(string_table)):
        entry = string_table[idx]
        if not isinstance(entry, str) or not entry:
            raise ValueError(f"LCMN string_table[{idx}] must be non-empty: {entry!r}")
        if idx > 1 and entry <= string_table[idx - 1]:
            raise ValueError(f"LCMN string_table must be unique and sorted at {idx}")
        encoded = entry.encode("utf-8")
        if len(encoded) > 255:
            raise ValueError(f"LCMN string_table[{idx}] exceeds 255 UTF-8 bytes")
        encoded_strings.append(encoded)

    max_str_idx = len(string_table) - 1
    for col_name, col_values, max_val in (
        ("borough_name_idx", table.borough_name_idx, max_str_idx),
        ("outcode_idx", table.outcode_idx, max_str_idx),
        ("council_tax_band_d_gbp", table.council_tax_band_d_gbp, U16_MAX),
        ("park_walk_mins", table.park_walk_mins, NO_DATA_U8),
        ("supermarket_walk_mins", table.supermarket_walk_mins, NO_DATA_U8),
        ("gym_walk_mins", table.gym_walk_mins, NO_DATA_U8),
        ("gigabit_pct", table.gigabit_pct, NO_DATA_U8),
        ("median_download_mbps", table.median_download_mbps, U16_MAX),
        ("no2_ugm3_x10", table.no2_ugm3_x10, U16_MAX),
        ("pm25_ugm3_x10", table.pm25_ugm3_x10, U16_MAX),
        *(
            (name, getattr(table, name), no_data)
            for name, no_data in _NO_DATA_BY_COLUMN.items()
        ),
    ):
        if len(col_values) != num_hexes:
            raise ValueError(
                f"LCMN {col_name!r} length ({len(col_values)}) != "
                f"num_hexes ({num_hexes})"
            )
        for idx, val in enumerate(col_values):
            if not _is_int(val) or not (0 <= val <= max_val):
                raise ValueError(
                    f"LCMN {col_name}[{idx}]={val!r} out of range 0..={max_val}"
                )

    for name in ("gigabit_pct", "flood_pct", *_V6_COLUMNS, *_V8_COLUMNS):
        for idx, pct in enumerate(getattr(table, name)):
            if pct > 100 and pct != NO_DATA_U8:
                raise ValueError(f"LCMN {name}[{idx}]={pct!r} must be 0..=100 or 255")

    prev_cell = -1
    for idx, cell in enumerate(table.hex_h3_indices):
        if not _is_int(cell) or not _is_valid_h3_int(cell):
            raise ValueError(f"Invalid H3 Res-9 cell in LCMN at {idx}: {cell!r}")
        if cell <= prev_cell:
            raise ValueError(
                f"Non-ascending hex_h3 in LCMN at {idx}: {cell} <= {prev_cell}"
            )
        prev_cell = cell
    return encoded_strings


def serialize_neighbourhood_binary(
    table: NeighbourhoodTable,
    *,
    version: int = NEIGHBOURHOOD_BIN_VERSION,
) -> bytes:
    """Serialise and validate a NeighbourhoodTable into LCMN v1-v8 bytes.

    Args:
        table: In-memory NeighbourhoodTable to serialise.
        version: Target LCMN format version (1 for 24 B/hex, 2 for 27 B/hex,
            3 for 35 B/hex, 4 for 37 B/hex, or 5 for 38 B/hex). Defaults to 5.

    Returns:
        Exact little-endian LCMN binary payload.

    Raises:
        ValueError: If `version` is unsupported or any table invariant fails.
    """
    if not _is_int(version) or version not in NEIGHBOURHOOD_BIN_SUPPORTED_VERSIONS:
        raise ValueError(f"Unsupported LCMN version: {version}")
    encoded_strings = _validate_neighbourhood_table(table)
    num_hexes = len(table.hex_h3_indices)
    str_buf = bytearray(struct.pack("<H", len(encoded_strings)))
    for encoded in encoded_strings:
        str_buf.append(len(encoded))
        str_buf.extend(encoded)

    out = bytearray(
        NEIGHBOURHOOD_HEADER_STRUCT.pack(
            NEIGHBOURHOOD_BIN_MAGIC,
            version,
            NEIGHBOURHOOD_BIN_FLAGS,
            num_hexes,
            len(str_buf),
        )
    )
    if num_hexes:
        columns: tuple[tuple[int, ...], ...] = (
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
            table.school_walk_mins,
            table.gp_walk_mins,
            table.hospital_walk_mins,
            *(getattr(table, name) for name in _AFTER_V2_COLUMNS),
        )
        num_cols = _NUM_COLS_BY_VERSION[version]
        for (fmt_code, _item_size), col in zip(
            _COL_UNPACK_SPECS[:num_cols], columns[:num_cols], strict=True
        ):
            out.extend(
                bytes(col)
                if fmt_code == "B"
                else struct.pack(f"<{num_hexes}{fmt_code}", *col)
            )
    out.extend(str_buf)
    return bytes(out)


def parse_neighbourhood_binary(data: bytes) -> NeighbourhoodTable:
    """Parse and strictly validate an LCMN v1-v8 `neighbourhood.bin`.

    Columns that an older version lacks decode as no data.

    Args:
        data: Raw bytes of `neighbourhood.bin`.

    Returns:
        Validated NeighbourhoodTable instance.

    Raises:
        ValueError: If header, length, ordering, bounds, or UTF-8 is invalid.
    """
    if len(data) < NEIGHBOURHOOD_HEADER_SIZE:
        raise ValueError(f"Truncated LCMN header: got {len(data)} bytes")
    magic, version, flags, num_hexes, str_bytes = (
        NEIGHBOURHOOD_HEADER_STRUCT.unpack_from(data, 0)
    )
    if magic != NEIGHBOURHOOD_BIN_MAGIC:
        raise ValueError(f"Invalid LCMN magic: {magic!r}")
    if version not in NEIGHBOURHOOD_BIN_SUPPORTED_VERSIONS:
        raise ValueError(f"Unsupported LCMN version: {version}")
    if flags != NEIGHBOURHOOD_BIN_FLAGS:
        raise ValueError(f"Unsupported LCMN flags: {flags}")
    if num_hexes > MAX_HEXES:
        raise ValueError(f"LCMN num_hexes exceeds maximum {MAX_HEXES}: {num_hexes}")

    bytes_per_hex = _BYTES_PER_HEX_BY_VERSION[version]
    expected_len = NEIGHBOURHOOD_HEADER_SIZE + num_hexes * bytes_per_hex + str_bytes
    if len(data) != expected_len:
        raise ValueError(
            f"Invalid LCMN length: expected {expected_len}, got {len(data)}"
        )

    offset = NEIGHBOURHOOD_HEADER_SIZE
    unpacked: list[tuple[int, ...]] = []
    for fmt_code, item_size in _COL_UNPACK_SPECS[: _NUM_COLS_BY_VERSION[version]]:
        if not num_hexes:
            unpacked.append(())
        elif fmt_code == "B":
            unpacked.append(tuple(data[offset : offset + num_hexes]))
            offset += num_hexes
        else:
            unpacked.append(struct.unpack_from(f"<{num_hexes}{fmt_code}", data, offset))
            offset += num_hexes * item_size

    num_later_cols = len(unpacked) - len(_COL_UNPACK_SPECS_V1)
    for no_data in tuple(_NO_DATA_BY_COLUMN.values())[num_later_cols:]:
        unpacked.append((no_data,) * num_hexes)

    if str_bytes < 2:
        raise ValueError(f"Truncated LCMN string table: {str_bytes} bytes")
    (str_count,) = struct.unpack_from("<H", data, offset)
    offset += 2
    if str_count < 1:
        raise ValueError("LCMN string table count must be >= 1")

    strings: list[str] = []
    for idx in range(str_count):
        if offset >= len(data):
            raise ValueError(f"Truncated LCMN string table at entry {idx}")
        byte_len = data[offset]
        offset += 1
        if offset + byte_len > len(data):
            raise ValueError(f"Truncated LCMN string entry {idx}")
        try:
            strings.append(data[offset : offset + byte_len].decode("utf-8"))
        except UnicodeDecodeError as exc:
            raise ValueError(f"Invalid UTF-8 in LCMN string {idx}: {exc}") from exc
        offset += byte_len
    if offset != len(data):
        raise ValueError(f"LCMN string table has {len(data) - offset} trailing bytes")

    table = NeighbourhoodTable(
        hex_h3_indices=unpacked[0],
        borough_name_idx=unpacked[1],
        outcode_idx=unpacked[2],
        council_tax_band_d_gbp=unpacked[3],
        park_walk_mins=unpacked[4],
        supermarket_walk_mins=unpacked[5],
        gym_walk_mins=unpacked[6],
        gigabit_pct=unpacked[7],
        median_download_mbps=unpacked[8],
        no2_ugm3_x10=unpacked[9],
        pm25_ugm3_x10=unpacked[10],
        school_walk_mins=unpacked[11],
        gp_walk_mins=unpacked[12],
        hospital_walk_mins=unpacked[13],
        string_table=tuple(strings),
        **dict(zip(_AFTER_V2_COLUMNS, unpacked[14:], strict=True)),
    )
    _validate_neighbourhood_table(table)
    return table


def read_neighbourhood_bin(path: Path) -> NeighbourhoodTable:
    """Read and validate an LCMN v1-v8 `neighbourhood.bin` from disk.

    Args:
        path: Path to an LCMN binary file.

    Returns:
        Validated NeighbourhoodTable decoded from the file.
    """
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
    """Extract the uppercase UK postcode outcode (e.g. 'SW4', 'N1', 'EC1A').

    Args:
        postcode: Raw UK postcode string with or without internal spaces.

    Returns:
        Uppercase outcode string, or None when `postcode` is invalid.
    """
    norm = normalize_postcode(postcode)
    out = norm[:-3] if 5 <= len(norm) <= 7 else ""
    return out if _OUTCODE_RE.fullmatch(out) else None


def _postcode_area(postcode_norm: str) -> str | None:
    """Extract the leading 1-2 letter UK postcode area (e.g. 'SW', 'E')."""
    match = _POSTCODE_AREA_RE.match(postcode_norm)
    return match.group(1) if match is not None else None


def _is_macos_metadata_entry(name: str) -> bool:
    """Return True for macOS AppleDouble or __MACOSX archive entries."""
    return (
        name.startswith("__MACOSX/")
        or "/__MACOSX/" in name
        or posixpath.basename(name).startswith("._")
    )


def _open_bounded_zip_member(
    zf: zipfile.ZipFile,
    member: str,
    max_bytes: int,
    label: str,
) -> IO[bytes]:
    """Open a ZIP member after enforcing an uncompressed size cap.

    Args:
        zf: Open ZipFile archive.
        member: Member name within the archive.
        max_bytes: Maximum allowed uncompressed bytes.
        label: Human-readable label for error messages.

    Returns:
        Binary stream reading the bounded ZIP member.

    Raises:
        ValueError: If declared uncompressed size exceeds `max_bytes`.
    """
    info = zf.getinfo(member)
    if info.file_size > max_bytes:
        raise ValueError(
            f"Decompressed {label} {member!r} size ({info.file_size} bytes) "
            f"exceeds limit of {max_bytes} bytes"
        )
    return zf.open(info, "r")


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
        except (*_PARSE_ERRORS, OSError):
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
    with zipfile.ZipFile(path, "r") as archive:
        if "content.xml" not in archive.namelist():
            raise ValueError("ODS archive missing content.xml")
        with _open_bounded_zip_member(
            archive, "content.xml", MAX_ODS_CONTENT_BYTES, "ODS content.xml"
        ) as stream:
            root = ET.parse(stream).getroot()

    table_tag = f"{_ODS_TABLE_NS}table"
    row_tag = f"{_ODS_TABLE_NS}table-row"
    cell_tag = f"{_ODS_TABLE_NS}table-cell"
    covered_cell_tag = f"{_ODS_TABLE_NS}covered-table-cell"
    text_tag = f"{_ODS_TEXT_NS}p"
    name_attr = f"{_ODS_TABLE_NS}name"
    col_repeat_attr = f"{_ODS_TABLE_NS}number-columns-repeated"
    row_repeat_attr = f"{_ODS_TABLE_NS}number-rows-repeated"
    value_type_attr = f"{_ODS_OFFICE_NS}value-type"
    value_attr = f"{_ODS_OFFICE_NS}value"

    for table_el in root.iter(table_tag):
        rows: list[list[str]] = []
        # Traverse nested table-header-rows and table-row-group containers.
        for row_el in table_el.iter(row_tag):
            row_rep_raw = row_el.attrib.get(row_repeat_attr, "1")
            row_repeat = int(row_rep_raw) if row_rep_raw.isdigit() else 1
            runs: list[tuple[str, int]] = []
            for cell in row_el:
                if cell.tag not in (cell_tag, covered_cell_tag):
                    continue
                col_rep_raw = cell.attrib.get(col_repeat_attr, "1")
                col_repeat = int(col_rep_raw) if col_rep_raw.isdigit() else 1
                if cell.tag == covered_cell_tag:
                    cell_val = ""
                else:
                    office_val = cell.attrib.get(value_attr)
                    if (
                        cell.attrib.get(value_type_attr) in {"float", "currency"}
                        and office_val
                    ):
                        cell_val = office_val.strip()
                    else:
                        cell_val = " ".join(
                            "".join(para.itertext()) for para in cell.findall(text_tag)
                        ).strip() or (office_val.strip() if office_val else "")
                runs.append((cell_val, col_repeat))
            while runs and runs[-1][0] == "":
                runs.pop()
            if runs:
                expanded = [val for val, rep in runs for _ in range(min(rep, 256))]
                rows.extend([expanded] * min(row_repeat, 64))
        yield table_el.attrib.get(name_attr, ""), rows


def _hex_bounds(cells: Sequence[int]) -> BBox:
    """Return the bounds of the map, plus the furthest any layer looks."""
    lats, lons = zip(*map(h3_int.cell_to_latlng, cells), strict=True)
    lat_pad = math.degrees(OSM_MAX_DIST_M / _EARTH_RADIUS_M)
    lon_pad = lat_pad / math.cos(math.radians(max(lats) + lat_pad))
    return BBox(
        min_lat=min(lats) - lat_pad,
        max_lat=max(lats) + lat_pad,
        min_lon=min(lons) - lon_pad,
        max_lon=max(lons) + lon_pad,
    )


def _extract_council_tax_from_rows(
    rows: Sequence[Sequence[str]],
) -> dict[str, _Authority]:
    """Detect header columns and parse each council's Band D bill by name."""
    found: tuple[int, int | None, int | None, int] | None = None
    for row_idx, row in enumerate(rows[:40]):
        code_col: int | None = None
        name_col: int | None = None
        best_band_d: tuple[int, int] | None = None
        for col_idx, raw in enumerate(row):
            cell_text = _WHITESPACE_RE.sub(" ", raw.strip().lower())
            if not cell_text:
                continue
            if code_col is None and cell_text in {
                "ons code",
                "ons_code",
                "ladcd",
                "lad_code",
                "area_code",
            }:
                code_col = col_idx
            if name_col is None and cell_text in {
                "authority",
                "local authority",
                "borough",
                "borough_name",
                "name",
            }:
                name_col = col_idx
            if any(
                skip in cell_text
                for skip in ("previous year", "precept element", "percentage", "%")
            ):
                continue
            score = (
                120
                if "band d" in cell_text
                and (
                    "including both local and major precepts" in cell_text
                    or cell_text.startswith("17.")
                )
                else 100
                if cell_text
                in {"council_tax_band_d_gbp", "band_d_gbp", "band_d", "band d"}
                else 70
                if "band d" in cell_text
                and ("current year" in cell_text or "council tax" in cell_text)
                else 0
            )
            if score and (best_band_d is None or score > best_band_d[0]):
                best_band_d = (score, col_idx)
        if (code_col is not None or name_col is not None) and best_band_d is not None:
            found = (row_idx, code_col, name_col, best_band_d[1])
            break
    if found is None:
        return {}
    header_row_idx, code_col, name_col, band_d_col = found
    council_tax: dict[str, _Authority] = {}
    for row in rows[header_row_idx + 1 :]:
        if band_d_col >= len(row):
            continue
        code, raw_name = (
            row[col].strip() if col is not None and col < len(row) else ""
            for col in (code_col, name_col)
        )
        name = _canonicalize_borough_name(code) or _canonicalize_borough_name(raw_name)
        if name is None and _COUNCIL_CODE_RE.fullmatch(code):
            name = raw_name
        if name and (gbp := _parse_gbp_round_u16(row[band_d_col])) is not None:
            council_tax[name] = _Authority(code, name, gbp)
    return council_tax


def load_council_tax(
    source: str | Path = DEFAULT_COUNCIL_TAX_URL,
    *,
    cache_dir: Path | None = None,
    client: httpx.Client | None = None,
) -> dict[str, int]:
    """Load average Council Tax Band D annual GBP by council.

    Each figure covers everything on the bill: the council, any county, police
    and fire service, and the average parish. Remote sources must include
    all 33 Greater London boroughs; local files may contain a subset for
    targeted fixtures.

    Args:
        source: Local `.ods`/`.csv` path or HTTP(S) URL.
        cache_dir: Optional directory for caching remote downloads.
        client: Optional httpx.Client for dependency injection.

    Returns:
        Mapping from council name to annual Band D GBP integer.

    Raises:
        FileNotFoundError: If a local `source` path does not exist.
        ValueError: If a local `source` is a directory, malformed, or has no
            Band D rows.
        NeighbourhoodSourceError: If a remote `source` fails to download,
            cannot be parsed, or omits any Greater London borough.
    """
    authorities = _load_authorities(source, cache_dir=cache_dir, client=client)
    return {name: authority.band_d_gbp for name, authority in authorities.items()}


def _load_authorities(
    source: str | Path, *, cache_dir: Path | None, client: httpx.Client | None
) -> dict[str, _Authority]:
    """Load each council's ONS code and Band D bill by name."""
    is_remote = _is_http_url(source)

    def _parse(path: Path) -> dict[str, _Authority]:
        best: dict[str, _Authority] = {}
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
            with path.open("r", encoding="utf-8-sig", newline="") as handle:
                best = _extract_council_tax_from_rows(list(csv.reader(handle)))
        if not best:
            raise ValueError("contained no Band D rows")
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
    postcode_raw: Any,
    lat_raw: Any,
    lon_raw: Any,
    lad_raw: Any,
    borough_raw: Any,
    doterm_raw: Any,
    *,
    bbox: BBox,
) -> _PostcodeRow | None:
    """Validate and normalise one raw ONSPD postcode row inside `bbox`."""
    if postcode_raw is None or lat_raw is None or lon_raw is None:
        return None
    try:
        lat, lon = float(str(lat_raw).strip()), float(str(lon_raw).strip())
    except ValueError:
        return None
    if not (
        math.isfinite(lat)
        and math.isfinite(lon)
        and bbox.min_lat <= lat <= bbox.max_lat
        and bbox.min_lon <= lon <= bbox.max_lon
    ):
        return None
    postcode_norm = normalize_postcode(str(postcode_raw))
    outcode = extract_outcode(postcode_norm)
    if not postcode_norm or outcode is None:
        return None
    lad_clean = str(lad_raw).strip().upper() or None if lad_raw is not None else None
    borough_clean = (
        str(borough_raw).strip() or None if borough_raw is not None else None
    )
    return _PostcodeRow(
        postcode_norm,
        outcode,
        lat,
        lon,
        _canonicalize_borough_name(lad_clean)
        or _canonicalize_borough_name(borough_clean),
        lad_clean,
        ended=doterm_raw is not None and bool(str(doterm_raw).strip()),
    )


def _resolve_onspd_cols(
    columns: Sequence[str], label: str, *, newest: bool = False
) -> tuple[str, str, str, str | None, str | None, str | None]:
    """Resolve required and optional ONSPD columns from a header sequence."""
    postcode_col = _resolve_column(columns, ("pcds", "postcode", "pcd", "pcd8", "pcd7"))
    lat_col = _resolve_column(columns, ("lat", "latitude"))
    lon_col = _resolve_column(columns, ("lon", "long", "longitude", "lng"))
    if postcode_col is None or lat_col is None or lon_col is None:
        raise ValueError(f"ONSPD input {label} missing postcode/lat/lon")
    doterm_col = _resolve_column(columns, ("doterm",))
    if newest and doterm_col is None:
        raise ValueError(f"ONSPD input {label} does not say which postcodes closed")
    return (
        postcode_col,
        lat_col,
        lon_col,
        _resolve_lad_column(columns),
        _resolve_column(columns, ("borough_name", "borough", "laua_name")),
        doterm_col,
    )


def _read_onspd_csv(
    stream: io.TextIOBase,
    label: str,
    seen: set[str],
    out: list[_PostcodeRow],
    bbox: BBox,
    *,
    newest: bool = False,
) -> None:
    """Append deduplicated postcode rows inside `bbox` from a CSV text stream."""
    reader = csv.reader(stream)
    header = next(reader, None)
    if header is None:
        raise ValueError(f"ONSPD CSV {label} is empty")
    (
        postcode_col,
        lat_col,
        lon_col,
        lad_col,
        borough_col,
        doterm_col,
    ) = _resolve_onspd_cols(header, label, newest=newest)
    col_indices = {col_name: idx for idx, col_name in enumerate(header)}
    postcode_idx = col_indices[postcode_col]
    lat_idx = col_indices[lat_col]
    lon_idx = col_indices[lon_col]
    opt_indices = [
        col_indices[col] if col else None for col in (lad_col, borough_col, doterm_col)
    ]
    min_width = max(postcode_idx, lat_idx, lon_idx) + 1
    for row in reader:
        if len(row) < min_width:
            continue
        opt_vals = [
            row[idx] if idx is not None and idx < len(row) else None
            for idx in opt_indices
        ]
        record = _build_postcode_row(
            row[postcode_idx], row[lat_idx], row[lon_idx], *opt_vals, bbox=bbox
        )
        if record is not None and record.postcode_norm not in seen:
            seen.add(record.postcode_norm)
            out.append(record)


def load_onspd_postcodes(
    path: Path,
    *,
    bbox: BBox = DEFAULT_LONDON_BBOX,
    newest: bool = False,
    include_ended: bool = False,
) -> list[_PostcodeRow]:
    """Load postcode centroids from ONSPD CSV/ZIP/Parquet.

    Args:
        path: Local path to an ONSPD `.parquet`, `.zip`, or `.csv` file.
        bbox: Area to keep.
        newest: Whether nobody has checked this file, so that one without
            closure dates is rejected.
        include_ended: Whether to keep postcodes that Royal Mail has withdrawn.

    Returns:
        Deduplicated list of `_PostcodeRow` records inside `bbox`.

    Raises:
        FileNotFoundError: If `path` does not exist.
        ValueError: If `path` is a directory, malformed, or missing required
            postcode, latitude, or longitude columns.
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
        frame = _read_parquet_file(path)
        (
            postcode_col,
            lat_col,
            lon_col,
            lad_col,
            borough_col,
            doterm_col,
        ) = _resolve_onspd_cols(frame.columns, str(path), newest=newest)
        selected_cols = list(
            dict.fromkeys(
                col
                for col in (
                    postcode_col,
                    lat_col,
                    lon_col,
                    lad_col,
                    borough_col,
                    doterm_col,
                )
                if col
            )
        )
        for row in frame.select(selected_cols).iter_rows(named=True):
            record = _build_postcode_row(
                row[postcode_col],
                row[lat_col],
                row[lon_col],
                row[lad_col] if lad_col else None,
                row[borough_col] if borough_col else None,
                row[doterm_col] if doterm_col else None,
                bbox=bbox,
            )
            if record is not None and record.postcode_norm not in seen:
                seen.add(record.postcode_norm)
                out.append(record)
        return [row for row in out if include_ended or not row.ended]

    try:
        if is_zip:
            with zipfile.ZipFile(path, "r") as archive:
                for member in _select_onspd_zip_members(archive):
                    with (
                        _open_bounded_zip_member(
                            archive, member, MAX_ONSPD_CSV_BYTES, "ONSPD CSV"
                        ) as raw_stream,
                        io.TextIOWrapper(
                            raw_stream, encoding="utf-8-sig", newline=""
                        ) as text_stream,
                    ):
                        _read_onspd_csv(
                            text_stream,
                            f"{path}:{member}",
                            seen,
                            out,
                            bbox,
                            newest=newest,
                        )
        else:
            with path.open("r", encoding="utf-8-sig", newline="") as text_stream:
                _read_onspd_csv(text_stream, str(path), seen, out, bbox, newest=newest)
    except (
        zipfile.BadZipFile,
        csv.Error,
        UnicodeDecodeError,
        zlib.error,
        RuntimeError,
    ) as exc:
        raise ValueError(f"Could not read ONSPD source {path}: {exc}") from exc
    return [row for row in out if include_ended or not row.ended]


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


def _park_pin(
    ring: Sequence[tuple[float, float]], holes: Iterable[Sequence[tuple[float, float]]]
) -> tuple[float, float]:
    """Return a point inside a park, near the middle of its height.

    Cross the park from west to east halfway up, and take the middle of the
    widest stretch, because the centre of a curved park, or of one with
    holes, can be outside it.
    """
    lats = [point[0] for point in ring]
    lat = (min(lats) + max(lats)) / 2
    crossings = sorted(
        x1 + (lat - y1) * (x2 - x1) / (y2 - y1)
        for edge in (ring, *holes)
        for (y1, x1), (y2, x2) in zip(edge, (*edge[1:], edge[0]), strict=True)
        if (y2 > lat) != (y1 > lat)
    )
    # Each pair of crossings enters the park and then leaves it.
    west, east = max(
        zip(crossings[::2], crossings[1::2], strict=True),
        key=lambda pair: pair[1] - pair[0],
    )
    return lat, (west + east) / 2


# Count these chains as supermarkets, except their small shops: any whose tags
# also have one of the words listed for the chain. M&S needs its full name or a
# food shop's, because other shops have 'M & S' in their names too.
_MAJOR_SUPERMARKETS: dict[str, tuple[str, ...]] = {
    "tesco": ("express", "metro"),
    "sainsburys": ("local",),
    "asda": ("express", "on the move"),
    # 'Together with Morrisons' is a sign on independent shops that it supplies.
    "morrisons": ("daily", "together with"),
    "aldi": (),
    "lidl": (),
    "waitrose": ("little",),
    "marks and spencer": (),
    "m and s food": (),
    "m and s foodhall": (),
    "m and s simply food": (),
    "iceland": (),
    "the food warehouse": (),
    "whole foods market": (),
    "wholefoods market": (),
}
_FROZEN_SUPERMARKETS = frozenset({"iceland", "the food warehouse"})


def _plain_words(text: str | None) -> str:
    """Return lower-case words without accents, with a space around each."""
    letters = unicodedata.normalize("NFKD", (text or "").casefold())
    letters = re.sub(r"['\u2018\u2019`\u0300-\u036f]", "", letters)
    words = re.findall(r"\w+", letters.replace("&", " and "))
    return f" {' '.join(words)} "


def shop_kind(tags: Any) -> str | None:
    """Tell a supermarket from a convenience store by its OSM tags.

    A supermarket is big enough for a weekly shop: a full-size shop of a chain
    in `_MAJOR_SUPERMARKETS`. OSM uses `shop=supermarket` for many small shops
    too, so any other chain or independent counts as a convenience store.

    Args:
        tags: OSM tags of a node or area.

    Returns:
        `"supermarket"`, `"convenience"`, or None for any other place.
    """
    # Other values name the shop that was here before.
    if tags.get("disused:shop") == "yes":
        return None
    shop = tags.get("shop")
    if shop == "convenience":
        return "convenience"
    if shop not in {"supermarket", "frozen_food", "department_store"}:
        return None
    labels = [_plain_words(tags.get(key)) for key in ("brand", "name", "operator")]
    # Stop at the first label, because Tesco also runs One Stop, for example.
    label = next(filter(str.strip, labels), "")
    chain = next((name for name in _MAJOR_SUPERMARKETS if f" {name} " in label), None)
    if shop == "frozen_food":
        return "supermarket" if chain in _FROZEN_SUPERMARKETS else None
    # Some small shops say so only here, as in 'Little Waitrose Crouch End'.
    other_labels = [_plain_words(tags.get(key)) for key in ("branch", "alt_name")]
    text = " ".join((*labels, *other_labels))
    if shop == "department_store":
        # Only some of these M&S shops sell food, and few have a tag for it.
        is_food = tags.get("food") == "yes" or " food" in text
        is_m_and_s = chain is not None and chain.startswith(("m and s", "marks"))
        return "supermarket" if is_m_and_s and is_food else None
    if chain is None or any(f" {word} " in text for word in _MAJOR_SUPERMARKETS[chain]):
        return "convenience"
    return "supermarket"


def _is_gym_tags(tags: Any) -> bool:
    """Return True when OSM tags describe a gym or fitness centre."""
    leisure = tags.get("leisure")
    if leisure == "fitness_centre":
        return True
    if leisure == "sports_centre":
        sport = tags.get("sport") or ""
        name = tags.get("name") or ""
        return (
            tags.get("fitness_centre") == "yes"
            or _GYM_KEYWORD_RE.search(sport) is not None
            or _GYM_KEYWORD_RE.search(name) is not None
        )
    return False


_GP_CLINIC_SPECIALITIES: frozenset[str] = frozenset({"general", "general_practice"})


def _is_gp_tags(tags: Any) -> bool:
    """Return True when OSM tags describe a human GP surgery or clinic.

    Use this only to confirm an NHS branch surgery, because it also matches
    podiatrists, donor centres and so on.
    """
    amenity = (tags.get("amenity") or "").strip().lower()
    healthcare = (tags.get("healthcare") or "").strip().lower()
    if amenity == "veterinary" or healthcare == "veterinary":
        return False
    if amenity == "clinic" or healthcare == "clinic":
        # Exclude specialist clinics (e.g. physiotherapy or fertility). OSM
        # separates multiple specialities with semicolons.
        raw = (tags.get("healthcare:speciality") or "").strip().lower()
        specialities = {part.strip() for part in raw.split(";") if part.strip()}
        return not specialities or not specialities.isdisjoint(_GP_CLINIC_SPECIALITIES)
    return amenity == "doctors" or healthcare == "doctor"


_GOING_OUT_COLUMNS: dict[str, str] = {
    "pub": "pubs_within_15_mins",
    "bar": "pubs_within_15_mins",
    "biergarten": "pubs_within_15_mins",
    "restaurant": "restaurants_within_15_mins",
    "cafe": "cafes_within_15_mins",
}


def _going_out_column(tags: Any) -> str | None:
    """Return the column that counts a place to eat or drink, if any does.

    Leave out takeaways and clubs, and places such as staff canteens that the
    public can't use. OSM tags a closed one `disused:amenity`, not `amenity`.
    """
    column = _GOING_OUT_COLUMNS.get(tags.get("amenity"))
    return None if column and tags.get("access") in {"private", "no"} else column


class _OsmAmenityHandler(osmium.SimpleHandler):
    """Extract OSM parks (>= 2 ha), food shops, gyms, clinics and pubs."""

    def __init__(self) -> None:
        super().__init__()
        self.park_points: list[tuple[float, float, Place]] = []
        self.park_polygons: list[ParkPolygon] = []
        self.shops: dict[str, list[Place]] = {"supermarket": [], "convenience": []}
        self.gyms: list[Place] = []
        self.gps: list[Place] = []
        self.going_out: list[tuple[float, float, str]] = []

    def node(self, osm_node: Any) -> None:
        """Collect food shop, gym, clinic, and pub or restaurant nodes."""
        if not osm_node.location.valid():
            return
        shop = shop_kind(osm_node.tags)
        is_gym = _is_gym_tags(osm_node.tags)
        is_gp = _is_gp_tags(osm_node.tags)
        if going_out := _going_out_column(osm_node.tags):
            location = osm_node.location
            self.going_out.append((float(location.lat), float(location.lon), going_out))
        # Skip the slower name tidying for almost every node on the map.
        if not (shop or is_gym or is_gp):
            return
        location = osm_node.location
        place = osm_place(float(location.lat), float(location.lon), osm_node.tags)
        if shop:
            self.shops[shop].append(place)
        if is_gym:
            self.gyms.append(place)
        if is_gp:
            self.gps.append(place)

    def area(self, osm_area: Any) -> None:
        """Collect park polygons and areas with the same uses as nodes."""
        access = (osm_area.tags.get("access") or "").strip().lower()
        is_park = (
            osm_area.tags.get("leisure") in {"park", "nature_reserve"}
            or osm_area.tags.get("landuse") == "recreation_ground"
        ) and access not in {"private", "no"}
        shop = shop_kind(osm_area.tags)
        is_gym = _is_gym_tags(osm_area.tags)
        is_gp = _is_gp_tags(osm_area.tags)
        going_out = _going_out_column(osm_area.tags)
        if not (is_park or shop or is_gym or is_gp or going_out):
            return
        ring_groups: list[
            tuple[list[tuple[float, float]], list[list[tuple[float, float]]]]
        ] = []
        net_area = 0.0
        for outer in osm_area.outer_rings():
            ring = [
                (float(nd.location.lat), float(nd.location.lon))
                for nd in outer
                if nd.location.valid()
            ]
            if len(ring) < 3:
                continue
            inner_rings: list[list[tuple[float, float]]] = []
            if is_park:
                for inner in osm_area.inner_rings(outer):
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
                lats = [point[0] for point in ring]
                lons = [point[1] for point in ring]
                pin = _park_pin(ring, inner_rings)
                place = osm_place(*pin, osm_area.tags, is_park=True)
                for edge in (ring, *inner_rings):
                    self.park_points.extend(
                        (*point, place) for point in _sample_ring_points(edge)
                    )
                self.park_polygons.append(
                    ParkPolygon(
                        min_lat=min(lats),
                        max_lat=max(lats),
                        min_lon=min(lons),
                        max_lon=max(lons),
                        outer_ring=tuple(ring),
                        inner_rings=tuple(tuple(hole) for hole in inner_rings),
                        place=place,
                        osm_id=osm_area.id,
                    )
                )
        if shop or is_gym or is_gp or going_out:
            first_outer = ring_groups[0][0]
            core = (
                first_outer[:-1]
                if len(first_outer) > 1 and first_outer[0] == first_outer[-1]
                else first_outer
            )
            centroid = osm_place(
                sum(point[0] for point in core) / len(core),
                sum(point[1] for point in core) / len(core),
                osm_area.tags,
            )
            if shop:
                self.shops[shop].append(centroid)
            if is_gym:
                self.gyms.append(centroid)
            if is_gp:
                self.gps.append(centroid)
            if going_out:
                self.going_out.append((centroid.lat, centroid.lon, going_out))


def extract_osm_amenities(osm_path: Path) -> OsmAmenities:
    """Extract parks (>= 2 ha), food shops, gyms, clinics and pubs from OSM.

    Args:
        osm_path: Path to an `.osm.pbf` or `.osm` XML extract.

    Returns:
        OsmAmenities with park boundaries/polygons, supermarkets, convenience
        stores, gyms, GP surgeries or clinics, and places to eat or drink.

    Raises:
        FileNotFoundError: If `osm_path` does not exist.
        ValueError: If `osm_path` is a directory or cannot be parsed as OSM
            data.
    """
    if not osm_path.exists():
        raise FileNotFoundError(f"OSM file not found: {osm_path}")
    if osm_path.is_dir():
        raise ValueError(f"Expected an OSM file, got a directory: {osm_path}")
    handler = _OsmAmenityHandler()
    try:
        handler.apply_file(str(osm_path), locations=True)
    except RuntimeError as exc:
        raise ValueError(f"Could not parse OSM file {osm_path}: {exc}") from exc
    return OsmAmenities(
        tuple(handler.park_points),
        tuple(handler.park_polygons),
        tuple(handler.shops["supermarket"]),
        tuple(handler.shops["convenience"]),
        tuple(handler.gyms),
        tuple(dict.fromkeys(handler.gps)),
        tuple(handler.going_out),
    )


def _norm_ofsted_val(raw: str | None) -> str:
    """Normalise an Ofsted CSV cell to lowercase single-spaced text."""
    if raw is None:
        return ""
    return _WHITESPACE_RE.sub(" ", raw.strip().lower())


def _is_ofsted_good_or_outstanding(
    overall_raw: str | None,
    quality_raw: str | None,
    curriculum_raw: str | None,
    ungraded_raw: str | None = None,
) -> bool:
    """Return True when a school is rated Good or Outstanding by Ofsted.

    Applies 2026 GOV.UK report-card precedence so newer ratings override older
    OEIF grades without falling back on judged negative outcomes:
    1. `Curriculum and teaching` (new report cards) when judged.
    2. `Overall effectiveness` / `Latest OEIF overall effectiveness`.
    3. `Quality of education` / `Latest OEIF quality of education`.
    4. `Ungraded inspection overall outcome` (e.g. 'Standards maintained',
       'Improved significantly', 'School remains Good').
    5. Otherwise False.
    """
    curriculum = _norm_ofsted_val(curriculum_raw)
    if curriculum not in _OFSTED_UNJUDGED_VALUES:
        return curriculum in _OFSTED_QUALITY_GOOD_VALUES

    overall = _norm_ofsted_val(overall_raw)
    if overall not in _OFSTED_UNJUDGED_VALUES:
        return overall in _OFSTED_GOOD_VALUES

    quality = _norm_ofsted_val(quality_raw)
    if quality not in _OFSTED_UNJUDGED_VALUES:
        return quality in _OFSTED_QUALITY_GOOD_VALUES

    ungraded = _norm_ofsted_val(ungraded_raw)
    if ungraded not in _OFSTED_UNJUDGED_VALUES:
        return ungraded in _OFSTED_UNGRADED_GOOD_EXACT or ungraded.startswith(
            _OFSTED_UNGRADED_GOOD_PREFIXES
        )

    return False


def _is_ofsted_outstanding(
    overall_raw: str | None,
    quality_raw: str | None,
    curriculum_raw: str | None,
    ungraded_raw: str | None = None,
) -> bool:
    """Return True when a Good or better school is rated Outstanding.

    Reads judgements in the same order as `_is_ofsted_good_or_outstanding`,
    except that an ungraded outcome can also cancel an Outstanding grade.
    Ofsted lists an ungraded inspection beside a grade only when it came
    later, so 'Some aspects not as strong' is the newer, lower judgement.
    'Standards maintained' keeps an Outstanding grade, but proves nothing
    alone because it can equally describe a Good school.
    """
    curriculum = _norm_ofsted_val(curriculum_raw)
    if curriculum not in _OFSTED_UNJUDGED_VALUES:
        return curriculum in _OFSTED_OUTSTANDING_VALUES

    ungraded = _norm_ofsted_val(ungraded_raw)
    remains_outstanding = ungraded.startswith("school remains outstanding")
    for graded in (_norm_ofsted_val(overall_raw), _norm_ofsted_val(quality_raw)):
        if graded not in _OFSTED_UNJUDGED_VALUES:
            return graded in _OFSTED_OUTSTANDING_VALUES and (
                remains_outstanding
                or ungraded in _OFSTED_UNJUDGED_VALUES
                or ungraded in _OFSTED_UNGRADED_GOOD_EXACT
            )
    return remains_outstanding


class OfstedSchool(NamedTuple):
    """Location, minimum ratings met, type, and name of a state school."""

    lat: float
    lon: float
    good: bool = True
    outstanding: bool = False
    expected: bool = False
    primary: bool = False
    secondary: bool = False
    name: str = ""
    phase: str = ""

    def to_place(self) -> Place:
        """Name the school with its phase and the minimum rating it meets."""
        rating = 3 if self.outstanding else 2 if self.good else 1
        phase = SCHOOL_PHASES.index(self.phase)
        return Place(self.lat, self.lon, self.name, rating + 4 * phase)


def _find_norm_col(norm_header: Sequence[str], candidates: Sequence[str]) -> int | None:
    """Return the first index matching any candidate in a normalised header."""
    for candidate in candidates:
        try:
            return norm_header.index(candidate)
        except ValueError:
            continue
    return None


class _MissingOfstedPostcodesError(Exception):
    """Internal signal that a postcode-only Ofsted CSV lacks ONSPD data."""


def _parse_ofsted_csv_file(
    path: Path,
    encoding: str,
    postcode_coords: Mapping[str, tuple[float, float]],
    bbox: BBox,
    *,
    newest: bool = False,
) -> list[OfstedSchool]:
    """Parse schools inside `bbox` rated Expected standard or better."""
    schools: list[OfstedSchool] = []
    osgb_schools: list[OfstedSchool] = []
    osgb_e: list[float] = []
    osgb_n: list[float] = []

    with path.open("r", encoding=encoding, newline="") as handle:
        reader = csv.reader(handle)
        header_cols: tuple[int | None, ...] | None = None
        for _, raw_row in zip(range(15), reader, strict=False):
            norm_row = [_norm_ofsted_val(col) for col in raw_row]
            overall_idx = _find_norm_col(
                norm_row,
                (
                    "overall effectiveness",
                    "overall_effectiveness",
                    "latest oeif overall effectiveness",
                    "latest_oeif_overall_effectiveness",
                    "latest overall effectiveness",
                    "ofsted rating",
                    "ofsted_rating",
                ),
            )
            quality_idx = _find_norm_col(
                norm_row,
                (
                    "quality of education",
                    "quality_of_education",
                    "latest oeif quality of education",
                    "latest_oeif_quality_of_education",
                ),
            )
            curriculum_idx = _find_norm_col(
                norm_row,
                ("curriculum and teaching", "curriculum_and_teaching"),
            )
            ungraded_idx = _find_norm_col(
                norm_row,
                (
                    "ungraded inspection overall outcome",
                    "ungraded_inspection_overall_outcome",
                ),
            )
            lat_idx = _find_norm_col(norm_row, ("latitude", "lat"))
            lon_idx = _find_norm_col(norm_row, ("longitude", "lon", "long", "lng"))
            easting_idx = _find_norm_col(norm_row, ("easting", "x"))
            northing_idx = _find_norm_col(norm_row, ("northing", "y"))
            postcode_idx = _find_norm_col(norm_row, ("postcode", "pcds", "pcd"))
            phase_idx = _find_norm_col(
                norm_row, ("ofsted phase", "ofsted_phase", "phase")
            )
            min_age_idx = _find_norm_col(
                norm_row, ("statutory lowest age", "statutory_lowest_age")
            )
            name_idx = _find_norm_col(norm_row, ("school name", "school_name"))
            # Ignore the phase without ages, because Secondary alone cannot
            # tell all-through schools and sixth forms from the rest.
            if min_age_idx is None:
                phase_idx = None

            has_rating = any(
                idx is not None
                for idx in (overall_idx, quality_idx, curriculum_idx, ungraded_idx)
            )
            has_latlon = lat_idx is not None and lon_idx is not None
            has_osgb = easting_idx is not None and northing_idx is not None
            has_location = has_latlon or has_osgb or postcode_idx is not None
            if has_rating and has_location:
                header_cols = (
                    overall_idx,
                    quality_idx,
                    curriculum_idx,
                    ungraded_idx,
                    lat_idx if has_latlon else None,
                    lon_idx if has_latlon else None,
                    easting_idx if has_osgb else None,
                    northing_idx if has_osgb else None,
                    postcode_idx,
                    phase_idx,
                    min_age_idx,
                    name_idx,
                )
                break

        if header_cols is None:
            raise ValueError("missing required Ofsted rating or location columns")

        (
            overall_idx,
            quality_idx,
            curriculum_idx,
            ungraded_idx,
            lat_idx,
            lon_idx,
            easting_idx,
            northing_idx,
            postcode_idx,
            phase_idx,
            min_age_idx,
            name_idx,
        ) = header_cols
        # Each missing column would quietly leave out some schools. Allow for
        # losing the overall grade, which Ofsted stopped giving in 2024.
        # The phase is already empty if the ages are missing.
        if newest and None in (
            quality_idx,
            curriculum_idx,
            ungraded_idx,
            postcode_idx,
            phase_idx,
            name_idx,
        ):
            raise ValueError("missing a rating, type, name or postcode column")

        if (
            lat_idx is None
            and easting_idx is None
            and postcode_idx is not None
            and not postcode_coords
        ):
            raise _MissingOfstedPostcodesError(
                "Ofsted CSV uses Postcode without coordinates and requires "
                "ONSPD postcodes"
            )

        def _cell(row: Sequence[str], idx: int | None) -> str | None:
            return row[idx] if idx is not None and idx < len(row) else None

        row_count = 0
        for row in reader:
            row_count += 1
            judgements = (
                _cell(row, overall_idx),
                _cell(row, quality_idx),
                _cell(row, curriculum_idx),
                _cell(row, ungraded_idx),
            )
            good = _is_ofsted_good_or_outstanding(*judgements)
            # Count only Good or better among older judgements. The grade below
            # was Requires improvement, and 'Some aspects not as strong' means
            # a judgement would now be that or lower. Files from before report
            # cards cannot answer, so leave their schools unmarked.
            expected = curriculum_idx is not None and (
                good
                or _norm_ofsted_val(_cell(row, curriculum_idx)) == "expected standard"
            )
            if not (good or expected):
                continue
            phase = _norm_ofsted_val(_cell(row, phase_idx))
            # A renamed type could bring back schools that should not count.
            if newest and phase not in _OFSTED_PHASES:
                raise ValueError(f"has an unknown school type: {phase!r}")
            # Most children cannot choose these, such as a hospital's school.
            if phase in _OFSTED_PLACEMENT_PHASES:
                continue
            raw_age = _norm_ofsted_val(_cell(row, min_age_idx))
            min_age = (
                int(raw_age) if raw_age.isdecimal() else _USUAL_SECONDARY_START_AGE
            )
            secondary = phase == "secondary"
            phase_label = phase.capitalize()
            if secondary and min_age <= _MAX_PRIMARY_START_AGE:
                phase_label = "All-through"
            elif secondary and min_age >= _SIXTH_FORM_START_AGE:
                phase_label = "Sixth form"
            school = OfstedSchool(
                math.nan,
                math.nan,
                good=good,
                outstanding=_is_ofsted_outstanding(*judgements),
                expected=expected,
                primary=phase == "primary"
                or (secondary and min_age <= _MAX_PRIMARY_START_AGE),
                secondary=secondary and min_age < _SIXTH_FORM_START_AGE,
                name=clean_name(_cell(row, name_idx)),
                phase=phase_label if phase_label in SCHOOL_PHASES else "",
            )

            resolved_latlon: tuple[float, float] | None = None
            if lat_idx is not None and lon_idx is not None:
                raw_lat = _cell(row, lat_idx)
                raw_lon = _cell(row, lon_idx)
                if raw_lat and raw_lon:
                    try:
                        lat_val = float(raw_lat.strip())
                        lon_val = float(raw_lon.strip())
                    except ValueError:
                        lat_val = math.nan
                        lon_val = math.nan
                    if math.isfinite(lat_val) and math.isfinite(lon_val):
                        resolved_latlon = (lat_val, lon_val)

            if resolved_latlon is None and (
                easting_idx is not None and northing_idx is not None
            ):
                raw_e = _cell(row, easting_idx)
                raw_n = _cell(row, northing_idx)
                if raw_e and raw_n:
                    try:
                        e_val = float(raw_e.strip())
                        n_val = float(raw_n.strip())
                    except ValueError:
                        e_val = math.nan
                        n_val = math.nan
                    if math.isfinite(e_val) and math.isfinite(n_val):
                        osgb_e.append(e_val)
                        osgb_n.append(n_val)
                        osgb_schools.append(school)
                        continue

            if resolved_latlon is None and postcode_idx is not None:
                raw_pc = _cell(row, postcode_idx)
                if raw_pc:
                    resolved_latlon = postcode_coords.get(normalize_postcode(raw_pc))

            if resolved_latlon is not None:
                lat_val, lon_val = resolved_latlon
                if (
                    bbox.min_lat <= lat_val <= bbox.max_lat
                    and bbox.min_lon <= lon_val <= bbox.max_lon
                ):
                    schools.append(school._replace(lat=lat_val, lon=lon_val))

    if newest and row_count < _MIN_NEWEST_OFSTED_ROWS:
        raise ValueError(f"has only {row_count} rows")
    if osgb_e:
        lons, lats = osgb_to_wgs84().transform(osgb_e, osgb_n)
        for school, lat_raw, lon_raw in zip(osgb_schools, lats, lons, strict=True):
            lat_val = float(lat_raw)
            lon_val = float(lon_raw)
            if (
                bbox.min_lat <= lat_val <= bbox.max_lat
                and bbox.min_lon <= lon_val <= bbox.max_lon
            ):
                schools.append(school._replace(lat=lat_val, lon=lon_val))

    deduped = list(dict.fromkeys(schools))
    if not any(school.good for school in deduped):
        raise ValueError("Ofsted CSV contained no Good/Outstanding schools in the area")
    kinds = {
        kind: sum(getattr(school, kind) for school in deduped)
        for kind in ("good", "outstanding", "expected", "primary", "secondary")
    }
    if newest and (
        len(deduped) < _MIN_NEWEST_SCHOOLS
        or min(kinds.values()) < _MIN_NEWEST_SCHOOLS_PER_KIND
    ):
        raise ValueError(f"has only {len(deduped)} schools: {kinds}")
    return deduped


def load_ofsted_schools(
    source: str | Path,
    *,
    postcodes: Sequence[_PostcodeRow] | None = None,
    bbox: BBox = DEFAULT_LONDON_BBOX,
    cache_dir: Path | None = None,
    client: httpx.Client | None = None,
    newest: bool = False,
) -> list[OfstedSchool]:
    """Load state schools rated Expected standard or better.

    Supports 2026 GOV.UK Ofsted Management Information and legacy schemas,
    prioritising newer report-card `Curriculum and teaching` grades over
    `Latest OEIF overall effectiveness`, `Latest OEIF quality of education`,
    and `Ungraded inspection overall outcome`. Schools may be located via
    explicit Latitude/Longitude, OSGB36 Easting/Northing, or Postcode joined
    against ONSPD postcodes. Type comes from `Ofsted phase`: middle
    schools follow the phase Ofsted gives them, all-through schools count as
    both primary and secondary, and nursery and 16-plus count as neither.
    Special schools and alternative provision are left out. Files without both
    the phase and `Statutory lowest age` columns set neither type, and leave
    out no school. Files without `Curriculum and teaching` mark no school as
    `expected`.

    Args:
        source: Local Ofsted CSV path or HTTP(S) URL.
        postcodes: Optional ONSPD postcode rows used when locating schools by
            `Postcode`.
        bbox: Area to keep.
        cache_dir: Optional directory for caching remote downloads.
        client: Optional httpx.Client for dependency injection.
        newest: Whether nobody has checked this file, so that an incomplete
            one is rejected and never cached.

    Returns:
        Deduplicated schools inside `bbox`.

    Raises:
        FileNotFoundError: If a local `source` path does not exist.
        ValueError: If a local `source` is malformed, missing required
            columns, contains no Good or better schools in `bbox`, or requires
            ONSPD postcodes that were not supplied.
        NeighbourhoodSourceError: If a remote `source` fails to download or
            cannot be parsed.
    """
    postcode_coords: dict[str, tuple[float, float]] = (
        {row.postcode_norm: (row.lat, row.lon) for row in postcodes}
        if postcodes is not None
        else {}
    )

    def _parse(path: Path) -> list[OfstedSchool]:
        try:
            return _parse_ofsted_csv_file(
                path, "utf-8-sig", postcode_coords, bbox, newest=newest
            )
        except UnicodeDecodeError:
            return _parse_ofsted_csv_file(
                path, "cp1252", postcode_coords, bbox, newest=newest
            )

    try:
        return _load_source(
            source,
            _parse,
            fallback_name="ofsted_schools.csv",
            label="Ofsted schools",
            cache_dir=cache_dir,
            client=client,
        )
    except _MissingOfstedPostcodesError as exc:
        raise ValueError(str(exc)) from None


def load_defra_pcm_grid(
    source: str | Path,
    *,
    bbox: BBox = DEFAULT_LONDON_BBOX,
    cache_dir: Path | None = None,
    client: httpx.Client | None = None,
) -> list[tuple[float, float, float]]:
    """Load Defra PCM 1 km OSGB cells around `bbox` as WGS84 tuples.

    Args:
        source: Local CSV path or HTTP(S) URL.
        bbox: Area to keep.
        cache_dir: Optional cache directory for remote downloads.
        client: Optional httpx.Client for dependency injection.

    Returns:
        List of `(lat, lon, value)` tuples for valid cells.

    Raises:
        FileNotFoundError: If a local `source` path does not exist.
        ValueError: If a local `source` is a directory, malformed, or has no
            valid grid cells in the area.
        NeighbourhoodSourceError: If a remote `source` fails to download or
            cannot be parsed.
    """
    to_wgs84 = osgb_to_wgs84()
    x_min, y_min, x_max, y_max = to_wgs84.transform_bounds(
        bbox.min_lon, bbox.min_lat, bbox.max_lon, bbox.max_lat, direction="INVERSE"
    )

    def _parse(path: Path) -> tuple[list[float], list[float], list[float]]:
        xs: list[float] = []
        ys: list[float] = []
        vals: list[float] = []
        with path.open("r", encoding="utf-8-sig", newline="") as handle:
            reader = csv.reader(handle)
            header = next(
                (
                    lowered
                    for _, row in zip(range(30), reader, strict=False)
                    if "x" in (lowered := [col.strip().lower() for col in row])
                    and "y" in lowered
                    and len(lowered) >= 3
                ),
                None,
            )
            if header is None:
                raise ValueError("missing x/y header")
            x_idx, y_idx = header.index("x"), header.index("y")
            val_idx = next(
                (
                    idx
                    for idx, col_name in enumerate(header)
                    if col_name and col_name not in {"gridcode", "x", "y"}
                ),
                None,
            )
            if val_idx is None:
                raise ValueError("missing pollutant value column")
            min_cols = max(x_idx, y_idx, val_idx) + 1
            for row in reader:
                if (
                    len(row) < min_cols
                    or not (raw_val := row[val_idx].strip())
                    or raw_val.upper() == "MISSING"
                ):
                    continue
                try:
                    x_coord = float(row[x_idx])
                    y_coord = float(row[y_idx])
                    val = float(raw_val)
                except ValueError:
                    continue
                if (
                    x_min <= x_coord <= x_max
                    and y_min <= y_coord <= y_max
                    and math.isfinite(val)
                    and val >= 0.0
                ):
                    xs.append(x_coord)
                    ys.append(y_coord)
                    vals.append(val)
        if not vals:
            raise ValueError("contained no valid cells in the area")
        return xs, ys, vals

    xs, ys, vals = _load_source(
        source,
        _parse,
        fallback_name="defra_pcm.csv",
        label="Defra PCM",
        cache_dir=cache_dir,
        client=client,
    )
    lons, lats = to_wgs84.transform(xs, ys)
    return [
        (float(lat), float(lon), val)
        for lat, lon, val in zip(lats, lons, vals, strict=True)
    ]


def _parse_optional_float(raw: str) -> float | None:
    """Parse a finite float string, returning None for blanks or markers."""
    cleaned = raw.strip().replace("%", "")
    if not cleaned or cleaned.upper() in {"N/A", "NA", "-", "..", "NULL"}:
        return None
    try:
        parsed = float(cleaned)
    except ValueError:
        return None
    return parsed if math.isfinite(parsed) else None


def _iter_ofcom_csv_streams(
    path: Path, areas: Collection[str]
) -> Iterator[io.TextIOBase]:
    """Yield CSV text streams for postcode `areas` from an Ofcom ZIP or CSV."""

    def _select(names: Sequence[str]) -> list[str]:
        csv_names = [
            name
            for name in sorted(names)
            if name.lower().endswith(".csv") and not _is_macos_metadata_entry(name)
        ]
        non_res = [
            name for name in csv_names if _OFCOM_RES_TOKEN_RE.search(name) is None
        ]
        candidates = non_res or csv_names
        matched = [
            name
            for name in candidates
            if (area_match := _OFCOM_AREA_FILE_RE.search(posixpath.basename(name)))
            is not None
            and area_match.group(1).upper() in areas
        ]
        return matched or candidates

    if path.suffix.lower() == ".zip" or zipfile.is_zipfile(path):
        with zipfile.ZipFile(path, "r") as archive:
            nested = sorted(
                (
                    name
                    for name in archive.namelist()
                    if name.lower().endswith(".zip")
                    and "postcode" in name.lower()
                    and not _is_macos_metadata_entry(name)
                ),
                key=lambda name: (
                    _OFCOM_RES_TOKEN_RE.search(name) is not None,
                    name.lower(),
                ),
            )
            if nested:
                with (
                    _open_bounded_zip_member(
                        archive,
                        nested[0],
                        MAX_OFCOM_NESTED_ZIP_BYTES,
                        "Ofcom nested ZIP",
                    ) as nested_stream,
                    tempfile.TemporaryFile() as spooled,
                ):
                    shutil.copyfileobj(nested_stream, spooled, length=65_536)
                    spooled.seek(0)
                    with zipfile.ZipFile(spooled, "r") as nested_archive:
                        for member in _select(nested_archive.namelist()):
                            with (
                                _open_bounded_zip_member(
                                    nested_archive,
                                    member,
                                    MAX_OFCOM_CSV_BYTES,
                                    "Ofcom CSV",
                                ) as csv_stream,
                                io.TextIOWrapper(
                                    csv_stream, encoding="utf-8-sig", newline=""
                                ) as text_stream,
                            ):
                                yield text_stream
            else:
                for member in _select(archive.namelist()):
                    with (
                        _open_bounded_zip_member(
                            archive, member, MAX_OFCOM_CSV_BYTES, "Ofcom CSV"
                        ) as csv_stream,
                        io.TextIOWrapper(
                            csv_stream, encoding="utf-8-sig", newline=""
                        ) as text_stream,
                    ):
                        yield text_stream
    else:
        with path.open("r", encoding="utf-8-sig", newline="") as text_stream:
            yield text_stream


# Share of homes and businesses that can get gigabit, 100 Mbps and 30 Mbps.
type _BroadbandShares = tuple[float, float, float]
_NO_BROADBAND_SHARES = (NO_DATA_U8, NO_DATA_U8, NO_DATA_U8)


def load_ofcom_broadband_coverage(
    source: str | Path = DEFAULT_BROADBAND_COVERAGE_URL,
    *,
    areas: Collection[str] = LONDON_POSTCODE_AREAS,
    cache_dir: Path | None = None,
    client: httpx.Client | None = None,
) -> dict[str, _BroadbandShares]:
    """Load postcode broadband coverage from Ofcom ZIP or CSV.

    Args:
        source: Local ZIP/CSV path or HTTP(S) URL.
        areas: Postcode areas to keep, such as `AL` and `SW`.
        cache_dir: Optional directory for caching remote downloads.
        client: Optional httpx.Client for dependency injection.

    Returns:
        Mapping from normalised postcode to the percentages of homes and
        businesses that can get gigabit, 100 Mbps and 30 Mbps.

    Raises:
        FileNotFoundError: If a local `source` path does not exist.
        ValueError: If a local `source` is a directory, malformed, missing
            required columns, or has no rows in `areas`.
        NeighbourhoodSourceError: If a remote `source` fails to download or
            cannot be parsed.
    """

    def _parse(path: Path) -> dict[str, _BroadbandShares]:
        shares_by_postcode: dict[str, _BroadbandShares] = {}
        for text_stream in _iter_ofcom_csv_streams(path, areas):
            reader = csv.reader(text_stream)
            header = next(reader, None)
            if not header:
                continue
            postcode_col = _resolve_column(
                header, ("postcode", "postcode_space", "pcds")
            )
            gigabit_col = _resolve_column(
                header, ("gigabit availability (% premises)",)
            )
            # Ofcom's 'UFBB availability' without a speed means 300 Mbps.
            ufbb_col = _resolve_column(
                header, ("ufbb (100mbit/s) availability (% premises)",)
            )
            sfbb_col = _resolve_column(header, ("sfbb availability (% premises)",))
            if (
                postcode_col is None
                or gigabit_col is None
                or ufbb_col is None
                or sfbb_col is None
            ):
                raise ValueError(
                    "missing postcode, Gigabit, UFBB (100Mbit/s) or SFBB "
                    "availability column"
                )
            postcode_idx, *share_idxs = (
                header.index(col)
                for col in (postcode_col, gigabit_col, ufbb_col, sfbb_col)
            )
            min_cols = max(postcode_idx, *share_idxs) + 1
            for row in reader:
                if (
                    len(row) < min_cols
                    or _postcode_area(postcode := normalize_postcode(row[postcode_idx]))
                    not in areas
                ):
                    continue
                gigabit, ufbb, sfbb = (
                    _parse_optional_float(row[idx]) for idx in share_idxs
                )
                if gigabit is None or ufbb is None or sfbb is None:
                    continue
                shares = (gigabit, ufbb, sfbb)
                if all(0.0 <= share <= 100.0 for share in shares):
                    shares_by_postcode[postcode] = shares
        if not shares_by_postcode:
            raise ValueError("contained no postcode rows in the area")
        return shares_by_postcode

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
    areas: Collection[str] = LONDON_POSTCODE_AREAS,
    cache_dir: Path | None = None,
    client: httpx.Client | None = None,
) -> dict[str, float]:
    """Load postcode-level Ofcom median download speeds from ZIP or CSV.

    Only accepts sources providing a postcode column alongside a real median
    download speed column (`Median download speed (Mbit/s)`).

    Args:
        source: Local ZIP/CSV path or HTTP(S) URL.
        areas: Postcode areas to keep, such as `AL` and `SW`.
        cache_dir: Optional directory for caching remote downloads.
        client: Optional httpx.Client for dependency injection.

    Returns:
        Mapping from normalised postcode to median download Mbps.

    Raises:
        FileNotFoundError: If a local `source` path does not exist.
        ValueError: If a local `source` is a directory, malformed, missing a
            median download speed column, or has no usable rows in `areas`.
        NeighbourhoodSourceError: If a remote `source` fails to download or
            cannot be parsed.
    """

    def _parse(path: Path) -> dict[str, float]:
        speed_by_postcode: dict[str, float] = {}
        saw_median_col = False
        for text_stream in _iter_ofcom_csv_streams(path, areas):
            reader = csv.reader(text_stream)
            header = next(reader, None)
            if not header:
                continue
            col_indices = {col: idx for idx, col in enumerate(header)}
            postcode_col = _resolve_column(
                header, ("postcode", "postcode_space", "pcds")
            )
            median_col = _resolve_column(
                header,
                (
                    "median download speed (mbit/s)",
                    "median_download_mbps",
                    "median download speed",
                ),
            )
            if postcode_col is None or median_col is None:
                continue
            saw_median_col = True
            postcode_idx = col_indices[postcode_col]
            median_idx = col_indices[median_col]
            min_cols = max(postcode_idx, median_idx) + 1
            for row in reader:
                if (
                    len(row) >= min_cols
                    and _postcode_area(
                        postcode := normalize_postcode(row[postcode_idx])
                    )
                    in areas
                    and (speed := _parse_optional_float(row[median_idx])) is not None
                    and speed > 0.0
                ):
                    speed_by_postcode[postcode] = speed
        if not saw_median_col:
            raise ValueError("missing postcode median download speed column")
        if not speed_by_postcode:
            raise ValueError("contained no usable postcode speed data in the area")
        return speed_by_postcode

    return _load_source(
        source,
        _parse,
        fallback_name="broadband_performance.zip",
        label="Ofcom performance",
        cache_dir=cache_dir,
        client=client,
    )


def _encode_positive_u16(value: float | None, *, scale: float = 1.0) -> int:
    """Encode a strictly positive float as u16, clamping tiny values to 1."""
    if value is None or value <= 0.0:
        return 0
    return min(U16_MAX, max(1, round(value * scale)))


@dataclass(frozen=True, slots=True)
class _BroadbandIndex:
    """Per-hex broadband samples plus 500 m nearest-postcode fallback grids."""

    hex_shares: dict[int, list[_BroadbandShares]]
    hex_speed: dict[int, list[float]]
    shares_fallback_grid: _SpatialPointGrid[_BroadbandShares]
    speed_fallback_grid: _SpatialPointGrid[float]


def _build_broadband_index(
    postcodes: Sequence[_PostcodeRow],
    target_hex_set: set[int],
    shares_by_postcode: dict[str, _BroadbandShares],
    speed_by_postcode: dict[str, float],
) -> _BroadbandIndex:
    """Group postcode broadband metrics by H3 cell and spatial fallback."""
    hex_shares: dict[int, list[_BroadbandShares]] = defaultdict(list)
    hex_speed: dict[int, list[float]] = defaultdict(list)
    shares_fallback_grid: _SpatialPointGrid[_BroadbandShares] = _SpatialPointGrid(
        BROADBAND_FALLBACK_DIST_M, thames_aware=True
    )
    speed_fallback_grid: _SpatialPointGrid[float] = _SpatialPointGrid(
        BROADBAND_FALLBACK_DIST_M, thames_aware=True
    )
    if shares_by_postcode or speed_by_postcode:
        for postcode in postcodes:
            cell = h3_int.latlng_to_cell(postcode.lat, postcode.lon, H3_RESOLUTION)
            if (shares := shares_by_postcode.get(postcode.postcode_norm)) is not None:
                shares_fallback_grid.add(postcode.lat, postcode.lon, shares)
                if cell in target_hex_set:
                    hex_shares[cell].append(shares)
            if (speed := speed_by_postcode.get(postcode.postcode_norm)) is not None:
                speed_fallback_grid.add(postcode.lat, postcode.lon, speed)
                if cell in target_hex_set:
                    hex_speed[cell].append(speed)
    return _BroadbandIndex(
        hex_shares=hex_shares,
        hex_speed=hex_speed,
        shares_fallback_grid=shares_fallback_grid,
        speed_fallback_grid=speed_fallback_grid,
    )


def _resolve_hex_broadband(
    cell: int,
    lat: float,
    lon: float,
    broadband_index: _BroadbandIndex,
) -> tuple[tuple[int, int, int], int]:
    """Resolve encoded availability percentages and typical speed for one hex.

    Returns:
        Gigabit, 100 Mbps and 30 Mbps availability, and the median download
        speed in Mbps.
    """
    if cell in broadband_index.hex_shares:
        gigabit, ufbb, sfbb = zip(*broadband_index.hex_shares[cell], strict=True)
        encoded_shares = (
            round(statistics.fmean(gigabit)),
            round(statistics.fmean(ufbb)),
            round(statistics.fmean(sfbb)),
        )
    elif nearest := broadband_index.shares_fallback_grid.nearest_same_bank(lat, lon):
        gigabit, ufbb, sfbb = nearest[1]
        encoded_shares = round(gigabit), round(ufbb), round(sfbb)
    else:
        encoded_shares = _NO_BROADBAND_SHARES

    if cell in broadband_index.hex_speed:
        speed_val: float | None = float(
            statistics.median(broadband_index.hex_speed[cell])
        )
    else:
        fallback_spd = broadband_index.speed_fallback_grid.nearest_same_bank(lat, lon)
        speed_val = fallback_spd[1] if fallback_spd is not None else None

    return encoded_shares, _encode_positive_u16(speed_val)


def _distance_to_walk_mins(dist_m: float) -> int:
    """Convert crow-flies metres to capped u8 walk minutes (0..=254)."""
    return min(
        MAX_WALK_MINS_U8, max(0, round(dist_m * WALK_DETOUR_FACTOR / WALK_SPEED_MPM))
    )


def _build_point_grid[T](
    items: Iterable[tuple[float, float, T]],
    max_dist_m: float,
    *,
    thames_aware: bool = False,
) -> _SpatialPointGrid[T]:
    """Build a bounded spatial grid from `(lat, lon, payload)` triples."""
    grid: _SpatialPointGrid[T] = _SpatialPointGrid(
        max_dist_m, thames_aware=thames_aware
    )
    for lat, lon, payload in items:
        grid.add(lat, lon, payload)
    return grid


def _build_place_grid(places: Iterable[Place]) -> _SpatialPointGrid[Place]:
    """Index places by location, each carrying its own identity."""
    exact = [place.rounded() for place in places]
    return _build_point_grid(
        ((place.lat, place.lon, place) for place in exact),
        OSM_MAX_DIST_M,
        thames_aware=True,
    )


# In December 2026 the parts of a common with one name had their middles up to
# 2.6 km apart, and the nearest two parks with one name were 3.3 km apart.
SAME_PARK_DIST_M = 3_000.0


def _is_in_outline(lat: float, lon: float, park: ParkPolygon) -> bool:
    """Tell whether a point is in a park or one of its holes."""
    return (
        park.min_lat <= lat <= park.max_lat
        and park.min_lon <= lon <= park.max_lon
        and _point_in_ring(lat, lon, park.outer_ring)
    )


def _is_same_park(first: ParkPolygon, second: ParkPolygon) -> bool:
    """Tell whether two outlines are of one park, so that it is listed once."""
    if first.osm_id == second.osm_id:
        return True
    pins = first.place[:2], second.place[:2]
    names = _plain_words(first.place.name), _plain_words(second.place.name)
    if names[0] == names[1] and first.place.name:
        # Some commons are mapped as several parks, with roads between them.
        return haversine_m(*pins[0], *pins[1]) <= SAME_PARK_DIST_M
    # A field with no name, or the park's in its own, is part of the park
    # around it.
    return (
        not first.place.name
        or not second.place.name
        or names[0] in names[1]
        or names[1] in names[0]
    ) and (_is_in_outline(*pins[0], second) or _is_in_outline(*pins[1], first))


def _index_parks(parks: Sequence[ParkPolygon]) -> dict[Place, ParkPolygon]:
    """Index parks by pin, naming unnamed ones after their closest named copy.

    Do this before any are joined, so that two unnamed fields of one common
    aren't both listed under its name.
    """
    named = [park for park in parks if park.place.name]
    index = {park.place: park for park in parks}
    for pin, park in index.items():
        if pin.name:
            continue
        copies = [other.place for other in named if _is_same_park(park, other)]
        if copies:
            closest = min(copies, key=lambda copy: haversine_m(*pin[:2], *copy[:2]))
            index[pin] = replace(park, place=pin._replace(name=closest.name))
    return index


def _nearest_parks(
    lat: float,
    lon: float,
    grid: _SpatialPointGrid[Place],
    parks: Mapping[Place, ParkPolygon],
) -> list[tuple[int, Place]]:
    """Return walking minutes and pins of the nearest parks, nearest first."""
    parks_here = [
        (pin, park)
        for pin, park in parks.items()
        if _is_in_outline(lat, lon, park)
        and not any(_point_in_ring(lat, lon, hole) for hole in park.inner_rings)
    ]
    # Prefer a park with its own name when they overlap, such as a wood in a
    # common.
    parks_here.sort(key=lambda item: not item[0].name)
    found = [(park, 0.0) for _, park in parks_here]
    found += [(parks[pin], dist) for pin, dist in grid.nearest_each(lat, lon)]
    chosen: list[tuple[ParkPolygon, float]] = []
    for park, dist in found:
        is_full = len(chosen) == NUM_NEAREST
        if is_full and not park.place.name:
            continue
        if not any(_is_same_park(park, other) for other, _ in chosen):
            # When none of three has a name, put the nearest that has in third
            # place, so that people can look one up.
            chosen[NUM_NEAREST - 1 :] = [(park, dist)]
        if len(chosen) == NUM_NEAREST and any(other.place.name for other, _ in chosen):
            break
    return [(_distance_to_walk_mins(dist), park.place) for park, dist in chosen]


def check_places(table: NeighbourhoodTable, places: PlaceTable) -> None:
    """Check that the nearest places give the published walking times.

    Args:
        table: The neighbourhood figures.
        places: The places built with them.

    Raises:
        ValueError: If a place would contradict a figure.
    """
    if len(places.parks) != table.num_hexes:
        raise ValueError(
            f"places.bin has {len(places.parks)} areas, not {table.num_hexes}"
        )
    if not places.kinds:
        # Versions 1 and 2 are read without their places.
        return
    for park_mins, parks in zip(table.park_walk_mins, places.parks, strict=True):
        mins = [mins for mins, _ in parks] or [NO_DATA_U8]
        if mins[0] != park_mins or mins != sorted(mins):
            raise ValueError(f"places.bin has parks {mins} mins away, not {park_mins}")
    for name, kind in places.kinds.items():
        grid = _build_place_grid(kind)
        # Looking up every area would take most of a minute.
        for row in range(0, table.num_hexes, 10):
            nearest = grid.nearest(*h3_int.cell_to_latlng(table.hex_h3_indices[row]))
            mins = _distance_to_walk_mins(nearest[0]) if nearest else NO_DATA_U8
            if mins != getattr(table, name)[row]:
                raise ValueError(f"places.bin gives another {name}: {mins}")


def load_nhs_lists(
    *, cache_dir: Path | None = None, client: httpx.Client | None = None
) -> NhsLists:
    """Download the NHS lists of GP practices, branch surgeries, and hospitals.

    Args:
        cache_dir: Optional directory for caching the downloads.
        client: Optional httpx.Client for dependency injection.

    Raises:
        NeighbourhoodSourceError: If a list fails to download, cannot be
            parsed, or is shorter than usual.
    """
    load = partial(_load_source, cache_dir=cache_dir, client=client)
    return NhsLists(
        load(
            GP_PRACTICES_URL,
            parse_gp_practices,
            fallback_name="epraccur.csv",
            label="NHS GP practices",
        ),
        load(
            GP_BRANCHES_URL,
            parse_gp_branches,
            fallback_name="ebranchs.csv",
            label="NHS GP branches",
        ),
        load(
            HOSPITALS_URL,
            parse_hospitals,
            fallback_name="hospitals.csv",
            label="NHS hospitals",
        ),
    )


def _locate_nhs_places(
    lists: NhsLists, postcodes: Iterable[_PostcodeRow], osm_gps: Iterable[Place]
) -> tuple[list[Place], list[Place]]:
    """Return GP surgeries and hospitals at the centres of their postcodes.

    Count a branch surgery only if OSM also shows a surgery or clinic there,
    because the NHS list keeps many branches that have closed.
    """
    coords = {row.postcode_norm: (row.lat, row.lon) for row in postcodes}
    osm_grid = _build_place_grid(osm_gps)
    # Name a shared building after a main practice, and always the same one.
    gps = dict(sorted(lists.practices.values(), reverse=True))
    for branch in lists.branches:
        if (
            branch.practice_code in lists.practices
            and branch.postcode in coords
            and (nearest := osm_grid.nearest(*coords[branch.postcode])) is not None
            and nearest[0] <= GP_BRANCH_CONFIRM_DIST_M
        ):
            gps.setdefault(branch.postcode, branch.name)
    gp_places, hospital_places = (
        [Place(*coords[pc], name) for pc, name in names.items() if pc in coords]
        for names in (gps, lists.hospitals)
    )
    return gp_places, hospital_places


def build_neighbourhood_table(
    *,
    target_hexes: Iterable[int],
    council_tax_source: str | Path | None = DEFAULT_COUNCIL_TAX_URL,
    onspd_path: Path | None = None,
    osm_path: Path | None = None,
    ofsted_source: str | Path | None = None,
    no2_source: str | Path | None = DEFAULT_NO2_URL,
    pm25_source: str | Path | None = DEFAULT_PM25_URL,
    broadband_coverage_source: str | Path | None = DEFAULT_BROADBAND_COVERAGE_URL,
    broadband_performance_source: str | Path | None = DEFAULT_BROADBAND_PERFORMANCE_URL,
    cache_dir: Path | None = None,
    client: httpx.Client | None = None,
) -> tuple[NeighbourhoodTable, dict[str, int], PlaceTable]:
    """Build an LCMN NeighbourhoodTable for target H3 Res-9 hexes.

    Args:
        target_hexes: Target H3 Res-9 integer cell indices.
        council_tax_source: MHCLG Council Tax ODS/CSV path or URL (or None).
        onspd_path: Optional ONSPD CSV/ZIP/Parquet path.
        osm_path: Optional OSM PBF/XML path.
        ofsted_source: Optional Ofsted schools CSV path or URL.
        no2_source: Defra PCM NO2 CSV path or URL (or None).
        pm25_source: Defra PCM PM2.5 CSV path or URL (or None).
        broadband_coverage_source: Ofcom coverage ZIP/CSV path or URL, or an
            earlier `neighbourhood.bin` whose broadband figures to keep.
        broadband_performance_source: Ofcom performance ZIP/CSV path or URL.
        cache_dir: Optional local cache directory for remote downloads.
        client: Optional httpx.Client for dependency injection.

    Returns:
        Tuple of `(NeighbourhoodTable, coverage_stats, places)`, where
        `places` holds the places behind the walking times in the table.

    Raises:
        FileNotFoundError: If a configured local input file does not exist.
        ValueError: If `target_hexes` is invalid or exceeds `MAX_HEXES`, or
            a local input source is invalid or malformed.
        NeighbourhoodSourceError: If a remote data source fails to download
            or cannot be parsed.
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
            "school_hexes",
            "gp_hexes",
            "hospital_hexes",
        )
    }
    if not sorted_hexes:
        return NeighbourhoodTable.empty(), stats, PlaceTable({}, [])

    bounds = _hex_bounds(sorted_hexes)
    all_postcodes = (
        load_onspd_postcodes(onspd_path, bbox=bounds, include_ended=True)
        if onspd_path is not None
        else []
    )
    postcodes = [row for row in all_postcodes if not row.ended]
    if postcodes and len(postcodes) == len(all_postcodes):
        logger.warning(
            "%s has no withdrawn postcodes, so hospitals and GPs that the NHS "
            "lists under one are missing. Use the full ONSPD file instead.",
            onspd_path,
        )
    areas = {area for p in postcodes if (area := _postcode_area(p.postcode_norm))}
    pc_grid = _build_point_grid(
        ((p.lat, p.lon, p) for p in postcodes), POSTCODE_MAX_DIST_M, thames_aware=True
    )

    def _should_load(src: str | Path | None) -> bool:
        return src is not None and (onspd_path is not None or not _is_http_url(src))

    authorities = (
        _load_authorities(council_tax_source, cache_dir=cache_dir, client=client)
        if council_tax_source is not None and _should_load(council_tax_source)
        else {}
    )
    authority_names = {item.code: name for name, item in authorities.items()}
    amenities = extract_osm_amenities(osm_path) if osm_path is not None else None
    park_grid = _build_point_grid(
        amenities.park_points if amenities else (), OSM_MAX_DIST_M, thames_aware=True
    )
    super_grid = _build_place_grid(amenities.supermarkets if amenities else ())
    convenience_grid = _build_place_grid(
        amenities.convenience_stores if amenities else ()
    )
    gym_grid = _build_place_grid(amenities.gyms if amenities else ())
    going_out_grid = _build_point_grid(
        amenities.going_out if amenities else (),
        GOING_OUT_MAX_DIST_M,
        thames_aware=True,
    )
    green_shares = (
        green_space_shares(osm_path, sorted_hexes)
        if osm_path is not None
        else [None] * len(sorted_hexes)
    )
    # Without postcodes, leave GPs and hospitals unknown, not guessed from OSM.
    gps, hospitals = (
        _locate_nhs_places(
            load_nhs_lists(cache_dir=cache_dir, client=client),
            # The NHS still lists some open sites under withdrawn postcodes.
            all_postcodes,
            amenities.gps if amenities else (),
        )
        if onspd_path is not None
        else ([], [])
    )
    gp_grid = _build_place_grid(gps)
    hospital_grid = _build_place_grid(hospitals)
    parks = _index_parks(amenities.park_polygons if amenities else ())

    schools = (
        load_ofsted_schools(
            ofsted_source,
            postcodes=postcodes,
            bbox=bounds,
            cache_dir=cache_dir,
            client=client,
        )
        if ofsted_source is not None
        else []
    )
    school_grid = _build_place_grid(
        school.to_place() for school in schools if school.good
    )
    school_v3_grids = {
        name: _build_place_grid(
            school.to_place()
            for school in schools
            if getattr(school, rating)
            and (school_type is None or getattr(school, school_type))
        )
        for name, (rating, school_type) in _SCHOOL_V3_COLUMNS.items()
    }

    no2_grid = _build_point_grid(
        load_defra_pcm_grid(no2_source, bbox=bounds, cache_dir=cache_dir, client=client)
        if no2_source is not None
        else (),
        DEFRA_MAX_DIST_M,
    )
    pm25_grid = _build_point_grid(
        load_defra_pcm_grid(
            pm25_source, bbox=bounds, cache_dir=cache_dir, client=client
        )
        if pm25_source is not None
        else (),
        DEFRA_MAX_DIST_M,
    )

    kept_shares: dict[int, tuple[int, int, int]] | None = None
    kept_speed: dict[int, int] = {}
    if str(broadband_coverage_source).endswith(".bin"):
        earlier = read_neighbourhood_bin(Path(str(broadband_coverage_source)))
        # An earlier version without 100 and 30 Mbps reads them as unknown.
        kept_shares = dict(
            zip(
                earlier.hex_h3_indices,
                zip(
                    earlier.gigabit_pct,
                    earlier.broadband_100_pct,
                    earlier.broadband_30_pct,
                    strict=True,
                ),
                strict=True,
            )
        )
        kept_speed = dict(
            zip(earlier.hex_h3_indices, earlier.median_download_mbps, strict=True)
        )
        broadband_coverage_source = None
    shares_by_postcode = (
        load_ofcom_broadband_coverage(
            broadband_coverage_source, areas=areas, cache_dir=cache_dir, client=client
        )
        if broadband_coverage_source is not None and onspd_path is not None
        else {}
    )
    speed_by_postcode = (
        load_ofcom_broadband_performance(
            broadband_performance_source,
            areas=areas,
            cache_dir=cache_dir,
            client=client,
        )
        if broadband_performance_source is not None and onspd_path is not None
        else {}
    )

    broadband_index = _build_broadband_index(
        postcodes, set(sorted_hexes), shares_by_postcode, speed_by_postcode
    )

    borough_names: list[str] = []
    outcodes: list[str] = []
    council_tax_values: list[int] = []
    park_mins: list[int] = []
    supermarket_mins: list[int] = []
    gym_mins: list[int] = []
    broadband_shares: list[tuple[int, int, int]] = []
    median_speeds: list[int] = []
    no2_values: list[int] = []
    pm25_values: list[int] = []
    school_mins: list[int] = []
    school_v3_mins: dict[str, list[int]] = {name: [] for name in _SCHOOL_V3_COLUMNS}
    gp_mins: list[int] = []
    hospital_mins: list[int] = []
    convenience_mins: list[int] = []
    going_out_counts: dict[str, list[int]] = {name: [] for name in _V7_COLUMNS}

    place_layers: list[tuple[str, _SpatialPointGrid[Place], list[int], str | None]] = [
        ("supermarket_walk_mins", super_grid, supermarket_mins, "supermarket_hexes"),
        ("gym_walk_mins", gym_grid, gym_mins, "gym_hexes"),
        ("school_walk_mins", school_grid, school_mins, "school_hexes"),
        ("gp_walk_mins", gp_grid, gp_mins, "gp_hexes"),
        ("hospital_walk_mins", hospital_grid, hospital_mins, "hospital_hexes"),
        *(
            (name, grid, school_v3_mins[name], None)
            for name, grid in school_v3_grids.items()
        ),
        ("convenience_walk_mins", convenience_grid, convenience_mins, None),
    ]
    places = PlaceTable({name: grid.payloads() for name, grid, *_ in place_layers}, [])
    for cell in sorted_hexes:
        lat, lon = h3_int.cell_to_latlng(cell)
        borough = ""
        outcode = ""
        council_tax_gbp = 0
        if (nearest_pc := pc_grid.nearest_same_bank(lat, lon)) is not None:
            outcode = nearest_pc[1].outcode
            borough = nearest_pc[1].borough_name or authority_names.get(
                nearest_pc[1].lad_code or "", ""
            )
            if borough:
                stats["borough_hexes"] += 1
                if borough in authorities:
                    council_tax_gbp = authorities[borough].band_d_gbp
                stats["council_tax_hexes"] += int(council_tax_gbp > 0)
        borough_names.append(borough)
        outcodes.append(outcode)
        council_tax_values.append(council_tax_gbp)

        nearest_parks = _nearest_parks(lat, lon, park_grid, parks)
        places.parks.append(nearest_parks)
        park_mins.append(nearest_parks[0][0] if nearest_parks else NO_DATA_U8)
        stats["park_hexes"] += bool(nearest_parks)
        for _, grid, dest_mins, stat_key in place_layers:
            nearest_place = grid.nearest(lat, lon)
            dest_mins.append(
                _distance_to_walk_mins(nearest_place[0])
                if nearest_place is not None
                else NO_DATA_U8
            )
            if nearest_place is not None and stat_key is not None:
                stats[stat_key] += 1

        going_out_here = Counter(going_out_grid.within_range(lat, lon))
        for name, counts in going_out_counts.items():
            # Without map data, 0 would wrongly say that nothing is nearby.
            counts.append(going_out_here[name] if amenities else NO_DATA_U16)

        encoded_shares, encoded_speed = _resolve_hex_broadband(
            cell, lat, lon, broadband_index
        )
        if kept_shares is not None:
            # Leave areas without a published figure unknown.
            encoded_shares = kept_shares.get(cell, _NO_BROADBAND_SHARES)
            if broadband_performance_source is None:
                encoded_speed = kept_speed.get(cell, 0)
        broadband_shares.append(encoded_shares)
        median_speeds.append(encoded_speed)
        stats["broadband_hexes"] += int(
            encoded_shares[0] != NO_DATA_U8 or encoded_speed > 0
        )

        nearest_no2 = no2_grid.nearest(lat, lon)
        nearest_pm25 = pm25_grid.nearest(lat, lon)
        no2_encoded = _encode_positive_u16(
            nearest_no2[1] if nearest_no2 is not None else None, scale=10.0
        )
        pm25_encoded = _encode_positive_u16(
            nearest_pm25[1] if nearest_pm25 is not None else None, scale=10.0
        )
        no2_values.append(no2_encoded)
        pm25_values.append(pm25_encoded)
        stats["air_quality_hexes"] += int(no2_encoded > 0 or pm25_encoded > 0)

    prepared = load_noise_flood()
    no_data = (NO_DATA_U8, NO_DATA_U8)
    noise_flood = [prepared.get(cell, no_data) for cell in sorted_hexes]

    string_table = ("", *sorted({val for val in (*borough_names, *outcodes) if val}))
    string_to_idx = {val: idx for idx, val in enumerate(string_table)}
    return (
        NeighbourhoodTable(
            hex_h3_indices=tuple(sorted_hexes),
            borough_name_idx=tuple(string_to_idx[val] for val in borough_names),
            outcode_idx=tuple(string_to_idx[val] for val in outcodes),
            council_tax_band_d_gbp=tuple(council_tax_values),
            park_walk_mins=tuple(park_mins),
            supermarket_walk_mins=tuple(supermarket_mins),
            gym_walk_mins=tuple(gym_mins),
            gigabit_pct=tuple(shares[0] for shares in broadband_shares),
            median_download_mbps=tuple(median_speeds),
            no2_ugm3_x10=tuple(no2_values),
            pm25_ugm3_x10=tuple(pm25_values),
            school_walk_mins=tuple(school_mins),
            gp_walk_mins=tuple(gp_mins),
            hospital_walk_mins=tuple(hospital_mins),
            string_table=string_table,
            **{name: tuple(mins) for name, mins in school_v3_mins.items()},
            noise_db=tuple(noise for noise, _ in noise_flood),
            flood_pct=tuple(flood for _, flood in noise_flood),
            convenience_walk_mins=tuple(convenience_mins),
            broadband_100_pct=tuple(shares[1] for shares in broadband_shares),
            broadband_30_pct=tuple(shares[2] for shares in broadband_shares),
            **{name: tuple(counts) for name, counts in going_out_counts.items()},
            green_space_pct=tuple(
                NO_DATA_U8 if share is None else share for share in green_shares
            ),
        ),
        stats,
        places,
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
    ofsted_source: str | Path | None = None,
    no2_source: str | Path | None = DEFAULT_NO2_URL,
    pm25_source: str | Path | None = DEFAULT_PM25_URL,
    broadband_coverage_source: str | Path | None = DEFAULT_BROADBAND_COVERAGE_URL,
    broadband_performance_source: str | Path | None = DEFAULT_BROADBAND_PERFORMANCE_URL,
    cache_dir: Path | None = None,
    parquet_out_path: Path | None = None,
    places_out_path: Path | None = None,
    format_version: int | None = None,
    client: httpx.Client | None = None,
) -> NeighbourhoodBuildResult:
    """Build and atomically write an LCMN `neighbourhood.bin` snapshot.

    Defaults to LCMN v8 (47 bytes/hex, adding green space nearby) unless
    `format_version` requests an older version.

    Args:
        out_path: Destination path for `neighbourhood.bin`.
        walks_path: Path to `h3_walks.bin` or hex filter file.
        buses_walks_path: Optional `h3_walks_buses.bin` unioned with walks.
        cycles_walks_path: Optional `h3_cycles.bin` unioned with walks.
        target_hexes: Optional explicit H3 Res-9 integer indices.
        council_tax_source: Council Tax ODS/CSV path or URL (or None).
        onspd_path: Optional ONSPD CSV/ZIP/Parquet path.
        osm_path: Optional OSM PBF/XML path.
        ofsted_source: Optional Ofsted schools CSV path or URL.
        no2_source: Defra PCM NO2 CSV path or URL (or None).
        pm25_source: Defra PCM PM2.5 CSV path or URL (or None).
        broadband_coverage_source: Ofcom coverage ZIP/CSV path or URL.
        broadband_performance_source: Ofcom performance ZIP/CSV path or URL.
        cache_dir: Optional directory for caching remote downloads.
        parquet_out_path: Optional ZSTD Parquet inspection output path.
        places_out_path: Optional path for `places.bin`, which names the place
            behind each walking time in this exact `neighbourhood.bin`.
        format_version: Explicit LCMN format version (1-8). Defaults to 8.
        client: Optional httpx.Client for dependency injection.

    Returns:
        NeighbourhoodBuildResult with byte count and per-layer coverage.

    Raises:
        FileNotFoundError: If a configured local input file does not exist.
        OSError: If writing the staged binary or Parquet output fails.
        ValueError: If path arguments conflict, `format_version` is invalid,
            an output would overwrite an input, or any local input is invalid.
        NeighbourhoodSourceError: If a remote data source fails to download
            or cannot be parsed.
    """
    if format_version is None:
        resolved_version = NEIGHBOURHOOD_BIN_VERSION
    elif (
        not _is_int(format_version)
        or format_version not in NEIGHBOURHOOD_BIN_SUPPORTED_VERSIONS
    ):
        raise ValueError(f"Unsupported LCMN version: {format_version}")
    else:
        resolved_version = format_version

    if (walks_path is None) == (target_hexes is None):
        raise ValueError("Provide exactly one of walks_path or target_hexes")
    if target_hexes is not None and (
        buses_walks_path is not None or cycles_walks_path is not None
    ):
        raise ValueError(
            "Cannot combine target_hexes with buses_walks_path or cycles_walks_path."
        )
    if parquet_out_path is not None and _is_same_file(out_path, parquet_out_path):
        raise ValueError("Binary and Parquet output paths must be different")
    if places_out_path is not None and any(
        path is not None and _is_same_file(places_out_path, path)
        for path in (out_path, parquet_out_path)
    ):
        raise ValueError("The places output path must differ from the others")

    local_inputs = [
        p
        for p in (walks_path, buses_walks_path, cycles_walks_path, onspd_path, osm_path)
        if p is not None
    ] + [
        Path(s)
        for s in (
            council_tax_source,
            ofsted_source,
            no2_source,
            pm25_source,
            broadband_coverage_source,
            broadband_performance_source,
        )
        if s is not None and not _is_http_url(s)
    ]
    for output in (out_path, parquet_out_path, places_out_path):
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

    table, stats, places = build_neighbourhood_table(
        target_hexes=hex_union,
        council_tax_source=council_tax_source,
        onspd_path=onspd_path,
        osm_path=osm_path,
        ofsted_source=ofsted_source,
        no2_source=no2_source,
        pm25_source=pm25_source,
        broadband_coverage_source=broadband_coverage_source,
        broadband_performance_source=broadband_performance_source,
        cache_dir=cache_dir,
        client=client,
    )
    # Mask dropped columns so binary, Parquet, and summary stats match.
    dropped: list[str] = []
    if resolved_version < NEIGHBOURHOOD_BIN_VERSION_V8:
        dropped.extend(_V8_COLUMNS)
    if resolved_version < NEIGHBOURHOOD_BIN_VERSION_V7:
        dropped.extend(_V7_COLUMNS)
    if resolved_version < NEIGHBOURHOOD_BIN_VERSION_V6:
        dropped.extend(_V6_COLUMNS)
    if resolved_version < NEIGHBOURHOOD_BIN_VERSION_V5:
        dropped.extend(_V5_COLUMNS)
    if resolved_version < NEIGHBOURHOOD_BIN_VERSION_V4:
        dropped.extend(_V4_COLUMNS)
    if resolved_version < NEIGHBOURHOOD_BIN_VERSION_V3:
        dropped.extend(_SCHOOL_V3_COLUMNS)
    if resolved_version < NEIGHBOURHOOD_BIN_VERSION_V2:
        dropped.extend(_V2_WALK_COLUMNS)
    if dropped:
        masked: dict[str, Any] = {
            name: (_NO_DATA_BY_COLUMN[name],) * table.num_hexes for name in dropped
        }
        table = replace(table, **masked)
        for name in dropped:
            places.kinds.pop(name, None)
    if resolved_version == NEIGHBOURHOOD_BIN_VERSION_V1:
        stats["school_hexes"] = 0
        stats["gp_hexes"] = 0
        stats["hospital_hexes"] = 0

    payload = serialize_neighbourhood_binary(table, version=resolved_version)
    with _staged_output(out_path) as staged_bin:
        staged_bin.write_bytes(payload)
        if parquet_out_path is not None:
            _write_parquet_atomic(table.to_dataframe(), parquet_out_path)
        if places_out_path is not None:
            with _staged_output(places_out_path) as staged_places:
                staged_places.write_bytes(serialize_places(places, payload))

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
        if args.onspd_path is None:
            explicit_flags = [
                flag
                for flag, value in (
                    ("--council-tax-source", args.council_tax_source),
                    ("--broadband-coverage-source", args.broadband_coverage_source),
                    (
                        "--broadband-performance-source",
                        args.broadband_performance_source,
                    ),
                )
                if value is not None
            ]
            if explicit_flags:
                raise ValueError(
                    f"--onspd-path is required when specifying "
                    f"{', '.join(explicit_flags)}"
                )
            print(
                "warning: --onspd-path omitted; skipping borough, outcode, "
                "council tax, broadband, GP, and hospital layers",
                file=sys.stderr,
            )
            council_tax_source: str | Path | None = None
            broadband_coverage_source: str | Path | None = None
            broadband_performance_source: str | Path | None = None
        else:
            council_tax_source = (
                args.council_tax_source
                if args.council_tax_source is not None
                else DEFAULT_COUNCIL_TAX_URL
            )
            broadband_coverage_source = (
                args.broadband_coverage_source
                if args.broadband_coverage_source is not None
                else DEFAULT_BROADBAND_COVERAGE_URL
            )
            broadband_performance_source = (
                args.broadband_performance_source
                if args.broadband_performance_source is not None
                else DEFAULT_BROADBAND_PERFORMANCE_URL
            )

        result = build_neighbourhood_snapshot(
            out_path=args.output,
            walks_path=args.walks_bin,
            buses_walks_path=args.buses_walks_bin,
            cycles_walks_path=args.cycles_walks_bin,
            council_tax_source=council_tax_source,
            onspd_path=args.onspd_path,
            osm_path=args.osm_path,
            ofsted_source=args.ofsted_csv,
            no2_source=args.no2_source,
            pm25_source=args.pm25_source,
            broadband_coverage_source=broadband_coverage_source,
            broadband_performance_source=broadband_performance_source,
            cache_dir=args.cache_dir,
            parquet_out_path=args.parquet_output,
            places_out_path=args.places_output,
            format_version=args.format_version,
        )
    except (ValueError, pl.exceptions.PolarsError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    except (OSError, NeighbourhoodSourceError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    msg = (
        f"Built {result.out_path}: {result.total_hexes} hexes "
        f"(borough={result.borough_hexes}, ct={result.council_tax_hexes}, "
        f"park={result.park_hexes}, super={result.supermarket_hexes}, "
        f"gym={result.gym_hexes}, bb={result.broadband_hexes}, "
        f"aq={result.air_quality_hexes}, school={result.school_hexes}, "
        f"gp={result.gp_hexes}, hospital={result.hospital_hexes}, "
        f"{result.bytes_written} bytes)"
    )
    if result.parquet_path is not None:
        msg += f", parquet -> {result.parquet_path}"
    if args.places_output is not None:
        msg += f", places -> {args.places_output}"
    print(msg)
    return 0


def register_neighbourhood_commands(subparsers: Any) -> None:
    """Register the `neighbourhood` subcommand group on the top-level CLI.

    Args:
        subparsers: Subparsers action from ArgumentParser.add_subparsers.
    """
    nb_parser = subparsers.add_parser(
        "neighbourhood",
        help="Build H3 Res-9 neighbourhood snapshots.",
    )
    nb_parser.set_defaults(handler=lambda _args: (nb_parser.print_help(), 0)[1])
    build_parser = nb_parser.add_subparsers(dest="neighbourhood_command").add_parser(
        "build",
        help="Build neighbourhood.bin (LCMN v1-v8) from public datasets.",
    )
    build_parser.add_argument(
        "--walks-bin", type=Path, required=True, help="Input h3_walks.bin."
    )
    build_parser.add_argument(
        "--buses-walks-bin", type=Path, default=None, help="Optional bus walks."
    )
    build_parser.add_argument(
        "--cycles-walks-bin", type=Path, default=None, help="Optional cycle walks."
    )
    build_parser.add_argument(
        "--output", type=Path, required=True, help="Output neighbourhood.bin."
    )
    build_parser.add_argument(
        "--parquet-output", type=Path, default=None, help="Optional Parquet path."
    )
    build_parser.add_argument(
        "--places-output",
        type=Path,
        default=None,
        help="Optional places.bin naming the place behind each walking time.",
    )
    build_parser.add_argument(
        "--council-tax-source",
        type=str,
        default=None,
        help=(
            "Council Tax ODS/CSV or URL "
            "(defaults to official MHCLG Table 10 when --onspd-path is set)."
        ),
    )
    build_parser.add_argument(
        "--onspd-path", type=Path, default=None, help="Optional ONSPD file."
    )
    build_parser.add_argument(
        "--osm-path", type=Path, default=None, help="Optional OSM PBF/XML."
    )
    build_parser.add_argument(
        "--ofsted-csv",
        type=str,
        default=None,
        help="Optional Ofsted schools CSV path or URL.",
    )
    build_parser.add_argument(
        "--no2-source", type=str, default=DEFAULT_NO2_URL, help="Defra NO2 CSV/URL."
    )
    build_parser.add_argument(
        "--pm25-source", type=str, default=DEFAULT_PM25_URL, help="Defra PM2.5 CSV/URL."
    )
    build_parser.add_argument(
        "--broadband-coverage-source",
        type=str,
        default=None,
        help=(
            "Ofcom coverage ZIP/CSV or URL "
            "(defaults to official Ofcom 2026 ZIP when --onspd-path is set)."
        ),
    )
    build_parser.add_argument(
        "--broadband-performance-source",
        type=str,
        default=None,
        help="Optional Ofcom postcode median speed ZIP/CSV or URL.",
    )
    build_parser.add_argument(
        "--cache-dir", type=Path, default=None, help="Optional download cache."
    )
    build_parser.add_argument(
        "--format-version",
        type=int,
        choices=sorted(NEIGHBOURHOOD_BIN_SUPPORTED_VERSIONS),
        default=None,
        help="LCMN binary format version (defaults to 8; pass 1-7 for older files).",
    )
    build_parser.set_defaults(handler=_run_neighbourhood_build)
