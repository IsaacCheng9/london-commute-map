"""Who lives near each area of the map, from the 2021 Census.

The figures stay the same until the next census, so the site ships a small
summary instead of rebuilding it each week. See `Who Lives Nearby` in the README.
"""

import argparse
import gzip
import io
import re
import struct
import tempfile
import zipfile
import zlib
from collections.abc import Collection, Mapping, Sequence
from itertools import accumulate, pairwise
from pathlib import Path
from typing import Any

import httpx
import polars as pl
from h3.api import basic_int as h3_int

from commute_etl.map_area import MAP_CENTRE, MAP_RADIUS_M
from commute_etl.neighbourhood import read_neighbourhood_bin

PEOPLE_PATH = Path(__file__).parents[3] / "web/src/app/people.bin"
PEOPLE_BIN_MAGIC = b"LCMO"
PEOPLE_BIN_VERSION = 1
PEOPLE_BIN_FLAGS = 0
_GZIP_MAGIC = b"\x1f\x8b"
_MAX_PEOPLE_BYTES = 16 * 1024 * 1024
PEOPLE_KEYS: tuple[str, ...] = (
    "under15",
    "twenties",
    "thirtiesForties",
    "over65",
    "medianAge",
    "children",
    "privateRent",
)
_NUM_TENTHS = 9
_MISSING_VALUE = 0xFF
_MAX_VALUE = 100
_MAX_AREA_KEY = 0xFFFFFFFFF
# Magic, version, flags, area count, base key, and 7 x 9 tenths bytes.
_PEOPLE_HEADER_STRUCT = struct.Struct("<4sHHIQ63s")
_TABLE_URL = "https://www.nomisweb.co.uk/output/census/2021/census2021-{}.zip"
# Streets on the map end 10 km past its last station, so no area is further.
_RADIUS_KM = MAP_RADIUS_M / 1000 + 10
_CENSUS_MONTH = "202103"

# ONS swaps some households between areas and changes small counts slightly, so
# rest each share on at least two typical census areas.
_MIN_PEOPLE = 500
_MIN_HOUSEHOLDS = 200
# Borrow from hexagons up to two away, which is about 900 metres.
_MAX_RINGS = 2

_AGE_BANDS = (
    "Aged 4 years and under",
    *(f"Aged {age} to {age + 4} years" for age in range(5, 85, 5)),
    "Aged 85 years and over",
)
# ONS only publishes five-year bands for areas this small, so children stop at
# 14. The band from 15 to 19 mixes pupils with students, so leave it out.
_AGE_GROUPS = {
    "under15": slice(0, 3),
    "twenties": slice(4, 6),
    "thirtiesForties": slice(6, 10),
    "over65": slice(13, 18),
}
_WITH_CHILDREN = tuple(
    f"Household composition: {household}"
    for household in (
        "Single family household: Married or civil partnership couple: "
        "Dependent children",
        "Single family household: Cohabiting couple family: With dependent children",
        "Single family household: Lone parent family: With dependent children",
        "Other household types: With dependent children",
    )
)

type Counts = Mapping[int, Sequence[float]]


def _read_table(name: str) -> pl.DataFrame:
    """Download one Census table and return its rows for output areas."""
    response = httpx.get(_TABLE_URL.format(name), timeout=120).raise_for_status()
    with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
        table = pl.read_csv(archive.read(f"census2021-{name}-oa.csv"))
    # Some tables end each heading with this, and some don't.
    return table.rename(lambda column: column.removesuffix("; measures: Value"))


def _split(table: pl.DataFrame, total: str, *parts: str) -> pl.DataFrame:
    """Split each output area's households into those that match and the rest."""
    matching = pl.sum_horizontal(parts)
    rest = pl.col(total) - matching
    return table.select(pl.col("geography code"), matching=matching, rest=rest)


