"""ONS private rentals and HM Land Registry PPD to H3 Res-9 ETL pipeline."""

import argparse
import contextlib
import csv
import math
import os
import re
import struct
import sys
import tempfile
import unicodedata
from collections.abc import Generator, Sequence
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import Any

import h3
import polars as pl
from h3.api import basic_int as h3_int

from commute_etl.walks import WALKS_MAGIC, read_walks_bin

RENTS_BIN_MAGIC = b"LCMR"
RENTS_BIN_VERSION_V1 = 1
RENTS_BIN_VERSION_V2 = 2
RENTS_BIN_VERSION_V3 = 3
RENTS_BIN_VERSION = RENTS_BIN_VERSION_V3
RENTS_BIN_SUPPORTED_VERSIONS: frozenset[int] = frozenset(
    {RENTS_BIN_VERSION_V1, RENTS_BIN_VERSION_V2, RENTS_BIN_VERSION_V3}
)
_BYTES_PER_HEX_BY_VERSION: dict[int, int] = {
    RENTS_BIN_VERSION_V1: 12,
    RENTS_BIN_VERSION_V2: 18,
    RENTS_BIN_VERSION_V3: 22,
}
RENTS_BIN_FLAGS = 0
RENTS_BIN_HEADER_STRUCT = struct.Struct("<4sHHI")
RENTS_BIN_HEADER_SIZE = RENTS_BIN_HEADER_STRUCT.size

RENT_BAND_COLUMNS: tuple[str, ...] = (
    "median_rent_gbp",
    "median_rent_1bed_gbp",
    "median_rent_2bed_gbp",
    "median_rent_3bed_gbp",
)
BEDROOM_RENT_COLUMNS: tuple[str, ...] = (
    "median_rent_1bed_gbp",
    "median_rent_2bed_gbp",
    "median_rent_3bed_gbp",
)
PRICE_METADATA_COLUMNS: tuple[str, ...] = (
    "price_sales_count",
    "last_sold_days",
)

H3_RESOLUTION = 9
U16_MAX = 65535
U32_MAX = 0xFFFFFFFF
U64_MAX = 0xFFFFFFFFFFFFFFFF
DEFAULT_MIN_PPD_SALES = 3
_UNIX_EPOCH = date(1970, 1, 1)
_MIN_VALID_TRANSFER_DATE = date(1000, 1, 1)

PPD_HEADERLESS_COLUMNS: tuple[str, ...] = (
    "transaction_id",
    "price",
    "date_of_transfer",
    "postcode",
    "property_type",
    "old_new",
    "duration",
    "paon",
    "saon",
    "street",
    "locality",
    "town",
    "district",
    "county",
    "ppd_cat",
    "record_status",
)

ONS_SUPPRESSED_MARKERS: frozenset[str] = frozenset(
    {
        "",
        "..",
        ":",
        "-",
        "NA",
        "N/A",
        "NULL",
        "[C]",
        "[X]",
        "[Z]",
        "[U]",
        "[LOW]",
        "SUPPRESSED",
    }
)

RENTS_SCHEMA: dict[str, pl.DataType] = {
    "hex_h3": pl.UInt64(),
    "median_rent_gbp": pl.UInt16(),
    "median_rent_1bed_gbp": pl.UInt16(),
    "median_rent_2bed_gbp": pl.UInt16(),
    "median_rent_3bed_gbp": pl.UInt16(),
    "median_price_k_gbp": pl.UInt16(),
    "price_sales_count": pl.UInt16(),
    "last_sold_days": pl.UInt16(),
}

_ONS_BEDROOM_RENT_CANDIDATES: dict[str, tuple[str, ...]] = {
    "median_rent_1bed_gbp": (
        "median_rent_1bed_gbp",
        "rent_1bed_gbp",
        "rent_1bed",
        "1bed_rent",
        "one_bed_rent",
        "one_bedroom_rent",
        "median_rent_one_bed",
        "one_bedroom",
        "1_bedroom",
        "one_bed",
        "1_bed",
        "1bed",
    ),
    "median_rent_2bed_gbp": (
        "median_rent_2bed_gbp",
        "rent_2bed_gbp",
        "rent_2bed",
        "2bed_rent",
        "two_bed_rent",
        "two_bedrooms_rent",
        "median_rent_two_bed",
        "two_bedrooms",
        "2_bedrooms",
        "two_bed",
        "2_bed",
        "2bed",
    ),
    "median_rent_3bed_gbp": (
        "median_rent_3bed_gbp",
        "rent_3bed_gbp",
        "rent_3bed",
        "3bed_rent",
        "three_bed_rent",
        "three_bedrooms_rent",
        "median_rent_three_bed",
        "three_bedrooms",
        "3_bedrooms",
        "three_bed",
        "3_bed",
        "3bed",
    ),
}

_ISO_DATE_RE = re.compile(r"\d{4}-\d{2}-\d{2}")

_LSOA_COLUMN_CANDIDATES: tuple[str, ...] = (
    "lsoa21cd",
    "lsoa21",
    "lsoa",
    "lsoa11cd",
    "lsoa11",
)
_MSOA_COLUMN_CANDIDATES: tuple[str, ...] = (
    "msoa21cd",
    "msoa21",
    "msoa",
    "msoa11cd",
    "msoa11",
)
_LAD_COLUMN_CANDIDATES: tuple[str, ...] = ("ladcd", "lad", "oslaua")
_LAD_YEAR_COLUMN_RE = re.compile(r"lad[0-9]{2}cd")


@dataclass(frozen=True, slots=True)
class RentsBuildResult:
    """Summary of building a rents.bin snapshot."""

    out_path: Path
    parquet_path: Path | None
    total_hexes: int
    hexes_with_rent: int
    hexes_with_price: int
    bytes_written: int


def normalize_postcode(postcode: str) -> str:
    """Return a canonical uppercase no-space UK postcode key.

    Args:
        postcode: Raw UK postcode string (e.g. 'sw1a 1aa' or 'SW1A1AA').

    Returns:
        Normalised uppercase postcode with all whitespace removed.
    """
    return re.sub(r"\s+", "", postcode).upper()


def _normalize_postcode_expr(col_name: str) -> pl.Expr:
    """Build a Polars expression that normalises UK postcode strings.

    Args:
        col_name: Source column name.

    Returns:
        Polars expression for uppercase no-space postcodes (empty -> None).
    """
    cleaned = (
        pl.col(col_name)
        .cast(pl.Utf8)
        .str.strip_chars()
        .str.replace_all(r"\s+", "")
        .str.to_uppercase()
    )
    return pl.when(cleaned.str.len_chars() > 0).then(cleaned).otherwise(None)


def _normalize_geo_code_expr(col_name: str) -> pl.Expr:
    """Build a Polars expression that normalises ONS geography codes.

    Args:
        col_name: Source geography code column name.

    Returns:
        Polars expression yielding trimmed uppercase codes (empty -> null).
    """
    cleaned = pl.col(col_name).cast(pl.Utf8).str.strip_chars().str.to_uppercase()
    return pl.when(cleaned.str.len_chars() > 0).then(cleaned).otherwise(None)


def _resolve_column(
    columns: Sequence[str],
    candidates: Sequence[str],
) -> str | None:
    """Find the first matching column name from candidates (case-insensitive).

    Args:
        columns: Available column names in the dataframe.
        candidates: Preferred column aliases in priority order.

    Returns:
        Actual matching column name from columns, or None if not found.
    """
    lookup = {col.strip().lower(): col for col in columns}
    for candidate in candidates:
        match = lookup.get(candidate.lower())
        if match is not None:
            return match
    return None


