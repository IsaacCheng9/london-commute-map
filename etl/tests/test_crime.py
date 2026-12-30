"""Tests for LCMC v1 London crime ETL, Range ZIP reader, and CLI."""

from __future__ import annotations

import io
import re
import struct
import tempfile
import zipfile
import zlib
from collections.abc import Iterator, Sequence
from pathlib import Path
from typing import Any

import h3
import httpx
import polars as pl
import pytest
from h3.api import basic_int as h3_int

from commute_etl import cli, crime
from commute_etl.crime import (
    CRIME_BIN_HEADER_SIZE,
    CRIME_BIN_HEADER_STRUCT,
    CRIME_BIN_MAGIC,
    CRIME_BYTES_PER_HEX,
    CRIME_FLAG_HIGH_FOOTFALL,
    LCMC_MAX_YEAR_MONTH,
    LCMC_MIN_YEAR_MONTH,
    MAX_HEXES,
    CrimeSourceError,
    CrimeTable,
    _compute_percentiles,
    _fetch_remote_police_csvs,
    _nearest_lsoa_within_radius,
    _parse_central_directory,
    _parse_eocd_and_locator,
    _parse_zip64_eocd,
    build_crime_snapshot,
    build_crime_table,
    decode_year_month,
    encode_year_month,
    format_year_month,
    load_crime_inputs,
    load_lsoa_population,
    parse_crime_binary,
    read_crime_bin,
    serialize_crime_binary,
)
from commute_etl.walks import WalksTable, write_walks_bin


def _hex(lat: float, lon: float) -> int:
    """Return H3 Res-9 integer cell for (lat, lon)."""
    return h3.str_to_int(h3.latlng_to_cell(lat, lon, 9))


def _police_csv(
    rows: Sequence[tuple[str, str, float | str, float | str, str]],
    *,
    reported_by: str = "Metropolitan Police Service",
    lsoa_name: str = "Camden 001A",
) -> bytes:
    """Build a minimal Police UK street crime CSV payload.

    Each row is `(month, lsoa_code, lat, lon, crime_type)`.
    """
    lines = [
        "Crime ID,Month,Reported by,Falls within,Longitude,Latitude,"
        "Location,LSOA code,LSOA name,Crime type,Last outcome category,Context"
    ]
    for idx, (month, lsoa, lat, lon, crime_type) in enumerate(rows):
        cid = "" if crime_type == "Anti-social behaviour" else f"cid-{idx}"
        lines.append(
            f"{cid},{month},{reported_by},{reported_by},{lon},{lat},"
            f"On or near High St,{lsoa},{lsoa_name},{crime_type},,"
        )
    return ("\n".join(lines) + "\n").encode("utf-8")


def _ts001_zip(path: Path, populations: dict[str, int]) -> Path:
    """Write a realistic ONS Census 2021 TS001 ZIP archive."""
    lines = [
        "date,geography,geography code,"
        "Residence type: Total; measures: Value,"
        "Residence type: Lives in a household; measures: Value"
    ]
    for code, pop in populations.items():
        lines.append(f"2021,Camden 001A,{code},{pop},{pop}")
    csv_bytes = ("\n".join(lines) + "\n").encode("utf-8")
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("census2021-ts001-ctry.csv", "date,geography code\n")
        zf.writestr("census2021-ts001-lsoa.csv", csv_bytes)
    return path


def _make_walks_bin(path: Path, hexes: list[int]) -> Path:
    """Write a minimal valid LCMW v1 walks binary covering `hexes`."""
    sorted_hexes = tuple(sorted(set(hexes)))
    table = WalksTable(
        hex_h3_indices=sorted_hexes,
        station_edge_offsets=(0, len(sorted_hexes)),
        edge_hex_ids=tuple(range(len(sorted_hexes))),
        edge_walk_mins=tuple(5 for _ in sorted_hexes),
    )
    write_walks_bin(table, path)
    return path


def test_year_month_encoding_roundtrip_and_validation() -> None:
    """Encode, decode, and format LCMC year-month codes."""
    assert encode_year_month(2026, 10) == 24321
    assert decode_year_month(24321) == (2026, 10)
    assert format_year_month(24321) == "2026-10"
    assert encode_year_month(2026, 1) == 2026 * 12
    assert format_year_month(encode_year_month(2026, 1)) == "2026-01"

    for bad_y, bad_m in ((0, 1), (-1, 5), (2026, 0), (2026, 13), (6000, 1)):
        with pytest.raises(ValueError):
            encode_year_month(bad_y, bad_m)
    for bad_code in (-1, 0, 11, 70000):
        with pytest.raises(ValueError):
            decode_year_month(bad_code)


def test_lcmc_binary_roundtrip_exact_layout_and_empty(tmp_path: Path) -> None:
    """Verify exact 16-byte header + 22 bytes/hex little-endian layout."""
    empty = CrimeTable.empty()
    empty_path = tmp_path / "empty.bin"
    empty_payload = serialize_crime_binary(empty)
    empty_path.write_bytes(empty_payload)
    assert len(empty_payload) == CRIME_BIN_HEADER_SIZE
    assert read_crime_bin(empty_path) == empty

    h1, h2 = sorted([_hex(51.5074, -0.1278), _hex(51.4613, -0.3037)])
    table = CrimeTable(
        months_covered=12,
        latest_year_month=encode_year_month(2026, 10),
        hex_h3_indices=(h1, h2),
        residential_rate_x10=(850, 320),
        total_rate_x10=(1600, 410),
        violence_rate_x10=(300, 120),
        asb_order_rate_x10=(350, 110),
        burglary_robbery_rate_x10=(120, 50),
        vehicle_rate_x10=(80, 40),
        percentile_rank=(100, 50),
        hex_flags=(CRIME_FLAG_HIGH_FOOTFALL, 0),
    )

    out_path = tmp_path / "crime.bin"
    raw = serialize_crime_binary(table)
    out_path.write_bytes(raw)
    assert len(raw) == CRIME_BIN_HEADER_SIZE + 2 * CRIME_BYTES_PER_HEX

    # Check exact little-endian header fields.
    assert CRIME_BIN_HEADER_STRUCT.unpack_from(raw, 0) == (
        CRIME_BIN_MAGIC,
        1,
        0,
        2,
        12,
        24321,
    )
    # Check columnar array byte offsets explicitly.
    assert struct.unpack_from("<2Q", raw, 16) == (h1, h2)
    assert struct.unpack_from("<2H", raw, 32) == (850, 320)
    assert struct.unpack_from("<2H", raw, 36) == (1600, 410)
    assert struct.unpack_from("<2H", raw, 40) == (300, 120)
    assert struct.unpack_from("<2H", raw, 44) == (350, 110)
    assert struct.unpack_from("<2H", raw, 48) == (120, 50)
    assert struct.unpack_from("<2H", raw, 52) == (80, 40)
    assert struct.unpack_from("<2B", raw, 56) == (100, 50)
    assert struct.unpack_from("<2B", raw, 58) == (1, 0)

    parsed = read_crime_bin(out_path)
    assert parsed == table
    assert parsed.num_hexes == 2
    assert parsed.served_hexes == 2
    df = parsed.to_dataframe()
    assert df.height == 2
    assert df["hex_h3"].to_list() == [h1, h2]


def test_parse_crime_binary_rejects_all_corruption_cases() -> None:
    """Reject every header, length, ordering, percentile, and flag error."""
    h1, h2 = sorted([_hex(51.5074, -0.1278), _hex(51.4613, -0.3037)])
    valid = CrimeTable(
        months_covered=12,
        latest_year_month=encode_year_month(2026, 10),
        hex_h3_indices=(h1, h2),
        residential_rate_x10=(500, 700),
        total_rate_x10=(600, 800),
        violence_rate_x10=(200, 300),
        asb_order_rate_x10=(150, 200),
        burglary_robbery_rate_x10=(100, 120),
        vehicle_rate_x10=(50, 80),
        percentile_rank=(50, 100),
        hex_flags=(0, CRIME_FLAG_HIGH_FOOTFALL),
    )
    valid_bytes = bytearray(serialize_crime_binary(valid))

    # Truncated header.
    with pytest.raises(ValueError, match="Truncated LCMC header"):
        parse_crime_binary(bytes(valid_bytes[:10]))

    # Bad magic.
    bad_magic = bytearray(valid_bytes)
    bad_magic[0:4] = b"LCMR"
    with pytest.raises(ValueError, match="Invalid LCMC magic"):
        parse_crime_binary(bytes(bad_magic))

    # Bad version.
    bad_ver = bytearray(valid_bytes)
    struct.pack_into("<H", bad_ver, 4, 2)
    with pytest.raises(ValueError, match="Unsupported LCMC version"):
        parse_crime_binary(bytes(bad_ver))

    # Bad header flags.
    bad_flags = bytearray(valid_bytes)
    struct.pack_into("<H", bad_flags, 6, 1)
    with pytest.raises(ValueError, match="Unsupported LCMC flags"):
        parse_crime_binary(bytes(bad_flags))

    # num_hexes > 65535.
    too_many = bytearray(CRIME_BIN_HEADER_STRUCT.pack(b"LCMC", 1, 0, 65536, 12, 24321))
    with pytest.raises(ValueError, match="exceeds maximum"):
        parse_crime_binary(bytes(too_many))

    # Truncated and extra trailing bytes.
    with pytest.raises(ValueError, match="Invalid LCMC length"):
        parse_crime_binary(bytes(valid_bytes[:-1]))
    with pytest.raises(ValueError, match="Invalid LCMC length"):
        parse_crime_binary(bytes(valid_bytes + b"\x00"))

    # Zero months_covered when num_hexes > 0.
    zero_months = bytearray(valid_bytes)
    struct.pack_into("<H", zero_months, 12, 0)
    with pytest.raises(ValueError, match="months_covered must be >= 1"):
        parse_crime_binary(bytes(zero_months))

    # Zero or year-0 latest_year_month when num_hexes > 0.
    for bad_ym in (0, 5):
        bad_ym_buf = bytearray(valid_bytes)
        struct.pack_into("<H", bad_ym_buf, 14, bad_ym)
        with pytest.raises(ValueError, match="Invalid LCMC latest_year_month"):
            parse_crime_binary(bytes(bad_ym_buf))

    # Non-ascending H3 indices (swapped and duplicate).
    swapped = bytearray(valid_bytes)
    struct.pack_into("<2Q", swapped, 16, h2, h1)
    with pytest.raises(ValueError, match="Non-ascending hex_h3"):
        parse_crime_binary(bytes(swapped))

    dup = bytearray(valid_bytes)
    struct.pack_into("<2Q", dup, 16, h1, h1)
    with pytest.raises(ValueError, match="Non-ascending hex_h3"):
        parse_crime_binary(bytes(dup))

    # Invalid H3 Res-9 cell (Res-8 cell).
    res8 = h3.str_to_int(h3.latlng_to_cell(51.5074, -0.1278, 8))
    bad_h3 = bytearray(valid_bytes)
    struct.pack_into("<Q", bad_h3, 16, res8)
    with pytest.raises(ValueError, match="Invalid H3 Res-9 cell"):
        parse_crime_binary(bytes(bad_h3))

    # percentile_rank > 100.
    bad_pct = bytearray(valid_bytes)
    bad_pct[56] = 101
    with pytest.raises(ValueError, match="percentile_rank"):
        parse_crime_binary(bytes(bad_pct))

    # Unknown hex_flags bits (bits 1..7).
    for bad_flag in (2, 3, 128, 255):
        bad_hf = bytearray(valid_bytes)
        bad_hf[58] = bad_flag
        with pytest.raises(ValueError, match="unknown flag bits"):
            parse_crime_binary(bytes(bad_hf))


def test_category_partitioning_commercial_share_and_high_footfall(
    tmp_path: Path,
) -> None:
    """Verify residential buckets, excluded commercial types, and flag triggers."""
    # Four distinct hexes far enough apart (> 2 km) so each maps to 1 LSOA.
    pt_normal = (51.4600, -0.3000)  # Richmond-like: 30% commercial, low rate, pop 1000
    pt_comm = (51.5130, -0.1360)  # Soho-like: exactly 40% commercial -> high footfall
    pt_high_res = (51.5400, -0.0050)  # High res rate >= 250/1k -> high footfall
    pt_low_pop = (51.5150, -0.0900)  # Pop 400 < 500 -> high footfall

    pop_zip = _ts001_zip(
        tmp_path / "ts001.zip",
        {
            "E01000001": 1000,
            "E01000002": 1000,
            "E01000003": 1000,
            "E01000004": 400,
        },
    )

    rows: list[tuple[str, str, float | str, float | str, str]] = []
    # LSOA 1 (normal): 8 residential (all 8 categories) + 2 commercial = 10.
    # Commercial share = 2/10 = 20% < 40%.
    for crime_type in (
        "Violence and sexual offences",
        "Possession of weapons",
        "Anti-social behaviour",
        "Public order",
        "Criminal damage and arson",
        "Burglary",
        "Robbery",
        "Vehicle crime",
        "Shoplifting",
        "Other theft",
    ):
        rows.append(("2026-05", "E01000001", pt_normal[0], pt_normal[1], crime_type))

    # LSOA 2 (commercial hub): 6 residential + 4 excluded = 40% commercial.
    for crime_type in (
        "Violence and sexual offences",
        "Violence and sexual offences",
        "Anti-social behaviour",
        "Burglary",
        "Vehicle crime",
        "Robbery",
        "Shoplifting",
        "Theft from the person",
        "Bicycle theft",
        "Drugs",
    ):
        rows.append(("2026-10", "E01000002", pt_comm[0], pt_comm[1], crime_type))

    # LSOA 3 (high residential rate): 125 in 2 months -> 750/1k >= 250.
    for _ in range(125):
        rows.append(
            ("2026-10", "E01000003", pt_high_res[0], pt_high_res[1], "Burglary")
        )

    # LSOA 4 (low pop < 500 only): 1 residential, 0 commercial -> 15/1k.
    rows.append(("2026-10", "E01000004", pt_low_pop[0], pt_low_pop[1], "Vehicle crime"))

    csv_path = tmp_path / "street.csv"
    csv_path.write_bytes(_police_csv(rows))

    h_norm = _hex(*pt_normal)
    h_comm = _hex(*pt_comm)
    h_high = _hex(*pt_high_res)
    h_lowp = _hex(*pt_low_pop)

    table, stats = build_crime_table(
        target_hexes=[h_norm, h_comm, h_high, h_lowp],
        police_source=csv_path,
        population_source=pop_zip,
        months=12,
    )

    # 2 distinct months in CSV (2026-05 and 2026-10) -> annual_factor = 12 / 2 = 6.0.
    assert table.months_covered == 2
    assert table.latest_year_month == encode_year_month(2026, 10)
    assert stats["matched_lsoas"] == 4
    assert stats["high_footfall_hexes"] == 3

    by_hex = {cell: idx for idx, cell in enumerate(table.hex_h3_indices)}

    # LSOA 1: annual_factor=6, pop=1000:
    # viol=2*6=12 -> 120, asb=3*6=18 -> 180, burg=2*6=12 -> 120, veh=1*6=6 -> 60
    # res=8*6=48 -> 480, tot=10*6=60 -> 600, flag=0
    i1 = by_hex[h_norm]
    assert table.violence_rate_x10[i1] == 120
    assert table.asb_order_rate_x10[i1] == 180
    assert table.burglary_robbery_rate_x10[i1] == 120
    assert table.vehicle_rate_x10[i1] == 60
    assert table.residential_rate_x10[i1] == 480
    assert table.total_rate_x10[i1] == 600
    assert table.hex_flags[i1] == 0

    # LSOA 2: exact 40% commercial share triggers HIGH_FOOTFALL only on total.
    i2 = by_hex[h_comm]
    assert table.residential_rate_x10[i2] == 360
    assert table.total_rate_x10[i2] == 600
    assert table.hex_flags[i2] == CRIME_FLAG_HIGH_FOOTFALL

    # LSOA 3: residential rate 750.0/1k >= 250.0 triggers HIGH_FOOTFALL.
    i3 = by_hex[h_high]
    assert table.residential_rate_x10[i3] == 7500
    assert table.total_rate_x10[i3] == 7500
    assert table.hex_flags[i3] == CRIME_FLAG_HIGH_FOOTFALL

    # LSOA 4: population 400 < 500 alone triggers HIGH_FOOTFALL (0% commercial).
    i4 = by_hex[h_lowp]
    assert table.residential_rate_x10[i4] == 150  # 1 * 6 / 400 * 1000 * 10
    assert table.total_rate_x10[i4] == 150
    assert table.hex_flags[i4] == CRIME_FLAG_HIGH_FOOTFALL


def test_lsoa_deduplication_fallback_radius_and_out_of_london_zeroing(
    tmp_path: Path,
) -> None:
    """Test pop-weighted LSOA deduplication, <=1km fallback, and >1km zeroing."""
    base_lat, base_lon = 51.5000, -0.1000
    h_direct = _hex(base_lat, base_lon)
    # ~450 m north: no direct crime points, within 1 km fallback radius.
    h_fallback = _hex(base_lat + 0.0040, base_lon)
    # ~3 km east: outside 1 km radius -> zeroed (no data).
    h_outside = _hex(base_lat, base_lon + 0.0450)
    assert len({h_direct, h_fallback, h_outside}) == 3

    pop_csv = tmp_path / "pop.csv"
    pop_csv.write_text(
        "geography code,Residence type: Total; measures: Value\n"
        "E01000010,1000\n"
        "E01000011,3000\n",
        encoding="utf-8",
    )

    # Put 5 crime rows from E01000010 and 1 crime row from E01000011 inside h_direct
    # (slightly offset within the same hex), plus 2 more E01000010 rows elsewhere so
    # E01000010 total = 7, E01000011 total = 1.
    # Deduplicated matched set for h_direct is {E01000010, E01000011}:
    # combined pop = 4000, combined raw residential = 8 (over 12 months -> annual = 8).
    # rate = 1000 * 8 / 4000 = 2.0 per 1k -> x10 = 20.
    lat0, lon0 = h3_int.cell_to_latlng(h_direct)
    rows: list[tuple[str, str, float | str, float | str, str]] = []
    months_12 = [f"2026-{m:02d}" for m in range(1, 13)]
    for idx, ym in enumerate(months_12[:5]):
        rows.append((ym, "E01000010", lat0 + idx * 1e-6, lon0, "Burglary"))
    # 2 more E01000010 rows with blank coords still count toward LSOA total.
    rows.append(("2026-06", "E01000010", "", "", "Burglary"))
    rows.append(("2026-07", "E01000010", "", "", "Burglary"))
    # E01000011 observed once in h_direct (at same cell center).
    rows.append(("2026-08", "E01000011", lat0, lon0 + 1e-6, "Vehicle crime"))
    # Remaining months covered by non-matching LSOA so months_covered == 12.
    for ym in months_12[8:]:
        rows.append((ym, "E01999999", 51.0, 0.0, "Burglary"))

    csv_path = tmp_path / "crime.csv"
    csv_path.write_bytes(_police_csv(rows))

    table, stats = build_crime_table(
        target_hexes=[h_direct, h_fallback, h_outside],
        police_source=csv_path,
        population_source=pop_csv,
        months=12,
    )

    assert table.months_covered == 12
    assert stats["direct_hexes"] == 1
    assert stats["fallback_hexes"] == 1
    assert table.served_hexes == 2

    by_hex = {cell: idx for idx, cell in enumerate(table.hex_h3_indices)}

    # Direct hex: deduplicated {E01000010 (7), E01000011 (1)}, pop=4000 -> 20.
    i_dir = by_hex[h_direct]
    assert table.residential_rate_x10[i_dir] == 20
    assert table.total_rate_x10[i_dir] == 20
    assert table.burglary_robbery_rate_x10[i_dir] == 18  # 7/4000*10000 = 17.5 -> 18
    assert (
        table.vehicle_rate_x10[i_dir] == 2
    )  # 1/4000*10000 = 2.5 -> 2 (banker's round)

    # Fallback hex (~450 m north of lat0): nearest centroid is E01000010 (slightly
    # further north at lat0 + 2e-6 vs E01000011 at lat0).
    i_fb = by_hex[h_fallback]
    assert table.residential_rate_x10[i_fb] == 70  # 7 / 1000 * 10000 = 70
    assert table.percentile_rank[i_fb] == 100
    assert table.percentile_rank[i_dir] == 50

    # Outside > 1 km: all zeros.
    i_out = by_hex[h_outside]
    assert table.residential_rate_x10[i_out] == 0
    assert table.total_rate_x10[i_out] == 0
    assert table.percentile_rank[i_out] == 0
    assert table.hex_flags[i_out] == 0


def test_compute_percentiles_ordering_ties_and_zeros() -> None:
    """Verify deterministic empirical CDF percentiles with ties and zeros."""
    assert _compute_percentiles([]) == ()
    assert _compute_percentiles([0, 0]) == (0, 0)
    assert _compute_percentiles([42]) == (100,)

    # Ties receive identical ranks; zero receives 0.
    ranks = _compute_percentiles([0, 100, 200, 200, 500])
    assert ranks[0] == 0
    assert ranks[1] == 25  # 1/4 -> 25
    assert ranks[2] == 75  # 3/4 -> 75
    assert ranks[3] == 75  # tie matches ranks[2]
    assert ranks[4] == 100  # 4/4 -> 100

    # 100 distinct values map bijectively to 1..=100.
    distinct_100 = list(range(10, 1010, 10))
    assert _compute_percentiles(distinct_100) == tuple(range(1, 101))