def read_homes(path: Path) -> pl.DataFrame:
    """Read where people lived on Census day from the ONS Postcode Directory.

    Args:
        path: The full ONSPD zip.

    Returns:
        Output area and H3 `cell` of each postcode for homes around London.
    """
    with zipfile.ZipFile(path) as archive, tempfile.TemporaryDirectory() as folder:
        name = next(
            name
            for name in archive.namelist()
            if re.fullmatch(r"Data/ONSPD_\w+_UK\.csv", name)
        )
        closed = pl.col("doterm").fill_null("")
        # Unpack it, because it is too large to hold in memory.
        rows = (
            pl.scan_csv(archive.extract(name, folder), infer_schema=False)
            .select(
                pl.col("oa21cd"),
                pl.col("lat", "long").cast(pl.Float64),
                # Leave out large organisations, which have their own postcodes.
                is_home=(pl.col("usrtypind") == "0")
                & (pl.col("dointr") <= _CENSUS_MONTH)
                & ((closed == "") | (closed > _CENSUS_MONTH)),
            )
            .filter(
                pl.col("lat").is_between(MAP_CENTRE[0] - 1, MAP_CENTRE[0] + 1),
                pl.col("long").is_between(MAP_CENTRE[1] - 1.5, MAP_CENTRE[1] + 1.5),
                # Use any postcode for the few output areas without a suitable one.
                pl.col("is_home") | ~pl.col("is_home").any().over("oa21cd"),
            )
            .collect()
        )
    cells = [
        h3_int.latlng_to_cell(lat, lon, 9)
        for lat, lon in rows.select("lat", "long").iter_rows()
    ]
    return rows.select("oa21cd").with_columns(cell=pl.Series(cells, dtype=pl.UInt64))


def count_by_cell(table: pl.DataFrame, homes: pl.DataFrame) -> Counts:
    """Share each output area's people evenly among its postcodes.

    Args:
        table: `geography code`, then a column for each group of people.
        homes: Output area and cell of each postcode, from `read_homes`.

    Returns:
        The number in each group, by H3 cell.
    """
    groups = table.columns[1:]
    counts = (
        homes.with_columns(postcodes=pl.len().over("oa21cd"))
        .join(table, left_on="oa21cd", right_on="geography code")
        .group_by("cell")
        .agg((pl.col(groups) / pl.col("postcodes")).sum())
    )
    return {cell: row for cell, *row in counts.iter_rows()}


def gather(cell: int, counts: Counts, needed: int) -> list[float] | None:
    """Count an area's own people, topped up from around it if there are few.

    Args:
        cell: H3 cell to describe.
        counts: Number in each group by cell, where nobody is in two groups.
        needed: Fewest people to describe.

    Returns:
        The number in each group, or None if too few people live nearby.
    """
    found: list[float] = []
    for distance in range(_MAX_RINGS + 1):
        ring = [
            counts[near] for near in h3_int.grid_ring(cell, distance) if near in counts
        ]
        if not ring:
            continue
        added = [sum(group) for group in zip(*ring, strict=True)]
        found = found or [0.0] * len(added)
        # Borrow only as many as are missing, so that a busy neighbour can't
        # drown out the area's own people.
        missing = needed - sum(found)
        share = min(1.0, missing / sum(added)) if distance and sum(added) else 1.0
        found = [a + share * b for a, b in zip(found, added, strict=True)]
        # Allow for rounding in the sum.
        if sum(found) > needed - 0.001:
            return found
    return None


def median_age(bands: Sequence[float]) -> int:
    """Estimate the middle age, spreading each five-year band evenly."""
    half = sum(bands) / 2
    for index, (before, after) in enumerate(pairwise(accumulate(bands, initial=0))):
        if after >= half and after > before:
            # Round down, because an age counts whole years, as in ONS's figures.
            return int(5 * (index + (half - before) / (after - before)))
    raise ValueError("No people to take a middle age from")