def _resolve_lad_column(columns: Sequence[str]) -> str | None:
    """Find the LAD code column, including names versioned by year.

    ONSPD releases rename this column each year (e.g. 'lad25cd'). Prefer an
    unversioned alias, then the latest year. LSOA and MSOA columns must not
    be matched this way, as their years are census vintages that ONSPD
    carries side by side.

    Args:
        columns: Available column names in the dataframe.

    Returns:
        Actual matching column name from columns, or None if not found.
    """
    names = {col.strip().lower() for col in columns}
    by_year = sorted(filter(_LAD_YEAR_COLUMN_RE.fullmatch, names), reverse=True)
    return _resolve_column(columns, (*_LAD_COLUMN_CANDIDATES, *by_year))


def _is_parquet_path(path: Path) -> bool:
    """Return True when path uses a Parquet file suffix."""
    return path.suffix.lower() in {".parquet", ".pq"}


def _read_tabular(
    path: Path,
    *,
    skip_lines: int = 0,
    headerless_columns: Sequence[str] | None = None,
) -> pl.DataFrame:
    """Read a CSV (as strings) or Parquet file into a Polars DataFrame.

    Args:
        path: Path to a .parquet/.pq or CSV file.
        skip_lines: Number of leading CSV lines to skip.
        headerless_columns: Column names for a CSV without a header row.

    Returns:
        Loaded DataFrame.

    Raises:
        FileNotFoundError: If path does not exist.
        ValueError: If path is a directory, empty, or malformed.
    """
    # Read exactly this path. Polars otherwise expands globs, directories and
    # '~' to files that the output collision check has not seen.
    if not path.exists():
        raise FileNotFoundError(f"No such file: {path}")
    if path.is_dir():
        raise ValueError(f"Expected an input file, got a directory: {path}")
    source = path.absolute()
    try:
        if _is_parquet_path(path):
            return pl.read_parquet(source, glob=False)
        return pl.read_csv(
            source,
            has_header=headerless_columns is None,
            new_columns=headerless_columns,
            skip_lines=skip_lines,
            infer_schema=False,
            glob=False,
        )
    except (pl.exceptions.NoDataError, pl.exceptions.ComputeError) as exc:
        # Keep the first line only, as the rest suggests Polars API options.
        reason = str(exc).partition("\n")[0]
        raise ValueError(f"Could not read {path}: {reason}") from exc


def _is_valid_h3_int(value: int) -> bool:
    """Return True for a valid H3 cell at the snapshot resolution."""
    return (
        0 <= value <= U64_MAX
        and h3_int.is_valid_cell(value)
        and h3_int.get_resolution(value) == H3_RESOLUTION
    )


def _parse_h3_string(raw: str) -> int:
    """Parse a decimal integer, 0x-prefixed hex, or H3 string into a u64 int.

    Args:
        raw: Stripped string representation of an H3 cell index.

    Returns:
        64-bit unsigned integer H3 cell index.

    Raises:
        ValueError: If raw cannot be parsed as a valid H3 index.
    """
    text = raw.strip()
    if not text:
        raise ValueError("Empty H3 cell value in hex filter")
    try:
        value = int(text, 10 if text.isdigit() else 16)
    except ValueError as exc:
        raise ValueError(f"Invalid H3 cell string in hex filter: {raw!r}") from exc
    if not _is_valid_h3_int(value):
        raise ValueError(f"Invalid H3 Res-9 cell in hex filter: {raw!r}")
    return value


def read_hex_filter(path: Path) -> set[int]:
    """Read allowed H3 Res-9 integer indices from binary, Parquet, or CSV.

    Supports binary LCMW (`h3_walks.bin`) or LCMR (`rents.bin`) snapshots as
    well as Parquet/CSV tables containing a `hex_h3` (or `h3_index`/`h3`)
    column with integer or H3 hex string values.

    Args:
        path: Path to a binary LCMW/LCMR file, Parquet file, or CSV file.

    Returns:
        Set of unsigned 64-bit H3 cell indices.

    Raises:
        ValueError: If the file format, magic bytes, columns, or cells are
            invalid.
    """
    with path.open("rb") as handle:
        prefix = handle.read(4)

    if prefix == WALKS_MAGIC:
        cells = read_walks_bin(path).hex_h3_indices
        for cell in cells:
            if not _is_valid_h3_int(cell):
                raise ValueError(f"Invalid H3 Res-9 cell in hex filter: {cell}")
        return set(cells)
    if prefix == RENTS_BIN_MAGIC:
        rents_df = read_rents_bin(path)
        return set(rents_df["hex_h3"].to_list())
    if path.suffix.lower() == ".bin":
        raise ValueError(
            f"Unsupported binary hex filter magic {prefix!r}: "
            "expected b'LCMW' or b'LCMR'"
        )

    df = _read_tabular(path)
    col = _resolve_column(
        df.columns,
        ("hex_h3", "hex_h3_index", "h3_index", "h3"),
    )
    if col is None:
        raise ValueError(
            f"Hex filter {path} must contain a 'hex_h3' column "
            f"(found: {', '.join(df.columns)})"
        )

    series = df[col]
    if series.has_nulls():
        raise ValueError(f"Hex filter {path} contains null H3 cells in '{col}'")
    if series.dtype.is_integer():
        if series.dtype.is_signed_integer() and (series < 0).any():
            raise ValueError(
                f"Hex filter {path} contains negative H3 cell integers in '{col}'"
            )
        values = set(series.to_list())
        for value in values:
            if not _is_valid_h3_int(value):
                raise ValueError(f"Invalid H3 Res-9 cell in hex filter: {value}")
        return values

    return {_parse_h3_string(str(v)) for v in series.to_list()}


def _load_postcodes(path: Path) -> pl.DataFrame:
    """Load and normalise the postcode-to-geography lookup table.

    Maps each valid postcode's (lat, lon) centroid to an H3 Resolution-9 u64
    integer index and normalises postcode and geography code columns.

    Args:
        path: Path to CSV or Parquet postcode lookup (e.g. ONSPD extract).

    Returns:
        DataFrame with columns `postcode_norm`, `hex_h3`, `lsoa21cd`,
        `msoa21cd`, and `ladcd`.

    Raises:
        ValueError: If required columns are missing.
    """
    raw = _read_tabular(path)
    pc_col = _resolve_column(raw.columns, ("postcode", "pcds", "pcd"))
    lat_col = _resolve_column(raw.columns, ("lat", "latitude"))
    lon_col = _resolve_column(raw.columns, ("lon", "long", "longitude", "lng"))
    lsoa_col = _resolve_column(raw.columns, _LSOA_COLUMN_CANDIDATES)
    msoa_col = _resolve_column(raw.columns, _MSOA_COLUMN_CANDIDATES)
    lad_col = _resolve_lad_column(raw.columns)

    missing: list[str] = []
    if pc_col is None:
        missing.append("postcode")
    if lat_col is None:
        missing.append("lat")
    if lon_col is None:
        missing.append("lon")
    if lsoa_col is None:
        missing.append("lsoa21cd/lsoa")
    if missing:
        raise ValueError(
            f"Postcodes input {path} missing required columns: {', '.join(missing)}"
        )
    assert pc_col is not None
    assert lat_col is not None
    assert lon_col is not None
    assert lsoa_col is not None

    msoa_expr = (
        _normalize_geo_code_expr(msoa_col).alias("msoa21cd")
        if msoa_col is not None
        else pl.lit(None, dtype=pl.Utf8).alias("msoa21cd")
    )
    lad_expr = (
        _normalize_geo_code_expr(lad_col).alias("ladcd")
        if lad_col is not None
        else pl.lit(None, dtype=pl.Utf8).alias("ladcd")
    )

    def _coord_expr(col_name: str) -> pl.Expr:
        if raw.schema[col_name].is_numeric():
            return pl.col(col_name).cast(pl.Float64, strict=False)
        return (
            pl.col(col_name)
            .cast(pl.Utf8)
            .str.strip_chars()
            .cast(pl.Float64, strict=False)
        )

    cleaned = (
        raw.select(
            _normalize_postcode_expr(pc_col).alias("postcode_norm"),
            _coord_expr(lat_col).alias("lat"),
            _coord_expr(lon_col).alias("lon"),
            _normalize_geo_code_expr(lsoa_col).alias("lsoa21cd"),
            msoa_expr,
            lad_expr,
        )
        .filter(
            pl.col("postcode_norm").is_not_null()
            & pl.col("lat").is_finite()
            & pl.col("lon").is_finite()
            & (pl.col("lat") >= -90.0)
            & (pl.col("lat") <= 90.0)
            & (pl.col("lon") >= -180.0)
            & (pl.col("lon") <= 180.0)
        )
        .unique(subset=["postcode_norm"], keep="first", maintain_order=True)
    )

    if cleaned.height == 0:
        return pl.DataFrame(
            schema={
                "postcode_norm": pl.Utf8(),
                "hex_h3": pl.UInt64(),
                "lsoa21cd": pl.Utf8(),
                "msoa21cd": pl.Utf8(),
                "ladcd": pl.Utf8(),
            }
        )

    lats = cleaned["lat"].to_list()
    lons = cleaned["lon"].to_list()
    hex_indices = [
        int(h3.str_to_int(h3.latlng_to_cell(lat, lon, H3_RESOLUTION)))
        for lat, lon in zip(lats, lons, strict=True)
    ]

    return cleaned.with_columns(
        pl.Series("hex_h3", hex_indices, dtype=pl.UInt64)
    ).select("postcode_norm", "hex_h3", "lsoa21cd", "msoa21cd", "ladcd")