def test_low_nonzero_residential_rate_floors_at_one(tmp_path: Path) -> None:
    """Ensure a valid tiny positive residential rate encodes as 1, not 0."""
    pt = (51.5000, -0.1000)
    pop_csv = tmp_path / "pop.csv"
    pop_csv.write_text(
        "geography code,population\nE01000020,500000\n",
        encoding="utf-8",
    )
    rows = [("2026-10", "E01000020", pt[0], pt[1], "Burglary")]
    for m in range(1, 10):
        rows.append((f"2026-{m:02d}", "E01999999", 51.0, 0.0, "Burglary"))
    rows.append(("2025-11", "E01999999", 51.0, 0.0, "Burglary"))
    rows.append(("2025-12", "E01999999", 51.0, 0.0, "Burglary"))
    csv_path = tmp_path / "tiny.csv"
    csv_path.write_bytes(_police_csv(rows))

    table, _ = build_crime_table(
        target_hexes=[_hex(*pt)],
        police_source=csv_path,
        population_source=pop_csv,
        months=12,
    )
    # 1 / 500000 * 1000 * 10 = 0.02: residential floors at 1 (no-data sentinel
    # is 0), while total and subcategory rates preserve exact ties-to-even.
    assert table.residential_rate_x10 == (1,)
    assert table.total_rate_x10 == (0,)
    assert table.burglary_robbery_rate_x10 == (0,)
    assert table.percentile_rank == (100,)


def _make_range_zip_transport(
    zip_bytes: bytes,
    *,
    support_range: bool = True,
    redirect_from: str | None = None,
    target_url: str = "https://s3.example.test/archive/2026-10.zip",
    omit_head_length: bool = False,
    etag: str | None = None,
    last_modified: str | None = None,
) -> tuple[httpx.MockTransport, list[tuple[str, str, str | None]], dict[str, int]]:
    """Create a mock Range transport recording requests and byte totals."""
    requests_log: list[tuple[str, str, str | None]] = []
    stats = {"bytes_transferred": 0}
    range_re = re.compile(r"^bytes=(\d+)-(\d+)$")

    def _meta_headers() -> dict[str, str]:
        headers: dict[str, str] = {}
        if etag is not None:
            headers["ETag"] = etag
        if last_modified is not None:
            headers["Last-Modified"] = last_modified
        return headers

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        range_hdr = request.headers.get("Range")
        requests_log.append((request.method, url, range_hdr))

        if redirect_from is not None and url == redirect_from:
            return httpx.Response(302, headers={"Location": target_url})
        if url != target_url:
            return httpx.Response(404)

        if request.method == "HEAD":
            headers = _meta_headers()
            if support_range:
                headers["Accept-Ranges"] = "bytes"
            if not omit_head_length:
                headers["Content-Length"] = str(len(zip_bytes))
            return httpx.Response(200, headers=headers)

        if not support_range or range_hdr is None:
            stats["bytes_transferred"] += len(zip_bytes)
            return httpx.Response(200, content=zip_bytes, headers=_meta_headers())

        match = range_re.fullmatch(range_hdr)
        assert match is not None, f"Unexpected Range header: {range_hdr}"
        start = int(match.group(1))
        end = min(int(match.group(2)), len(zip_bytes) - 1)
        chunk = zip_bytes[start : end + 1]
        stats["bytes_transferred"] += len(chunk)
        headers = {
            **_meta_headers(),
            "Content-Range": f"bytes {start}-{end}/{len(zip_bytes)}",
            "Content-Length": str(len(chunk)),
        }
        return httpx.Response(206, content=chunk, headers=headers)

    return httpx.MockTransport(handler), requests_log, stats


def test_range_zip_reader_selective_fetch_redirect_and_cache(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Fetch only CD and latest London CSVs within byte budget and cache."""
    # Include a 512 KiB stored non-London CSV so a full download fails budget.
    non_london_size = 512 * 1024
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "2026-08/2026-08-metropolitan-street.csv",
            _police_csv([("2026-08", "E01000001", 51.5, -0.1, "Burglary")]),
        )
        zf.writestr(
            "2026-08/2026-08-city-of-london-street.csv",
            _police_csv(
                [("2026-08", "E01000002", 51.51, -0.09, "Burglary")],
                reported_by="City of London Police",
                lsoa_name="City of London 001A",
            ),
        )
        zf.writestr(
            "2026-09/2026-09-surrey-street.csv",
            b"X" * non_london_size,
            compress_type=zipfile.ZIP_STORED,
        )
        zf.writestr(
            "2026-09/2026-09-city-of-london-street.csv",
            _police_csv(
                [("2026-09", "E01000002", 51.51, -0.09, "Burglary")],
                reported_by="City of London Police",
                lsoa_name="City of London 001A",
            ),
        )
        zf.writestr(
            "2026-09/2026-09-metropolitan-street.csv",
            _police_csv([("2026-09", "E01000001", 51.5, -0.1, "Burglary")]),
        )
        zf.writestr(
            "2026-10/2026-10-city-of-london-street.csv",
            _police_csv(
                [("2026-10", "E01000002", 51.51, -0.09, "Robbery")],
                reported_by="City of London Police",
                lsoa_name="City of London 001A",
            ),
            compress_type=zipfile.ZIP_STORED,
        )
        zf.writestr(
            "2026-10/2026-10-metropolitan-street.csv",
            _police_csv([("2026-10", "E01000001", 51.5, -0.1, "Vehicle crime")]),
        )
    zip_bytes = buf.getvalue()
    assert len(zip_bytes) > non_london_size

    # Force a tiny initial tail read (64 bytes) so the reader exercises
    # fetching the Central Directory separately.
    monkeypatch.setattr("commute_etl.crime._ZIP_INITIAL_TAIL_BYTES", 64)

    transport, log, stats = _make_range_zip_transport(
        zip_bytes,
        redirect_from="https://data.police.uk/data/archive/latest.zip",
        target_url="https://s3.example.test/archive/2026-10.zip",
        etag='"v-2026-10"',
    )
    cache_dir = tmp_path / "cache"
    with httpx.Client(transport=transport, follow_redirects=True) as client:
        payloads = _fetch_remote_police_csvs(
            "https://data.police.uk/data/archive/latest.zip",
            months=2,
            cache_dir=cache_dir,
            client=client,
        )

    names = [name for name, _ in payloads]
    assert names == [
        "2026-09/2026-09-city-of-london-street.csv",
        "2026-09/2026-09-metropolitan-street.csv",
        "2026-10/2026-10-city-of-london-street.csv",
        "2026-10/2026-10-metropolitan-street.csv",
    ]
    # Strict byte budget: bytes transferred must stay below non-London entry.
    assert 0 < stats["bytes_transferred"] < non_london_size
    range_gets = [entry for entry in log if entry[0] == "GET" and entry[2] is not None]
    assert len(range_gets) >= 5  # tail + CD + 4 selected CSVs
    cached_zips = list((cache_dir / "police").glob("2026-10-*-london-2m.zip"))
    assert len(cached_zips) == 1

    # Second run reuses the trimmed cache with HEAD only (zero GET Range calls).
    log.clear()
    stats["bytes_transferred"] = 0
    with httpx.Client(transport=transport, follow_redirects=True) as client:
        cached_payloads = _fetch_remote_police_csvs(
            "https://data.police.uk/data/archive/latest.zip",
            months=2,
            cache_dir=cache_dir,
            client=client,
        )
    assert cached_payloads == payloads
    assert all(method == "HEAD" for method, _, _ in log)
    assert stats["bytes_transferred"] == 0


def test_range_zip_reader_fallbacks_200_and_head_without_length(
    tmp_path: Path,
) -> None:
    """Fall back cleanly when HEAD omits Content-Length or Range returns 200."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "2026-10/2026-10-metropolitan-street.csv",
            _police_csv([("2026-10", "E01000001", 51.5, -0.1, "Burglary")]),
        )
        zf.writestr(
            "2026-10/2026-10-city-of-london-street.csv",
            _police_csv(
                [("2026-10", "E01000002", 51.51, -0.09, "Robbery")],
                reported_by="City of London Police",
                lsoa_name="City of London 001A",
            ),
        )
    zip_bytes = buf.getvalue()

    # Case 1: HEAD omits Content-Length -> probes bytes=0-0 Content-Range.
    transport1, _, _ = _make_range_zip_transport(
        zip_bytes, support_range=True, omit_head_length=True
    )
    with httpx.Client(transport=transport1, follow_redirects=True) as client:
        payloads1 = _fetch_remote_police_csvs(
            "https://s3.example.test/archive/2026-10.zip",
            months=12,
            cache_dir=None,
            client=client,
        )
    assert len(payloads1) == 2

    # Case 2: Server ignores Range and returns 200 OK full archive.
    transport2, _, _ = _make_range_zip_transport(zip_bytes, support_range=False)
    with httpx.Client(transport=transport2, follow_redirects=True) as client:
        payloads2 = _fetch_remote_police_csvs(
            "https://s3.example.test/archive/2026-10.zip",
            months=12,
            cache_dir=tmp_path / "cache2",
            client=client,
        )
    assert payloads2 == payloads1


def test_local_zip_dir_and_population_http_cache(tmp_path: Path) -> None:
    """Support local ZIP, local dir of CSVs, and cached HTTP TS001 population."""
    pt1 = (51.5000, -0.1000)
    pt2 = (51.5200, -0.0800)
    pt3 = (51.5400, -0.0600)

    # Local ZIP police source with complete force pairs for both months.
    local_zip = tmp_path / "police.zip"
    with zipfile.ZipFile(local_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "2026-09/2026-09-metropolitan-street.csv",
            _police_csv([("2026-09", "E01000001", pt1[0], pt1[1], "Burglary")]),
        )
        zf.writestr(
            "2026-09/2026-09-city-of-london-street.csv",
            _police_csv(
                [("2026-09", "E01000002", pt2[0], pt2[1], "Robbery")],
                reported_by="City of London Police",
                lsoa_name="City of London 001A",
            ),
        )
        zf.writestr(
            "2026-10/2026-10-metropolitan-street.csv",
            _police_csv([("2026-10", "E01000003", pt3[0], pt3[1], "Vehicle crime")]),
        )
        zf.writestr(
            "2026-10/2026-10-city-of-london-street.csv",
            _police_csv(
                [("2026-10", "E01000002", pt2[0], pt2[1], "Robbery")],
                reported_by="City of London Police",
                lsoa_name="City of London 001A",
            ),
        )

    # HTTP TS001 ZIP population source.
    pop_zip = _ts001_zip(
        tmp_path / "src_ts001.zip",
        {"E01000001": 1500, "E01000002": 2000, "E01000003": 1800},
    )
    pop_bytes = pop_zip.read_bytes()
    pop_gets = 0

    def pop_handler(request: httpx.Request) -> httpx.Response:
        nonlocal pop_gets
        headers = {"ETag": '"ts001-v1"', "Content-Length": str(len(pop_bytes))}
        if request.method == "HEAD":
            return httpx.Response(200, headers=headers)
        pop_gets += 1
        return httpx.Response(200, content=pop_bytes, headers=headers)

    cache_dir = tmp_path / "cache"
    with httpx.Client(transport=httpx.MockTransport(pop_handler)) as client:
        pops1 = load_lsoa_population(
            "https://nomis.example.test/census2021-ts001.zip",
            cache_dir=cache_dir,
            client=client,
        )
        pops2 = load_lsoa_population(
            "https://nomis.example.test/census2021-ts001.zip",
            cache_dir=cache_dir,
            client=client,
        )
    assert pops1 == {"E01000001": 1500, "E01000002": 2000, "E01000003": 1800}
    assert pops2 == pops1
    assert pop_gets == 1  # Second call used cache.

    # Build from local ZIP + Parquet population with walks + buses + cycles.
    pop_pq = tmp_path / "pop.parquet"
    pl.DataFrame(
        {
            "lsoa21cd": ["E01000001", "E01000002", "E01000003"],
            "population": [1500, 2000, 1800],
        }
    ).write_parquet(pop_pq)

    walks_bin = _make_walks_bin(tmp_path / "h3_walks.bin", [_hex(*pt1)])
    buses_walks_bin = _make_walks_bin(
        tmp_path / "h3_walks_buses.bin", [_hex(*pt1), _hex(*pt2)]
    )
    cycles_walks_bin = _make_walks_bin(
        tmp_path / "h3_cycles.bin", [_hex(*pt1), _hex(*pt3)]
    )
    out_bin = tmp_path / "crime.bin"
    out_pq = tmp_path / "crime.parquet"

    res = build_crime_snapshot(
        out_path=out_bin,
        walks_path=walks_bin,
        buses_walks_path=buses_walks_bin,
        cycles_walks_path=cycles_walks_bin,
        police_source=local_zip,
        population_source=pop_pq,
        months=12,
        parquet_out_path=out_pq,
    )
    assert res.total_hexes == 3  # Union of walks + buses_walks + cycles_walks.
    assert set(res.table.hex_h3_indices) == {_hex(*pt1), _hex(*pt2), _hex(*pt3)}
    assert res.served_hexes == 3
    assert res.months_covered == 2
    assert read_crime_bin(out_bin) == res.table
    assert pl.read_parquet(out_pq).height == 3

    # Local directory of CSVs with complete force pair works too.
    csv_dir = tmp_path / "csvs"
    csv_dir.mkdir()
    (csv_dir / "2026-10-metropolitan-street.csv").write_bytes(
        _police_csv([("2026-10", "E01000001", pt1[0], pt1[1], "Burglary")])
    )
    (csv_dir / "2026-10-city-of-london-street.csv").write_bytes(
        _police_csv(
            [("2026-10", "E01000002", pt2[0], pt2[1], "Robbery")],
            reported_by="City of London Police",
            lsoa_name="City of London 001A",
        )
    )
    res_dir = build_crime_snapshot(
        out_path=tmp_path / "crime_dir.bin",
        walks_path=walks_bin,
        police_source=csv_dir,
        population_source=pop_zip,
        months=12,
    )
    assert res_dir.served_hexes == 1
    assert res_dir.months_covered == 1