def summarise(
    ages: Counts, children: Counts, renting: Counts, map_areas: Collection[int]
) -> dict[str, Any]:
    """Work out each area's figures and how the map's areas compare.

    Args:
        ages: People in each five-year band, by cell.
        children: Households with and without dependent children, by cell.
        renting: Households that do and don't rent privately, by cell.
        map_areas: Cells on the live map, which the comparisons cover.

    Returns:
        Summary mapping ready for `encode_people_bin`.
    """
    figures: dict[str, list[int | None]] = {key: [] for key in PEOPLE_KEYS}
    nearby = {
        near
        for cell in ages.keys() | children.keys()
        for near in h3_int.grid_disk(cell, _MAX_RINGS)
        if h3_int.great_circle_distance(h3_int.cell_to_latlng(near), MAP_CENTRE)
        <= _RADIUS_KM
    }
    areas = []
    for cell in sorted(nearby):
        bands = gather(cell, ages, _MIN_PEOPLE)
        homes = {
            "children": gather(cell, children, _MIN_HOUSEHOLDS),
            "privateRent": gather(cell, renting, _MIN_HOUSEHOLDS),
        }
        if not bands and not any(homes.values()):
            continue
        areas.append(cell)
        for key, group in _AGE_GROUPS.items():
            share = round(100 * sum(bands[group]) / sum(bands)) if bands else None
            figures[key].append(share)
        figures["medianAge"].append(median_age(bands) if bands else None)
        for key, split in homes.items():
            share = round(100 * split[0] / sum(split)) if split else None
            figures[key].append(share)

    on_map = [area in map_areas for area in areas]
    summary = {}
    for key, values in figures.items():
        known = sorted(
            value
            for value, shown in zip(values, on_map, strict=True)
            if shown and value is not None
        )
        # List what each tenth of the map's areas with a figure reaches.
        tenths = [known[len(known) * tenth // 10] for tenth in range(1, 10)]
        summary[key] = {"tenths": tenths, "values": values}
    # Keep only the digits that differ (the middle nine of fifteen), as gaps,
    # because small numbers compress well.
    keys = [area >> 16 & 0xFFFFFFFFF for area in areas]
    gaps = [after - before for before, after in pairwise([0, *keys])]
    return {"areas": gaps, "figures": summary}


def _is_int(value: object) -> bool:
    """Return True for plain integers, rejecting booleans."""
    return isinstance(value, int) and not isinstance(value, bool)


def _encode_uleb128(value: int, out: bytearray) -> None:
    """Append one non-negative integer in ULEB128 varint encoding."""
    while value >= 0x80:
        out.append((value & 0x7F) | 0x80)
        value >>= 7
    out.append(value)


def encode_people_bin(summary: Mapping[str, Any]) -> bytes:
    """Encode a people summary into the compact LCMO v1 binary format.

    Args:
        summary: Mapping with `areas` (first 36-bit key then positive gaps)
            and `figures` keyed by `PEOPLE_KEYS`.

    Returns:
        Encoded LCMO v1 bytes.

    Raises:
        ValueError: If keys, counts, or figure values violate format bounds.
    """
    areas = summary["areas"]
    figures = summary["figures"]
    if not isinstance(areas, Sequence) or isinstance(areas, (str, bytes)):
        raise ValueError("people.bin areas must be a sequence of integers")
    if not isinstance(figures, Mapping):
        raise ValueError("people.bin figures must be a mapping")
    if set(figures.keys()) != set(PEOPLE_KEYS):
        raise ValueError(
            f"people.bin figures keys must match {PEOPLE_KEYS}, "
            f"got {tuple(figures.keys())}"
        )

    num_areas = len(areas)
    if num_areas > 0xFFFFFFFF:
        raise ValueError(f"people.bin area count exceeds u32: {num_areas}")

    if num_areas == 0:
        base_key = 0
        gaps: list[int] = []
    else:
        base_key = areas[0]
        if not _is_int(base_key) or not (0 <= base_key <= _MAX_AREA_KEY):
            raise ValueError(f"Invalid people.bin base key: {base_key!r}")
        running_key = base_key
        gaps = []
        for gap in areas[1:]:
            if not _is_int(gap) or gap <= 0:
                raise ValueError(
                    f"people.bin area gaps must be positive ints, got {gap!r}"
                )
            running_key += gap
            if running_key > _MAX_AREA_KEY:
                raise ValueError(
                    f"people.bin area key exceeds 36-bit range: {running_key}"
                )
            gaps.append(gap)

    tenths_bytes = bytearray()
    columns: list[bytes] = []
    for key in PEOPLE_KEYS:
        entry = figures[key]
        tenths = entry["tenths"]
        values = entry["values"]
        if len(tenths) != _NUM_TENTHS:
            raise ValueError(f"people.bin {key} must have {_NUM_TENTHS} tenths")
        for tenth in tenths:
            if not _is_int(tenth) or not (0 <= tenth <= _MAX_VALUE):
                raise ValueError(f"Invalid people.bin tenth for {key}: {tenth!r}")
            tenths_bytes.append(tenth)
        if len(values) != num_areas:
            raise ValueError(
                f"people.bin {key} has {len(values)} values, expected {num_areas}"
            )
        column = bytearray(num_areas)
        for index, value in enumerate(values):
            if value is None:
                column[index] = _MISSING_VALUE
            elif _is_int(value) and 0 <= value <= _MAX_VALUE:
                column[index] = value
            else:
                raise ValueError(f"Invalid people.bin value for {key}: {value!r}")
        columns.append(bytes(column))

    out = bytearray(
        _PEOPLE_HEADER_STRUCT.pack(
            PEOPLE_BIN_MAGIC,
            PEOPLE_BIN_VERSION,
            PEOPLE_BIN_FLAGS,
            num_areas,
            base_key,
            bytes(tenths_bytes),
        )
    )
    for gap in gaps:
        _encode_uleb128(gap, out)
    for column in columns:
        out.extend(column)
    return bytes(out)


def write_people_bin(path: Path, summary: Mapping[str, Any]) -> int:
    """Encode and write a people summary to `path` as gzipped LCMO v1 binary.

    Args:
        path: Output file path.
        summary: Summary mapping produced by `summarise`.

    Returns:
        Number of gzipped bytes written.
    """
    # Compress on disk because Cloudflare Pages serves .bin uncompressed.
    encoded = gzip.compress(encode_people_bin(summary), compresslevel=9, mtime=0)
    path.write_bytes(encoded)
    return len(encoded)


def _decompress_people_bin(data: bytes) -> bytes:
    """Decompress gzipped `people.bin` bytes with a size cap."""
    try:
        inflater = zlib.decompressobj(wbits=31)
        raw = inflater.decompress(data, _MAX_PEOPLE_BYTES)
        if not inflater.eof or inflater.unused_data:
            raise ValueError(
                "people.bin gzip payload is truncated, too large, or has trailing bytes"
            )
        return raw
    except zlib.error as exc:
        raise ValueError(f"Malformed gzip people.bin data: {exc}") from exc


def decode_people_bin(data: bytes | bytearray | memoryview) -> dict[str, Any]:
    """Decode and validate an LCMO v1 `people.bin` payload.

    Args:
        data: Raw LCMO v1 binary bytes.

    Returns:
        Decoded summary mapping with `areas` and `figures`.

    Raises:
        ValueError: If the header, varints, length, or values are invalid.
    """
    raw = data if isinstance(data, (bytes, bytearray)) else bytes(data)
    if len(raw) < _PEOPLE_HEADER_STRUCT.size:
        raise ValueError("Truncated people.bin header")

    magic, version, flags, num_areas, base_key, tenths_raw = (
        _PEOPLE_HEADER_STRUCT.unpack_from(raw, 0)
    )
    if magic != PEOPLE_BIN_MAGIC:
        raise ValueError(f"Invalid people.bin magic: {magic!r}")
    if version != PEOPLE_BIN_VERSION:
        raise ValueError(f"Unsupported people.bin version: {version}")
    if flags != PEOPLE_BIN_FLAGS:
        raise ValueError(f"Unsupported people.bin flags: {flags}")
    if base_key > _MAX_AREA_KEY:
        raise ValueError(f"people.bin base key exceeds 36-bit range: {base_key}")
    if num_areas == 0 and base_key != 0:
        raise ValueError(f"Empty people.bin must have zero base key, got {base_key}")

    min_bytes = (
        _PEOPLE_HEADER_STRUCT.size
        + (num_areas - 1 if num_areas > 0 else 0)
        + len(PEOPLE_KEYS) * num_areas
    )
    if len(raw) < min_bytes:
        raise ValueError("Truncated people.bin payload")

    for tenth in tenths_raw:
        if tenth > _MAX_VALUE:
            raise ValueError(f"Invalid people.bin tenth value: {tenth}")

    areas: list[int] = [base_key] if num_areas else []
    running_key = base_key
    offset = _PEOPLE_HEADER_STRUCT.size
    for _ in range(max(0, num_areas - 1)):
        gap = 0
        shift = 0
        while True:
            if offset >= len(raw):
                raise ValueError("Truncated people.bin area gaps")
            byte = raw[offset]
            offset += 1
            if shift == 35 and byte > 0x01:
                raise ValueError("people.bin area gap overflows 36-bit key")
            gap |= (byte & 0x7F) << shift
            if (byte & 0x80) == 0:
                break
            shift += 7
        if gap == 0:
            raise ValueError("people.bin area keys must be strictly ascending")
        running_key += gap
        if running_key > _MAX_AREA_KEY:
            raise ValueError(f"people.bin area key exceeds 36-bit range: {running_key}")
        areas.append(gap)

    expected_value_bytes = len(PEOPLE_KEYS) * num_areas
    remaining = len(raw) - offset
    if remaining < expected_value_bytes:
        raise ValueError("Truncated people.bin figure columns")
    if remaining > expected_value_bytes:
        raise ValueError(
            f"Unexpected trailing bytes in people.bin: "
            f"{remaining - expected_value_bytes}"
        )

    figures: dict[str, dict[str, list[int] | list[int | None]]] = {}
    for col_index, key in enumerate(PEOPLE_KEYS):
        col_bytes = raw[offset : offset + num_areas]
        offset += num_areas
        values: list[int | None] = []
        for byte in col_bytes:
            if byte == _MISSING_VALUE:
                values.append(None)
            elif byte <= _MAX_VALUE:
                values.append(byte)
            else:
                raise ValueError(f"Invalid people.bin figure value for {key}: {byte}")
        tenths_start = col_index * _NUM_TENTHS
        tenths = list(tenths_raw[tenths_start : tenths_start + _NUM_TENTHS])
        figures[key] = {"tenths": tenths, "values": values}

    return {"areas": areas, "figures": figures}


def read_people_bin(path: Path) -> dict[str, Any]:
    """Read and decode a gzipped or raw LCMO v1 `people.bin` file from disk.

    Args:
        path: Path to `people.bin`.

    Returns:
        Decoded summary mapping with `areas` and `figures`.

    Raises:
        ValueError: If the gzip wrapper or LCMO v1 payload is invalid.
    """
    raw = path.read_bytes()
    if raw.startswith(_GZIP_MAGIC):
        raw = _decompress_people_bin(raw)
    return decode_people_bin(raw)


def main(argv: Sequence[str] | None = None) -> None:
    """Download the Census tables and rewrite the map's file of who lives where."""
    parser = argparse.ArgumentParser(description=main.__doc__)
    parser.add_argument("onspd", type=Path, help="path to the full ONSPD zip")
    parser.add_argument(
        "neighbourhood", type=Path, help="path to the live map's neighbourhood.bin"
    )
    parser.add_argument("--out", type=Path, default=PEOPLE_PATH)
    args = parser.parse_args(argv)

    map_areas = set(read_neighbourhood_bin(args.neighbourhood).hex_h3_indices)
    homes = read_homes(args.onspd)
    ages = _read_table("ts007a").select(
        "geography code", *(f"Age: {band}" for band in _AGE_BANDS)
    )
    children = _split(
        _read_table("ts003"), "Household composition: Total", *_WITH_CHILDREN
    )
    renting = _split(
        _read_table("ts054"),
        "Tenure of household: Total: All households",
        "Tenure of household: Private rented",
    )
    summary = summarise(
        *(count_by_cell(table, homes) for table in (ages, children, renting)),
        map_areas=map_areas,
    )
    size = write_people_bin(args.out, summary)
    print(f"Wrote {size:,} bytes to {args.out}")


if __name__ == "__main__":
    main()