def _parse_ons_rent_col_expr(raw: pl.DataFrame, col_name: str, alias: str) -> pl.Expr:
    """Parse one ONS rent column into positive finite Float64 values or null."""
    if raw.schema[col_name].is_numeric():
        parsed = pl.col(col_name).cast(pl.Float64, strict=False)
    else:
        rent_str = (
            pl.col(col_name)
            .cast(pl.Utf8)
            .str.strip_chars()
            .str.replace_all("\u00a3", "")
            .str.replace_all(",", "")
            .str.strip_chars()
            .str.to_uppercase()
        )
        parsed = (
            pl.when(rent_str.is_in(ONS_SUPPRESSED_MARKERS))
            .then(None)
            .otherwise(rent_str)
            .cast(pl.Float64, strict=False)
        )
    return (
        pl.when(parsed.is_finite() & (parsed > 0.0))
        .then(parsed)
        .otherwise(None)
        .alias(alias)
    )


def _load_ons_rents(path: Path) -> pl.DataFrame:
    """Load ONS Private Rental Market Statistics as an area_code lookup table.

    Handles suppressed ONS markers ('..', ':', '-', '[c]', etc.) as nulls and
    deduplicates multiple entries per area_code using the median rent for each
    available band (`median_rent_gbp` plus optional 1-bed, 2-bed, and 3-bed).

    Args:
        path: Path to tidy ONS rentals CSV or Parquet file.

    Returns:
        DataFrame with unique `area_code` (Utf8) and Float64 columns
        `median_rent_gbp`, `median_rent_1bed_gbp`, `median_rent_2bed_gbp`,
        and `median_rent_3bed_gbp` (null where missing).

    Raises:
        ValueError: If required geography or rent columns are missing.
    """
    raw = _read_tabular(path)
    rent_col = _resolve_column(raw.columns, ("median_rent_gbp",))
    if rent_col is None:
        raise ValueError(
            f"ONS rents input {path} missing required 'median_rent_gbp' column"
        )

    area_col = _resolve_column(raw.columns, ("area_code",))
    if area_col is not None:
        area_expr = _normalize_geo_code_expr(area_col).alias("area_code")
    else:
        geo_cols = [
            col
            for col in (
                _resolve_column(raw.columns, _LSOA_COLUMN_CANDIDATES),
                _resolve_column(raw.columns, _MSOA_COLUMN_CANDIDATES),
                _resolve_lad_column(raw.columns),
            )
            if col is not None
        ]
        if not geo_cols:
            raise ValueError(
                f"ONS rents input {path} must contain one of 'area_code', "
                "'lsoa21cd', 'msoa21cd', or 'ladcd'"
            )
        area_expr = pl.coalesce(
            [_normalize_geo_code_expr(col) for col in geo_cols]
        ).alias("area_code")

    select_exprs: list[pl.Expr] = [
        area_expr,
        _parse_ons_rent_col_expr(raw, rent_col, "median_rent_gbp"),
    ]
    for band_col in BEDROOM_RENT_COLUMNS:
        src_col = _resolve_column(raw.columns, _ONS_BEDROOM_RENT_CANDIDATES[band_col])
        if src_col is not None and src_col != rent_col:
            select_exprs.append(_parse_ons_rent_col_expr(raw, src_col, band_col))
        else:
            select_exprs.append(pl.lit(None, dtype=pl.Float64).alias(band_col))

    any_valid_rent = pl.any_horizontal(
        [pl.col(col).is_not_null() for col in RENT_BAND_COLUMNS]
    )
    cleaned = raw.select(select_exprs).filter(
        pl.col("area_code").is_not_null() & any_valid_rent
    )

    empty_schema: dict[str, pl.DataType] = {
        "area_code": pl.Utf8(),
        **{col: pl.Float64() for col in RENT_BAND_COLUMNS},
    }
    if cleaned.height == 0:
        return pl.DataFrame(schema=empty_schema)

    return cleaned.group_by("area_code").agg(
        [pl.col(col).median().alias(col) for col in RENT_BAND_COLUMNS]
    )


def _read_ppd_raw(path: Path) -> pl.DataFrame:
    """Read HM Land Registry PPD from headerless 16-column CSV or titled file.

    Args:
        path: Path to PPD CSV or Parquet file.

    Returns:
        Raw PPD DataFrame with standardised column names when headerless.

    Raises:
        ValueError: If the file is malformed, or a CSV is neither titled nor
            16-column headerless.
    """
    if _is_parquet_path(path):
        return _read_tabular(path)

    first_row: list[str] | None = None
    skip_lines = 0
    try:
        with path.open("r", encoding="utf-8-sig", newline="") as handle:
            reader = csv.reader(handle)
            for row in reader:
                if any(cell.strip() for cell in row):
                    first_row = row
                    break
                skip_lines = reader.line_num
    except (csv.Error, UnicodeDecodeError) as exc:
        raise ValueError(f"Could not read {path}: {exc}") from exc

    if first_row is None:
        return pl.DataFrame(schema={col: pl.Utf8() for col in PPD_HEADERLESS_COLUMNS})

    lowered = {cell.strip().lower() for cell in first_row}
    if "price" in lowered and "postcode" in lowered:
        return _read_tabular(path, skip_lines=skip_lines)

    if len(first_row) == len(PPD_HEADERLESS_COLUMNS):
        return _read_tabular(
            path,
            skip_lines=skip_lines,
            headerless_columns=PPD_HEADERLESS_COLUMNS,
        )

    raise ValueError(
        f"PPD CSV {path} must have headers ('price', 'postcode', ...) or "
        f"be a headerless {len(PPD_HEADERLESS_COLUMNS)}-column HM Land "
        f"Registry PPD file (found {len(first_row)} columns)"
    )