def test_cli_crime_build_and_errors(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Run `commute-etl crime build` via CLI and verify help/error exit codes."""
    assert cli.main(["crime"]) == 0
    assert "crime" in capsys.readouterr().out.lower()

    pt = (51.5000, -0.1000)
    walks_bin = _make_walks_bin(tmp_path / "h3_walks.bin", [_hex(*pt)])
    pop_zip = _ts001_zip(tmp_path / "ts001.zip", {"E01000001": 1000})
    police_csv = tmp_path / "2026-10-metropolitan-street.csv"
    police_csv.write_bytes(
        _police_csv([("2026-10", "E01000001", pt[0], pt[1], "Burglary")])
    )
    out_bin = tmp_path / "crime.bin"
    out_pq = tmp_path / "crime.parquet"

    code = cli.main(
        [
            "crime",
            "build",
            "--walks",
            str(walks_bin),
            "--police-source",
            str(police_csv),
            "--population-source",
            str(pop_zip),
            "--months",
            "12",
            "--out",
            str(out_bin),
            "--parquet-out",
            str(out_pq),
        ]
    )
    assert code == 0
    stdout = capsys.readouterr().out
    assert "1/1 hexes served" in stdout
    assert "2026-10" in stdout
    assert read_crime_bin(out_bin).served_hexes == 1
    assert pl.read_parquet(out_pq).height == 1

    # Missing police source returns exit code 2.
    err_code = cli.main(
        [
            "crime",
            "build",
            "--walks",
            str(walks_bin),
            "--police-source",
            str(tmp_path / "missing.zip"),
            "--population-source",
            str(pop_zip),
            "--out",
            str(tmp_path / "err.bin"),
        ]
    )
    assert err_code == 2
    assert "error:" in capsys.readouterr().err


def test_zip64_eocd_and_central_directory_extra_parsing() -> None:
    """Parse ZIP64 EOCD, locator, and CD 0x0001 extra fields cleanly."""
    name = b"2026-10/2026-10-metropolitan-street.csv"
    zip64_extra = struct.pack(
        "<HHQQQ", 0x0001, 24, 5_000_000_000, 1_000_000_000, 4_500_000_000
    )
    cd_entry = (
        struct.pack(
            "<4sHHHHHHIIIHHHHHII",
            b"PK\x01\x02",
            45,
            45,
            0x800,
            zipfile.ZIP_DEFLATED,
            0,
            0,
            0x12345678,
            0xFFFFFFFF,
            0xFFFFFFFF,
            len(name),
            len(zip64_extra),
            0,
            0,
            0,
            0,
            0xFFFFFFFF,
        )
        + name
        + zip64_extra
    )
    parsed_entries = _parse_central_directory(cd_entry)
    assert len(parsed_entries) == 1
    entry = parsed_entries[0]
    assert entry.filename == name.decode("utf-8")
    assert entry.uncomp_size == 5_000_000_000
    assert entry.comp_size == 1_000_000_000
    assert entry.local_header_offset == 4_500_000_000

    z64_eocd = struct.pack(
        "<4sQHHIIQQQQ",
        b"PK\x06\x06",
        44,
        45,
        45,
        0,
        0,
        1,
        1,
        len(cd_entry),
        5_500_000_000,
    )
    z64_locator = struct.pack("<4sIQI", b"PK\x06\x07", 0, 5_600_000_000, 1)
    eocd = struct.pack(
        "<4sHHHHIIH",
        b"PK\x05\x06",
        0,
        0,
        0xFFFF,
        0xFFFF,
        0xFFFFFFFF,
        0xFFFFFFFF,
        0,
    )
    _, _, _, z64_offset = _parse_eocd_and_locator(z64_locator + eocd)
    assert z64_offset == 5_600_000_000
    assert _parse_zip64_eocd(z64_eocd) == (5_500_000_000, len(cd_entry))


def test_excludes_non_london_cross_border_spillover_lsoas(tmp_path: Path) -> None:
    """Exclude non-London LSOAs (e.g. Elmbridge) so border hexes stay unserved."""
    camden_pt = (51.5308, -0.1238)
    elmbridge_pt = (51.3700, -0.3650)

    pop_csv = tmp_path / "ts001.csv"
    pop_csv.write_text(
        "date,geography,geography code,Residence type: Total; measures: Value\n"
        "2021,Camden 021A,E01000950,1500\n"
        "2021,Elmbridge 001C,E01030332,1800\n",
        encoding="utf-8",
    )
    police_csv = tmp_path / "2026-10-metropolitan-street.csv"
    police_csv.write_text(
        "Crime ID,Month,Reported by,Falls within,Longitude,Latitude,"
        "Location,LSOA code,LSOA name,Crime type,Last outcome category,Context\n"
        "c1,2026-10,Metropolitan Police Service,Metropolitan Police Service,"
        f"{camden_pt[1]},{camden_pt[0]},St,E01000950,Camden 021A,Burglary,,\n"
        "c2,2026-10,Metropolitan Police Service,Metropolitan Police Service,"
        f"{elmbridge_pt[1]},{elmbridge_pt[0]},St,"
        "E01030332,Elmbridge 001C,Burglary,,\n",
        encoding="utf-8",
    )

    h_camden = _hex(*camden_pt)
    h_elmbridge = _hex(*elmbridge_pt)
    table, stats = build_crime_table(
        target_hexes=[h_camden, h_elmbridge],
        police_source=police_csv,
        population_source=pop_csv,
        months=12,
    )
    assert stats["matched_lsoas"] == 1
    by_hex = {cell: idx for idx, cell in enumerate(table.hex_h3_indices)}
    assert table.residential_rate_x10[by_hex[h_camden]] > 0
    assert table.residential_rate_x10[by_hex[h_elmbridge]] == 0
    assert table.total_rate_x10[by_hex[h_elmbridge]] == 0
    assert table.percentile_rank[by_hex[h_elmbridge]] == 0


def test_fail_closed_london_population_filter_rejects_non_london_only(
    tmp_path: Path,
) -> None:
    """Reject a population table matching zero Greater London LSOAs."""
    elmbridge_pt = (51.3700, -0.3650)
    pop_csv = tmp_path / "elmbridge_only.csv"
    pop_csv.write_text(
        "date,geography,geography code,Residence type: Total; measures: Value\n"
        "2021,Elmbridge 001C,E01030332,1800\n",
        encoding="utf-8",
    )
    police_csv = tmp_path / "2026-10-metropolitan-street.csv"
    police_csv.write_text(
        "Crime ID,Month,Reported by,Falls within,Longitude,Latitude,"
        "Location,LSOA code,LSOA name,Crime type,Last outcome category,Context\n"
        "c1,2026-10,Metropolitan Police Service,Metropolitan Police Service,"
        f"{elmbridge_pt[1]},{elmbridge_pt[0]},St,"
        "E01030332,Elmbridge 001C,Burglary,,\n",
        encoding="utf-8",
    )

    with pytest.raises(
        ValueError, match="No Greater London LSOA population records matched"
    ):
        load_lsoa_population(pop_csv)

    with pytest.raises(
        ValueError, match="No Greater London LSOA population records matched"
    ):
        build_crime_table(
            target_hexes=[_hex(*elmbridge_pt)],
            police_source=police_csv,
            population_source=pop_csv,
            months=12,
        )


def test_complete_force_month_coverage_and_duplicate_rejection(
    tmp_path: Path,
) -> None:
    """Reject incomplete or duplicate London force-month entries."""
    pt = (51.5000, -0.1000)
    met_oct = _police_csv([("2026-10", "E01000001", pt[0], pt[1], "Burglary")])
    col_oct = _police_csv(
        [("2026-10", "E01000002", pt[0], pt[1], "Robbery")],
        reported_by="City of London Police",
        lsoa_name="City of London 001A",
    )
    pop_zip = _ts001_zip(tmp_path / "ts001.zip", {"E01000001": 1500, "E01000002": 1500})

    # 1. Remote ZIP missing October's Metropolitan CSV raises CrimeSourceError.
    missing_buf = io.BytesIO()
    with zipfile.ZipFile(missing_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("2026-09/2026-09-metropolitan-street.csv", met_oct)
        zf.writestr("2026-09/2026-09-city-of-london-street.csv", col_oct)
        zf.writestr("2026-10/2026-10-city-of-london-street.csv", col_oct)
    transport, _, _ = _make_range_zip_transport(missing_buf.getvalue())
    with (
        httpx.Client(transport=transport, follow_redirects=True) as client,
        pytest.raises(
            CrimeSourceError,
            match="Incomplete London police force coverage for 2026-10: "
            "missing metropolitan",
        ),
    ):
        _fetch_remote_police_csvs(
            "https://s3.example.test/archive/2026-10.zip",
            months=12,
            cache_dir=None,
            client=client,
        )

    # 2. Local ZIP missing City of London raises ValueError.
    local_incomplete = tmp_path / "incomplete.zip"
    with zipfile.ZipFile(local_incomplete, "w") as zf:
        zf.writestr("2026-10/2026-10-metropolitan-street.csv", met_oct)
    with pytest.raises(
        ValueError,
        match="Incomplete London police force coverage for 2026-10: "
        "missing city-of-london",
    ):
        build_crime_table(
            target_hexes=[_hex(*pt)],
            police_source=local_incomplete,
            population_source=pop_zip,
            months=12,
        )

    # 3. Local directory missing one force raises ValueError.
    incomplete_dir = tmp_path / "incomplete_dir"
    incomplete_dir.mkdir()
    (incomplete_dir / "2026-10-metropolitan-street.csv").write_bytes(met_oct)
    with pytest.raises(
        ValueError,
        match="Incomplete London police force coverage for 2026-10",
    ):
        build_crime_table(
            target_hexes=[_hex(*pt)],
            police_source=incomplete_dir,
            population_source=pop_zip,
            months=12,
        )

    # 4. Duplicate force-month entries in a ZIP raise ValueError.
    dup_zip = tmp_path / "dup.zip"
    with zipfile.ZipFile(dup_zip, "w") as zf:
        zf.writestr("a/2026-10-metropolitan-street.csv", met_oct)
        zf.writestr("b/2026-10-metropolitan-street.csv", met_oct)
        zf.writestr("a/2026-10-city-of-london-street.csv", col_oct)
    with pytest.raises(
        ValueError,
        match=r"Duplicate London police CSVs for 2026-10 \(metropolitan\)",
    ):
        build_crime_table(
            target_hexes=[_hex(*pt)],
            police_source=dup_zip,
            population_source=pop_zip,
            months=12,
        )


def test_remote_cache_invalidates_on_mutable_latest_etag_and_pop_url_change(
    tmp_path: Path,
) -> None:
    """Invalidate caches when only ETag or only population URL changes."""
    # Hold archive byte length identical so only ETag distinguishes revisions.
    sep_buf = io.BytesIO()
    with zipfile.ZipFile(sep_buf, "w", compression=zipfile.ZIP_STORED) as zf:
        zf.writestr(
            "2026-09/2026-09-metropolitan-street.csv",
            _police_csv([("2026-09", "E01000001", 51.5, -0.1, "Burglary")]),
        )
        zf.writestr(
            "2026-09/2026-09-city-of-london-street.csv",
            _police_csv(
                [("2026-09", "E01000002", 51.51, -0.09, "Robbery")],
                reported_by="City of London Police",
                lsoa_name="City of London 001A",
            ),
        )
    oct_buf = io.BytesIO()
    with zipfile.ZipFile(oct_buf, "w", compression=zipfile.ZIP_STORED) as zf:
        zf.writestr(
            "2026-10/2026-10-metropolitan-street.csv",
            _police_csv([("2026-10", "E01000001", 51.5, -0.1, "Burglary")]),
        )
        zf.writestr(
            "2026-10/2026-10-city-of-london-street.csv",
            _police_csv(
                [("2026-10", "E01000002", 51.51, -0.09, "Robbery")],
                reported_by="City of London Police",
                lsoa_name="City of London 001A",
            ),
        )
    sep_zip = sep_buf.getvalue()
    oct_zip = oct_buf.getvalue()
    assert len(sep_zip) == len(oct_zip)

    latest_url = "https://data.police.uk/data/archive/latest.zip"
    state: dict[str, Any] = {"zip": sep_zip, "etag": '"sep-etag"'}
    range_re = re.compile(r"^bytes=(\d+)-(\d+)$")

    def police_handler(request: httpx.Request) -> httpx.Response:
        assert str(request.url) == latest_url
        data = state["zip"]
        headers = {"ETag": state["etag"], "Accept-Ranges": "bytes"}
        if request.method == "HEAD":
            headers["Content-Length"] = str(len(data))
            return httpx.Response(200, headers=headers)
        match = range_re.fullmatch(request.headers["Range"])
        assert match is not None
        start, end = int(match.group(1)), min(int(match.group(2)), len(data) - 1)
        chunk = data[start : end + 1]
        return httpx.Response(
            206,
            content=chunk,
            headers={
                **headers,
                "Content-Range": f"bytes {start}-{end}/{len(data)}",
                "Content-Length": str(len(chunk)),
            },
        )

    cache_dir = tmp_path / "cache"
    with httpx.Client(transport=httpx.MockTransport(police_handler)) as client:
        sep_payloads = _fetch_remote_police_csvs(
            latest_url, months=12, cache_dir=cache_dir, client=client
        )
        assert [n for n, _ in sep_payloads] == [
            "2026-09/2026-09-city-of-london-street.csv",
            "2026-09/2026-09-metropolitan-street.csv",
        ]

        # Server updates mutable latest.zip with identical length and new ETag.
        state["zip"] = oct_zip
        state["etag"] = '"oct-etag"'
        oct_payloads = _fetch_remote_police_csvs(
            latest_url, months=12, cache_dir=cache_dir, client=client
        )
        assert [n for n, _ in oct_payloads] == [
            "2026-10/2026-10-city-of-london-street.csv",
            "2026-10/2026-10-metropolitan-street.csv",
        ]

    # Hold all population headers and byte length identical; vary only the URL.
    pop_v1_buf = io.BytesIO()
    with zipfile.ZipFile(pop_v1_buf, "w", compression=zipfile.ZIP_STORED) as zf:
        zf.writestr(
            "census2021-ts001-lsoa.csv",
            "date,geography,geography code,"
            "Residence type: Total; measures: Value\n"
            "2021,Camden 001A,E01000001,1111\n",
        )
    pop_v2_buf = io.BytesIO()
    with zipfile.ZipFile(pop_v2_buf, "w", compression=zipfile.ZIP_STORED) as zf:
        zf.writestr(
            "census2021-ts001-lsoa.csv",
            "date,geography,geography code,"
            "Residence type: Total; measures: Value\n"
            "2021,Camden 001A,E01000001,2222\n",
        )
    pop_v1 = pop_v1_buf.getvalue()
    pop_v2 = pop_v2_buf.getvalue()
    assert len(pop_v1) == len(pop_v2)

    pop_payloads = {
        "https://nomis.example.test/v1/census2021-ts001.zip": pop_v1,
        "https://nomis.example.test/v2/census2021-ts001.zip": pop_v2,
    }
    shared_pop_headers = {
        "ETag": '"shared-ts001-etag"',
        "Last-Modified": "Wed, 21 Oct 2026 07:28:00 GMT",
        "Content-Length": str(len(pop_v1)),
    }

    def pop_handler(request: httpx.Request) -> httpx.Response:
        content = pop_payloads[str(request.url)]
        if request.method == "HEAD":
            return httpx.Response(200, headers=shared_pop_headers)
        return httpx.Response(200, content=content, headers=shared_pop_headers)

    with httpx.Client(transport=httpx.MockTransport(pop_handler)) as client:
        res1 = load_lsoa_population(
            "https://nomis.example.test/v1/census2021-ts001.zip",
            cache_dir=cache_dir,
            client=client,
        )
        res2 = load_lsoa_population(
            "https://nomis.example.test/v2/census2021-ts001.zip",
            cache_dir=cache_dir,
            client=client,
        )
    assert res1 == {"E01000001": 1111}
    assert res2 == {"E01000001": 2222}


def test_population_corrupt_cached_zip_recovery_and_head_405_501_fallback(
    tmp_path: Path,
) -> None:
    """Recover corrupt cached TS001 ZIP and handle HEAD 405/501 cleanly."""
    pop_bytes = _ts001_zip(tmp_path / "src_ts001.zip", {"E01000001": 1750}).read_bytes()
    pop_url = "https://nomis.example.test/census2021-ts001.zip"

    # 1. Corrupt cached TS001 ZIP (non-ZIP bytes) is discarded and refetched.
    get_count = 0

    def cached_handler(request: httpx.Request) -> httpx.Response:
        nonlocal get_count
        headers = {"ETag": '"ts001-recover"', "Content-Length": str(len(pop_bytes))}
        if request.method == "HEAD":
            return httpx.Response(200, headers=headers)
        get_count += 1
        return httpx.Response(200, content=pop_bytes, headers=headers)

    cache_dir = tmp_path / "pop_recovery_cache"
    with httpx.Client(transport=httpx.MockTransport(cached_handler)) as client:
        assert load_lsoa_population(pop_url, cache_dir=cache_dir, client=client) == {
            "E01000001": 1750
        }
        assert get_count == 1
        cached_files = list((cache_dir / "population").glob("*.zip"))
        assert len(cached_files) == 1
        cached_files[0].write_bytes(b"corrupt-non-zip-bytes")

        assert load_lsoa_population(pop_url, cache_dir=cache_dir, client=client) == {
            "E01000001": 1750
        }
        assert get_count == 2

        # Next call reuses the repaired cache without another GET.
        assert load_lsoa_population(pop_url, cache_dir=cache_dir, client=client) == {
            "E01000001": 1750
        }
        assert get_count == 2

    # 2. HEAD 405 and HEAD 501 fall back cleanly to GET.
    for status_code in (405, 501):
        methods: list[str] = []

        def fallback_handler(
            request: httpx.Request,
            *,
            _status: int = status_code,
            _methods: list[str] = methods,
        ) -> httpx.Response:
            _methods.append(request.method)
            if request.method == "HEAD":
                return httpx.Response(_status)
            return httpx.Response(
                200, content=pop_bytes, headers={"Content-Length": str(len(pop_bytes))}
            )

        with httpx.Client(transport=httpx.MockTransport(fallback_handler)) as client:
            result = load_lsoa_population(
                pop_url, cache_dir=tmp_path / f"head_{status_code}", client=client
            )
        assert result == {"E01000001": 1750}
        assert methods == ["HEAD", "GET"]


def test_build_crime_snapshot_protects_csv_inside_police_directory(
    tmp_path: Path,
) -> None:
    """Reject outputs pointing at a CSV inside a police_source directory."""
    pt = (51.5000, -0.1000)
    csv_dir = tmp_path / "police_dir"
    csv_dir.mkdir()
    met_csv = csv_dir / "2026-10-metropolitan-street.csv"
    col_csv = csv_dir / "2026-10-city-of-london-street.csv"
    original_bytes = _police_csv([("2026-10", "E01000001", pt[0], pt[1], "Burglary")])
    met_csv.write_bytes(original_bytes)
    col_csv.write_bytes(
        _police_csv(
            [("2026-10", "E01000002", pt[0], pt[1], "Robbery")],
            reported_by="City of London Police",
            lsoa_name="City of London 001A",
        )
    )
    pop_zip = _ts001_zip(tmp_path / "ts001.zip", {"E01000001": 1500, "E01000002": 1500})

    with pytest.raises(ValueError, match="would overwrite an input"):
        build_crime_snapshot(
            out_path=met_csv,
            target_hexes=[_hex(*pt)],
            police_source=csv_dir,
            population_source=pop_zip,
        )
    assert met_csv.read_bytes() == original_bytes

    with pytest.raises(ValueError, match="would overwrite an input"):
        build_crime_snapshot(
            out_path=tmp_path / "crime.bin",
            parquet_out_path=col_csv,
            target_hexes=[_hex(*pt)],
            police_source=csv_dir,
            population_source=pop_zip,
        )
    assert col_csv.is_file()


def test_high_footfall_exact_integer_threshold_353_over_1412(
    tmp_path: Path,
) -> None:
    """Flag exact 250.0/1k/yr (353 / 12m / 1412 pop) without float drift."""
    pt_exact = (51.5000, -0.1000)
    pt_below = (51.5300, -0.1000)
    pop_zip = _ts001_zip(
        tmp_path / "ts001.zip",
        {"E01000001": 1412, "E01000002": 1412},
    )
    months_12 = [f"2026-{m:02d}" for m in range(1, 13)]
    rows: list[tuple[str, str, float | str, float | str, str]] = []
    # 353 residential offences / 12 months / 1,412 pop == exact 250.0/1k/yr.
    for idx in range(353):
        ym = months_12[idx % 12]
        rows.append((ym, "E01000001", pt_exact[0], pt_exact[1], "Burglary"))
    # 352 offences across 12 months / 1,412 pop == 249.29/1k/yr < 250.0.
    for idx in range(352):
        ym = months_12[idx % 12]
        rows.append((ym, "E01000002", pt_below[0], pt_below[1], "Burglary"))

    csv_path = tmp_path / "exact_threshold.csv"
    csv_path.write_bytes(_police_csv(rows))

    h_exact = _hex(*pt_exact)
    h_below = _hex(*pt_below)
    table, _ = build_crime_table(
        target_hexes=[h_exact, h_below],
        police_source=csv_path,
        population_source=pop_zip,
        months=12,
    )
    assert table.months_covered == 12
    by_hex = {cell: idx for idx, cell in enumerate(table.hex_h3_indices)}
    assert table.residential_rate_x10[by_hex[h_exact]] == 2500
    assert table.hex_flags[by_hex[h_exact]] == CRIME_FLAG_HIGH_FOOTFALL
    assert table.hex_flags[by_hex[h_below]] == 0


_SAMPLE_H1, _SAMPLE_H2 = sorted([_hex(51.5074, -0.1278), _hex(51.4613, -0.3037)])
_SAMPLE_RES8 = h3.str_to_int(h3.latlng_to_cell(51.5074, -0.1278, 8))
_VALID_YM = encode_year_month(2026, 10)


def _valid_table_kwargs() -> dict[str, Any]:
    """Return valid 2-hex CrimeTable keyword arguments for mutation tests."""
    return {
        "months_covered": 12,
        "latest_year_month": _VALID_YM,
        "hex_h3_indices": (_SAMPLE_H1, _SAMPLE_H2),
        "residential_rate_x10": (500, 700),
        "total_rate_x10": (600, 800),
        "violence_rate_x10": (200, 300),
        "asb_order_rate_x10": (150, 200),
        "burglary_robbery_rate_x10": (100, 120),
        "vehicle_rate_x10": (50, 80),
        "percentile_rank": (50, 100),
        "hex_flags": (0, CRIME_FLAG_HIGH_FOOTFALL),
    }


@pytest.mark.parametrize(
    ("overrides", "match"),
    [
        pytest.param(
            {"hex_h3_indices": (_SAMPLE_H1,) * 65536},
            "exceeds maximum",
            id="too_many_hexes",
        ),
        pytest.param(
            {"residential_rate_x10": (500,)},
            "does not match num_hexes",
            id="mismatched_residential_len",
        ),
        pytest.param(
            {"total_rate_x10": (600,)},
            "does not match num_hexes",
            id="mismatched_total_len",
        ),
        pytest.param(
            {"violence_rate_x10": (200,)},
            "does not match num_hexes",
            id="mismatched_violence_len",
        ),
        pytest.param(
            {"asb_order_rate_x10": (150,)},
            "does not match num_hexes",
            id="mismatched_asb_len",
        ),
        pytest.param(
            {"burglary_robbery_rate_x10": (100,)},
            "does not match num_hexes",
            id="mismatched_burglary_len",
        ),
        pytest.param(
            {"vehicle_rate_x10": (50,)},
            "does not match num_hexes",
            id="mismatched_vehicle_len",
        ),
        pytest.param(
            {"percentile_rank": (50,)},
            "does not match num_hexes",
            id="mismatched_percentile_len",
        ),
        pytest.param(
            {"hex_flags": (0,)},
            "does not match num_hexes",
            id="mismatched_flags_len",
        ),
        pytest.param(
            {"months_covered": 0},
            "months_covered must be >= 1",
            id="zero_months_nonempty",
        ),
        pytest.param(
            {"months_covered": -1},
            "Invalid LCMC months_covered",
            id="negative_months",
        ),
        pytest.param(
            {"months_covered": 65536},
            "Invalid LCMC months_covered",
            id="overflow_months",
        ),
        pytest.param(
            {"months_covered": True},
            "Invalid LCMC months_covered",
            id="bool_months",
        ),
        pytest.param(
            {"latest_year_month": 0},
            "Invalid LCMC latest_year_month",
            id="zero_ym_nonempty",
        ),
        pytest.param(
            {"latest_year_month": 11},
            "Invalid LCMC latest_year_month",
            id="year0_ym_nonempty",
        ),
        pytest.param(
            {"latest_year_month": -1},
            "Invalid LCMC latest_year_month",
            id="negative_ym",
        ),
        pytest.param(
            {"latest_year_month": 65536},
            "Invalid LCMC latest_year_month",
            id="overflow_ym",
        ),
        pytest.param(
            {"latest_year_month": True},
            "Invalid LCMC latest_year_month",
            id="bool_ym",
        ),
        pytest.param(
            {
                "months_covered": 0,
                "latest_year_month": 5,
                "hex_h3_indices": (),
                "residential_rate_x10": (),
                "total_rate_x10": (),
                "violence_rate_x10": (),
                "asb_order_rate_x10": (),
                "burglary_robbery_rate_x10": (),
                "vehicle_rate_x10": (),
                "percentile_rank": (),
                "hex_flags": (),
            },
            "Invalid LCMC latest_year_month",
            id="year0_ym_empty",
        ),
        pytest.param(
            {"hex_h3_indices": (_SAMPLE_H2, _SAMPLE_H1)},
            "Non-ascending hex_h3",
            id="unsorted_h3",
        ),
        pytest.param(
            {"hex_h3_indices": (_SAMPLE_H1, _SAMPLE_H1)},
            "Non-ascending hex_h3",
            id="duplicate_h3",
        ),
        pytest.param(
            {"hex_h3_indices": (0, _SAMPLE_H2)},
            "Invalid H3 Res-9 cell",
            id="invalid_h3_zero",
        ),
        pytest.param(
            {"hex_h3_indices": (_SAMPLE_RES8, _SAMPLE_H2)},
            "Invalid H3 Res-9 cell",
            id="non_res9_h3",
        ),
        pytest.param(
            {"hex_h3_indices": (True, _SAMPLE_H2)},
            "Invalid H3 cell type",
            id="bool_h3",
        ),
        pytest.param(
            {"residential_rate_x10": (-1, 700)},
            "out of u16 range",
            id="negative_residential_rate",
        ),
        pytest.param(
            {"total_rate_x10": (600, 65536)},
            "out of u16 range",
            id="overflow_total_rate",
        ),
        pytest.param(
            {"violence_rate_x10": (True, 300)},
            "out of u16 range",
            id="bool_violence_rate",
        ),
        pytest.param(
            {"asb_order_rate_x10": (150, -5)},
            "out of u16 range",
            id="negative_asb_rate",
        ),
        pytest.param(
            {"burglary_robbery_rate_x10": (65536, 120)},
            "out of u16 range",
            id="overflow_burglary_rate",
        ),
        pytest.param(
            {"vehicle_rate_x10": (50, -1)},
            "out of u16 range",
            id="negative_vehicle_rate",
        ),
        pytest.param(
            {"percentile_rank": (50, 101)},
            "percentile_rank",
            id="percentile_above_100",
        ),
        pytest.param(
            {"percentile_rank": (-1, 100)},
            "percentile_rank",
            id="percentile_negative",
        ),
        pytest.param(
            {"percentile_rank": (True, 100)},
            "percentile_rank",
            id="percentile_bool",
        ),
        pytest.param(
            {"hex_flags": (0, 2)},
            "unknown flag bits",
            id="unknown_flag_bit",
        ),
        pytest.param(
            {"hex_flags": (-1, 0)},
            "unknown flag bits",
            id="negative_flag",
        ),
        pytest.param(
            {"hex_flags": (256, 0)},
            "unknown flag bits",
            id="overflow_flag",
        ),
        pytest.param(
            {"hex_flags": (True, 0)},
            "unknown flag bits",
            id="bool_flag",
        ),
    ],
)
def test_serialize_crime_binary_rejects_invalid_tables(
    overrides: dict[str, Any],
    match: str,
) -> None:
    """Reject every _validate_crime_table violation during serialisation."""
    kwargs = _valid_table_kwargs()
    kwargs.update(overrides)
    table = CrimeTable(**kwargs)
    with pytest.raises(ValueError, match=match):
        serialize_crime_binary(table)


def _make_synthetic_zip64(
    entries: Sequence[tuple[str, bytes, int]],
    *,
    z64_extensible_padding: bytes = b"",
) -> tuple[bytes, int]:
    """Build a synthetic ZIP64 archive returning `(bytes, z64_eocd_offset)`."""
    body = bytearray()
    cd_records = bytearray()
    for filename, payload, compress_type in entries:
        name_bytes = filename.encode("utf-8")
        crc = zlib.crc32(payload) & 0xFFFFFFFF
        if compress_type == zipfile.ZIP_STORED:
            comp = payload
        else:
            compressor = zlib.compressobj(6, zlib.DEFLATED, -15)
            comp = compressor.compress(payload) + compressor.flush()

        lh_offset = len(body)
        body.extend(
            struct.pack(
                "<4sHHHHHIIIHH",
                b"PK\x03\x04",
                45,
                0x800,
                compress_type,
                0,
                0,
                crc,
                len(comp),
                len(payload),
                len(name_bytes),
                0,
            )
        )
        body.extend(name_bytes)
        body.extend(comp)

        zip64_extra = struct.pack(
            "<HHQQQ", 0x0001, 24, len(payload), len(comp), lh_offset
        )
        cd_records.extend(
            struct.pack(
                "<4sHHHHHHIIIHHHHHII",
                b"PK\x01\x02",
                45,
                45,
                0x800,
                compress_type,
                0,
                0,
                crc,
                0xFFFFFFFF,
                0xFFFFFFFF,
                len(name_bytes),
                len(zip64_extra),
                0,
                0,
                0,
                0,
                0xFFFFFFFF,
            )
        )
        cd_records.extend(name_bytes)
        cd_records.extend(zip64_extra)

    cd_offset = len(body)
    body.extend(cd_records)
    z64_eocd_offset = len(body)
    z64_record_size = 44 + len(z64_extensible_padding)
    body.extend(
        struct.pack(
            "<4sQHHIIQQQQ",
            b"PK\x06\x06",
            z64_record_size,
            45,
            45,
            0,
            0,
            len(entries),
            len(entries),
            len(cd_records),
            cd_offset,
        )
    )
    body.extend(z64_extensible_padding)
    body.extend(struct.pack("<4sIQI", b"PK\x06\x07", 0, z64_eocd_offset, 1))
    body.extend(
        struct.pack(
            "<4sHHHHIIH",
            b"PK\x05\x06",
            0,
            0,
            0xFFFF,
            0xFFFF,
            0xFFFFFFFF,
            0xFFFFFFFF,
            0,
        )
    )
    return bytes(body), z64_eocd_offset


def test_range_zip64_end_to_end_inside_and_outside_tail(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Fetch London CSVs from ZIP64 with EOCD inside and outside tail."""
    met_bytes = _police_csv([("2026-10", "E01000001", 51.5, -0.1, "Burglary")])
    col_bytes = _police_csv(
        [("2026-10", "E01000002", 51.51, -0.09, "Robbery")],
        reported_by="City of London Police",
        lsoa_name="City of London 001A",
    )
    entries = [
        ("2026-10/2026-10-metropolitan-street.csv", met_bytes, zipfile.ZIP_DEFLATED),
        ("2026-10/2026-10-city-of-london-street.csv", col_bytes, zipfile.ZIP_STORED),
    ]

    # Case A: ZIP64 EOCD fits inside initial tail buffer.
    zip64_small, z64_off_small = _make_synthetic_zip64(entries)
    monkeypatch.setattr("commute_etl.crime._ZIP_INITIAL_TAIL_BYTES", 512)
    transport_in, log_in, _ = _make_range_zip_transport(zip64_small)
    with httpx.Client(transport=transport_in, follow_redirects=True) as client:
        payloads_in = _fetch_remote_police_csvs(
            "https://s3.example.test/archive/2026-10.zip",
            months=12,
            cache_dir=None,
            client=client,
        )
    assert payloads_in == [
        ("2026-10/2026-10-city-of-london-street.csv", col_bytes),
        ("2026-10/2026-10-metropolitan-street.csv", met_bytes),
    ]
    z64_range_in = f"bytes={z64_off_small}-{z64_off_small + 55}"
    assert all(hdr != z64_range_in for _, _, hdr in log_in)

    # Case B: ZIP64 EOCD lies outside initial tail buffer (extensible padding).
    zip64_padded, z64_off_pad = _make_synthetic_zip64(
        entries, z64_extensible_padding=b"\x00" * 256
    )
    monkeypatch.setattr("commute_etl.crime._ZIP_INITIAL_TAIL_BYTES", 64)
    transport_out, log_out, _ = _make_range_zip_transport(zip64_padded)
    with httpx.Client(transport=transport_out, follow_redirects=True) as client:
        payloads_out = _fetch_remote_police_csvs(
            "https://s3.example.test/archive/2026-10.zip",
            months=12,
            cache_dir=None,
            client=client,
        )
    assert payloads_out == payloads_in
    z64_range_out = f"bytes={z64_off_pad}-{z64_off_pad + 55}"
    assert any(hdr == z64_range_out for _, _, hdr in log_out)


def _make_zip_with_lfh_extra(
    entries: Sequence[tuple[str, bytes, int, bytes]],
) -> bytes:
    """Build a ZIP archive with explicit local-header extra fields."""
    body = bytearray()
    cd_records = bytearray()
    for filename, payload, compress_type, lfh_extra in entries:
        name_bytes = filename.encode("utf-8")
        crc = zlib.crc32(payload) & 0xFFFFFFFF
        if compress_type == zipfile.ZIP_STORED:
            comp = payload
        else:
            compressor = zlib.compressobj(6, zlib.DEFLATED, -15)
            comp = compressor.compress(payload) + compressor.flush()

        lh_offset = len(body)
        body.extend(
            struct.pack(
                "<4sHHHHHIIIHH",
                b"PK\x03\x04",
                20,
                0x800,
                compress_type,
                0,
                0,
                crc,
                len(comp),
                len(payload),
                len(name_bytes),
                len(lfh_extra),
            )
        )
        body.extend(name_bytes)
        body.extend(lfh_extra)
        body.extend(comp)

        cd_records.extend(
            struct.pack(
                "<4sHHHHHHIIIHHHHHII",
                b"PK\x01\x02",
                20,
                20,
                0x800,
                compress_type,
                0,
                0,
                crc,
                len(comp),
                len(payload),
                len(name_bytes),
                0,
                0,
                0,
                0,
                0,
                lh_offset,
            )
        )
        cd_records.extend(name_bytes)

    cd_offset = len(body)
    body.extend(cd_records)
    body.extend(
        struct.pack(
            "<4sHHHHIIH",
            b"PK\x05\x06",
            0,
            0,
            len(entries),
            len(entries),
            len(cd_records),
            cd_offset,
            0,
        )
    )
    return bytes(body)


def test_range_zip_long_lfh_extra_crc_rejection_and_corrupt_cache_recovery(
    tmp_path: Path,
) -> None:
    """Cover long LFH extra follow-up fetch, CRC failure, and corrupt cache."""
    met_bytes = _police_csv([("2026-10", "E01000001", 51.5, -0.1, "Burglary")])
    col_bytes = _police_csv(
        [("2026-10", "E01000002", 51.51, -0.09, "Robbery")],
        reported_by="City of London Police",
        lsoa_name="City of London 001A",
    )

    # 1. Local header with 1,024-byte extra field exceeds 512-byte slack and
    # triggers a follow-up Range GET for the remainder of the entry payload.
    long_extra = b"\xaa" * 1024
    zip_extra = _make_zip_with_lfh_extra(
        [
            (
                "2026-10/2026-10-metropolitan-street.csv",
                met_bytes,
                zipfile.ZIP_DEFLATED,
                long_extra,
            ),
            (
                "2026-10/2026-10-city-of-london-street.csv",
                col_bytes,
                zipfile.ZIP_STORED,
                b"",
            ),
        ]
    )
    transport1, log1, _ = _make_range_zip_transport(zip_extra, etag='"extra-v1"')
    with httpx.Client(transport=transport1, follow_redirects=True) as client:
        payloads = _fetch_remote_police_csvs(
            "https://s3.example.test/archive/2026-10.zip",
            months=12,
            cache_dir=None,
            client=client,
        )
    assert payloads == [
        ("2026-10/2026-10-city-of-london-street.csv", col_bytes),
        ("2026-10/2026-10-metropolitan-street.csv", met_bytes),
    ]
    # Expect tail + initial met fetch + follow-up met remainder + col fetch.
    range_gets = [entry for entry in log1 if entry[0] == "GET" and entry[2] is not None]
    assert len(range_gets) == 4

    # 2. Flipped byte inside a stored entry payload fails CRC-32 verification.
    zip_stored = bytearray(
        _make_zip_with_lfh_extra(
            [
                (
                    "2026-10/2026-10-metropolitan-street.csv",
                    met_bytes,
                    zipfile.ZIP_STORED,
                    b"",
                ),
                (
                    "2026-10/2026-10-city-of-london-street.csv",
                    col_bytes,
                    zipfile.ZIP_STORED,
                    b"",
                ),
            ]
        )
    )
    marker = b"Burglary"
    flip_idx = zip_stored.index(marker)
    zip_stored[flip_idx] ^= 0x01
    transport2, _, _ = _make_range_zip_transport(bytes(zip_stored))
    with (
        httpx.Client(transport=transport2, follow_redirects=True) as client,
        pytest.raises(CrimeSourceError, match="CRC-32 mismatch"),
    ):
        _fetch_remote_police_csvs(
            "https://s3.example.test/archive/2026-10.zip",
            months=12,
            cache_dir=None,
            client=client,
        )

    # 3. Corrupt cached ZIP is discarded, re-fetched, and replaced cleanly.
    cache_dir = tmp_path / "cache"
    transport3, log3, _ = _make_range_zip_transport(zip_extra, etag='"cache-v1"')
    with httpx.Client(transport=transport3, follow_redirects=True) as client:
        first_payloads = _fetch_remote_police_csvs(
            "https://s3.example.test/archive/2026-10.zip",
            months=12,
            cache_dir=cache_dir,
            client=client,
        )
    cached_files = list((cache_dir / "police").glob("2026-10-*-london-12m.zip"))
    assert len(cached_files) == 1
    cached_files[0].write_bytes(b"corrupt-zip-bytes")

    log3.clear()
    with httpx.Client(transport=transport3, follow_redirects=True) as client:
        recovered = _fetch_remote_police_csvs(
            "https://s3.example.test/archive/2026-10.zip",
            months=12,
            cache_dir=cache_dir,
            client=client,
        )
    assert recovered == first_payloads
    assert any(method == "GET" for method, _, _ in log3)

    # Next call reuses the repaired cache without any GET requests.
    log3.clear()
    with httpx.Client(transport=transport3, follow_redirects=True) as client:
        reused = _fetch_remote_police_csvs(
            "https://s3.example.test/archive/2026-10.zip",
            months=12,
            cache_dir=cache_dir,
            client=client,
        )
    assert reused == first_payloads
    assert all(method == "HEAD" for method, _, _ in log3)


def _corrupt_zip_deflate_payload(zip_bytes: bytes, member_name: str) -> bytes:
    """Corrupt the first compressed byte of a DEFLATED ZIP member.

    Sets the first raw DEFLATE byte to 0x07 (BFINAL=1, BTYPE=11 reserved),
    guaranteeing `zlib.error` during decompression while keeping ZIP headers
    and Central Directory valid.
    """
    buf = bytearray(zip_bytes)
    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
        info = zf.getinfo(member_name)
        assert info.compress_type == zipfile.ZIP_DEFLATED
        lfh_offset = info.header_offset
        lfh = struct.unpack_from("<4sHHHHHIIIHH", buf, lfh_offset)
        name_len, extra_len = lfh[9], lfh[10]
        data_offset = lfh_offset + 30 + name_len + extra_len
    buf[data_offset] = 0x07
    return bytes(buf)


def test_rejects_empty_met_misdated_met_and_surrey_only_national_archives(
    tmp_path: Path,
) -> None:
    """Reject empty Met CSV, misdated Met CSV, and Surrey-only archives."""
    pt_camden = (51.5308, -0.1238)
    pt_city = (51.5150, -0.0900)
    pop_zip = _ts001_zip(
        tmp_path / "ts001.zip",
        {"E01000950": 1500, "E01000001": 1500},
    )
    col_oct = _police_csv(
        [("2026-10", "E01000001", pt_city[0], pt_city[1], "Robbery")],
        reported_by="City of London Police",
        lsoa_name="City of London 001A",
    )

    # (a) Header-only empty Met CSV paired with valid City of London CSV.
    empty_met = _police_csv([])
    empty_zip = tmp_path / "empty_met.zip"
    with zipfile.ZipFile(empty_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("2026-10/2026-10-metropolitan-street.csv", empty_met)
        zf.writestr("2026-10/2026-10-city-of-london-street.csv", col_oct)
    with pytest.raises(ValueError, match="contains no rows"):
        build_crime_table(
            target_hexes=[_hex(*pt_camden)],
            police_source=empty_zip,
            population_source=pop_zip,
            months=12,
        )
    transport_empty, _, _ = _make_range_zip_transport(empty_zip.read_bytes())
    with (
        httpx.Client(transport=transport_empty, follow_redirects=True) as client,
        pytest.raises(CrimeSourceError, match="contains no rows"),
    ):
        build_crime_table(
            target_hexes=[_hex(*pt_camden)],
            police_source="https://s3.example.test/archive/2026-10.zip",
            population_source=pop_zip,
            months=12,
            client=client,
        )

    # (b) Met October CSV containing September dates.
    misdated_met = _police_csv(
        [("2026-09", "E01000950", pt_camden[0], pt_camden[1], "Burglary")]
    )
    misdated_zip = tmp_path / "misdated_met.zip"
    with zipfile.ZipFile(misdated_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("2026-10/2026-10-metropolitan-street.csv", misdated_met)
        zf.writestr("2026-10/2026-10-city-of-london-street.csv", col_oct)
    with pytest.raises(ValueError, match="contains misdated rows: 2026-09"):
        build_crime_table(
            target_hexes=[_hex(*pt_camden)],
            police_source=misdated_zip,
            population_source=pop_zip,
            months=12,
        )
    transport_misdated, _, _ = _make_range_zip_transport(misdated_zip.read_bytes())
    with (
        httpx.Client(transport=transport_misdated, follow_redirects=True) as client,
        pytest.raises(CrimeSourceError, match="contains misdated rows: 2026-09"),
    ):
        build_crime_table(
            target_hexes=[_hex(*pt_camden)],
            police_source="https://s3.example.test/archive/2026-10.zip",
            population_source=pop_zip,
            months=12,
            client=client,
        )

    # (c) Surrey-only national archive containing a London spillover row.
    surrey_with_london_spillover = _police_csv(
        [("2026-10", "E01000950", pt_camden[0], pt_camden[1], "Burglary")]
    )
    surrey_zip = tmp_path / "surrey_only.zip"
    with zipfile.ZipFile(surrey_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("2026-10/2026-10-surrey-street.csv", surrey_with_london_spillover)
    with pytest.raises(ValueError, match="non-London forces \\(surrey\\)"):
        build_crime_table(
            target_hexes=[_hex(*pt_camden)],
            police_source=surrey_zip,
            population_source=pop_zip,
            months=12,
        )
    transport_surrey, _, _ = _make_range_zip_transport(surrey_zip.read_bytes())
    with (
        httpx.Client(transport=transport_surrey, follow_redirects=True) as client,
        pytest.raises(CrimeSourceError, match="non-London forces \\(surrey\\)"),
    ):
        build_crime_table(
            target_hexes=[_hex(*pt_camden)],
            police_source="https://s3.example.test/archive/2026-10.zip",
            population_source=pop_zip,
            months=12,
            client=client,
        )


def test_code_only_population_enforces_london_filter_via_police_lsoa_name(
    tmp_path: Path,
) -> None:
    """Filter non-London police rows via LSOA name for code-only population."""
    camden_pt = (51.5308, -0.1238)
    elmbridge_pt = (51.3700, -0.3650)

    # Code-only population CSV (no geography name column).
    pop_csv = tmp_path / "pop_code_only.csv"
    pop_csv.write_text(
        "geography code,population\nE01000950,1500\nE01030332,1800\n",
        encoding="utf-8",
    )
    police_csv = tmp_path / "2026-10-metropolitan-street.csv"
    police_csv.write_text(
        "Crime ID,Month,Reported by,Falls within,Longitude,Latitude,"
        "Location,LSOA code,LSOA name,Crime type,Last outcome category,Context\n"
        "c1,2026-10,Metropolitan Police Service,Metropolitan Police Service,"
        f"{camden_pt[1]},{camden_pt[0]},St,E01000950,Camden 021A,Burglary,,\n"
        "c2,2026-10,Metropolitan Police Service,Metropolitan Police Service,"
        f"{elmbridge_pt[1]},{elmbridge_pt[0]},St,"
        "E01030332,Elmbridge 001C,Burglary,,\n",
        encoding="utf-8",
    )

    h_camden = _hex(*camden_pt)
    h_elmbridge = _hex(*elmbridge_pt)
    table, stats = build_crime_table(
        target_hexes=[h_camden, h_elmbridge],
        police_source=police_csv,
        population_source=pop_csv,
        months=12,
    )
    assert stats["matched_lsoas"] == 1
    by_hex = {cell: idx for idx, cell in enumerate(table.hex_h3_indices)}
    assert table.residential_rate_x10[by_hex[h_camden]] > 0
    assert table.residential_rate_x10[by_hex[h_elmbridge]] == 0
    assert table.total_rate_x10[by_hex[h_elmbridge]] == 0
    assert table.percentile_rank[by_hex[h_elmbridge]] == 0

    # Fail closed when code-only population meets only non-London police names.
    elmbridge_only_csv = tmp_path / "elmbridge_only.csv"
    elmbridge_only_csv.write_text(
        "Crime ID,Month,Reported by,Falls within,Longitude,Latitude,"
        "Location,LSOA code,LSOA name,Crime type,Last outcome category,Context\n"
        "c2,2026-10,Metropolitan Police Service,Metropolitan Police Service,"
        f"{elmbridge_pt[1]},{elmbridge_pt[0]},St,"
        "E01030332,Elmbridge 001C,Burglary,,\n",
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="No Greater London LSOA crime records"):
        build_crime_table(
            target_hexes=[h_elmbridge],
            police_source=elmbridge_only_csv,
            population_source=pop_csv,
            months=12,
        )


def test_no_cache_reuse_without_etag_or_last_modified(tmp_path: Path) -> None:
    """Download fresh whenever HEAD lacks both ETag and Last-Modified."""
    # (a) Two distinct same-length police ZIPs at the same URL with length-only
    # HEAD 200 (neither ETag nor Last-Modified).
    met_a = _police_csv([("2026-10", "E01000001", 51.5, -0.1, "Burglary")])
    col_a = _police_csv(
        [("2026-10", "E01000002", 51.51, -0.09, "Robbery")],
        reported_by="City of London Police",
        lsoa_name="City of London 001A",
    )
    met_b = _police_csv([("2026-10", "E01000001", 51.5, -0.1, "Burglary")])
    col_b = _police_csv(
        [("2026-10", "E01000002", 51.51, -0.09, "Robbery")],
        reported_by="City of London Police",
        lsoa_name="City of London 001A",
    )
    # Change distinct content while preserving identical uncompressed length.
    met_b = met_b.replace(b"High St", b"Main St")
    assert len(met_a) == len(met_b)

    buf_a = io.BytesIO()
    with zipfile.ZipFile(buf_a, "w", compression=zipfile.ZIP_STORED) as zf:
        zf.writestr("2026-10/2026-10-metropolitan-street.csv", met_a)
        zf.writestr("2026-10/2026-10-city-of-london-street.csv", col_a)
    buf_b = io.BytesIO()
    with zipfile.ZipFile(buf_b, "w", compression=zipfile.ZIP_STORED) as zf:
        zf.writestr("2026-10/2026-10-metropolitan-street.csv", met_b)
        zf.writestr("2026-10/2026-10-city-of-london-street.csv", col_b)
    zip_a = buf_a.getvalue()
    zip_b = buf_b.getvalue()
    assert len(zip_a) == len(zip_b)

    police_url = "https://data.police.uk/data/archive/latest.zip"
    police_state: dict[str, bytes] = {"zip": zip_a}
    range_re = re.compile(r"^bytes=(\d+)-(\d+)$")

    def police_handler(request: httpx.Request) -> httpx.Response:
        data = police_state["zip"]
        if request.method == "HEAD":
            return httpx.Response(
                200,
                headers={"Accept-Ranges": "bytes", "Content-Length": str(len(data))},
            )
        match = range_re.fullmatch(request.headers["Range"])
        assert match is not None
        start, end = int(match.group(1)), min(int(match.group(2)), len(data) - 1)
        chunk = data[start : end + 1]
        return httpx.Response(
            206,
            content=chunk,
            headers={
                "Content-Range": f"bytes {start}-{end}/{len(data)}",
                "Content-Length": str(len(chunk)),
            },
        )

    cache_dir = tmp_path / "cache"
    with httpx.Client(transport=httpx.MockTransport(police_handler)) as client:
        res_a = _fetch_remote_police_csvs(
            police_url, months=12, cache_dir=cache_dir, client=client
        )
        assert dict(res_a)["2026-10/2026-10-metropolitan-street.csv"] == met_a

        police_state["zip"] = zip_b
        res_b = _fetch_remote_police_csvs(
            police_url, months=12, cache_dir=cache_dir, client=client
        )
        assert dict(res_b)["2026-10/2026-10-metropolitan-street.csv"] == met_b

    # (b) Changed population payload at the same URL with HEAD 405 and
    # length-only HEAD 200 both download fresh.
    pop_v1 = _ts001_zip(tmp_path / "pop_v1.zip", {"E01000001": 1500}).read_bytes()
    pop_v2 = _ts001_zip(tmp_path / "pop_v2.zip", {"E01000001": 2500}).read_bytes()
    pop_url = "https://nomis.example.test/census2021-ts001.zip"

    for head_status in (405, 200):
        pop_state: dict[str, bytes] = {"body": pop_v1}

        def pop_handler(
            request: httpx.Request,
            *,
            _status: int = head_status,
            _state: dict[str, bytes] = pop_state,
        ) -> httpx.Response:
            body = _state["body"]
            if request.method == "HEAD":
                if _status == 405:
                    return httpx.Response(405)
                return httpx.Response(200, headers={"Content-Length": str(len(body))})
            return httpx.Response(
                200, content=body, headers={"Content-Length": str(len(body))}
            )

        sub_cache = tmp_path / f"pop_cache_{head_status}"
        with httpx.Client(transport=httpx.MockTransport(pop_handler)) as client:
            first = load_lsoa_population(pop_url, cache_dir=sub_cache, client=client)
            assert first == {"E01000001": 1500}
            pop_state["body"] = pop_v2
            second = load_lsoa_population(pop_url, cache_dir=sub_cache, client=client)
            assert second == {"E01000001": 2500}


def test_exact_integer_ties_to_even_rounding_for_50_1600_and_51_1632(
    tmp_path: Path,
) -> None:
    """Round exact 31.25/1k/yr (50/1600 and 51/1632) identically to 312."""
    pt_a = (51.5000, -0.1000)
    pt_b = (51.5400, -0.1000)
    pop_zip = _ts001_zip(
        tmp_path / "ts001.zip",
        {"E01000001": 1600, "E01000002": 1632},
    )
    months_12 = [f"2026-{m:02d}" for m in range(1, 13)]
    rows: list[tuple[str, str, float | str, float | str, str]] = []
    for idx in range(50):
        rows.append((months_12[idx % 12], "E01000001", pt_a[0], pt_a[1], "Burglary"))
    for idx in range(51):
        rows.append((months_12[idx % 12], "E01000002", pt_b[0], pt_b[1], "Burglary"))

    csv_path = tmp_path / "ties_to_even.csv"
    csv_path.write_bytes(_police_csv(rows))

    h_a = _hex(*pt_a)
    h_b = _hex(*pt_b)
    table, _ = build_crime_table(
        target_hexes=[h_a, h_b],
        police_source=csv_path,
        population_source=pop_zip,
        months=12,
    )
    assert table.months_covered == 12
    by_hex = {cell: idx for idx, cell in enumerate(table.hex_h3_indices)}
    ia, ib = by_hex[h_a], by_hex[h_b]
    assert table.residential_rate_x10[ia] == 312
    assert table.residential_rate_x10[ib] == 312
    assert table.total_rate_x10[ia] == 312
    assert table.total_rate_x10[ib] == 312
    assert table.burglary_robbery_rate_x10[ia] == 312
    assert table.burglary_robbery_rate_x10[ib] == 312
    assert table.percentile_rank[ia] == table.percentile_rank[ib] == 100


def test_corrupt_deflate_payload_cache_recovery_and_cli_exit_code_2(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Recover from corrupt DEFLATE caches and exit 2 on damaged local ZIP."""
    met_bytes = _police_csv([("2026-10", "E01000001", 51.5, -0.1, "Burglary")])
    col_bytes = _police_csv(
        [("2026-10", "E01000002", 51.51, -0.09, "Robbery")],
        reported_by="City of London Police",
        lsoa_name="City of London 001A",
    )

    # 1. Police cached ZIP with corrupted DEFLATE payload recovers cleanly.
    police_buf = io.BytesIO()
    with zipfile.ZipFile(police_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("2026-10/2026-10-metropolitan-street.csv", met_bytes)
        zf.writestr("2026-10/2026-10-city-of-london-street.csv", col_bytes)
    police_zip_bytes = police_buf.getvalue()

    cache_dir = tmp_path / "cache"
    transport, log, _ = _make_range_zip_transport(police_zip_bytes, etag='"deflate-v1"')
    with httpx.Client(transport=transport, follow_redirects=True) as client:
        first = _fetch_remote_police_csvs(
            "https://s3.example.test/archive/2026-10.zip",
            months=12,
            cache_dir=cache_dir,
            client=client,
        )
    cached_police = list((cache_dir / "police").glob("*.zip"))
    assert len(cached_police) == 1
    corrupted_police = _corrupt_zip_deflate_payload(
        cached_police[0].read_bytes(), "2026-10/2026-10-metropolitan-street.csv"
    )
    # Confirm raw zipfile read triggers zlib.error before testing recovery.
    with zipfile.ZipFile(io.BytesIO(corrupted_police)) as zf, pytest.raises(zlib.error):
        zf.read("2026-10/2026-10-metropolitan-street.csv")
    cached_police[0].write_bytes(corrupted_police)

    log.clear()
    with httpx.Client(transport=transport, follow_redirects=True) as client:
        recovered = _fetch_remote_police_csvs(
            "https://s3.example.test/archive/2026-10.zip",
            months=12,
            cache_dir=cache_dir,
            client=client,
        )
    assert recovered == first
    assert any(method == "GET" for method, _, _ in log)

    # 2. Population cached ZIP with corrupted DEFLATE payload recovers cleanly.
    pop_zip = _ts001_zip(tmp_path / "ts001.zip", {"E01000001": 1500})
    pop_bytes = pop_zip.read_bytes()
    pop_gets = 0

    def pop_handler(request: httpx.Request) -> httpx.Response:
        nonlocal pop_gets
        headers = {"ETag": '"pop-deflate-v1"', "Content-Length": str(len(pop_bytes))}
        if request.method == "HEAD":
            return httpx.Response(200, headers=headers)
        pop_gets += 1
        return httpx.Response(200, content=pop_bytes, headers=headers)

    pop_url = "https://nomis.example.test/census2021-ts001.zip"
    with httpx.Client(transport=httpx.MockTransport(pop_handler)) as client:
        assert load_lsoa_population(pop_url, cache_dir=cache_dir, client=client) == {
            "E01000001": 1500
        }
        assert pop_gets == 1
        cached_pops = list((cache_dir / "population").glob("*.zip"))
        assert len(cached_pops) == 1
        corrupted_pop = _corrupt_zip_deflate_payload(
            cached_pops[0].read_bytes(), "census2021-ts001-lsoa.csv"
        )
        with (
            zipfile.ZipFile(io.BytesIO(corrupted_pop)) as zf,
            pytest.raises(zlib.error),
        ):
            zf.read("census2021-ts001-lsoa.csv")
        cached_pops[0].write_bytes(corrupted_pop)

        assert load_lsoa_population(pop_url, cache_dir=cache_dir, client=client) == {
            "E01000001": 1500
        }
        assert pop_gets == 2

    # 3. Damaged local police ZIP raises ValueError -> CLI exit code 2 cleanly.
    damaged_local = tmp_path / "damaged_local.zip"
    damaged_local.write_bytes(
        _corrupt_zip_deflate_payload(
            police_zip_bytes, "2026-10/2026-10-metropolitan-street.csv"
        )
    )
    walks_bin = _make_walks_bin(tmp_path / "h3_walks.bin", [_hex(51.5, -0.1)])
    code = cli.main(
        [
            "crime",
            "build",
            "--walks",
            str(walks_bin),
            "--police-source",
            str(damaged_local),
            "--population-source",
            str(pop_zip),
            "--out",
            str(tmp_path / "out_damaged.bin"),
        ]
    )
    assert code == 2
    assert "Corrupt deflate stream" in capsys.readouterr().err


def test_code_only_population_fails_closed_without_usable_police_lsoa_names(
    tmp_path: Path,
) -> None:
    """Reject code-only population when police LSOA name is absent or blank."""
    camden_pt = (51.5308, -0.1238)
    pop_csv = tmp_path / "pop_code_only.csv"
    pop_csv.write_text(
        "geography code,population\nE01000950,1500\n",
        encoding="utf-8",
    )

    # (a) Absent LSOA name column.
    absent_csv = tmp_path / "no_lsoa_name.csv"
    absent_csv.write_text(
        "Month,LSOA code,Crime type,Latitude,Longitude\n"
        f"2026-10,E01000950,Burglary,{camden_pt[0]},{camden_pt[1]}\n",
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="neither population nor police inputs"):
        build_crime_table(
            target_hexes=[_hex(*camden_pt)],
            police_source=absent_csv,
            population_source=pop_csv,
            months=12,
        )

    # (b) Present LSOA name column with only blank/whitespace values.
    blank_csv = tmp_path / "blank_lsoa_name.csv"
    blank_csv.write_text(
        "Month,LSOA code,LSOA name,Crime type,Latitude,Longitude\n"
        f"2026-10,E01000950,   ,Burglary,{camden_pt[0]},{camden_pt[1]}\n",
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="neither population nor police inputs"):
        build_crime_table(
            target_hexes=[_hex(*camden_pt)],
            police_source=blank_csv,
            population_source=pop_csv,
            months=12,
        )

    # (c) Same blank LSOA name payload from a remote police ZIP wraps as
    # CrimeSourceError.
    blank_met = _police_csv(
        [("2026-10", "E01000950", camden_pt[0], camden_pt[1], "Burglary")],
        reported_by="Metropolitan Police Service",
        lsoa_name="",
    )
    blank_col = _police_csv(
        [("2026-10", "E01000950", camden_pt[0], camden_pt[1], "Robbery")],
        reported_by="City of London Police",
        lsoa_name=" ",
    )
    zip_buf = io.BytesIO()
    with zipfile.ZipFile(zip_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("2026-10/2026-10-metropolitan-street.csv", blank_met)
        zf.writestr("2026-10/2026-10-city-of-london-street.csv", blank_col)
    transport, _, _ = _make_range_zip_transport(zip_buf.getvalue())
    with (
        httpx.Client(transport=transport, follow_redirects=True) as client,
        pytest.raises(CrimeSourceError, match="neither population nor police inputs"),
    ):
        build_crime_table(
            target_hexes=[_hex(*camden_pt)],
            police_source="https://s3.example.test/archive/2026-10.zip",
            population_source=pop_csv,
            months=12,
            client=client,
        )


def test_rejects_mislabelled_or_missing_reported_by_on_named_london_files(
    tmp_path: Path,
) -> None:
    """Reject Metropolitan payloads duplicated under City filename or blank."""
    pt_camden = (51.5308, -0.1238)
    pt_city = (51.5150, -0.0900)
    pop_zip = _ts001_zip(
        tmp_path / "ts001.zip",
        {"E01000950": 1500, "E01000001": 1500},
    )
    met_oct = _police_csv(
        [("2026-10", "E01000950", pt_camden[0], pt_camden[1], "Burglary")],
        reported_by="Metropolitan Police Service",
    )

    # (a) Metropolitan CSV duplicated under the City of London filename.
    dup_force_zip = tmp_path / "dup_force.zip"
    with zipfile.ZipFile(dup_force_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("2026-10/2026-10-metropolitan-street.csv", met_oct)
        zf.writestr("2026-10/2026-10-city-of-london-street.csv", met_oct)
    with pytest.raises(
        ValueError,
        match="advertised for 'City of London Police' contains mismatched "
        "Reported by values: Metropolitan Police Service",
    ):
        build_crime_table(
            target_hexes=[_hex(*pt_camden)],
            police_source=dup_force_zip,
            population_source=pop_zip,
            months=12,
        )
    transport, _, _ = _make_range_zip_transport(dup_force_zip.read_bytes())
    with (
        httpx.Client(transport=transport, follow_redirects=True) as client,
        pytest.raises(
            CrimeSourceError,
            match="advertised for 'City of London Police' contains mismatched",
        ),
    ):
        build_crime_table(
            target_hexes=[_hex(*pt_camden)],
            police_source="https://s3.example.test/archive/2026-10.zip",
            population_source=pop_zip,
            months=12,
            client=client,
        )

    # (b) Named national London file missing the Reported by column.
    no_force_csv = tmp_path / "2026-10-city-of-london-street.csv"
    no_force_csv.write_text(
        "Month,LSOA code,LSOA name,Crime type,Latitude,Longitude\n"
        f"2026-10,E01000001,City of London 001A,Robbery,{pt_city[0]},{pt_city[1]}\n",
        encoding="utf-8",
    )
    with pytest.raises(
        ValueError,
        match="advertised for 'City of London Police' contains mismatched "
        "Reported by values: <empty>",
    ):
        build_crime_table(
            target_hexes=[_hex(*pt_city)],
            police_source=no_force_csv,
            population_source=pop_zip,
            months=12,
        )


def test_rejects_unprojectable_zero_valid_coordinates_and_preserves_coordless(
    tmp_path: Path,
) -> None:
    """Reject all-unprojectable rows while keeping coord-less rows in counts."""
    pt = (51.5308, -0.1238)
    pop_zip = _ts001_zip(tmp_path / "ts001.zip", {"E01000950": 1200})

    # (a) All matched rows lack valid coordinates (blank and (0.0, 0.0)).
    blank_met = _police_csv(
        [
            ("2026-10", "E01000950", "", "", "Burglary"),
            ("2026-10", "E01000950", 0.0, 0.0, "Robbery"),
        ]
    )
    blank_col = _police_csv(
        [("2026-10", "E01000950", "", "", "Robbery")],
        reported_by="City of London Police",
        lsoa_name="City of London 001A",
    )
    unproj_zip = tmp_path / "unprojectable.zip"
    with zipfile.ZipFile(unproj_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("2026-10/2026-10-metropolitan-street.csv", blank_met)
        zf.writestr("2026-10/2026-10-city-of-london-street.csv", blank_col)
    with pytest.raises(ValueError, match="contain no valid coordinates"):
        build_crime_table(
            target_hexes=[_hex(*pt)],
            police_source=unproj_zip,
            population_source=pop_zip,
            months=12,
        )
    transport, _, _ = _make_range_zip_transport(unproj_zip.read_bytes())
    with (
        httpx.Client(transport=transport, follow_redirects=True) as client,
        pytest.raises(CrimeSourceError, match="contain no valid coordinates"),
    ):
        build_crime_table(
            target_hexes=[_hex(*pt)],
            police_source="https://s3.example.test/archive/2026-10.zip",
            population_source=pop_zip,
            months=12,
            client=client,
        )

    # (b) Mixed valid + coord-less rows succeed and preserve coord-less counts.
    mixed_csv = tmp_path / "mixed_coords.csv"
    mixed_csv.write_bytes(
        _police_csv(
            [
                ("2026-10", "E01000950", pt[0], pt[1], "Burglary"),
                ("2026-10", "E01000950", "", "", "Burglary"),
            ]
        )
    )
    table, stats = build_crime_table(
        target_hexes=[_hex(*pt)],
        police_source=mixed_csv,
        population_source=pop_zip,
        months=12,
    )
    assert stats["direct_hexes"] == 1
    # 2 crimes over 1 month for pop 1200 -> 2 * 12 / 1.2 = 20.0/1k/yr -> 200.
    assert table.residential_rate_x10 == (200,)
    assert table.burglary_robbery_rate_x10 == (200,)


def test_named_london_force_contributing_zero_usable_rows_rejected(
    tmp_path: Path,
) -> None:
    """Reject a named London CSV whose rows all drop during filtering."""
    pt_camden = (51.5308, -0.1238)
    pt_city = (51.5150, -0.0900)
    pop_zip = _ts001_zip(tmp_path / "ts001.zip", {"E01000950": 1500})
    met_oct = _police_csv(
        [("2026-10", "E01000950", pt_camden[0], pt_camden[1], "Burglary")]
    )
    # Valid month and Reported by, but blank crime type -> drops during filter.
    col_unusable = _police_csv(
        [("2026-10", "E01000950", pt_city[0], pt_city[1], "")],
        reported_by="City of London Police",
        lsoa_name="City of London 001A",
    )
    bad_zip = tmp_path / "city_zero_usable.zip"
    with zipfile.ZipFile(bad_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("2026-10/2026-10-metropolitan-street.csv", met_oct)
        zf.writestr("2026-10/2026-10-city-of-london-street.csv", col_unusable)

    with pytest.raises(ValueError, match="contributed no usable rows for 2026-10"):
        build_crime_table(
            target_hexes=[_hex(*pt_camden)],
            police_source=bad_zip,
            population_source=pop_zip,
            months=12,
        )
    transport, _, _ = _make_range_zip_transport(bad_zip.read_bytes())
    with (
        httpx.Client(transport=transport, follow_redirects=True) as client,
        pytest.raises(CrimeSourceError, match="contributed no usable rows for 2026-10"),
    ):
        build_crime_table(
            target_hexes=[_hex(*pt_camden)],
            police_source="https://s3.example.test/archive/2026-10.zip",
            population_source=pop_zip,
            months=12,
            client=client,
        )


def test_local_police_errors_not_wrapped_when_only_population_is_remote(
    tmp_path: Path,
) -> None:
    """Keep police-only ValueErrors unwrapped when only population is remote."""
    pt = (51.5308, -0.1238)
    pop_bytes = _ts001_zip(
        tmp_path / "ts001.zip",
        {"E01000950": 1500, "E01000001": 1500},
    ).read_bytes()
    pop_url = "https://nomis.example.test/census2021-ts001.zip"

    def pop_handler(request: httpx.Request) -> httpx.Response:
        headers = {"Content-Length": str(len(pop_bytes))}
        if request.method == "HEAD":
            return httpx.Response(200, headers=headers)
        return httpx.Response(200, content=pop_bytes, headers=headers)

    # (a) Local police CSV with malformed date ("2026/10") raises ValueError.
    bad_date_csv = tmp_path / "custom_bad_date.csv"
    bad_date_csv.write_bytes(
        _police_csv([("2026/10", "E01000950", pt[0], pt[1], "Burglary")])
    )
    with (
        httpx.Client(transport=httpx.MockTransport(pop_handler)) as client,
        pytest.raises(ValueError, match="no valid YYYY-MM months"),
    ):
        build_crime_table(
            target_hexes=[_hex(*pt)],
            police_source=bad_date_csv,
            population_source=pop_url,
            months=12,
            client=client,
        )

    # (b) Local named police ZIP where City has no usable rows raises ValueError.
    bad_cov_zip = tmp_path / "local_bad_cov.zip"
    with zipfile.ZipFile(bad_cov_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "2026-10/2026-10-metropolitan-street.csv",
            _police_csv([("2026-10", "E01000950", pt[0], pt[1], "Burglary")]),
        )
        zf.writestr(
            "2026-10/2026-10-city-of-london-street.csv",
            _police_csv(
                [("2026-10", "E01000001", pt[0], pt[1], "")],
                reported_by="City of London Police",
                lsoa_name="City of London 001A",
            ),
        )
    with (
        httpx.Client(transport=httpx.MockTransport(pop_handler)) as client,
        pytest.raises(ValueError, match="contributed no usable rows for 2026-10"),
    ):
        build_crime_table(
            target_hexes=[_hex(*pt)],
            police_source=bad_cov_zip,
            population_source=pop_url,
            months=12,
            client=client,
        )

    # (c) Local police CSV with zero valid coordinates raises ValueError.
    no_coords_csv = tmp_path / "local_no_coords.csv"
    no_coords_csv.write_bytes(
        _police_csv([("2026-10", "E01000950", "", "", "Burglary")])
    )
    with (
        httpx.Client(transport=httpx.MockTransport(pop_handler)) as client,
        pytest.raises(ValueError, match="contain no valid coordinates"),
    ):
        build_crime_table(
            target_hexes=[_hex(*pt)],
            police_source=no_coords_csv,
            population_source=pop_url,
            months=12,
            client=client,
        )

    # (d) Cross-source LSOA mismatch with remote population raises
    # CrimeSourceError.
    unmatched_csv = tmp_path / "unmatched_lsoa.csv"
    unmatched_csv.write_bytes(
        _police_csv([("2026-10", "E01099999", pt[0], pt[1], "Burglary")])
    )
    with (
        httpx.Client(transport=httpx.MockTransport(pop_handler)) as client,
        pytest.raises(CrimeSourceError, match="matched any LSOA"),
    ):
        build_crime_table(
            target_hexes=[_hex(*pt)],
            police_source=unmatched_csv,
            population_source=pop_url,
            months=12,
            client=client,
        )


@pytest.mark.parametrize("head_status", [405, 501])
@pytest.mark.parametrize("get_status", [206, 200])
def test_police_head_405_501_fallback_no_cache_reuse(
    tmp_path: Path,
    head_status: int,
    get_status: int,
) -> None:
    """Fall back from HEAD 405/501 across GET 206/200 without cache reuse."""
    met_a = _police_csv([("2026-10", "E01000001", 51.5, -0.1, "Burglary")])
    col_a = _police_csv(
        [("2026-10", "E01000002", 51.51, -0.09, "Robbery")],
        reported_by="City of London Police",
        lsoa_name="City of London 001A",
    )
    met_b = met_a.replace(b"High St", b"Main St")
    assert len(met_a) == len(met_b)

    buf_a = io.BytesIO()
    with zipfile.ZipFile(buf_a, "w", compression=zipfile.ZIP_STORED) as zf:
        zf.writestr("2026-10/2026-10-metropolitan-street.csv", met_a)
        zf.writestr("2026-10/2026-10-city-of-london-street.csv", col_a)
    buf_b = io.BytesIO()
    with zipfile.ZipFile(buf_b, "w", compression=zipfile.ZIP_STORED) as zf:
        zf.writestr("2026-10/2026-10-metropolitan-street.csv", met_b)
        zf.writestr("2026-10/2026-10-city-of-london-street.csv", col_a)
    zip_a = buf_a.getvalue()
    zip_b = buf_b.getvalue()
    assert len(zip_a) == len(zip_b)

    police_url = "https://data.police.uk/data/archive/latest.zip"
    state: dict[str, bytes] = {"zip": zip_a}
    range_re = re.compile(r"^bytes=(\d+)-(\d+)$")

    def handler(request: httpx.Request) -> httpx.Response:
        data = state["zip"]
        if request.method == "HEAD":
            return httpx.Response(head_status)
        if get_status == 200:
            return httpx.Response(
                200,
                content=data,
                headers={"Content-Length": str(len(data))},
            )
        match = range_re.fullmatch(request.headers["Range"])
        assert match is not None
        start, end = int(match.group(1)), min(int(match.group(2)), len(data) - 1)
        chunk = data[start : end + 1]
        return httpx.Response(
            206,
            content=chunk,
            headers={
                "Content-Range": f"bytes {start}-{end}/{len(data)}",
                "Content-Length": str(len(chunk)),
            },
        )

    cache_dir = tmp_path / f"cache_{head_status}_{get_status}"
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        res_a = _fetch_remote_police_csvs(
            police_url, months=12, cache_dir=cache_dir, client=client
        )
        assert dict(res_a)["2026-10/2026-10-metropolitan-street.csv"] == met_a

        state["zip"] = zip_b
        res_b = _fetch_remote_police_csvs(
            police_url, months=12, cache_dir=cache_dir, client=client
        )
        assert dict(res_b)["2026-10/2026-10-metropolitan-street.csv"] == met_b

    assert not (cache_dir / "police").exists()


def test_rejects_missing_latest_or_intervening_london_months(
    tmp_path: Path,
) -> None:
    """Reject missing latest or intervening London months in national feeds."""
    pt = (51.5000, -0.1000)
    pop_zip = _ts001_zip(tmp_path / "ts001.zip", {"E01000001": 1500, "E01000002": 1500})

    def _met(ym: str) -> bytes:
        return _police_csv([(ym, "E01000001", pt[0], pt[1], "Burglary")])

    def _col(ym: str) -> bytes:
        return _police_csv(
            [(ym, "E01000002", pt[0], pt[1], "Robbery")],
            reported_by="City of London Police",
            lsoa_name="City of London 001A",
        )

    def _surrey(ym: str) -> bytes:
        return _police_csv(
            [(ym, "E01030332", 51.37, -0.36, "Burglary")],
            reported_by="Surrey Police",
            lsoa_name="Elmbridge 001C",
        )

    # (a) Aug + Oct London with Sep Surrey-only fails for months=2 and 3.
    gap_zip = tmp_path / "sep_surrey_only.zip"
    with zipfile.ZipFile(gap_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("2026-08/2026-08-metropolitan-street.csv", _met("2026-08"))
        zf.writestr("2026-08/2026-08-city-of-london-street.csv", _col("2026-08"))
        zf.writestr("2026-09/2026-09-surrey-street.csv", _surrey("2026-09"))
        zf.writestr("2026-10/2026-10-metropolitan-street.csv", _met("2026-10"))
        zf.writestr("2026-10/2026-10-city-of-london-street.csv", _col("2026-10"))

    for req_months in (2, 3):
        with pytest.raises(
            ValueError,
            match="Incomplete London police force coverage for 2026-09: "
            "missing city-of-london, metropolitan",
        ):
            build_crime_table(
                target_hexes=[_hex(*pt)],
                police_source=gap_zip,
                population_source=pop_zip,
                months=req_months,
            )

    transport_gap, _, _ = _make_range_zip_transport(gap_zip.read_bytes())
    with (
        httpx.Client(transport=transport_gap, follow_redirects=True) as client,
        pytest.raises(
            CrimeSourceError,
            match="Incomplete London police force coverage for 2026-09",
        ),
    ):
        _fetch_remote_police_csvs(
            "https://s3.example.test/archive/2026-10.zip",
            months=2,
            cache_dir=None,
            client=client,
        )

    # (b) Sep London with Oct Surrey-only fails for missing latest month.
    stale_zip = tmp_path / "oct_surrey_only.zip"
    with zipfile.ZipFile(stale_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("2026-09/2026-09-metropolitan-street.csv", _met("2026-09"))
        zf.writestr("2026-09/2026-09-city-of-london-street.csv", _col("2026-09"))
        zf.writestr("2026-10/2026-10-surrey-street.csv", _surrey("2026-10"))

    for req_months in (1, 12):
        with pytest.raises(
            ValueError,
            match="Incomplete London police force coverage for 2026-10: "
            "missing city-of-london, metropolitan",
        ):
            build_crime_table(
                target_hexes=[_hex(*pt)],
                police_source=stale_zip,
                population_source=pop_zip,
                months=req_months,
            )

    # (c) Jul + Aug + Oct non-consecutive local directory fails for months=3.
    gap_dir = tmp_path / "non_consecutive_dir"
    gap_dir.mkdir()
    for ym in ("2026-07", "2026-08", "2026-10"):
        (gap_dir / f"{ym}-metropolitan-street.csv").write_bytes(_met(ym))
        (gap_dir / f"{ym}-city-of-london-street.csv").write_bytes(_col(ym))

    with pytest.raises(
        ValueError,
        match="Incomplete London police force coverage for 2026-09: "
        "missing city-of-london, metropolitan",
    ):
        build_crime_table(
            target_hexes=[_hex(*pt)],
            police_source=gap_dir,
            population_source=pop_zip,
            months=3,
        )


def test_remote_zip_requires_london_names_and_generic_csv_checks_reported_by(
    tmp_path: Path,
) -> None:
    """Reject generic remote ZIPs and non-London Reported by in local CSVs."""
    pt = (51.5000, -0.1000)
    pop_zip = _ts001_zip(tmp_path / "ts001.zip", {"E01000001": 1500})

    # (a) Remote ZIP containing only generic street.csv is rejected on both
    # Range 206 and ignored-Range 200 paths.
    generic_buf = io.BytesIO()
    with zipfile.ZipFile(generic_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "street.csv",
            _police_csv([("2026-10", "E01000001", pt[0], pt[1], "Burglary")]),
        )
    generic_zip_bytes = generic_buf.getvalue()

    for support_range in (True, False):
        transport, _, _ = _make_range_zip_transport(
            generic_zip_bytes, support_range=support_range
        )
        with (
            httpx.Client(transport=transport, follow_redirects=True) as client,
            pytest.raises(
                CrimeSourceError,
                match="no recognised London YYYY-MM-<force>-street.csv entries",
            ),
        ):
            _fetch_remote_police_csvs(
                "https://s3.example.test/archive/2026-10.zip",
                months=12,
                cache_dir=None,
                client=client,
            )

    # (b) Local generic CSV with Reported by = Surrey Police is rejected.
    surrey_csv = tmp_path / "street.csv"
    surrey_csv.write_bytes(
        _police_csv(
            [("2026-10", "E01000001", pt[0], pt[1], "Burglary")],
            reported_by="Surrey Police",
            lsoa_name="Camden 001A",
        )
    )
    with pytest.raises(
        ValueError,
        match="non-London Reported by values: Surrey Police",
    ):
        build_crime_table(
            target_hexes=[_hex(*pt)],
            police_source=surrey_csv,
            population_source=pop_zip,
            months=12,
        )


def test_remote_downloaders_verify_get_validators_against_head_before_caching(
    tmp_path: Path,
) -> None:
    """Reject HEAD/GET validator mismatches and HTTP 412 without caching."""
    met_bytes = _police_csv([("2026-10", "E01000001", 51.5, -0.1, "Burglary")])
    col_bytes = _police_csv(
        [("2026-10", "E01000002", 51.51, -0.09, "Robbery")],
        reported_by="City of London Police",
        lsoa_name="City of London 001A",
    )
    police_buf = io.BytesIO()
    with zipfile.ZipFile(police_buf, "w", compression=zipfile.ZIP_STORED) as zf:
        zf.writestr("2026-10/2026-10-metropolitan-street.csv", met_bytes)
        zf.writestr("2026-10/2026-10-city-of-london-street.csv", col_bytes)
    police_zip = police_buf.getvalue()
    range_re = re.compile(r"^bytes=(\d+)-(\d+)$")

    # (a) Police: HEAD returns strong ETag "v2", GET Range returns "v1".
    seen_if_match: list[str | None] = []

    def police_mismatch_handler(request: httpx.Request) -> httpx.Response:
        if request.method == "HEAD":
            return httpx.Response(
                200,
                headers={
                    "ETag": '"v2"',
                    "Accept-Ranges": "bytes",
                    "Content-Length": str(len(police_zip)),
                },
            )
        seen_if_match.append(request.headers.get("If-Match"))
        match = range_re.fullmatch(request.headers["Range"])
        assert match is not None
        start, end = int(match.group(1)), min(int(match.group(2)), len(police_zip) - 1)
        chunk = police_zip[start : end + 1]
        return httpx.Response(
            206,
            content=chunk,
            headers={
                "ETag": '"v1"',
                "Content-Range": f"bytes {start}-{end}/{len(police_zip)}",
                "Content-Length": str(len(chunk)),
            },
        )

    police_cache = tmp_path / "police_mismatch_cache"
    with (
        httpx.Client(transport=httpx.MockTransport(police_mismatch_handler)) as client,
        pytest.raises(CrimeSourceError, match="ETag mismatch"),
    ):
        _fetch_remote_police_csvs(
            "https://data.police.uk/data/archive/latest.zip",
            months=12,
            cache_dir=police_cache,
            client=client,
        )
    assert seen_if_match == ['"v2"']
    assert not (police_cache / "police").exists()

    # (b) Police: HEAD returns strong ETag "v2", GET Range returns HTTP 412.
    def police_412_handler(request: httpx.Request) -> httpx.Response:
        if request.method == "HEAD":
            return httpx.Response(
                200,
                headers={
                    "ETag": '"v2"',
                    "Accept-Ranges": "bytes",
                    "Content-Length": str(len(police_zip)),
                },
            )
        assert request.headers.get("If-Match") == '"v2"'
        return httpx.Response(412)

    police_412_cache = tmp_path / "police_412_cache"
    with (
        httpx.Client(transport=httpx.MockTransport(police_412_handler)) as client,
        pytest.raises(CrimeSourceError, match="HTTP 412"),
    ):
        _fetch_remote_police_csvs(
            "https://data.police.uk/data/archive/latest.zip",
            months=12,
            cache_dir=police_412_cache,
            client=client,
        )
    assert not (police_412_cache / "police").exists()

    # (c) Police: weak ETag omits If-Match, still catches W/"v2" vs W/"v1".
    weak_if_match: list[str | None] = []

    def police_weak_handler(request: httpx.Request) -> httpx.Response:
        if request.method == "HEAD":
            return httpx.Response(
                200,
                headers={
                    "ETag": 'W/"v2"',
                    "Accept-Ranges": "bytes",
                    "Content-Length": str(len(police_zip)),
                },
            )
        weak_if_match.append(request.headers.get("If-Match"))
        match = range_re.fullmatch(request.headers["Range"])
        assert match is not None
        start, end = int(match.group(1)), min(int(match.group(2)), len(police_zip) - 1)
        chunk = police_zip[start : end + 1]
        return httpx.Response(
            206,
            content=chunk,
            headers={
                "ETag": 'W/"v1"',
                "Content-Range": f"bytes {start}-{end}/{len(police_zip)}",
                "Content-Length": str(len(chunk)),
            },
        )

    weak_cache = tmp_path / "police_weak_cache"
    with (
        httpx.Client(transport=httpx.MockTransport(police_weak_handler)) as client,
        pytest.raises(CrimeSourceError, match="ETag mismatch"),
    ):
        _fetch_remote_police_csvs(
            "https://data.police.uk/data/archive/latest.zip",
            months=12,
            cache_dir=weak_cache,
            client=client,
        )
    assert weak_if_match == [None]
    assert not (weak_cache / "police").exists()

    # (d) Population: HEAD returns ETag "v2", GET returns ETag "v1" and 412,
    # plus Last-Modified mismatch; none write or publish a cache file.
    pop_bytes = _ts001_zip(tmp_path / "src_ts001.zip", {"E01000001": 1500}).read_bytes()
    pop_url = "https://nomis.example.test/census2021-ts001.zip"

    pop_if_match: list[str | None] = []

    def pop_mismatch_handler(request: httpx.Request) -> httpx.Response:
        if request.method == "HEAD":
            return httpx.Response(
                200,
                headers={"ETag": '"v2"', "Content-Length": str(len(pop_bytes))},
            )
        pop_if_match.append(request.headers.get("If-Match"))
        return httpx.Response(
            200,
            content=pop_bytes,
            headers={"ETag": '"v1"', "Content-Length": str(len(pop_bytes))},
        )

    pop_cache = tmp_path / "pop_mismatch_cache"
    with (
        httpx.Client(transport=httpx.MockTransport(pop_mismatch_handler)) as client,
        pytest.raises(CrimeSourceError, match="ETag mismatch"),
    ):
        load_lsoa_population(pop_url, cache_dir=pop_cache, client=client)
    assert pop_if_match == ['"v2"']
    assert not (pop_cache / "population").exists()

    def pop_lm_mismatch_handler(request: httpx.Request) -> httpx.Response:
        if request.method == "HEAD":
            return httpx.Response(
                200,
                headers={
                    "Last-Modified": "Thu, 22 Oct 2026 07:00:00 GMT",
                    "Content-Length": str(len(pop_bytes)),
                },
            )
        assert request.headers.get("If-Match") is None
        return httpx.Response(
            200,
            content=pop_bytes,
            headers={
                "Last-Modified": "Wed, 21 Oct 2026 07:00:00 GMT",
                "Content-Length": str(len(pop_bytes)),
            },
        )

    pop_lm_cache = tmp_path / "pop_lm_cache"
    with (
        httpx.Client(transport=httpx.MockTransport(pop_lm_mismatch_handler)) as client,
        pytest.raises(CrimeSourceError, match="Last-Modified mismatch"),
    ):
        load_lsoa_population(pop_url, cache_dir=pop_lm_cache, client=client)
    assert not (pop_lm_cache / "population").exists()

    def pop_412_handler(request: httpx.Request) -> httpx.Response:
        if request.method == "HEAD":
            return httpx.Response(
                200,
                headers={"ETag": '"v2"', "Content-Length": str(len(pop_bytes))},
            )
        assert request.headers.get("If-Match") == '"v2"'
        return httpx.Response(412)

    pop_412_cache = tmp_path / "pop_412_cache"
    with (
        httpx.Client(transport=httpx.MockTransport(pop_412_handler)) as client,
        pytest.raises(CrimeSourceError, match="HTTP 412"),
    ):
        load_lsoa_population(pop_url, cache_dir=pop_412_cache, client=client)
    assert not (pop_412_cache / "population").exists()


def test_load_lsoa_population_rejects_conflicting_duplicates_allows_identical(
    tmp_path: Path,
) -> None:
    """Reject conflicting duplicate LSOA populations; collapse identicals."""
    conflict_csv = tmp_path / "conflict_pop.csv"
    conflict_csv.write_text(
        "date,geography,geography code,Residence type: Total; measures: Value\n"
        "2021,Camden 001A,E01000001,1500\n"
        "2021,Camden 001A, e01000001 ,1600\n",
        encoding="utf-8",
    )
    with pytest.raises(
        ValueError,
        match="Conflicting duplicate population values for LSOA E01000001: "
        "1500 vs 1600",
    ):
        load_lsoa_population(conflict_csv)

    conflict_bytes = conflict_csv.read_bytes()

    def conflict_handler(request: httpx.Request) -> httpx.Response:
        if request.method == "HEAD":
            return httpx.Response(
                200, headers={"Content-Length": str(len(conflict_bytes))}
            )
        return httpx.Response(200, content=conflict_bytes)

    with (
        httpx.Client(transport=httpx.MockTransport(conflict_handler)) as client,
        pytest.raises(
            CrimeSourceError,
            match="Conflicting duplicate population values for LSOA E01000001",
        ),
    ):
        load_lsoa_population(
            "https://nomis.example.test/conflict.csv",
            client=client,
        )

    identical_csv = tmp_path / "identical_pop.csv"
    identical_csv.write_text(
        "date,geography,geography code,Residence type: Total; measures: Value\n"
        "2021,Camden 001A,E01000001,1500\n"
        "2021,Camden 001A, e01000001 ,1500\n",
        encoding="utf-8",
    )
    assert load_lsoa_population(identical_csv) == {"E01000001": 1500}


def test_lcmc_year_month_bounds_match_web_decoder(tmp_path: Path) -> None:
    """Enforce 2000-01..=2999-12 year-month bounds across codec and remote."""
    assert encode_year_month(2000, 1) == LCMC_MIN_YEAR_MONTH == 24_000
    assert encode_year_month(2999, 12) == LCMC_MAX_YEAR_MONTH == 35_999
    assert decode_year_month(LCMC_MIN_YEAR_MONTH) == (2000, 1)
    assert decode_year_month(LCMC_MAX_YEAR_MONTH) == (2999, 12)

    for bad_y, bad_m in ((1999, 12), (3000, 1)):
        with pytest.raises(ValueError, match="2000-01..=2999-12"):
            encode_year_month(bad_y, bad_m)
    for bad_code in (LCMC_MIN_YEAR_MONTH - 1, LCMC_MAX_YEAR_MONTH + 1):
        with pytest.raises(ValueError, match="Invalid LCMC latest_year_month"):
            decode_year_month(bad_code)

    # Boundary tables serialize and parse cleanly.
    for valid_ym in (LCMC_MIN_YEAR_MONTH, LCMC_MAX_YEAR_MONTH):
        kwargs = _valid_table_kwargs()
        kwargs["latest_year_month"] = valid_ym
        table = CrimeTable(**kwargs)
        assert parse_crime_binary(serialize_crime_binary(table)) == table

    # Out-of-range year-months rejected by serialize and parse.
    valid_bytes = bytearray(serialize_crime_binary(CrimeTable(**_valid_table_kwargs())))
    for bad_ym in (LCMC_MIN_YEAR_MONTH - 1, LCMC_MAX_YEAR_MONTH + 1):
        kwargs = _valid_table_kwargs()
        kwargs["latest_year_month"] = bad_ym
        with pytest.raises(ValueError, match="Invalid LCMC latest_year_month"):
            serialize_crime_binary(CrimeTable(**kwargs))

        corrupted = bytearray(valid_bytes)
        struct.pack_into("<H", corrupted, 14, bad_ym)
        with pytest.raises(ValueError, match="Invalid LCMC latest_year_month"):
            parse_crime_binary(bytes(corrupted))

        # Empty table with non-zero out-of-range latest_year_month is rejected.
        empty_bad = CRIME_BIN_HEADER_STRUCT.pack(b"LCMC", 1, 0, 0, 0, bad_ym)
        with pytest.raises(ValueError, match="Invalid LCMC latest_year_month"):
            parse_crime_binary(empty_bad)

    # Remote police archives with 9999-10 or 0000-10 raise CrimeSourceError.
    pt = (51.5000, -0.1000)
    pop_zip = _ts001_zip(tmp_path / "ts001.zip", {"E01000001": 1500, "E01000002": 1500})
    for bad_ym_str in ("9999-10", "0000-10"):
        bad_ym_buf = io.BytesIO()
        with zipfile.ZipFile(bad_ym_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr(
                f"{bad_ym_str}/{bad_ym_str}-metropolitan-street.csv",
                _police_csv([(bad_ym_str, "E01000001", pt[0], pt[1], "Burglary")]),
            )
            zf.writestr(
                f"{bad_ym_str}/{bad_ym_str}-city-of-london-street.csv",
                _police_csv(
                    [(bad_ym_str, "E01000002", pt[0], pt[1], "Robbery")],
                    reported_by="City of London Police",
                    lsoa_name="City of London 001A",
                ),
            )
        archive_url = f"https://s3.example.test/archive/{bad_ym_str}.zip"
        transport, _, _ = _make_range_zip_transport(
            bad_ym_buf.getvalue(), target_url=archive_url
        )
        with (
            httpx.Client(transport=transport, follow_redirects=True) as client,
            pytest.raises(CrimeSourceError, match="2000-01..=2999-12"),
        ):
            load_crime_inputs(
                police_source=archive_url,
                population_source=pop_zip,
                months=12,
                client=client,
            )


def test_exact_half_tie_rounds_to_zero_for_subcategories_and_floors_residential(
    tmp_path: Path,
) -> None:
    """Round exact 0.5 tie to 0 for subcategories/total; floor residential at 1."""
    pt = (51.5000, -0.1000)
    pop_zip = _ts001_zip(tmp_path / "ts001.zip", {"E01000001": 10_000})

    # 24 calendar months, 10,000 residents, 1 vehicle crime:
    # annualised x10 = 1 * 120_000 / (24 * 10_000) = 0.5 exactly.
    rows: list[tuple[str, str, float | str, float | str, str]] = [
        ("2026-10", "E01000001", pt[0], pt[1], "Vehicle crime")
    ]
    for idx in range(23):
        ym_idx = (2026 * 12 + 9) - 1 - idx
        y, m = ym_idx // 12, (ym_idx % 12) + 1
        rows.append((f"{y:04d}-{m:02d}", "E01999999", 51.0, 0.0, "Burglary"))

    csv_path = tmp_path / "half_tie.csv"
    csv_path.write_bytes(_police_csv(rows))

    table, _ = build_crime_table(
        target_hexes=[_hex(*pt)],
        police_source=csv_path,
        population_source=pop_zip,
        months=24,
    )
    assert table.months_covered == 24
    assert table.vehicle_rate_x10 == (0,)
    assert table.total_rate_x10 == (0,)
    assert table.residential_rate_x10 == (1,)
    assert table.percentile_rank == (100,)


def test_ignored_range_200_during_head_without_length_downloads_archive_once(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Stream 200 OK probe to disk once (1x bytes) when HEAD lacks length."""
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "2026-10/2026-10-metropolitan-street.csv",
            _police_csv([("2026-10", "E01000001", 51.5, -0.1, "Burglary")]),
        )
        zf.writestr(
            "2026-10/2026-10-city-of-london-street.csv",
            _police_csv(
                [("2026-10", "E01000002", 51.51, -0.09, "Robbery")],
                reported_by="City of London Police",
                lsoa_name="City of London 001A",
            ),
        )
    zip_bytes = buf.getvalue()

    transport, log, stats = _make_range_zip_transport(
        zip_bytes,
        support_range=False,
        omit_head_length=True,
        etag='"single-download-v1"',
    )
    cache_dir = tmp_path / "single_download_cache"
    with httpx.Client(transport=transport, follow_redirects=True) as client:
        payloads = _fetch_remote_police_csvs(
            "https://s3.example.test/archive/2026-10.zip",
            months=12,
            cache_dir=cache_dir,
            client=client,
        )

    assert len(payloads) == 2
    assert stats["bytes_transferred"] == len(zip_bytes)
    assert sum(1 for method, _, _ in log if method == "GET") == 1
    assert list(tmp_path.glob("crime-zip-*")) == []


def test_local_blank_crime_type_raises_value_error_with_remote_population(
    tmp_path: Path,
) -> None:
    """Raise ValueError (not CrimeSourceError) for local blank Crime type."""
    pt = (51.5308, -0.1238)
    pop_bytes = _ts001_zip(tmp_path / "ts001.zip", {"E01000950": 1500}).read_bytes()

    def pop_handler(request: httpx.Request) -> httpx.Response:
        if request.method == "HEAD":
            return httpx.Response(200, headers={"Content-Length": str(len(pop_bytes))})
        return httpx.Response(200, content=pop_bytes)

    blank_type_csv = tmp_path / "blank_crime_type.csv"
    blank_type_csv.write_bytes(
        _police_csv([("2026-10", "E01000950", pt[0], pt[1], "")])
    )
    with (
        httpx.Client(transport=httpx.MockTransport(pop_handler)) as client,
        pytest.raises(
            ValueError,
            match="Police crime source contains no rows with a valid Crime type",
        ),
    ):
        build_crime_table(
            target_hexes=[_hex(*pt)],
            police_source=blank_type_csv,
            population_source="https://nomis.example.test/census2021-ts001.zip",
            months=12,
            client=client,
        )


def test_malformed_remote_population_empty_targets_and_preloaded_inputs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Cover malformed remote pop, empty targets, and preloaded_inputs reuse."""

    # (a) Malformed remote population CSV and ZIP raise CrimeSourceError.
    def bad_csv_handler(request: httpx.Request) -> httpx.Response:
        body = b"col_a,col_b\n1,2\n"
        if request.method == "HEAD":
            return httpx.Response(200, headers={"Content-Length": str(len(body))})
        return httpx.Response(200, content=body)

    with (
        httpx.Client(transport=httpx.MockTransport(bad_csv_handler)) as client,
        pytest.raises(CrimeSourceError, match="LSOA code and population columns"),
    ):
        load_lsoa_population("https://nomis.example.test/bad.csv", client=client)

    def bad_zip_handler(request: httpx.Request) -> httpx.Response:
        body = b"not-a-valid-zip"
        if request.method == "HEAD":
            return httpx.Response(200, headers={"Content-Length": str(len(body))})
        return httpx.Response(200, content=body)

    with (
        httpx.Client(transport=httpx.MockTransport(bad_zip_handler)) as client,
        pytest.raises(CrimeSourceError, match="Failed to load remote population"),
    ):
        load_lsoa_population("https://nomis.example.test/bad.zip", client=client)

    # (b) Empty target_hexes returns empty snapshot without touching sources.
    calls: list[str] = []

    def fail_if_called(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        raise AssertionError(f"Unexpected HTTP request to {request.url}")

    with httpx.Client(transport=httpx.MockTransport(fail_if_called)) as no_call_client:
        empty_table, empty_stats = build_crime_table(
            target_hexes=(),
            police_source="https://unreachable.example.test/latest.zip",
            population_source="https://unreachable.example.test/ts001.zip",
            client=no_call_client,
        )
        assert empty_table == CrimeTable.empty()
        assert empty_stats == {
            "direct_hexes": 0,
            "fallback_hexes": 0,
            "high_footfall_hexes": 0,
            "matched_lsoas": 0,
        }

        empty_out = tmp_path / "empty_crime.bin"
        empty_res = build_crime_snapshot(
            out_path=empty_out,
            target_hexes=(),
            police_source="https://unreachable.example.test/latest.zip",
            population_source="https://unreachable.example.test/ts001.zip",
            client=no_call_client,
        )
        assert empty_res.table == CrimeTable.empty()
        assert empty_res.bytes_written == CRIME_BIN_HEADER_SIZE
        assert read_crime_bin(empty_out) == CrimeTable.empty()
    assert calls == []

    # (c) preloaded_inputs matches direct output byte-for-byte with no reload.
    pt1 = (51.5000, -0.1000)
    pt2 = (51.5200, -0.0800)
    pop_zip = _ts001_zip(tmp_path / "ts001.zip", {"E01000001": 1500, "E01000002": 2200})
    police_csv = tmp_path / "street.csv"
    police_csv.write_bytes(
        _police_csv(
            [
                ("2026-09", "E01000001", pt1[0], pt1[1], "Burglary"),
                ("2026-10", "E01000002", pt2[0], pt2[1], "Vehicle crime"),
            ]
        )
    )
    hexes = [_hex(*pt1), _hex(*pt2)]

    direct_out = tmp_path / "direct_crime.bin"
    direct_res = build_crime_snapshot(
        out_path=direct_out,
        target_hexes=hexes,
        police_source=police_csv,
        population_source=pop_zip,
        months=12,
    )
    preloaded = load_crime_inputs(
        police_source=police_csv,
        population_source=pop_zip,
        months=12,
    )

    preloaded_out = tmp_path / "preloaded_crime.bin"
    monkeypatch.setattr(
        crime,
        "load_crime_inputs",
        lambda **_: pytest.fail("Reloaded the London inputs"),
    )
    preloaded_res = build_crime_snapshot(
        out_path=preloaded_out,
        target_hexes=hexes,
        police_source=police_csv,
        population_source=pop_zip,
        months=12,
        preloaded_inputs=preloaded,
    )
    assert preloaded_out.read_bytes() == direct_out.read_bytes()
    assert preloaded_res.table == direct_res.table


def test_rate_u16_max_saturation_clamp(tmp_path: Path) -> None:
    """Clamp extreme annualised rates cleanly at U16_MAX (65535)."""
    pt = (51.5000, -0.1000)
    pop_zip = _ts001_zip(tmp_path / "ts001.zip", {"E01000001": 10})
    # 60 burglaries in 1 month for pop 10 -> 720,000 tenths > 65535.
    rows = [("2026-10", "E01000001", pt[0], pt[1], "Burglary") for _ in range(60)]
    csv_path = tmp_path / "extreme.csv"
    csv_path.write_bytes(_police_csv(rows))

    table, _ = build_crime_table(
        target_hexes=[_hex(*pt)],
        police_source=csv_path,
        population_source=pop_zip,
        months=12,
    )
    assert table.residential_rate_x10 == (65535,)
    assert table.total_rate_x10 == (65535,)
    assert table.burglary_robbery_rate_x10 == (65535,)
    assert parse_crime_binary(serialize_crime_binary(table)) == table


def test_nearest_lsoa_lookup_across_adjacent_longitude_grid_columns(
    tmp_path: Path,
) -> None:
    """Find fallback LSOAs in both dy=-1 and dy=+1 longitude grid columns."""
    # _GRID_LON_STEP_DEG is 0.02, so -0.1000 is an exact column boundary:
    # -0.1020 lies in gy=-6 while -0.0980 lies in gy=-5 (~277 m apart).
    west_pt = (51.5000, -0.1020)
    east_pt = (51.5000, -0.0980)
    h_west = _hex(*west_pt)
    h_east = _hex(*east_pt)
    assert h_west != h_east

    pop_zip = _ts001_zip(tmp_path / "ts001.zip", {"E01000001": 1000})

    # Case 1 (dy = -1): LSOA in gy=-6 serves fallback hex in gy=-5.
    west_csv = tmp_path / "west.csv"
    west_csv.write_bytes(
        _police_csv([("2026-10", "E01000001", west_pt[0], west_pt[1], "Burglary")])
    )
    table_e, stats_e = build_crime_table(
        target_hexes=[h_east],
        police_source=west_csv,
        population_source=pop_zip,
        months=12,
    )
    assert stats_e["fallback_hexes"] == 1
    assert table_e.residential_rate_x10 == (120,)

    # Case 2 (dy = +1): LSOA in gy=-5 serves fallback hex in gy=-6.
    east_csv = tmp_path / "east.csv"
    east_csv.write_bytes(
        _police_csv([("2026-10", "E01000001", east_pt[0], east_pt[1], "Burglary")])
    )
    table_w, stats_w = build_crime_table(
        target_hexes=[h_west],
        police_source=east_csv,
        population_source=pop_zip,
        months=12,
    )
    assert stats_w["fallback_hexes"] == 1
    assert table_w.residential_rate_x10 == (120,)


def test_nearest_lsoa_deterministic_code_tie_break(tmp_path: Path) -> None:
    """Break equidistant LSOA fallback ties deterministically by LSOA code."""
    c_lat, c_lon = 51.5030, -0.1000
    hex_lat, hex_lon = 51.5000, -0.1000
    cell = (5150, -5)
    # Reversed and forward bucket orders must both select E01000001.
    grid_rev = {cell: [("E01000002", c_lat, c_lon), ("E01000001", c_lat, c_lon)]}
    grid_fwd = {cell: [("E01000001", c_lat, c_lon), ("E01000002", c_lat, c_lon)]}
    assert _nearest_lsoa_within_radius(hex_lat, hex_lon, grid_rev) == "E01000001"
    assert _nearest_lsoa_within_radius(hex_lat, hex_lon, grid_fwd) == "E01000001"

    # End-to-end check: two LSOAs share identical centroid coords.
    pop_zip = _ts001_zip(tmp_path / "ts001.zip", {"E01000001": 1000, "E01000002": 1000})
    rows: list[tuple[str, str, float | str, float | str, str]] = [
        ("2026-10", "E01000002", c_lat, c_lon, "Burglary"),
        ("2026-10", "E01000002", c_lat, c_lon, "Burglary"),
        ("2026-10", "E01000002", c_lat, c_lon, "Burglary"),
        ("2026-10", "E01000001", c_lat, c_lon, "Burglary"),
    ]
    csv_path = tmp_path / "tie.csv"
    csv_path.write_bytes(_police_csv(rows))

    table, stats = build_crime_table(
        target_hexes=[_hex(hex_lat, hex_lon)],
        police_source=csv_path,
        population_source=pop_zip,
        months=12,
    )
    assert stats["fallback_hexes"] == 1
    # E01000001 (1 crime -> 120) wins over E01000002 (3 crimes -> 360).
    assert table.residential_rate_x10 == (120,)


def test_lsoa_centroid_uses_median_latitude_not_max_or_mean(
    tmp_path: Path,
) -> None:
    """Use median centroid so an outlier point cannot pull fallback radius."""
    pop_zip = _ts001_zip(tmp_path / "ts001.zip", {"E01000001": 1000})
    # Three points at lon=-0.1000: median lat is 51.5001, mean is 51.5050,
    # max is 51.5150.
    rows = [
        ("2026-10", "E01000001", 51.5000, -0.1000, "Burglary"),
        ("2026-10", "E01000001", 51.5001, -0.1000, "Burglary"),
        ("2026-10", "E01000001", 51.5150, -0.1000, "Burglary"),
    ]
    csv_path = tmp_path / "median_centroid.csv"
    csv_path.write_bytes(_police_csv(rows))

    # ~678 m south of median (<= 1 km from median, > 1 km from mean/max).
    h_near_median = _hex(51.4940, -0.1000)
    # ~1323 m north of median (> 1 km from median, <= 1 km from mean/max).
    h_near_outlier = _hex(51.5120, -0.1000)

    table, stats = build_crime_table(
        target_hexes=[h_near_median, h_near_outlier],
        police_source=csv_path,
        population_source=pop_zip,
        months=12,
    )
    assert stats["direct_hexes"] == 0
    assert stats["fallback_hexes"] == 1
    by_hex = {cell: idx for idx, cell in enumerate(table.hex_h3_indices)}
    assert table.residential_rate_x10[by_hex[h_near_median]] == 360
    assert table.residential_rate_x10[by_hex[h_near_outlier]] == 0


def test_local_police_missing_file_raises_oserror_before_remote_population(
    tmp_path: Path,
) -> None:
    """Fail with local OSError before touching a failing remote population."""
    http_calls: list[str] = []

    def failing_pop_handler(request: httpx.Request) -> httpx.Response:
        http_calls.append(str(request.url))
        return httpx.Response(500)

    with (
        httpx.Client(transport=httpx.MockTransport(failing_pop_handler)) as client,
        pytest.raises(FileNotFoundError),
    ):
        load_crime_inputs(
            police_source=tmp_path / "missing_local_police.csv",
            population_source="https://broken-pop.example.test/ts001.zip",
            months=12,
            client=client,
        )
    assert http_calls == []


def test_invalid_remote_url_raises_crime_source_error_and_cli_exits_1(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Wrap httpx.InvalidURL as CrimeSourceError and exit 1 cleanly in CLI."""
    bad_url = "https://example.test:abc/latest.zip"
    with pytest.raises(CrimeSourceError, match="Failed to load remote police"):
        _fetch_remote_police_csvs(
            bad_url,
            months=12,
            cache_dir=None,
            client=None,
        )

    with pytest.raises(CrimeSourceError, match="Failed to load remote population"):
        load_lsoa_population("https://example.test:abc/ts001.zip")

    pt = (51.5000, -0.1000)
    walks_bin = _make_walks_bin(tmp_path / "h3_walks.bin", [_hex(*pt)])
    pop_zip = _ts001_zip(tmp_path / "ts001.zip", {"E01000001": 1500})
    code = cli.main(
        [
            "crime",
            "build",
            "--walks",
            str(walks_bin),
            "--police-source",
            bad_url,
            "--population-source",
            str(pop_zip),
            "--out",
            str(tmp_path / "bad_url.bin"),
        ]
    )
    assert code == 1
    assert "error:" in capsys.readouterr().err


@pytest.mark.parametrize("validator_kind", ["weak_etag", "last_modified"])
@pytest.mark.parametrize("support_range", [True, False])
def test_remote_police_skips_cache_when_weak_validator_omitted_on_get(
    tmp_path: Path,
    validator_kind: str,
    support_range: bool,
) -> None:
    """Bypass police cache when HEAD lacks strong ETag and GET omits validator."""
    range_re = re.compile(r"^bytes=(\d+)-(\d+)$")

    def _build_zip(crime_type: str) -> bytes:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_STORED) as zf:
            zf.writestr(
                "2026-10/2026-10-metropolitan-street.csv",
                _police_csv([("2026-10", "E01000001", 51.5, -0.1, crime_type)]),
            )
            zf.writestr(
                "2026-10/2026-10-city-of-london-street.csv",
                _police_csv(
                    [("2026-10", "E01000002", 51.51, -0.09, "Robbery")],
                    reported_by="City of London Police",
                    lsoa_name="City of London 001A",
                ),
            )
        return buf.getvalue()

    zip_v1 = _build_zip("Burglary")
    zip_v2 = _build_zip("Robbery")
    active_zip = [zip_v1]
    seen_if_match: list[str | None] = []
    get_count = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal get_count
        current = active_zip[0]
        if request.method == "HEAD":
            headers = {"Content-Length": str(len(current))}
            if support_range:
                headers["Accept-Ranges"] = "bytes"
            if validator_kind == "weak_etag":
                headers["ETag"] = 'W/"v2"'
            else:
                headers["Last-Modified"] = "Thu, 22 Oct 2026 07:00:00 GMT"
            return httpx.Response(200, headers=headers)

        get_count += 1
        seen_if_match.append(request.headers.get("If-Match"))
        if not support_range:
            return httpx.Response(
                200,
                content=current,
                headers={"Content-Length": str(len(current))},
            )
        match = range_re.fullmatch(request.headers["Range"])
        assert match is not None
        start = int(match.group(1))
        end = min(int(match.group(2)), len(current) - 1)
        chunk = current[start : end + 1]
        return httpx.Response(
            206,
            content=chunk,
            headers={
                "Content-Range": f"bytes {start}-{end}/{len(current)}",
                "Content-Length": str(len(chunk)),
            },
        )

    cache_dir = tmp_path / f"cache_{validator_kind}_{support_range}"
    url = "https://data.police.uk/data/archive/latest.zip"
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        first = _fetch_remote_police_csvs(
            url, months=12, cache_dir=cache_dir, client=client
        )
        assert any(b"Burglary" in data for _, data in first)
        assert not (cache_dir / "police").exists()
        assert all(hdr is None for hdr in seen_if_match)

        first_gets = get_count
        active_zip[0] = zip_v2
        second = _fetch_remote_police_csvs(
            url, months=12, cache_dir=cache_dir, client=client
        )
        assert any(
            b"Robbery" in data for name, data in second if "metropolitan" in name
        )
        assert get_count > first_gets
        assert not (cache_dir / "police").exists()


@pytest.mark.parametrize("validator_kind", ["weak_etag", "last_modified"])
def test_remote_population_skips_cache_when_weak_validator_omitted_on_get(
    tmp_path: Path,
    validator_kind: str,
) -> None:
    """Bypass population cache when HEAD lacks strong ETag and GET omits it."""
    pop_v1 = _ts001_zip(tmp_path / "pop_v1.zip", {"E01000001": 1500}).read_bytes()
    pop_v2 = _ts001_zip(tmp_path / "pop_v2.zip", {"E01000001": 2200}).read_bytes()
    active_pop = [pop_v1]
    seen_if_match: list[str | None] = []
    get_count = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal get_count
        current = active_pop[0]
        if request.method == "HEAD":
            headers = {"Content-Length": str(len(current))}
            if validator_kind == "weak_etag":
                headers["ETag"] = 'W/"v2"'
            else:
                headers["Last-Modified"] = "Thu, 22 Oct 2026 07:00:00 GMT"
            return httpx.Response(200, headers=headers)
        get_count += 1
        seen_if_match.append(request.headers.get("If-Match"))
        return httpx.Response(
            200,
            content=current,
            headers={"Content-Length": str(len(current))},
        )

    cache_dir = tmp_path / f"pop_cache_{validator_kind}"
    url = "https://nomis.example.test/census2021-ts001.zip"
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        assert load_lsoa_population(url, cache_dir=cache_dir, client=client) == {
            "E01000001": 1500
        }
        assert seen_if_match == [None]
        assert not (cache_dir / "population").exists()

        active_pop[0] = pop_v2
        assert load_lsoa_population(url, cache_dir=cache_dir, client=client) == {
            "E01000001": 2200
        }
        assert get_count == 2
        assert not (cache_dir / "population").exists()


def test_generic_csv_month_with_only_blank_crime_type_is_rejected(
    tmp_path: Path,
) -> None:
    """Reject trailing months with zero valid Crime type rows."""
    pt = (51.5000, -0.1000)
    pop_zip = _ts001_zip(tmp_path / "ts001.zip", {"E01000001": 1000})

    # September burglary (rate 120 x10 over 1 month) plus an October row with
    # blank Crime type must raise ValueError instead of halving rate to 60.
    csv_path = tmp_path / "mixed_blank_month.csv"
    csv_path.write_bytes(
        _police_csv(
            [
                ("2026-09", "E01000001", pt[0], pt[1], "Burglary"),
                ("2026-10", "E01000001", pt[0], pt[1], ""),
            ]
        )
    )
    with pytest.raises(
        ValueError,
        match="selected months with no valid Crime type rows: 2026-10",
    ):
        build_crime_table(
            target_hexes=[_hex(*pt)],
            police_source=csv_path,
            population_source=pop_zip,
            months=12,
        )

    # Confirm the same defect raises ValueError even with remote population.
    pop_bytes = pop_zip.read_bytes()

    def pop_handler(request: httpx.Request) -> httpx.Response:
        if request.method == "HEAD":
            return httpx.Response(200, headers={"Content-Length": str(len(pop_bytes))})
        return httpx.Response(200, content=pop_bytes)

    with (
        httpx.Client(transport=httpx.MockTransport(pop_handler)) as client,
        pytest.raises(
            ValueError,
            match="selected months with no valid Crime type rows: 2026-10",
        ),
    ):
        load_crime_inputs(
            police_source=csv_path,
            population_source="https://nomis.example.test/census2021-ts001.zip",
            months=12,
            client=client,
        )


def test_generic_csv_month_with_only_blank_lsoa_code_is_rejected(
    tmp_path: Path,
) -> None:
    """Reject selected months whose rows all have blank LSOA code."""
    pt = (51.5000, -0.1000)
    pop_zip = _ts001_zip(
        tmp_path / "ts001.zip",
        {"E01000001": 1000, "E01000002": 1000},
    )
    expected_msg = (
        "Police crime source contains months with no valid LSOA code rows: 2026-10"
    )

    # September burglary plus an October row with blank LSOA code must raise
    # ValueError locally instead of halving the annualised rate.
    csv_path = tmp_path / "mixed_blank_lsoa_month.csv"
    csv_path.write_bytes(
        _police_csv(
            [
                ("2026-09", "E01000001", pt[0], pt[1], "Burglary"),
                ("2026-10", "", pt[0], pt[1], "Burglary"),
            ]
        )
    )
    with pytest.raises(ValueError, match=expected_msg):
        build_crime_table(
            target_hexes=[_hex(*pt)],
            police_source=csv_path,
            population_source=pop_zip,
            months=12,
        )

    # Remote population alone must not wrap a local police defect.
    pop_bytes = pop_zip.read_bytes()

    def pop_handler(request: httpx.Request) -> httpx.Response:
        if request.method == "HEAD":
            return httpx.Response(200, headers={"Content-Length": str(len(pop_bytes))})
        return httpx.Response(200, content=pop_bytes)

    with (
        httpx.Client(transport=httpx.MockTransport(pop_handler)) as client,
        pytest.raises(ValueError, match=expected_msg),
    ):
        load_crime_inputs(
            police_source=csv_path,
            population_source="https://nomis.example.test/census2021-ts001.zip",
            months=12,
            client=client,
        )

    # Remote police feed with an all-blank-LSOA month raises CrimeSourceError.
    remote_buf = io.BytesIO()
    with zipfile.ZipFile(remote_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "2026-09/2026-09-metropolitan-street.csv",
            _police_csv([("2026-09", "E01000001", pt[0], pt[1], "Burglary")]),
        )
        zf.writestr(
            "2026-09/2026-09-city-of-london-street.csv",
            _police_csv(
                [("2026-09", "E01000002", pt[0], pt[1], "Robbery")],
                reported_by="City of London Police",
                lsoa_name="City of London 001A",
            ),
        )
        zf.writestr(
            "2026-10/2026-10-metropolitan-street.csv",
            _police_csv([("2026-10", "", pt[0], pt[1], "Burglary")]),
        )
        zf.writestr(
            "2026-10/2026-10-city-of-london-street.csv",
            _police_csv(
                [("2026-10", "   ", pt[0], pt[1], "Robbery")],
                reported_by="City of London Police",
                lsoa_name="City of London 001A",
            ),
        )
    archive_url = "https://s3.example.test/archive/2026-10-blank-lsoa.zip"
    transport, _, _ = _make_range_zip_transport(
        remote_buf.getvalue(), target_url=archive_url
    )
    with (
        httpx.Client(transport=transport, follow_redirects=True) as client,
        pytest.raises(CrimeSourceError, match=expected_msg),
    ):
        load_crime_inputs(
            police_source=archive_url,
            population_source=pop_zip,
            months=12,
            client=client,
        )


def test_local_blank_lsoa_code_raises_value_error_with_remote_population(
    tmp_path: Path,
) -> None:
    """Raise ValueError (not CrimeSourceError) for local blank LSOA code."""
    pt = (51.5308, -0.1238)
    pop_bytes = _ts001_zip(tmp_path / "ts001.zip", {"E01000950": 1500}).read_bytes()

    def pop_handler(request: httpx.Request) -> httpx.Response:
        if request.method == "HEAD":
            return httpx.Response(200, headers={"Content-Length": str(len(pop_bytes))})
        return httpx.Response(200, content=pop_bytes)

    blank_lsoa_csv = tmp_path / "blank_lsoa.csv"
    blank_lsoa_csv.write_bytes(
        _police_csv(
            [
                ("2026-10", "", pt[0], pt[1], "Burglary"),
                ("2026-10", "   ", pt[0], pt[1], "Robbery"),
            ]
        )
    )
    with (
        httpx.Client(transport=httpx.MockTransport(pop_handler)) as client,
        pytest.raises(
            ValueError,
            match="Police crime source contains no rows with a valid LSOA code",
        ),
    ):
        load_crime_inputs(
            police_source=blank_lsoa_csv,
            population_source="https://nomis.example.test/census2021-ts001.zip",
            months=12,
            client=client,
        )


def test_local_corrupt_archives_and_malformed_csv_raise_value_error(
    tmp_path: Path,
) -> None:
    """Translate local BadZipFile/zlib/Polars errors into ValueError."""
    pop_zip = _ts001_zip(tmp_path / "valid_ts001.zip", {"E01000001": 1500})

    # 1. Corrupt local police ZIP (non-ZIP bytes and corrupt DEFLATE stream).
    bad_police_zip = tmp_path / "bad_police.zip"
    bad_police_zip.write_bytes(b"not-a-zip-archive")
    with pytest.raises(ValueError, match="Invalid local police ZIP archive"):
        load_crime_inputs(
            police_source=bad_police_zip,
            population_source=pop_zip,
            months=12,
        )

    valid_police_buf = io.BytesIO()
    with zipfile.ZipFile(valid_police_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "2026-10/2026-10-metropolitan-street.csv",
            _police_csv([("2026-10", "E01000001", 51.5, -0.1, "Burglary")]),
        )
        zf.writestr(
            "2026-10/2026-10-city-of-london-street.csv",
            _police_csv(
                [("2026-10", "E01000002", 51.51, -0.09, "Robbery")],
                reported_by="City of London Police",
                lsoa_name="City of London 001A",
            ),
        )
    corrupt_deflate_police = tmp_path / "corrupt_deflate_police.zip"
    corrupt_deflate_police.write_bytes(
        _corrupt_zip_deflate_payload(
            valid_police_buf.getvalue(), "2026-10/2026-10-metropolitan-street.csv"
        )
    )
    with pytest.raises(ValueError, match="Corrupt deflate stream"):
        load_crime_inputs(
            police_source=corrupt_deflate_police,
            population_source=pop_zip,
            months=12,
        )

    bad_utf8_police = tmp_path / "bad_utf8_police.csv"
    bad_utf8_police.write_bytes(b"\xff\xfeinvalid-utf8\n\x80\x81\n")
    with pytest.raises(ValueError, match="Invalid local police crime source"):
        load_crime_inputs(
            police_source=bad_utf8_police,
            population_source=pop_zip,
            months=12,
        )

    # 2. Corrupt local population ZIP (non-ZIP bytes and corrupt DEFLATE).
    bad_pop_zip = tmp_path / "bad_pop.zip"
    bad_pop_zip.write_bytes(b"not-a-zip-archive")
    with pytest.raises(ValueError, match="Invalid local population source"):
        load_lsoa_population(bad_pop_zip)

    corrupt_deflate_pop = tmp_path / "corrupt_deflate_pop.zip"
    corrupt_deflate_pop.write_bytes(
        _corrupt_zip_deflate_payload(pop_zip.read_bytes(), "census2021-ts001-lsoa.csv")
    )
    with pytest.raises(ValueError, match="Corrupt deflate stream"):
        load_lsoa_population(corrupt_deflate_pop)

    # 3. Malformed local population CSV (extra column -> Polars ComputeError).
    ragged_pop_csv = tmp_path / "ragged_pop.csv"
    ragged_pop_csv.write_text(
        "date,geography,geography code,Residence type: Total; measures: Value\n"
        "2021,Camden 001A,E01000001,1500,EXTRA_COL\n",
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="Invalid local population source"):
        load_lsoa_population(ragged_pop_csv)

    # 4. Genuine missing local file still propagates FileNotFoundError (OSError).
    with pytest.raises(FileNotFoundError):
        load_lsoa_population(tmp_path / "missing_pop.csv")


class _PartialThenReadErrorStream(httpx.SyncByteStream):
    """Yield one partial byte chunk then raise httpx.ReadError mid-body."""

    def __init__(self, partial: bytes) -> None:
        self._partial = partial

    def __iter__(self) -> Iterator[bytes]:
        yield self._partial
        raise httpx.ReadError("simulated mid-body read error")


@pytest.mark.parametrize("support_range", [True, False])
@pytest.mark.parametrize("failure_mode", ["http_503", "mid_body_read_error"])
@pytest.mark.parametrize("exhaust", [False, True])
def test_stream_range_or_spool_retries_and_cleans_up_temp_files(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    support_range: bool,
    failure_mode: str,
    exhaust: bool,
) -> None:
    """Retry 503 and mid-body ReadError in _stream_range_or_spool cleanly."""
    spool_tmp = tmp_path / "spool_tmp"
    spool_tmp.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(spool_tmp))
    sleeps: list[float] = []
    monkeypatch.setattr("commute_etl.crime.time.sleep", sleeps.append)

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_STORED) as zf:
        zf.writestr(
            "2026-10/2026-10-metropolitan-street.csv",
            _police_csv([("2026-10", "E01000001", 51.5, -0.1, "Burglary")]),
        )
        zf.writestr(
            "2026-10/2026-10-city-of-london-street.csv",
            _police_csv(
                [("2026-10", "E01000002", 51.51, -0.09, "Robbery")],
                reported_by="City of London Police",
                lsoa_name="City of London 001A",
            ),
        )
    zip_bytes = buf.getvalue()
    range_re = re.compile(r"^bytes=(\d+)-(\d+)$")
    get_attempts = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal get_attempts
        if request.method == "HEAD":
            headers = {
                "ETag": '"retry-police-v1"',
                "Content-Length": str(len(zip_bytes)),
            }
            if support_range:
                headers["Accept-Ranges"] = "bytes"
            return httpx.Response(200, headers=headers)

        get_attempts += 1
        should_fail = exhaust or get_attempts == 1
        if should_fail:
            if failure_mode == "http_503":
                return httpx.Response(503, headers={"Retry-After": "0"})
            if support_range:
                return httpx.Response(
                    206,
                    headers={
                        "ETag": '"retry-police-v1"',
                        "Content-Range": f"bytes 0-15/{len(zip_bytes)}",
                    },
                    stream=_PartialThenReadErrorStream(zip_bytes[:8]),
                )
            return httpx.Response(
                200,
                headers={"ETag": '"retry-police-v1"'},
                stream=_PartialThenReadErrorStream(zip_bytes[: len(zip_bytes) // 2]),
            )

        if not support_range:
            return httpx.Response(
                200,
                content=zip_bytes,
                headers={"ETag": '"retry-police-v1"'},
            )
        match = range_re.fullmatch(request.headers["Range"])
        assert match is not None
        start = int(match.group(1))
        end = min(int(match.group(2)), len(zip_bytes) - 1)
        chunk = zip_bytes[start : end + 1]
        return httpx.Response(
            206,
            content=chunk,
            headers={
                "ETag": '"retry-police-v1"',
                "Content-Range": f"bytes {start}-{end}/{len(zip_bytes)}",
                "Content-Length": str(len(chunk)),
            },
        )

    url = "https://s3.example.test/archive/2026-10.zip"
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        if exhaust:
            with pytest.raises(CrimeSourceError):
                _fetch_remote_police_csvs(url, months=12, cache_dir=None, client=client)
            assert get_attempts == 4
            assert len(sleeps) == 3
        else:
            payloads = _fetch_remote_police_csvs(
                url, months=12, cache_dir=None, client=client
            )
            assert len(payloads) == 2
            assert len(sleeps) == 1
    assert list(spool_tmp.glob("crime-zip-*")) == []


@pytest.mark.parametrize("failure_mode", ["http_503", "mid_body_read_error"])
@pytest.mark.parametrize("exhaust", [False, True])
def test_download_verified_to_file_retries_and_cleans_up_temp_files(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    failure_mode: str,
    exhaust: bool,
) -> None:
    """Retry 503 and mid-body ReadError in _download_verified_to_file."""
    pop_tmp = tmp_path / "pop_tmp"
    pop_tmp.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(pop_tmp))
    sleeps: list[float] = []
    monkeypatch.setattr("commute_etl.crime.time.sleep", sleeps.append)

    pop_bytes = _ts001_zip(tmp_path / "ts001.zip", {"E01000001": 1500}).read_bytes()
    get_attempts = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal get_attempts
        headers = {
            "ETag": '"retry-pop-v1"',
            "Content-Length": str(len(pop_bytes)),
        }
        if request.method == "HEAD":
            return httpx.Response(200, headers=headers)
        get_attempts += 1
        should_fail = exhaust or get_attempts == 1
        if should_fail:
            if failure_mode == "http_503":
                return httpx.Response(503, headers={"Retry-After": "0"})
            return httpx.Response(
                200,
                headers={"ETag": '"retry-pop-v1"'},
                stream=_PartialThenReadErrorStream(pop_bytes[: len(pop_bytes) // 2]),
            )
        return httpx.Response(200, content=pop_bytes, headers=headers)

    cache_dir = tmp_path / "cache"
    url = "https://nomis.example.test/census2021-ts001.zip"
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        if exhaust:
            with pytest.raises(CrimeSourceError):
                load_lsoa_population(url, cache_dir=cache_dir, client=client)
            assert get_attempts == 4
            assert len(sleeps) == 3
            assert not (cache_dir / "population").exists()
        else:
            assert load_lsoa_population(url, cache_dir=cache_dir, client=client) == {
                "E01000001": 1500
            }
            assert get_attempts == 2
            assert len(sleeps) == 1
            assert len(list((cache_dir / "population").glob("*.zip"))) == 1
            assert list((cache_dir / "population").glob("*.tmp")) == []
    assert list(pop_tmp.glob("crime-pop-*")) == []
    assert list(pop_tmp.glob("crime-zip-*")) == []


@pytest.mark.parametrize(
    ("case", "expected_match"),
    [
        ("too_many_hexes", "exceeding LCMC maximum"),
        ("invalid_h3_cell", "Invalid H3 Res-9 cell"),
        ("months_lt_1", "months must be an integer >= 1"),
        ("both_walks_and_targets", "Cannot specify both walks_path and target_hexes"),
        ("neither_walks_nor_targets", "Provide either walks_path or target_hexes"),
        ("same_bin_and_parquet", "Binary and Parquet output paths must be different"),
        ("out_path_is_dir", "Crime output path is a directory"),
    ],
)
def test_crime_input_guards_raise_value_error(
    tmp_path: Path,
    case: str,
    expected_match: str,
) -> None:
    """Validate all 7 build_crime_table and build_crime_snapshot input guards."""
    valid_hex = _hex(51.5000, -0.1000)
    walks_bin = tmp_path / "h3_walks.bin"
    out_bin = tmp_path / "crime.bin"
    existing_dir = tmp_path / "existing_out_dir"
    existing_dir.mkdir()

    with pytest.raises(ValueError, match=expected_match):
        if case == "too_many_hexes":
            build_crime_table(target_hexes=range(MAX_HEXES + 1))
        elif case == "invalid_h3_cell":
            build_crime_table(target_hexes=[12345])
        elif case == "months_lt_1":
            build_crime_table(target_hexes=[valid_hex], months=0)
        elif case == "both_walks_and_targets":
            build_crime_snapshot(
                out_path=out_bin,
                walks_path=walks_bin,
                target_hexes=[valid_hex],
            )
        elif case == "neither_walks_nor_targets":
            build_crime_snapshot(out_path=out_bin)
        elif case == "same_bin_and_parquet":
            build_crime_snapshot(
                out_path=out_bin,
                parquet_out_path=out_bin,
                target_hexes=[valid_hex],
            )
        elif case == "out_path_is_dir":
            build_crime_snapshot(
                out_path=existing_dir,
                target_hexes=[valid_hex],
            )
        else:
            raise AssertionError(f"Unhandled case: {case}")


def test_served_hexes_requires_positive_residential_rate_not_shoplifting_only(
    tmp_path: Path,
) -> None:
    """Count served_hexes from residential_rate_x10 > 0, matching web UI."""
    pt = (51.5150, -0.1410)
    pop_zip = _ts001_zip(tmp_path / "ts001.zip", {"E01000001": 1000})
    police_csv = tmp_path / "shoplifting_only.csv"
    police_csv.write_bytes(
        _police_csv(
            [
                ("2026-10", "E01000001", pt[0], pt[1], "Shoplifting"),
                ("2026-10", "E01000001", pt[0], pt[1], "Shoplifting"),
            ]
        )
    )

    out_bin = tmp_path / "shoplifting_crime.bin"
    res = build_crime_snapshot(
        out_path=out_bin,
        target_hexes=[_hex(*pt)],
        police_source=police_csv,
        population_source=pop_zip,
        months=12,
    )
    assert res.table.total_rate_x10 == (240,)
    assert res.table.residential_rate_x10 == (0,)
    assert res.table.percentile_rank == (0,)
    assert res.table.served_hexes == 0
    assert res.served_hexes == 0


_CAMDEN, _CITY = (51.5308, -0.1238), (51.5155, -0.0922)
_ST_ALBANS, _SEVENOAKS = (51.7517, -0.3363), (51.2724, 0.1909)
_MONTHS = [f"2025-{month:02}" for month in (11, 12)] + [
    f"2026-{month:02}" for month in range(1, 11)
]
_AREAS = {
    "E01000950": ("Camden 021A", 1500),
    "E01000001": ("City of London 001A", 1500),
    "E01023722": ("St Albans 001A", 1000),
    "E01024417": ("Sevenoaks 001A", 2000),
}


def _regional_sources(
    tmp_path: Path,
    crimes: dict[tuple[str, str], int],
    st_albans: tuple[float, float] = _ST_ALBANS,
) -> dict[str, Any]:
    """Write a national archive and matching populations.

    Args:
        tmp_path: Folder for both files.
        crimes: Burglaries by force and month, or by force and `*` for every
            month not listed. Leave out a force's month by setting 0.
        st_albans: Place where Hertfordshire's crimes are recorded.

    Returns:
        Source arguments for `build_crime_table`.
    """
    points = {
        "metropolitan": [("E01000950", _CAMDEN)],
        "city-of-london": [("E01000001", _CITY)],
        # Record one crime in Sevenoaks too, as real neighbours do.
        "hertfordshire": [("E01023722", st_albans), ("E01024417", _SEVENOAKS)],
        "kent": [("E01024417", _SEVENOAKS)],
        "cumbria": [("E01019999", (54.5, -3.0))],
    }
    reported_by = {
        "metropolitan": "Metropolitan Police Service",
        "city-of-london": "City of London Police",
    }
    police = tmp_path / "national.zip"
    with zipfile.ZipFile(police, "w") as archive:
        for month in _MONTHS:
            for force, ((lsoa, point), *strays) in points.items():
                count = crimes.get((force, month), crimes.get((force, "*"), 0))
                if not count:
                    continue
                rows = [(month, lsoa, *point, "Burglary")] * count
                rows += [(month, code, *at, "Burglary") for code, at in strays]
                archive.writestr(
                    f"{month}/{month}-{force}-street.csv",
                    _police_csv(
                        rows,
                        reported_by=reported_by.get(force, force),
                        lsoa_name=_AREAS.get(lsoa, ("Eden 001A", 0))[0],
                    ),
                )
    population = tmp_path / "population.csv"
    population.write_text(
        "date,geography,geography code,Residence type: Total; measures: Value\n"
        + "".join(f"2021,{name},{code},{n}\n" for code, (name, n) in _AREAS.items()),
        encoding="utf-8",
    )
    return {"police_source": police, "population_source": population}


_LONDON_CRIMES = {("metropolitan", "*"): 5, ("city-of-london", "*"): 10}
_TOWN_HEXES = [_hex(*point) for point in (_CAMDEN, _CITY, _ST_ALBANS, _SEVENOAKS)]


def _town_figures(
    sources: dict[str, Any], point: tuple[float, float], **kwargs: Any
) -> tuple[int, int]:
    """Return the residential rate and rank for the hex at `point`."""
    table, _ = build_crime_table(target_hexes=_TOWN_HEXES, **sources, **kwargs)
    index = table.hex_h3_indices.index(_hex(*point))
    return table.residential_rate_x10[index], table.percentile_rank[index]


def test_outside_london_uses_local_force_and_ranks_against_london(
    tmp_path: Path,
) -> None:
    """Add a town's own force without moving any London figure or rank."""
    town = {("hertfordshire", "*"): 5}
    before, after = tmp_path / "before", tmp_path / "after"
    before.mkdir()
    after.mkdir()
    london_only = _regional_sources(before, _LONDON_CRIMES)
    with_town = _regional_sources(after, _LONDON_CRIMES | town)

    for point in (_CAMDEN, _CITY):
        assert _town_figures(with_town, point) == _town_figures(london_only, point)
    assert _town_figures(london_only, _ST_ALBANS) == (0, 0)
    # 5 a month for 1,000 people is 60 per 1,000 a year. Camden has 40 and the
    # City 80, so half of London's two areas are lower.
    assert _town_figures(with_town, _ST_ALBANS) == (600, 50)


def test_area_without_crime_uses_nearest_lsoa_across_the_boundary(
    tmp_path: Path,
) -> None:
    """Use the nearer side's figure, but still rank against London alone."""
    # Put the two LSOAs 1.2 km apart, with an empty hex 0.4 km from each.
    town = (_CAMDEN[0] + 0.0108, _CAMDEN[1])
    near_london = _hex(_CAMDEN[0] + 0.0036, _CAMDEN[1])
    near_town = _hex(_CAMDEN[0] + 0.0072, _CAMDEN[1])
    sources = _regional_sources(
        tmp_path, _LONDON_CRIMES | {("hertfordshire", "*"): 5}, st_albans=town
    )
    table, stats = build_crime_table(
        target_hexes=[
            _hex(*_CAMDEN),
            _hex(*_CITY),
            _hex(*town),
            near_london,
            near_town,
        ],
        **sources,
    )
    figures = {
        cell: (rate, rank)
        for cell, rate, rank in zip(
            table.hex_h3_indices,
            table.residential_rate_x10,
            table.percentile_rank,
            strict=True,
        )
    }
    assert stats["fallback_hexes"] == 2
    # London's nearest figures for the four hexes in reach are 40, 40, 40 and
    # 80, so three quarters are at or below both 40 and 60.
    assert figures[near_london] == (400, 75)
    assert figures[near_town] == figures[_hex(*town)] == (600, 75)


def test_neighbours_records_never_stand_in_for_a_silent_force(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """Leave a town blank if its own force publishes nothing or too little."""
    crimes = _LONDON_CRIMES | {("hertfordshire", "*"): 5}
    # Hertfordshire records a crime a month in Sevenoaks, but Kent is silent.
    silent = tmp_path / "silent"
    silent.mkdir()
    assert _town_figures(_regional_sources(silent, crimes), _SEVENOAKS) == (0, 0)

    sparse = tmp_path / "sparse"
    sparse.mkdir()
    crimes |= {("kent", month): 10 for month in _MONTHS[-8:]}
    assert _town_figures(_regional_sources(sparse, crimes), _SEVENOAKS) == (0, 0)
    assert "kent has 8 usable months of 12, so its areas are left out" in caplog.text


def test_poor_newest_file_does_not_hide_a_force(tmp_path: Path) -> None:
    """Find a district's force from earlier files if the newest is too thin."""
    crimes = _LONDON_CRIMES | {("kent", "*"): 4, ("kent", _MONTHS[-1]): 1}
    # 4 a month for 2,000 people is 24 per 1,000 a year.
    assert _town_figures(_regional_sources(tmp_path, crimes), _SEVENOAKS)[0] == 240


@pytest.mark.parametrize("bad_month", [0, 2], ids=["missing", "incomplete"])
def test_missing_or_incomplete_months_are_scaled_up(
    tmp_path: Path, bad_month: int
) -> None:
    """Spread the usable months over a year rather than show a quiet town."""
    crimes = _LONDON_CRIMES | {
        ("hertfordshire", "*"): 5,
        ("hertfordshire", "2026-03"): bad_month,
    }
    assert _town_figures(_regional_sources(tmp_path, crimes), _ST_ALBANS)[0] == 600


@pytest.mark.parametrize("payload", [b"Month\n2026-10\n", b"Month\n\xff\xfe\n"])
def test_unreadable_remote_file_fails_only_for_a_force_on_the_map(
    tmp_path: Path, payload: bytes, caplog: pytest.LogCaptureFixture
) -> None:
    """Keep the published file, unless the bad file is from elsewhere."""
    sources = _regional_sources(
        tmp_path, _LONDON_CRIMES | {("hertfordshire", "*"): 5, ("cumbria", "*"): 5}
    )
    expected = build_crime_table(target_hexes=_TOWN_HEXES, **sources)
    with zipfile.ZipFile(sources["police_source"]) as archive:
        files = {name: archive.read(name) for name in archive.namelist()}

    def build_with_bad(force: str) -> tuple[CrimeTable, dict[str, int]]:
        bad = f"{_MONTHS[-1]}/{_MONTHS[-1]}-{force}-street.csv"
        assert bad in files
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            for name, data in files.items():
                archive.writestr(name, payload if name == bad else data)
        url = "https://police.example.test/latest.zip"
        transport, _, _ = _make_range_zip_transport(buffer.getvalue(), target_url=url)
        with httpx.Client(transport=transport) as client:
            return build_crime_table(
                target_hexes=_TOWN_HEXES,
                police_source=url,
                population_source=sources["population_source"],
                client=client,
            )

    assert build_with_bad("cumbria") == expected
    assert "Skipping unreadable police file 2026-10/2026-10-cumbria" in caplog.text
    with pytest.raises(CrimeSourceError, match="outside London"):
        build_with_bad("hertfordshire")


def test_remote_police_downloads_only_forces_on_the_map(tmp_path: Path) -> None:
    """Fetch a year only for forces with a crime in a target hex."""
    sources = _regional_sources(
        tmp_path,
        _LONDON_CRIMES
        | {("hertfordshire", "*"): 5, ("kent", "*"): 4, ("cumbria", "*"): 5},
    )
    url = "https://police.example.test/latest.zip"
    transport, _, _ = _make_range_zip_transport(
        sources["police_source"].read_bytes(), target_url=url, etag='"v1"'
    )
    cache = tmp_path / "cache"
    figures = []
    with httpx.Client(transport=transport) as client:
        for _ in range(2):
            table, _ = build_crime_table(
                target_hexes=_TOWN_HEXES[:3],
                police_source=url,
                population_source=sources["population_source"],
                cache_dir=cache,
                client=client,
            )
            figures.append(table)
    assert figures[0] == figures[1]
    assert figures[0] == build_crime_table(target_hexes=_TOWN_HEXES[:3], **sources)[0]
    files = {
        re.sub(r".*\d{4}-\d\d-(.*)-street.csv", r"\1", name): Path(name).name
        for path in cache.rglob("*.zip")
        if "-newest-" not in path.name
        for name in zipfile.ZipFile(path).namelist()
    }
    assert set(files) == {"metropolitan", "city-of-london", "hertfordshire"}