def _load_ppd(path: Path, *, since_date: date | None = None) -> pl.DataFrame:
    """Load and filter HM Land Registry Price Paid Data transactions.

    Keeps standard residential sales (`ppd_cat == 'A'` when present), excludes
    deletions (`record_status == 'D'` when present), enforces positive prices,
    parses `_transfer_date` when a date column is present, and applies an
    optional inclusive `since_date` cutoff. Excludes blank transfer dates under
    a cutoff, as they cannot be shown to meet it.

    Args:
        path: Path to PPD CSV or Parquet file.
        since_date: Optional inclusive minimum transfer date.

    Returns:
        DataFrame with `postcode_norm` (Utf8), `price` (Float64), and
        `_transfer_date` (Date, null when absent or unparsable without a
        cutoff).

    Raises:
        ValueError: If required columns are missing, or `since_date` is given
            and a non-blank transfer date is not in ISO format.
    """
    raw = _read_ppd_raw(path)
    price_col = _resolve_column(raw.columns, ("price",))
    pc_col = _resolve_column(raw.columns, ("postcode",))
    date_col = _resolve_column(raw.columns, ("date_of_transfer", "date of transfer"))
    cat_col = _resolve_column(
        raw.columns, ("ppd_cat", "ppd_category_type", "ppd category type")
    )
    status_col = _resolve_column(raw.columns, ("record_status", "record status"))

    missing: list[str] = []
    if price_col is None:
        missing.append("price")
    if pc_col is None:
        missing.append("postcode")
    if since_date is not None and date_col is None:
        missing.append("date_of_transfer")
    if missing:
        raise ValueError(
            f"PPD input {path} missing required columns: {', '.join(missing)}"
        )
    assert price_col is not None
    assert pc_col is not None

    if raw.height == 0:
        return pl.DataFrame(
            schema={
                "postcode_norm": pl.Utf8(),
                "price": pl.Float64(),
                "_transfer_date": pl.Date(),
            }
        )

    if raw.schema[price_col].is_numeric():
        price_expr = pl.col(price_col).cast(pl.Float64, strict=False)
    else:
        price_expr = (
            pl.col(price_col)
            .cast(pl.Utf8)
            .str.strip_chars()
            .str.replace_all(",", "")
            .cast(pl.Float64, strict=False)
        )

    select_exprs: list[pl.Expr] = [
        _normalize_postcode_expr(pc_col).alias("postcode_norm"),
        price_expr.alias("price"),
    ]
    filters: list[pl.Expr] = [
        pl.col("postcode_norm").is_not_null(),
        pl.col("price").is_finite(),
        pl.col("price") > 0.0,
    ]

    if cat_col is not None:
        select_exprs.append(
            pl.col(cat_col)
            .cast(pl.Utf8)
            .str.strip_chars()
            .str.to_uppercase()
            .alias("_ppd_cat")
        )
        filters.append(pl.col("_ppd_cat") == "A")

    if status_col is not None:
        select_exprs.append(
            pl.col(status_col)
            .cast(pl.Utf8)
            .str.strip_chars()
            .str.to_uppercase()
            .fill_null("")
            .alias("_record_status")
        )
        filters.append(pl.col("_record_status") != "D")

    if date_col is not None:
        date_dtype = raw.schema[date_col]
        if date_dtype == pl.Date:
            parsed_date = pl.col(date_col)
        elif isinstance(date_dtype, pl.Datetime):
            parsed_date = pl.col(date_col).dt.date()
        else:
            # Slice first 10 chars so 'YYYY-MM-DD' and 'YYYY-MM-DD HH:MM'
            # both parse cleanly into pl.Date.
            parsed_date = (
                pl.col(date_col)
                .cast(pl.Utf8)
                .str.strip_chars()
                .str.slice(0, 10)
                .str.to_date("%Y-%m-%d", strict=False)
            )
        # Parsing reads a two-digit year as the first century, so treat
        # implausible years as null (and reject them when since_date is set).
        date_expr = (
            pl.when(parsed_date >= pl.lit(_MIN_VALID_TRANSFER_DATE))
            .then(parsed_date)
            .otherwise(None)
        )
        select_exprs.append(date_expr.alias("_transfer_date"))
        if since_date is not None:
            filters.append(pl.col("_transfer_date") >= pl.lit(since_date))
    else:
        select_exprs.append(pl.lit(None, dtype=pl.Date).alias("_transfer_date"))

    combined_filter = filters[0]
    for predicate in filters[1:]:
        combined_filter = combined_filter & predicate

    selected = raw.select(select_exprs)
    if since_date is not None:
        assert date_col is not None
        # Inspect only rows whose parsed transfer date is null.
        failed = raw[date_col].filter(selected["_transfer_date"].is_null())
        invalid = failed.cast(pl.Utf8).str.strip_chars()
        invalid = invalid.filter(invalid != "")
        if invalid.len() > 0:
            raise ValueError(
                f"PPD input {path} has a transfer date in '{date_col}' that is "
                f"not YYYY-MM-DD: {invalid[0]!r}"
            )

    return selected.filter(combined_filter).select(
        "postcode_norm", "price", "_transfer_date"
    )


def _aggregate_ons_rents_by_hex(
    postcodes: pl.DataFrame,
    ons_rents: pl.DataFrame,
) -> pl.DataFrame:
    """Join ONS area rents onto H3 hexes with LSOA -> MSOA -> LAD fallback.

    Each rent band (overall, 1-bed, 2-bed, 3-bed) falls back independently
    through LSOA -> MSOA -> LAD using hex-level medians at each geography.

    Args:
        postcodes: Postcode lookup with hex_h3, lsoa21cd, msoa21cd, ladcd.
        ons_rents: Deduplicated ONS lookup with area_code and rent bands.

    Returns:
        DataFrame with `hex_h3` (UInt64) and `{band}_raw` (Float64) columns.
    """
    empty_schema: dict[str, pl.DataType] = {
        "hex_h3": pl.UInt64(),
        **{f"{col}_raw": pl.Float64() for col in RENT_BAND_COLUMNS},
    }
    if ons_rents.height == 0 or postcodes.height == 0:
        return pl.DataFrame(schema=empty_schema)

    lsoa_rents = ons_rents.rename(
        {
            "area_code": "lsoa21cd",
            **{col: f"_{col}_lsoa" for col in RENT_BAND_COLUMNS},
        }
    )
    msoa_rents = ons_rents.rename(
        {
            "area_code": "msoa21cd",
            **{col: f"_{col}_msoa" for col in RENT_BAND_COLUMNS},
        }
    )
    lad_rents = ons_rents.rename(
        {
            "area_code": "ladcd",
            **{col: f"_{col}_lad" for col in RENT_BAND_COLUMNS},
        }
    )

    joined = (
        postcodes.select("hex_h3", "lsoa21cd", "msoa21cd", "ladcd")
        .join(lsoa_rents, on="lsoa21cd", how="left")
        .join(msoa_rents, on="msoa21cd", how="left")
        .join(lad_rents, on="ladcd", how="left")
    )

    agg_exprs = [
        pl.col(f"_{col}_{level}").median().alias(f"_hex_{col}_{level}")
        for col in RENT_BAND_COLUMNS
        for level in ("lsoa", "msoa", "lad")
    ]
    select_exprs: list[pl.Expr] = [
        pl.col("hex_h3"),
        *(
            pl.coalesce(
                [f"_hex_{col}_lsoa", f"_hex_{col}_msoa", f"_hex_{col}_lad"]
            ).alias(f"{col}_raw")
            for col in RENT_BAND_COLUMNS
        ),
    ]
    return joined.group_by("hex_h3").agg(agg_exprs).select(select_exprs)


def _aggregate_ppd_prices_by_hex(
    postcodes: pl.DataFrame,
    ppd: pl.DataFrame,
    *,
    min_ppd_sales: int,
) -> pl.DataFrame:
    """Aggregate PPD median sale prices and sample metadata per hex.

    Hexes (and fallback geographies) with fewer than `min_ppd_sales`
    transactions fall back to the next coarser level (`hex -> lsoa -> msoa ->
    lad`) so thin hexes do not surface single-sale outliers. Fallback median
    prices are weighted by postcode count (matching ONS rents), while
    fallback geographies are deduplicated per `(hex_h3, geo_col)` before
    summing sales counts so each qualifying LSOA, MSOA, or LAD counts once.
    `(median_price_raw, price_sales_count_raw, last_sold_date)` are selected
    atomically from the same winning level.

    Args:
        postcodes: Postcode lookup with postcode_norm, hex_h3, lsoa21cd,
            msoa21cd, ladcd.
        ppd: Filtered PPD table with postcode_norm, price, and _transfer_date.
        min_ppd_sales: Minimum transaction count required at each level.

    Returns:
        DataFrame with `hex_h3` (UInt64), `median_price_raw` (Float64),
        `price_sales_count_raw` (UInt64), and `last_sold_date` (Date).
    """
    empty_schema: dict[str, pl.DataType] = {
        "hex_h3": pl.UInt64(),
        "median_price_raw": pl.Float64(),
        "price_sales_count_raw": pl.UInt64(),
        "last_sold_date": pl.Date(),
    }
    if ppd.height == 0 or postcodes.height == 0:
        return pl.DataFrame(schema=empty_schema)

    matched = ppd.join(postcodes, on="postcode_norm", how="inner")
    if matched.height == 0:
        return pl.DataFrame(schema=empty_schema)

    def _level_stats(group_col: str, suffix: str) -> pl.DataFrame:
        return (
            matched.filter(pl.col(group_col).is_not_null())
            .group_by(group_col)
            .agg(
                pl.len().cast(pl.UInt64).alias(f"_n_{suffix}"),
                pl.col("price").median().alias(f"_price_{suffix}"),
                pl.col("_transfer_date").max().alias(f"_date_{suffix}"),
            )
            .filter(pl.col(f"_n_{suffix}") >= min_ppd_sales)
        )

    def _hex_fallback(
        geo_col: str,
        stats: pl.DataFrame,
        suffix: str,
    ) -> pl.DataFrame:
        # Weight fallback prices by postcode count (matching ONS rents), but
        # deduplicate (hex_h3, geo_col) before summing counts so multiple
        # postcodes in the same area never double-count that area's sales.
        by_postcode = (
            postcodes.select("hex_h3", geo_col)
            .filter(pl.col(geo_col).is_not_null())
            .join(stats, on=geo_col, how="inner")
        )
        prices = by_postcode.group_by("hex_h3").agg(
            pl.col(f"_price_{suffix}").median().alias(f"_price_{suffix}")
        )
        meta = (
            by_postcode.unique(subset=["hex_h3", geo_col])
            .group_by("hex_h3")
            .agg(
                pl.col(f"_n_{suffix}").sum().alias(f"_n_{suffix}"),
                pl.col(f"_date_{suffix}").max().alias(f"_date_{suffix}"),
            )
        )
        return prices.join(meta, on="hex_h3", how="inner")

    hex_direct = _level_stats("hex_h3", "hex")
    lsoa_fb = _hex_fallback("lsoa21cd", _level_stats("lsoa21cd", "lsoa"), "lsoa")
    msoa_fb = _hex_fallback("msoa21cd", _level_stats("msoa21cd", "msoa"), "msoa")
    lad_fb = _hex_fallback("ladcd", _level_stats("ladcd", "lad"), "lad")

    combined = (
        postcodes.select("hex_h3")
        .unique()
        .join(hex_direct, on="hex_h3", how="left")
        .join(lsoa_fb, on="hex_h3", how="left")
        .join(msoa_fb, on="hex_h3", how="left")
        .join(lad_fb, on="hex_h3", how="left")
    )

    def _pick_from_winning_level(prefix: str, alias: str) -> pl.Expr:
        return (
            pl.when(pl.col("_price_hex").is_not_null())
            .then(pl.col(f"{prefix}_hex"))
            .when(pl.col("_price_lsoa").is_not_null())
            .then(pl.col(f"{prefix}_lsoa"))
            .when(pl.col("_price_msoa").is_not_null())
            .then(pl.col(f"{prefix}_msoa"))
            .when(pl.col("_price_lad").is_not_null())
            .then(pl.col(f"{prefix}_lad"))
            .otherwise(None)
            .alias(alias)
        )

    return combined.select(
        "hex_h3",
        _pick_from_winning_level("_price", "median_price_raw"),
        _pick_from_winning_level("_n", "price_sales_count_raw"),
        _pick_from_winning_level("_date", "last_sold_date"),
    )


def _encode_u16_expr(col_name: str, *, scale: float = 1.0) -> pl.Expr:
    """Round and clamp a positive float column to u16 (1..=65535; 0 if null).

    Args:
        col_name: Source Float64 column name.
        scale: Divisor applied before rounding (e.g. 1000.0 for k GBP).

    Returns:
        Polars expression yielding UInt16 values.
    """
    scaled = pl.col(col_name).cast(pl.Float64) / scale
    return (
        pl.when(scaled.is_finite() & (scaled > 0.0))
        .then(scaled.round(0, mode="half_away_from_zero").clip(1.0, float(U16_MAX)))
        .otherwise(0.0)
        .cast(pl.UInt16)
    )


def _encode_sales_count_expr(count_col: str, has_price: pl.Expr) -> pl.Expr:
    """Clamp positive sales counts to u16 (1..=65535; 0 if no price).

    Args:
        count_col: Source UInt64 sales count column name.
        has_price: Boolean expression indicating `median_price_k_gbp > 0`.

    Returns:
        Polars expression yielding UInt16 values.
    """
    count = pl.col(count_col).cast(pl.UInt64)
    return (
        pl.when(has_price & count.is_not_null() & (count > 0))
        .then(count.clip(1, U16_MAX))
        .otherwise(0)
        .cast(pl.UInt16)
    )


def _encode_last_sold_days_expr(date_col: str, has_price: pl.Expr) -> pl.Expr:
    """Encode a sale date as days since 1970-01-01 UTC in 1..=65535.

    Returns 0 when `has_price` is False, the date is null, or the date is on
    or before 1970-01-01.

    Args:
        date_col: Source Date column name.
        has_price: Boolean expression indicating `median_price_k_gbp > 0`.

    Returns:
        Polars expression yielding UInt16 values.
    """
    days = (pl.col(date_col) - pl.lit(_UNIX_EPOCH)).dt.total_days()
    return (
        pl.when(has_price & days.is_not_null() & (days > 0))
        .then(days.clip(1, U16_MAX))
        .otherwise(0)
        .cast(pl.UInt16)
    )


def build_rents_table(
    *,
    postcodes_path: Path,
    ons_rents_path: Path | None = None,
    ppd_path: Path | None = None,
    hex_filter_path: Path | None = None,
    since_date: date | None = None,
    min_ppd_sales: int = DEFAULT_MIN_PPD_SALES,
) -> pl.DataFrame:
    """Build the H3 Res-9 median rent and sale price table.

    Args:
        postcodes_path: Path to postcode-to-geography CSV or Parquet file.
        ons_rents_path: Optional path to ONS private rents CSV or Parquet file.
        ppd_path: Optional path to HM Land Registry PPD CSV or Parquet file.
        hex_filter_path: Optional path to LCMW/LCMR binary or CSV/Parquet hex
            filter restricting output H3 cells.
        since_date: Optional inclusive minimum PPD transfer date.
        min_ppd_sales: Minimum PPD transactions per hex/geography level before
            falling back to a coarser geography (must be >= 1).

    Returns:
        DataFrame with strictly ascending unique `hex_h3` (UInt64) and UInt16
        columns `median_rent_gbp`, `median_rent_1bed_gbp`,
        `median_rent_2bed_gbp`, `median_rent_3bed_gbp`, `median_price_k_gbp`,
        `price_sales_count`, and `last_sold_days`.

    Raises:
        ValueError: If neither ons_rents_path nor ppd_path is provided, if
            min_ppd_sales < 1, or if any input file fails validation.
    """
    if ons_rents_path is None and ppd_path is None:
        raise ValueError("At least one of --ons-rents or --ppd must be provided.")
    if min_ppd_sales < 1:
        raise ValueError(f"min_ppd_sales must be >= 1, got {min_ppd_sales}")

    postcodes = _load_postcodes(postcodes_path)
    hex_filter = (
        read_hex_filter(hex_filter_path) if hex_filter_path is not None else None
    )

    # Load every source even if no hexes remain, so invalid files are rejected.
    ons_rents = _load_ons_rents(ons_rents_path) if ons_rents_path is not None else None
    ppd = _load_ppd(ppd_path, since_date=since_date) if ppd_path is not None else None

    base = postcodes.select("hex_h3").unique()
    if hex_filter is not None:
        filter_df = pl.DataFrame(
            {"hex_h3": pl.Series("hex_h3", sorted(hex_filter), dtype=pl.UInt64)}
        )
        base = base.join(filter_df, on="hex_h3", how="semi")

    if ons_rents is not None:
        rents_by_hex = _aggregate_ons_rents_by_hex(postcodes, ons_rents)
        base = base.join(rents_by_hex, on="hex_h3", how="left")
    else:
        base = base.with_columns(
            [
                pl.lit(None, dtype=pl.Float64).alias(f"{col}_raw")
                for col in RENT_BAND_COLUMNS
            ]
        )

    if ppd is not None:
        prices_by_hex = _aggregate_ppd_prices_by_hex(
            postcodes, ppd, min_ppd_sales=min_ppd_sales
        )
        base = base.join(prices_by_hex, on="hex_h3", how="left")
    else:
        base = base.with_columns(
            pl.lit(None, dtype=pl.Float64).alias("median_price_raw"),
            pl.lit(None, dtype=pl.UInt64).alias("price_sales_count_raw"),
            pl.lit(None, dtype=pl.Date).alias("last_sold_date"),
        )

    price_k_expr = _encode_u16_expr("median_price_raw", scale=1000.0)
    has_price = price_k_expr > 0
    return base.select(
        pl.col("hex_h3").cast(pl.UInt64),
        *(
            _encode_u16_expr(f"{col}_raw", scale=1.0).alias(col)
            for col in RENT_BAND_COLUMNS
        ),
        price_k_expr.alias("median_price_k_gbp"),
        _encode_sales_count_expr("price_sales_count_raw", has_price).alias(
            "price_sales_count"
        ),
        _encode_last_sold_days_expr("last_sold_date", has_price).alias(
            "last_sold_days"
        ),
    ).sort("hex_h3")


def _encode_u16_scalar(value: Any, *, field_name: str) -> int:
    """Validate, round, and clamp a single rent/price value to u16 bounds.

    Args:
        value: Raw numeric or None cell value.
        field_name: Column name for error messages.

    Returns:
        Integer in 0..=65535 (0 for missing/zero; 1..=65535 when positive).

    Raises:
        ValueError: If value is negative or non-finite infinity.
    """
    if value is None:
        return 0
    if isinstance(value, bool):
        raise ValueError(f"Invalid boolean value in {field_name}: {value!r}")
    if isinstance(value, int):
        if value < 0:
            raise ValueError(f"Negative value in {field_name}: {value}")
        if value == 0:
            return 0
        return min(U16_MAX, value)
    if isinstance(value, float):
        if math.isnan(value):
            return 0
        if math.isinf(value):
            raise ValueError(f"Non-finite value in {field_name}: {value}")
        if value < 0.0:
            raise ValueError(f"Negative value in {field_name}: {value}")
        if value == 0.0:
            return 0
        rounded = math.floor(value + 0.5)
        return min(U16_MAX, max(1, rounded))
    raise ValueError(f"Unsupported value type in {field_name}: {value!r}")


@contextlib.contextmanager
def _staged_output(path: Path) -> Generator[Path]:
    """Yield a temporary sibling that replaces path if the block succeeds.

    Args:
        path: Destination path, left untouched if the block raises.

    Yields:
        Path to an empty temporary file, which never outlives the block.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        dir=path.parent, prefix=f".{path.name}.", suffix=".tmp", delete=False
    ) as handle:
        tmp_path = Path(handle.name)
    try:
        yield tmp_path
        os.replace(tmp_path, path)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise


def write_rents_bin(table: pl.DataFrame, path: Path) -> int:
    """Write an LCMR v3 binary snapshot atomically to disk.

    Format (little-endian, tightly packed):
      - Header (12 bytes, <4sHHI): magic b'LCMR', version 3, flags 0, num_hexes
      - hex_h3_indices: num_hexes * u64 (strictly ascending unique)
      - median_rent_gbp: num_hexes * u16 (0 = missing, 1..=65535 clamped)
      - median_rent_1bed_gbp: num_hexes * u16 (0 = missing, 1..=65535 clamped)
      - median_rent_2bed_gbp: num_hexes * u16 (0 = missing, 1..=65535 clamped)
      - median_rent_3bed_gbp: num_hexes * u16 (0 = missing, 1..=65535 clamped)
      - median_price_k_gbp: num_hexes * u16 (0 = missing, 1..=65535 clamped)
      - price_sales_count: num_hexes * u16 (0 = missing, 1..=65535 clamped)
      - last_sold_days: num_hexes * u16 (0 = missing, days since 1970-01-01)

    Optional bedroom rent and sold-price metadata columns absent from `table`
    default to 0 for every hex so callers passing legacy 3-column or 6-column
    tables remain compatible.

    Args:
        table: DataFrame with `hex_h3`, `median_rent_gbp`, and
            `median_price_k_gbp` columns plus optional bedroom rent and
            sold-price metadata columns.
        path: Destination path for `rents.bin`.

    Returns:
        Exact number of bytes written.

    Raises:
        ValueError: If required columns are missing, H3 Res-9 cells are
            invalid or not strictly ascending, row count exceeds u32, or
            metrics are negative/infinite.
    """
    required = ("hex_h3", "median_rent_gbp", "median_price_k_gbp")
    missing = [col for col in required if col not in table.columns]
    if missing:
        raise ValueError(f"Rents table missing required columns: {', '.join(missing)}")

    num_hexes = table.height
    if num_hexes > U32_MAX:
        raise ValueError(f"num_hexes exceeds u32 range: {num_hexes}")

    raw_hexes = table["hex_h3"].to_list()
    hex_indices: list[int] = []
    prev_hex: int | None = None
    for idx, raw_hex in enumerate(raw_hexes):
        if raw_hex is None or isinstance(raw_hex, bool) or not isinstance(raw_hex, int):
            raise ValueError(f"Invalid hex_h3 value at row {idx}: {raw_hex!r}")
        if not _is_valid_h3_int(raw_hex):
            raise ValueError(f"Invalid H3 Res-9 cell at row {idx}: {raw_hex}")
        if prev_hex is not None and raw_hex <= prev_hex:
            raise ValueError(
                f"hex_h3 must be strictly ascending: row {idx} has "
                f"{raw_hex} <= {prev_hex}"
            )
        hex_indices.append(raw_hex)
        prev_hex = raw_hex

    rents = [
        _encode_u16_scalar(v, field_name="median_rent_gbp")
        for v in table["median_rent_gbp"].to_list()
    ]
    bed_rents: dict[str, list[int]] = {}
    for col in BEDROOM_RENT_COLUMNS:
        if col in table.columns:
            bed_rents[col] = [
                _encode_u16_scalar(v, field_name=col) for v in table[col].to_list()
            ]
        else:
            bed_rents[col] = [0] * num_hexes
    prices = [
        _encode_u16_scalar(v, field_name="median_price_k_gbp")
        for v in table["median_price_k_gbp"].to_list()
    ]
    price_meta: dict[str, list[int]] = {}
    for col in PRICE_METADATA_COLUMNS:
        if col in table.columns:
            price_meta[col] = [
                _encode_u16_scalar(v, field_name=col) for v in table[col].to_list()
            ]
        else:
            price_meta[col] = [0] * num_hexes

    header = RENTS_BIN_HEADER_STRUCT.pack(
        RENTS_BIN_MAGIC,
        RENTS_BIN_VERSION_V3,
        RENTS_BIN_FLAGS,
        num_hexes,
    )
    payload = bytearray(header)
    if num_hexes > 0:
        payload.extend(struct.pack(f"<{num_hexes}Q", *hex_indices))
        payload.extend(struct.pack(f"<{num_hexes}H", *rents))
        for col in BEDROOM_RENT_COLUMNS:
            payload.extend(struct.pack(f"<{num_hexes}H", *bed_rents[col]))
        payload.extend(struct.pack(f"<{num_hexes}H", *prices))
        for col in PRICE_METADATA_COLUMNS:
            payload.extend(struct.pack(f"<{num_hexes}H", *price_meta[col]))

    with _staged_output(path) as tmp_path:
        tmp_path.write_bytes(payload)

    return len(payload)


def read_rents_bin(path: Path) -> pl.DataFrame:
    """Read and validate an LCMR v1, v2, or v3 binary snapshot.

    Legacy LCMR v1 files decode with 0 for bedroom bands and sold-price
    metadata; legacy LCMR v2 files decode with 0 for `price_sales_count` and
    `last_sold_days`.

    Args:
        path: Path to an existing `rents.bin` file.

    Returns:
        DataFrame with schema `hex_h3` (UInt64), `median_rent_gbp` (UInt16),
        `median_rent_1bed_gbp` (UInt16), `median_rent_2bed_gbp` (UInt16),
        `median_rent_3bed_gbp` (UInt16), `median_price_k_gbp` (UInt16),
        `price_sales_count` (UInt16), and `last_sold_days` (UInt16).

    Raises:
        ValueError: If the header or length is invalid, or H3 Res-9 cells
            are invalid or not strictly ascending.
    """
    data = path.read_bytes()
    if len(data) < RENTS_BIN_HEADER_SIZE:
        raise ValueError(
            f"Truncated rents.bin header: expected at least "
            f"{RENTS_BIN_HEADER_SIZE} bytes, got {len(data)}"
        )

    magic, version, flags, num_hexes = RENTS_BIN_HEADER_STRUCT.unpack_from(data, 0)
    if magic != RENTS_BIN_MAGIC:
        raise ValueError(
            f"Invalid rents.bin magic: expected {RENTS_BIN_MAGIC!r}, got {magic!r}"
        )
    if version not in RENTS_BIN_SUPPORTED_VERSIONS:
        supported = ", ".join(str(v) for v in sorted(RENTS_BIN_SUPPORTED_VERSIONS))
        raise ValueError(
            f"Unsupported rents.bin version: expected one of ({supported}), "
            f"got {version}"
        )
    if flags != RENTS_BIN_FLAGS:
        raise ValueError(
            f"Unsupported rents.bin flags: expected {RENTS_BIN_FLAGS}, got {flags}"
        )

    bytes_per_hex = _BYTES_PER_HEX_BY_VERSION[version]
    expected_bytes = RENTS_BIN_HEADER_SIZE + num_hexes * bytes_per_hex
    if len(data) != expected_bytes:
        raise ValueError(
            f"Invalid rents.bin length for {num_hexes} hexes: "
            f"expected {expected_bytes} bytes, got {len(data)}"
        )

    if num_hexes == 0:
        return pl.DataFrame(schema=RENTS_SCHEMA)

    hex_offset = RENTS_BIN_HEADER_SIZE
    rent_offset = hex_offset + num_hexes * 8

    hex_indices = struct.unpack_from(f"<{num_hexes}Q", data, hex_offset)
    for idx, cell in enumerate(hex_indices):
        if not _is_valid_h3_int(cell):
            raise ValueError(
                f"Invalid H3 Res-9 cell in rents.bin at index {idx}: {cell}"
            )
        if idx and cell <= hex_indices[idx - 1]:
            raise ValueError(
                f"Non-ascending hex_h3 in rents.bin at index {idx}: "
                f"{cell} <= {hex_indices[idx - 1]}"
            )

    zeros = (0,) * num_hexes
    rents = struct.unpack_from(f"<{num_hexes}H", data, rent_offset)
    if version >= RENTS_BIN_VERSION_V2:
        rent_1bed_offset = rent_offset + num_hexes * 2
        rent_2bed_offset = rent_1bed_offset + num_hexes * 2
        rent_3bed_offset = rent_2bed_offset + num_hexes * 2
        price_offset = rent_3bed_offset + num_hexes * 2
        rents_1bed = struct.unpack_from(f"<{num_hexes}H", data, rent_1bed_offset)
        rents_2bed = struct.unpack_from(f"<{num_hexes}H", data, rent_2bed_offset)
        rents_3bed = struct.unpack_from(f"<{num_hexes}H", data, rent_3bed_offset)
    else:
        rents_1bed = zeros
        rents_2bed = zeros
        rents_3bed = zeros
        price_offset = rent_offset + num_hexes * 2
    prices = struct.unpack_from(f"<{num_hexes}H", data, price_offset)

    if version >= RENTS_BIN_VERSION_V3:
        sales_count_offset = price_offset + num_hexes * 2
        last_sold_offset = sales_count_offset + num_hexes * 2
        sales_counts = struct.unpack_from(f"<{num_hexes}H", data, sales_count_offset)
        last_sold_days = struct.unpack_from(f"<{num_hexes}H", data, last_sold_offset)
    else:
        sales_counts = zeros
        last_sold_days = zeros

    return pl.DataFrame(
        {
            "hex_h3": pl.Series("hex_h3", hex_indices, dtype=pl.UInt64),
            "median_rent_gbp": pl.Series("median_rent_gbp", rents, dtype=pl.UInt16),
            "median_rent_1bed_gbp": pl.Series(
                "median_rent_1bed_gbp", rents_1bed, dtype=pl.UInt16
            ),
            "median_rent_2bed_gbp": pl.Series(
                "median_rent_2bed_gbp", rents_2bed, dtype=pl.UInt16
            ),
            "median_rent_3bed_gbp": pl.Series(
                "median_rent_3bed_gbp", rents_3bed, dtype=pl.UInt16
            ),
            "median_price_k_gbp": pl.Series(
                "median_price_k_gbp", prices, dtype=pl.UInt16
            ),
            "price_sales_count": pl.Series(
                "price_sales_count", sales_counts, dtype=pl.UInt16
            ),
            "last_sold_days": pl.Series(
                "last_sold_days", last_sold_days, dtype=pl.UInt16
            ),
        }
    )


def _write_parquet_atomic(df: pl.DataFrame, path: Path) -> None:
    """Write a DataFrame to ZSTD Parquet atomically via temp file + os.replace.

    Args:
        df: DataFrame to persist.
        path: Destination Parquet file path.
    """
    with _staged_output(path) as tmp_path:
        df.write_parquet(tmp_path, compression="zstd")


def _is_same_file(left: Path, right: Path) -> bool:
    """Return True if two paths name the same file, even before it exists.

    Compare file identity when both paths exist. When neither exists, compare
    their names ignoring case and Unicode normalisation, then their parents,
    because the filesystem may treat such names as aliases.

    Args:
        left: First path to compare.
        right: Second path to compare.

    Returns:
        True if writing to one path would replace the other.
    """
    left, right = left.resolve(), right.resolve()
    if left.exists() and right.exists():
        return left.samefile(right)
    if left.exists() or right.exists():
        return False
    left_name, right_name = (
        unicodedata.normalize("NFC", path.name.casefold()) for path in (left, right)
    )
    return left_name == right_name and _is_same_file(left.parent, right.parent)


def build_rents_snapshot(
    *,
    postcodes_path: Path,
    out_path: Path,
    ons_rents_path: Path | None = None,
    ppd_path: Path | None = None,
    parquet_out_path: Path | None = None,
    hex_filter_path: Path | None = None,
    since_date: date | None = None,
    min_ppd_sales: int = DEFAULT_MIN_PPD_SALES,
) -> RentsBuildResult:
    """Run the full rents/PPD ETL pipeline and write rents.bin (and Parquet).

    Replace rents.bin last, so that a failed Parquet output leaves it as is.

    Args:
        postcodes_path: Path to postcode-to-geography CSV or Parquet file.
        out_path: Destination path for the LCMR v3 binary snapshot.
        ons_rents_path: Optional path to ONS private rents CSV or Parquet file.
        ppd_path: Optional path to HM Land Registry PPD CSV or Parquet file.
        parquet_out_path: Optional destination path for ZSTD Parquet output.
        hex_filter_path: Optional path to LCMW/LCMR binary or CSV/Parquet hex
            filter.
        since_date: Optional inclusive minimum PPD transfer date.
        min_ppd_sales: Minimum PPD sales per level before fallback.

    Returns:
        RentsBuildResult with coverage counts and written byte size.

    Raises:
        ValueError: If an output is a directory or the same file as another
            output or an input, or if the input data fails validation.
    """
    if parquet_out_path is not None and _is_same_file(out_path, parquet_out_path):
        raise ValueError("Binary and Parquet output paths must be different")
    inputs = (postcodes_path, ons_rents_path, ppd_path, hex_filter_path)
    for output in (out_path, parquet_out_path):
        if output is not None and output.is_dir():
            raise ValueError(f"Rents output path is a directory: {output}")
        for source in inputs:
            if output is None or source is None:
                continue
            if _is_same_file(output, source):
                raise ValueError(
                    f"Rents output path would overwrite an input: {output}"
                )

    table = build_rents_table(
        postcodes_path=postcodes_path,
        ons_rents_path=ons_rents_path,
        ppd_path=ppd_path,
        hex_filter_path=hex_filter_path,
        since_date=since_date,
        min_ppd_sales=min_ppd_sales,
    )
    # Write both files before replacing either. Leaving the block replaces the
    # binary, after the Parquet file has been replaced.
    with _staged_output(out_path) as staged_bin:
        bytes_written = write_rents_bin(table, staged_bin)
        if parquet_out_path is not None:
            _write_parquet_atomic(table, parquet_out_path)

    hexes_with_rent = table.filter(pl.col("median_rent_gbp") > 0).height
    hexes_with_price = table.filter(pl.col("median_price_k_gbp") > 0).height
    return RentsBuildResult(
        out_path=out_path,
        parquet_path=parquet_out_path,
        total_hexes=table.height,
        hexes_with_rent=hexes_with_rent,
        hexes_with_price=hexes_with_price,
        bytes_written=bytes_written,
    )


def _parse_iso_date(value: str) -> date:
    """Parse a strict YYYY-MM-DD date string for CLI arguments.

    Args:
        value: Raw CLI date string.

    Returns:
        Parsed date instance.

    Raises:
        argparse.ArgumentTypeError: If value is not a valid YYYY-MM-DD date.
    """
    if not _ISO_DATE_RE.fullmatch(value):
        raise argparse.ArgumentTypeError(f"Invalid date {value!r}: expected YYYY-MM-DD")
    try:
        return date.fromisoformat(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(
            f"Invalid date {value!r}: expected YYYY-MM-DD"
        ) from exc


def _print_subparser_help(parser: argparse.ArgumentParser) -> int:
    """Print help for a subcommand group invoked without an action."""
    parser.print_help()
    return 0


def _run_rents_build(args: argparse.Namespace) -> int:
    """Execute the `commute-etl rents build` CLI subcommand.

    Args:
        args: Parsed argparse namespace for `rents build`.

    Returns:
        Process exit status code (0 on success, 2 on input, output or
            validation error).
    """
    try:
        result = build_rents_snapshot(
            postcodes_path=args.postcodes,
            out_path=args.out,
            ons_rents_path=args.ons_rents,
            ppd_path=args.ppd,
            parquet_out_path=args.parquet_out,
            hex_filter_path=args.hex_filter,
            since_date=args.since_date,
            min_ppd_sales=args.min_ppd_sales,
        )
    except (ValueError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    summary = (
        f"Built {result.out_path}: {result.total_hexes} hexes "
        f"({result.hexes_with_rent} with rent, "
        f"{result.hexes_with_price} with sale price, "
        f"{result.bytes_written} bytes)"
    )
    if result.parquet_path is not None:
        summary += f", parquet -> {result.parquet_path}"
    print(summary)
    return 0


def register_rents_commands(subparsers: Any) -> None:
    """Register the `rents` subcommand group on the top-level CLI parser.

    Args:
        subparsers: Subparsers action from ArgumentParser.add_subparsers.
    """
    rents_parser = subparsers.add_parser(
        "rents",
        help="Build H3 Res-9 private rent and property sale price snapshots.",
        description=(
            "Aggregate ONS Private Rental Market Statistics and HM Land "
            "Registry Price Paid Data onto H3 Res-9 hexes."
        ),
    )
    rents_parser.set_defaults(handler=lambda _args: _print_subparser_help(rents_parser))
    rents_subparsers = rents_parser.add_subparsers(dest="rents_command")

    build_parser = rents_subparsers.add_parser(
        "build",
        help="Build rents.bin (LCMR v3) from ONS rents and/or HM Land Registry PPD.",
        description=(
            "Project UK postcodes to H3 Res-9, join ONS private rentals and "
            "HM Land Registry Price Paid Data with geographic fallbacks, and "
            "write an LCMR v3 rents.bin snapshot."
        ),
    )
    build_parser.add_argument(
        "--postcodes",
        type=Path,
        required=True,
        help="Postcode-to-geography lookup CSV or Parquet (e.g. ONSPD extract).",
    )
    build_parser.add_argument(
        "--ons-rents",
        type=Path,
        default=None,
        help="Optional ONS Private Rental Market Statistics CSV or Parquet.",
    )
    build_parser.add_argument(
        "--ppd",
        type=Path,
        default=None,
        help="Optional HM Land Registry Price Paid Data CSV or Parquet.",
    )
    build_parser.add_argument(
        "--out",
        type=Path,
        required=True,
        help="Output path for the LCMR v3 rents.bin binary snapshot.",
    )
    build_parser.add_argument(
        "--parquet-out",
        type=Path,
        default=None,
        help="Optional output path for ZSTD Parquet export.",
    )
    build_parser.add_argument(
        "--hex-filter",
        type=Path,
        default=None,
        help=(
            "Optional path to h3_walks.bin (LCMW) or Parquet/CSV of hex_h3 "
            "indices to scope the output hex universe."
        ),
    )
    build_parser.add_argument(
        "--since-date",
        type=_parse_iso_date,
        default=None,
        help="Optional inclusive minimum PPD transfer date (YYYY-MM-DD).",
    )
    build_parser.add_argument(
        "--min-ppd-sales",
        type=int,
        default=DEFAULT_MIN_PPD_SALES,
        help=(
            "Minimum PPD sales per hex/geography before fallback "
            f"(default: {DEFAULT_MIN_PPD_SALES})."
        ),
    )
    build_parser.set_defaults(handler=_run_rents_build)

    # Lazy import avoids a circular dependency with housing_prep helpers.
    from commute_etl.housing_prep import register_rents_prep_command

    register_rents_prep_command(rents_subparsers)
