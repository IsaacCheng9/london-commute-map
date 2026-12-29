"""Unit tests for commute_etl.rents."""

import os
import struct
from datetime import date, datetime
from pathlib import Path

import h3
import polars as pl
import pytest

from commute_etl import cli, rents, walks

# Keep the column order of the ONSPD_NOV_2025_UK feature service.
ONSPD_NOV_2025_HEADER = (
    "pcd7,pcd8,pcds,dointr,doterm,cty25cd,ced25cd,lad25cd,wd25cd,parncp25cd,"
    "usrtypind,east1m,north1m,gridind,hlth19cd,nhser24cd,ctry25cd,rgn25cd,"
    "ssr95cd,pcon24cd,eer20cd,educ23cd,ttwa15cd,pco19cd,itl25cd,wdstl05cd,"
    "oa01cd,wdcas03cd,npark16cd,lsoa01cd,msoa01cd,ruc01ind,oac01ind,oa11cd,"
    "lsoa11cd,msoa11cd,wz11cd,sicbl24cd,bua24cd,ruc11ind,oac11ind,lat,long,"
    "lep21cd1,lep21cd2,pfa23cd,imd20ind,cal24cd,icb23cd,oa21cd,lsoa21cd,"
    "msoa21cd,ruc21ind"
)


def _distinct_london_hexes(count: int) -> list[tuple[int, float, float]]:
    """Return `count` guaranteed distinct H3 Res-9 hexes in central London."""
    origin = h3.latlng_to_cell(51.5074, -0.1278, 9)
    cells = sorted(h3.grid_disk(origin, 4), key=h3.str_to_int)
    result: list[tuple[int, float, float]] = []
    for cell in cells[:count]:
        lat, lon = h3.cell_to_latlng(cell)
        result.append((int(h3.str_to_int(cell)), float(lat), float(lon)))
    assert len(result) == count
    return result


def _write_lcmw_bin(path: Path, hex_indices: list[int]) -> None:
    """Write a canonical single-station LCMW file for --hex-filter tests."""
    num_hexes = len(hex_indices)
    walks.write_walks_bin(
        walks.WalksTable(
            hex_h3_indices=tuple(hex_indices),
            station_edge_offsets=(0, num_hexes),
            edge_hex_ids=tuple(range(num_hexes)),
            edge_walk_mins=(5,) * num_hexes,
        ),
        path,
    )


def test_normalize_postcode() -> None:
    """Normalise UK postcodes regardless of casing or internal whitespace."""
    assert rents.normalize_postcode("SW1A 1AA") == "SW1A1AA"
    assert rents.normalize_postcode("  sw1a1aa ") == "SW1A1AA"
    assert rents.normalize_postcode("ec1a\t 1bb") == "EC1A1BB"


def test_ons_rents_fallback_suppressed_markers_and_multi_lsoa_hex(
    tmp_path: Path,
) -> None:
    """Test ONS LSOA/MSOA/LAD fallback, suppressed markers, and hex medians."""
    hexes = _distinct_london_hexes(5)
    (
        (h0, lat0, lon0),
        (h1, lat1, lon1),
        (h2, lat2, lon2),
        (h3_id, lat3, lon3),
        (
            h4,
            lat4,
            lon4,
        ),
    ) = hexes

    postcodes_csv = tmp_path / "postcodes.csv"
    postcodes_csv.write_text(
        "\n".join(
            [
                "postcode,lat,lon,lsoa21cd,msoa21cd,ladcd",
                # h0: two LSOAs with valid rents -> median(2000, 2400) = 2200.
                f"SW1A 1AA,{lat0},{lon0},E01000001,E02000001,E09000033",
                f"sw1a1ab,{lat0},{lon0},E01000002,E02000001,E09000033",
                # Duplicate postcode should not skew median.
                f"SW1A1AA,{lat0},{lon0},E01000001,E02000001,E09000033",
                # h1: LSOA rent suppressed ('..') -> MSOA fallback (1900).
                f"SW1A 2AA,{lat1},{lon1},E01000003,E02000002,E09000033",
                # h2: LSOA ':' & MSOA '-' suppressed -> LAD fallback (1750).
                f"SW1A 3AA,{lat2},{lon2},E01000004,E02000003,E09000033",
                # h3: all levels missing -> 0.
                f"SW1A 4AA,{lat3},{lon3},E01000099,E02000099,E09000099",
                # h4: LSOA rent has comma formatting ('2,650').
                f"SW1A 5AA,{lat4},{lon4},E01000005,E02000004,E09000033",
                # ONSPD pseudo-postcode with invalid lat=99.999999 is dropped.
                "ZZ99 3CZ,99.999999,0.0,E01000001,E02000001,E09000033",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    ons_csv = tmp_path / "ons_rents.csv"
    ons_csv.write_text(
        "\n".join(
            [
                "area_code,median_rent_gbp",
                "e01000001,2000",
                "E01000002,2400",
                "E01000003,..",
                "E01000004,:",
                'E01000005,"2,650"',
                "E02000002,1900",
                "E02000003,-",
                "E09000033,1750",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    table = rents.build_rents_table(
        postcodes_path=postcodes_csv,
        ons_rents_path=ons_csv,
    )

    assert table["hex_h3"].to_list() == sorted([h0, h1, h2, h3_id, h4])
    by_hex = {
        row["hex_h3"]: (row["median_rent_gbp"], row["median_price_k_gbp"])
        for row in table.to_dicts()
    }
    assert by_hex[h0] == (2200, 0)
    assert by_hex[h1] == (1900, 0)
    assert by_hex[h2] == (1750, 0)
    assert by_hex[h3_id] == (0, 0)
    assert by_hex[h4] == (2650, 0)


def test_ons_rents_supports_lsoa_column_without_optional_postcodes_cols(
    tmp_path: Path,
) -> None:
    """Support postcodes with only `lsoa` and ONS table keyed by `lsoa21cd`."""
    (h0, lat0, lon0), (h1, lat1, lon1) = _distinct_london_hexes(2)

    postcodes_pq = tmp_path / "postcodes.parquet"
    pl.DataFrame(
        {
            "postcode": ["E1 6AN", "E1 7AD"],
            "lat": [lat0, lat1],
            "lon": [lon0, lon1],
            "lsoa": ["E01004200", "E01004201"],
        }
    ).write_parquet(postcodes_pq)

    ons_pq = tmp_path / "ons.parquet"
    pl.DataFrame(
        {
            "lsoa21cd": ["E01004200", "E01004201"],
            "median_rent_gbp": ["1850.6", ".."],
        }
    ).write_parquet(ons_pq)

    table = rents.build_rents_table(
        postcodes_path=postcodes_pq,
        ons_rents_path=ons_pq,
    )
    by_hex = dict(
        zip(
            table["hex_h3"].to_list(),
            table["median_rent_gbp"].to_list(),
            strict=True,
        )
    )
    assert by_hex == {h0: 1851, h1: 0}


def test_ppd_headerless_csv_filtering_since_date_and_fallback_hierarchy(
    tmp_path: Path,
) -> None:
    """Parse 16-col PPD CSV, filter records/dates, and apply fallback."""
    hexes = _distinct_london_hexes(5)
    (
        (h_direct, lat0, lon0),
        (h_lsoa_fb, lat1, lon1),
        (h_msoa_fb, lat2, lon2),
        (h_lad_fb, lat3, lon3),
        (h_none, lat4, lon4),
    ) = hexes

    postcodes_csv = tmp_path / "postcodes.csv"
    postcodes_csv.write_text(
        "\n".join(
            [
                "postcode,lat,lon,lsoa21cd,msoa21cd,ladcd",
                # h_direct and h_lsoa_fb share LSOA1, MSOA1, LAD1.
                f"SW1A 1AA,{lat0},{lon0},LSOA1,MSOA1,LAD1",
                f"SW1A 1AB,{lat1},{lon1},LSOA1,MSOA1,LAD1",
                # h_msoa_fb is in LSOA2 (only 1 sale), shares MSOA1 and LAD1.
                f"SW1A 2AA,{lat2},{lon2},LSOA2,MSOA1,LAD1",
                # h_lad_fb is in LSOA3/MSOA2 (0 sales), shares LAD1.
                f"SW1A 3AA,{lat3},{lon3},LSOA3,MSOA2,LAD1",
                # h_none is in isolated LAD2 with 1 sale (< min_ppd_sales=3).
                f"E1 6AN,{lat4},{lon4},LSOA9,MSOA9,LAD2",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    def _ppd_row(
        tx_id: str,
        price: int,
        dt: str,
        pc: str,
        *,
        ppd_cat: str = "A",
        status: str = "A",
        paon: str = "12",
    ) -> str:
        fields = [
            f"{{{tx_id}}}",
            str(price),
            dt,
            pc,
            "F",
            "N",
            "L",
            paon,
            "",
            "HIGH STREET",
            "",
            "LONDON",
            "WESTMINSTER",
            "GREATER LONDON",
            ppd_cat,
            status,
        ]
        return ",".join(f'"{v}"' for v in fields)

    ppd_csv = tmp_path / "ppd.csv"
    ppd_csv.write_text(
        "\n".join(
            [
                # 3 valid sales in h_direct (postcode case/spacing varies):
                # prices 400k, 450k, 500k -> hex median = 450k.
                _ppd_row("1", 400_000, "2024-06-01 00:00", "sw1a1aa"),
                _ppd_row("2", 450_000, "2024-07-15 00:00", "SW1A 1AA", paon="FLAT 4"),
                _ppd_row("3", 500_000, "2024-08-20 00:00", "SW1A  1AA", status="C"),
                # Excluded rows on h_direct:
                # Category B (additional price paid) must be excluded.
                _ppd_row("4", 9_900_000, "2024-09-01 00:00", "SW1A 1AA", ppd_cat="B"),
                # Deletion (record_status='D') must be excluded.
                _ppd_row("5", 9_800_000, "2024-09-02 00:00", "SW1A 1AA", status="D"),
                # Older than since_date (2024-06-01) must be excluded.
                _ppd_row("6", 100_000, "2024-05-31 00:00", "SW1A 1AA"),
                # 1 outlier sale in h_lsoa_fb (shares LSOA1):
                # LSOA1 sales = [400k, 450k, 500k, 900k] -> median = 475k.
                _ppd_row("7", 900_000, "2024-10-01 00:00", "SW1A 1AB"),
                # 1 outlier sale in h_msoa_fb (LSOA2 has 1 sale < 3):
                # MSOA1 sales = [400k, 450k, 500k, 900k, 1200k] -> 500k.
                _ppd_row("8", 1_200_000, "2024-11-01 00:00", "SW1A 2AA"),
                # 1 sale in h_none (LSOA9/MSOA9/LAD2 all < 3 -> missing 0).
                _ppd_row("9", 750_000, "2024-11-02 00:00", "E16AN"),
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    table = rents.build_rents_table(
        postcodes_path=postcodes_csv,
        ppd_path=ppd_csv,
        since_date=date(2024, 6, 1),
        min_ppd_sales=3,
    )

    by_hex = dict(
        zip(
            table["hex_h3"].to_list(),
            table["median_price_k_gbp"].to_list(),
            strict=True,
        )
    )
    assert by_hex[h_direct] == 450
    # h_lsoa_fb had 1 sale (< 3) -> falls back to LSOA1 median (475k).
    assert by_hex[h_lsoa_fb] == 475
    # h_msoa_fb had 1 sale in LSOA2 (< 3) -> falls back to MSOA1 median (500k).
    assert by_hex[h_msoa_fb] == 500
    # h_lad_fb had 0 sales in LSOA3/MSOA2 -> falls back to LAD1 median (500k).
    assert by_hex[h_lad_fb] == 500
    # h_none had only 1 sale in LAD2 (< 3) -> missing (0).
    assert by_hex[h_none] == 0


@pytest.mark.parametrize(
    ("headers", "since_date", "expected"),
    [
        ("PPD Category Type,Record Status,Date of Transfer", None, 450),
        ("PPD Category Type,Record Status,Date of Transfer", date(2024, 1, 2), 475),
        ("ppd_category_type,record_status,date_of_transfer", date(2024, 1, 2), 475),
    ],
)
def test_ppd_titled_filters_sales(
    tmp_path: Path, headers: str, since_date: date | None, expected: int
) -> None:
    """Exclude category B, deletions and sales before the inclusive cutoff."""
    postcodes = tmp_path / "postcodes.csv"
    postcodes.write_text("postcode,lat,lon,lsoa\nSW1A 1AA,51.5,-0.1,L1\n")
    ppd = tmp_path / "ppd.csv"
    ppd.write_text(
        f"Price,Postcode,{headers}\n"
        "400000,SW1A 1AA,A,A,2024-01-01\n"
        "450000,SW1A 1AA,A,A,2024-01-02\n"
        "500000,SW1A 1AA,A,C,2024-01-03\n"
        "900000,SW1A 1AA,B,A,2024-01-04\n"
        "950000,SW1A 1AA,A,D,2024-01-05\n"
    )

    table = rents.build_rents_table(
        postcodes_path=postcodes, ppd_path=ppd, since_date=since_date, min_ppd_sales=2
    )
    assert table["median_price_k_gbp"].to_list() == [expected]


@pytest.mark.parametrize("bad_date", ["01/02/2024", "01-02-24", "2024-13-01"])
def test_ppd_since_date_rejects_unparsable_dates(tmp_path: Path, bad_date: str) -> None:
    """Name the file, column and value of a date that cannot be compared."""
    ppd = tmp_path / "ppd.csv"
    ppd.write_text(
        "Price,Postcode,Date of Transfer\n"
        "400000,SW1A 1AA,\n"
        "450000,SW1A 1AA,2024-01-02 00:00\n"
        f"500000,SW1A 1AA,{bad_date}\n"
    )

    with pytest.raises(ValueError) as exc_info:
        rents._load_ppd(ppd, since_date=date(2024, 1, 1))
    for expected in (str(ppd), "'Date of Transfer'", repr(bad_date)):
        assert expected in str(exc_info.value)
    # Dates are not used without a cutoff.
    assert rents._load_ppd(ppd).height == 3


def test_ppd_since_date_excludes_blank_dates(tmp_path: Path) -> None:
    """Exclude sales with a blank date, as they cannot be shown to qualify."""
    ppd = tmp_path / "ppd.csv"
    ppd.write_text(
        "price,postcode,date_of_transfer\n"
        "400000,SW1A 1AA,\n"
        '450000,SW1A 1AA,"  "\n'
        "500000,SW1A 1AA,2024-01-02 00:00\n"
    )
    loaded = rents._load_ppd(ppd, since_date=date(2024, 1, 1))
    assert loaded["price"].to_list() == [500_000.0]


def test_ppd_titled_parquet_without_optional_columns_and_datetime_dates(
    tmp_path: Path,
) -> None:
    """Parse titled Parquet PPD with Datetime dates and no optional cols."""
    (h0, lat0, lon0) = _distinct_london_hexes(1)[0]

    postcodes_pq = tmp_path / "postcodes.parquet"
    pl.DataFrame(
        {
            "postcode": ["N1 9GU"],
            "lat": [lat0],
            "lon": [lon0],
            "lsoa21cd": ["E01002700"],
        }
    ).write_parquet(postcodes_pq)

    ppd_pq = tmp_path / "ppd.parquet"
    pl.DataFrame(
        {
            "price": [300_000, 600_000, 650_000],
            "postcode": ["n19gu", "N1 9GU", "N1 9GU"],
            "date_of_transfer": [
                datetime(2023, 12, 31, 0, 0),
                datetime(2024, 1, 1, 0, 0),
                datetime(2024, 6, 15, 0, 0),
            ],
        }
    ).write_parquet(ppd_pq)

    table = rents.build_rents_table(
        postcodes_path=postcodes_pq,
        ppd_path=ppd_pq,
        since_date=date(2024, 1, 1),
        min_ppd_sales=2,
    )
    assert table["hex_h3"].to_list() == [h0]
    assert table["median_price_k_gbp"].to_list() == [625]


@pytest.mark.parametrize(
    "filter_kind",
    ["csv_int", "csv_str", "parquet", "lcmw", "lcmr"],
)
def test_hex_filter_scoping_across_formats(
    tmp_path: Path,
    filter_kind: str,
) -> None:
    """Scope output hexes using CSV, Parquet, LCMW, or LCMR hex filters."""
    hexes = _distinct_london_hexes(3)
    (h0, lat0, lon0), (h1, lat1, lon1), (h2, lat2, lon2) = hexes

    postcodes_csv = tmp_path / "postcodes.csv"
    postcodes_csv.write_text(
        "\n".join(
            [
                "postcode,lat,lon,lsoa21cd,msoa21cd,ladcd",
                f"SW1A 1AA,{lat0},{lon0},L1,M1,D1",
                f"SW1A 2AA,{lat1},{lon1},L1,M1,D1",
                f"SW1A 3AA,{lat2},{lon2},L2,M1,D1",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    ons_csv = tmp_path / "ons.csv"
    ons_csv.write_text(
        "area_code,median_rent_gbp\nL1,2100\nL2,2300\n",
        encoding="utf-8",
    )

    keep = sorted([h0, h2])
    if filter_kind == "csv_int":
        filter_path = tmp_path / "hexes.csv"
        filter_path.write_text(
            "hex_h3\n" + "\n".join(str(x) for x in keep) + "\n",
            encoding="utf-8",
        )
    elif filter_kind == "csv_str":
        filter_path = tmp_path / "hexes.csv"
        filter_path.write_text(
            "hex_h3\n" + "\n".join(h3.int_to_str(x) for x in keep) + "\n",
            encoding="utf-8",
        )
    elif filter_kind == "parquet":
        filter_path = tmp_path / "hexes.parquet"
        pl.DataFrame({"hex_h3": pl.Series(keep, dtype=pl.UInt64)}).write_parquet(
            filter_path
        )
    elif filter_kind == "lcmw":
        filter_path = tmp_path / "h3_walks.bin"
        _write_lcmw_bin(filter_path, keep)
    else:
        filter_path = tmp_path / "prev_rents.bin"
        rents.write_rents_bin(
            pl.DataFrame(
                {
                    "hex_h3": pl.Series(keep, dtype=pl.UInt64),
                    "median_rent_gbp": pl.Series([1000, 1000], dtype=pl.UInt16),
                    "median_price_k_gbp": pl.Series([0, 0], dtype=pl.UInt16),
                }
            ),
            filter_path,
        )

    table = rents.build_rents_table(
        postcodes_path=postcodes_csv,
        ons_rents_path=ons_csv,
        hex_filter_path=filter_path,
    )
    assert table["hex_h3"].to_list() == keep
    assert table["median_rent_gbp"].to_list() == [2100, 2300]


def test_hex_filter_preserves_lsoa_fallback_from_unfiltered_postcodes(
    tmp_path: Path,
) -> None:
    """Compute PPD LSOA fallback across all postcodes before hex filter."""
    (h_in, lat0, lon0), (h_out, lat1, lon1) = _distinct_london_hexes(2)

    postcodes_csv = tmp_path / "postcodes.csv"
    postcodes_csv.write_text(
        "\n".join(
            [
                "postcode,lat,lon,lsoa21cd",
                f"SW1A 1AA,{lat0},{lon0},LSOA_SHARED",
                f"SW1A 2AA,{lat1},{lon1},LSOA_SHARED",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    ppd_csv = tmp_path / "ppd.csv"
    ppd_csv.write_text(
        "\n".join(
            [
                "price,postcode,date_of_transfer",
                # 1 sale in h_in + 2 in h_out -> LSOA_SHARED median = 500k.
                "400000,SW1A 1AA,2024-06-01",
                "500000,SW1A 2AA,2024-06-02",
                "600000,SW1A 2AA,2024-06-03",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    filter_bin = tmp_path / "h3_walks.bin"
    _write_lcmw_bin(filter_bin, [h_in])

    table = rents.build_rents_table(
        postcodes_path=postcodes_csv,
        ppd_path=ppd_csv,
        hex_filter_path=filter_bin,
        min_ppd_sales=3,
    )
    assert table["hex_h3"].to_list() == [h_in]
    assert table["median_price_k_gbp"].to_list() == [500]


def test_lcmr_v3_exact_binary_layout_and_round_trip(tmp_path: Path) -> None:
    """Verify exact LCMR v3 layout via struct.unpack and round-trip read."""
    hexes = [item[0] for item in _distinct_london_hexes(3)]
    df = pl.DataFrame(
        {
            "hex_h3": pl.Series(hexes, dtype=pl.UInt64),
            "median_rent_gbp": pl.Series([0, 2150, 65535], dtype=pl.UInt16),
            "median_rent_1bed_gbp": pl.Series([0, 1650, 42000], dtype=pl.UInt16),
            "median_rent_2bed_gbp": pl.Series([0, 2250, 54000], dtype=pl.UInt16),
            "median_rent_3bed_gbp": pl.Series([0, 2900, 65535], dtype=pl.UInt16),
            "median_price_k_gbp": pl.Series([450, 0, 1250], dtype=pl.UInt16),
            "price_sales_count": pl.Series([12, 0, 65535], dtype=pl.UInt16),
            "last_sold_days": pl.Series([20450, 0, 20532], dtype=pl.UInt16),
        }
    )
    out_path = tmp_path / "nested" / "rents.bin"
    written = rents.write_rents_bin(df, out_path)

    raw = out_path.read_bytes()
    assert written == len(raw) == 12 + 3 * 22

    magic, version, flags, num_hexes = struct.unpack_from("<4sHHI", raw, 0)
    assert magic == b"LCMR"
    assert version == 3
    assert flags == 0
    assert num_hexes == 3

    unpacked_hexes = struct.unpack_from("<3Q", raw, 12)
    unpacked_rents = struct.unpack_from("<3H", raw, 12 + 24)
    unpacked_1bed = struct.unpack_from("<3H", raw, 12 + 24 + 6)
    unpacked_2bed = struct.unpack_from("<3H", raw, 12 + 24 + 12)
    unpacked_3bed = struct.unpack_from("<3H", raw, 12 + 24 + 18)
    unpacked_prices = struct.unpack_from("<3H", raw, 12 + 24 + 24)
    unpacked_counts = struct.unpack_from("<3H", raw, 12 + 24 + 30)
    unpacked_days = struct.unpack_from("<3H", raw, 12 + 24 + 36)
    assert list(unpacked_hexes) == hexes
    assert list(unpacked_rents) == [0, 2150, 65535]
    assert list(unpacked_1bed) == [0, 1650, 42000]
    assert list(unpacked_2bed) == [0, 2250, 54000]
    assert list(unpacked_3bed) == [0, 2900, 65535]
    assert list(unpacked_prices) == [450, 0, 1250]
    assert list(unpacked_counts) == [12, 0, 65535]
    assert list(unpacked_days) == [20450, 0, 20532]

    loaded = rents.read_rents_bin(out_path)
    assert loaded.schema == rents.RENTS_SCHEMA
    assert loaded.equals(df)


def test_read_rents_bin_decodes_legacy_lcmr_v1_v2_and_write_accepts_partial_df(
    tmp_path: Path,
) -> None:
    """Decode legacy LCMR v1/v2 with zeroed extras and accept partial DFs."""
    hexes = [item[0] for item in _distinct_london_hexes(2)]
    v1_path = tmp_path / "legacy_v1.bin"
    v1_bytes = (
        struct.pack("<4sHHI", b"LCMR", 1, 0, 2)
        + struct.pack("<2Q", *hexes)
        + struct.pack("<2H", 2400, 0)
        + struct.pack("<2H", 650, 500)
    )
    v1_path.write_bytes(v1_bytes)

    loaded_v1 = rents.read_rents_bin(v1_path)
    assert loaded_v1.schema == rents.RENTS_SCHEMA
    assert loaded_v1.to_dicts() == [
        {
            "hex_h3": hexes[0],
            "median_rent_gbp": 2400,
            "median_rent_1bed_gbp": 0,
            "median_rent_2bed_gbp": 0,
            "median_rent_3bed_gbp": 0,
            "median_price_k_gbp": 650,
            "price_sales_count": 0,
            "last_sold_days": 0,
        },
        {
            "hex_h3": hexes[1],
            "median_rent_gbp": 0,
            "median_rent_1bed_gbp": 0,
            "median_rent_2bed_gbp": 0,
            "median_rent_3bed_gbp": 0,
            "median_price_k_gbp": 500,
            "price_sales_count": 0,
            "last_sold_days": 0,
        },
    ]

    v2_path = tmp_path / "legacy_v2.bin"
    v2_bytes = (
        struct.pack("<4sHHI", b"LCMR", 2, 0, 2)
        + struct.pack("<2Q", *hexes)
        + struct.pack("<2H", 2400, 0)
        + struct.pack("<2H", 1800, 0)
        + struct.pack("<2H", 2500, 0)
        + struct.pack("<2H", 3200, 0)
        + struct.pack("<2H", 650, 500)
    )
    v2_path.write_bytes(v2_bytes)

    loaded_v2 = rents.read_rents_bin(v2_path)
    assert loaded_v2.schema == rents.RENTS_SCHEMA
    assert loaded_v2.to_dicts() == [
        {
            "hex_h3": hexes[0],
            "median_rent_gbp": 2400,
            "median_rent_1bed_gbp": 1800,
            "median_rent_2bed_gbp": 2500,
            "median_rent_3bed_gbp": 3200,
            "median_price_k_gbp": 650,
            "price_sales_count": 0,
            "last_sold_days": 0,
        },
        {
            "hex_h3": hexes[1],
            "median_rent_gbp": 0,
            "median_rent_1bed_gbp": 0,
            "median_rent_2bed_gbp": 0,
            "median_rent_3bed_gbp": 0,
            "median_price_k_gbp": 500,
            "price_sales_count": 0,
            "last_sold_days": 0,
        },
    ]

    # Legacy 3-column DataFrame writes canonical LCMR v3 with zeroed extras.
    legacy_df = pl.DataFrame(
        {
            "hex_h3": pl.Series(hexes, dtype=pl.UInt64),
            "median_rent_gbp": pl.Series([2400, 0], dtype=pl.UInt16),
            "median_price_k_gbp": pl.Series([650, 500], dtype=pl.UInt16),
        }
    )
    from_3col_path = tmp_path / "from_3col.bin"
    written = rents.write_rents_bin(legacy_df, from_3col_path)
    assert written == 12 + 2 * 22
    assert rents.read_rents_bin(from_3col_path).equals(loaded_v1)

    # Legacy 6-column DataFrame writes canonical LCMR v3 with zeroed v3 cols.
    legacy_6col = loaded_v2.drop("price_sales_count", "last_sold_days")
    from_6col_path = tmp_path / "from_6col.bin"
    assert rents.write_rents_bin(legacy_6col, from_6col_path) == 12 + 2 * 22
    assert rents.read_rents_bin(from_6col_path).equals(loaded_v2)

    # Empty 3-column DataFrame also writes a valid 12-byte LCMR v3 header.
    empty_3col = pl.DataFrame(
        schema={
            "hex_h3": pl.UInt64(),
            "median_rent_gbp": pl.UInt16(),
            "median_price_k_gbp": pl.UInt16(),
        }
    )
    empty_path = tmp_path / "empty_3col.bin"
    assert rents.write_rents_bin(empty_3col, empty_path) == 12
    assert struct.unpack_from("<4sHHI", empty_path.read_bytes(), 0) == (
        b"LCMR",
        3,
        0,
        0,
    )
    assert rents.read_rents_bin(empty_path).schema == rents.RENTS_SCHEMA


def test_write_rents_bin_clamps_u16_bounds_and_handles_empty(
    tmp_path: Path,
) -> None:
    """Clamp positive metrics to 1..=65535, zero missing, support 0 hexes."""
    hexes = [item[0] for item in _distinct_london_hexes(4)]
    df = pl.DataFrame(
        {
            "hex_h3": pl.Series(hexes, dtype=pl.UInt64),
            "median_rent_gbp": [None, 0.2, 1850.5, 95_000.0],
            "median_price_k_gbp": [0.0, 0.4, 450.4, 120_000.0],
        }
    )
    out_path = tmp_path / "clamped.bin"
    rents.write_rents_bin(df, out_path)
    loaded = rents.read_rents_bin(out_path)
    assert loaded["median_rent_gbp"].to_list() == [0, 1, 1851, 65535]
    assert loaded["median_price_k_gbp"].to_list() == [0, 1, 450, 65535]

    empty_path = tmp_path / "empty.bin"
    empty_bytes = rents.write_rents_bin(
        pl.DataFrame(schema=rents.RENTS_SCHEMA), empty_path
    )
    assert empty_bytes == 12
    empty_loaded = rents.read_rents_bin(empty_path)
    assert empty_loaded.height == 0
    assert empty_loaded.schema == rents.RENTS_SCHEMA


def test_read_rents_bin_rejects_corrupt_files(tmp_path: Path) -> None:
    """Reject bad magic/version/flags, truncated, trailing, unsorted data."""
    hexes = [item[0] for item in _distinct_london_hexes(2)]

    # Truncated header
    p = tmp_path / "short_hdr.bin"
    p.write_bytes(b"LCMR\x01\x00")
    with pytest.raises(ValueError, match="Truncated"):
        rents.read_rents_bin(p)

    # Bad magic
    p = tmp_path / "bad_magic.bin"
    p.write_bytes(struct.pack("<4sHHI", b"NOPE", 1, 0, 0))
    with pytest.raises(ValueError, match="magic"):
        rents.read_rents_bin(p)

    # Bad version (not 1, 2, or 3)
    for bad_ver in (0, 4):
        p = tmp_path / f"bad_version_{bad_ver}.bin"
        p.write_bytes(struct.pack("<4sHHI", b"LCMR", bad_ver, 0, 0))
        with pytest.raises(ValueError, match="version"):
            rents.read_rents_bin(p)

    # Bad flags
    p = tmp_path / "bad_flags.bin"
    p.write_bytes(struct.pack("<4sHHI", b"LCMR", 3, 1, 0))
    with pytest.raises(ValueError, match="flags"):
        rents.read_rents_bin(p)

    # Truncated v3 body (v2-sized payload declared as version 3)
    p = tmp_path / "v2_len_with_v3_header.bin"
    p.write_bytes(
        struct.pack("<4sHHI", b"LCMR", 3, 0, 2)
        + struct.pack("<2Q", *hexes)
        + struct.pack("<2H", 1000, 2000) * 5
    )
    with pytest.raises(ValueError, match="length"):
        rents.read_rents_bin(p)

    # Truncated v2 body (v1-sized payload declared as version 2)
    p = tmp_path / "v1_len_with_v2_header.bin"
    p.write_bytes(
        struct.pack("<4sHHI", b"LCMR", 2, 0, 2)
        + struct.pack("<2Q", *hexes)
        + struct.pack("<2H", 1000, 2000)
        + struct.pack("<2H", 400, 500)
    )
    with pytest.raises(ValueError, match="length"):
        rents.read_rents_bin(p)

    # Truncated v1 body
    p = tmp_path / "truncated_body.bin"
    p.write_bytes(struct.pack("<4sHHI", b"LCMR", 1, 0, 2) + struct.pack("<2Q", *hexes))
    with pytest.raises(ValueError, match="length"):
        rents.read_rents_bin(p)

    # Trailing bytes
    p = tmp_path / "trailing.bin"
    p.write_bytes(struct.pack("<4sHHI", b"LCMR", 1, 0, 0) + b"\x00")
    with pytest.raises(ValueError, match="length"):
        rents.read_rents_bin(p)

    # Non-ascending hex indices
    p = tmp_path / "unsorted.bin"
    p.write_bytes(
        struct.pack("<4sHHI", b"LCMR", 1, 0, 2)
        + struct.pack("<2Q", hexes[1], hexes[0])
        + struct.pack("<2H", 1000, 2000)
        + struct.pack("<2H", 400, 500)
    )
    with pytest.raises(ValueError, match="Non-ascending"):
        rents.read_rents_bin(p)

    # Duplicate hex indices
    p = tmp_path / "duplicate.bin"
    p.write_bytes(
        struct.pack("<4sHHI", b"LCMR", 1, 0, 2)
        + struct.pack("<2Q", hexes[0], hexes[0])
        + struct.pack("<2H", 1000, 2000)
        + struct.pack("<2H", 400, 500)
    )
    with pytest.raises(ValueError, match="Non-ascending"):
        rents.read_rents_bin(p)


def test_write_rents_bin_validation_and_atomic_cleanup(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Reject bad tables and remove temp file when atomic replace fails."""
    hexes = [item[0] for item in _distinct_london_hexes(2)]

    with pytest.raises(ValueError, match="strictly ascending"):
        rents.write_rents_bin(
            pl.DataFrame(
                {
                    "hex_h3": pl.Series([hexes[1], hexes[0]], dtype=pl.UInt64),
                    "median_rent_gbp": [1000, 1200],
                    "median_price_k_gbp": [400, 500],
                }
            ),
            tmp_path / "unsorted.bin",
        )

    with pytest.raises(ValueError, match="Negative"):
        rents.write_rents_bin(
            pl.DataFrame(
                {
                    "hex_h3": pl.Series([hexes[0]], dtype=pl.UInt64),
                    "median_rent_gbp": [-5],
                    "median_price_k_gbp": [0],
                }
            ),
            tmp_path / "negative.bin",
        )

    valid_df = pl.DataFrame(
        {
            "hex_h3": pl.Series(hexes, dtype=pl.UInt64),
            "median_rent_gbp": pl.Series([1500, 1800], dtype=pl.UInt16),
            "median_price_k_gbp": pl.Series([400, 550], dtype=pl.UInt16),
        }
    )
    target = tmp_path / "rents.bin"
    target.write_bytes(b"original-snapshot")

    def fail_replace(_src: Path, _dst: Path) -> None:
        raise OSError("simulated atomic replace failure")

    monkeypatch.setattr(os, "replace", fail_replace)

    with pytest.raises(OSError, match="simulated atomic replace failure"):
        rents.write_rents_bin(valid_df, target)

    assert target.read_bytes() == b"original-snapshot"
    assert [p.name for p in tmp_path.iterdir()] == ["rents.bin"]


@pytest.mark.parametrize("source", ["postcodes.csv", "ons.csv", "ppd.csv", "hex.csv"])
@pytest.mark.parametrize("output", ["rents.bin", "rents.parquet"])
def test_build_rents_snapshot_preserves_inputs_on_collision(
    tmp_path: Path, source: str, output: str
) -> None:
    """Reject either output aliasing any input before replacing any files."""
    files = {
        "postcodes.csv": "postcode,lat,lon,lsoa\nSW1A 1AA,51.5,-0.1,L1\n",
        "ons.csv": "area_code,median_rent_gbp\nL1,2000\n",
        "ppd.csv": "price,postcode\n450000,SW1A 1AA\n",
        "hex.csv": f"hex_h3\n{h3.latlng_to_cell(51.5, -0.1, 9)}\n",
        "rents.bin": "existing binary",
        "rents.parquet": "existing parquet",
    }
    for name, contents in files.items():
        (tmp_path / name).write_text(contents)
    alias = tmp_path / "alias"
    alias.symlink_to(tmp_path, target_is_directory=True)
    collision = alias / source

    with pytest.raises(ValueError, match="input"):
        rents.build_rents_snapshot(
            postcodes_path=tmp_path / "postcodes.csv",
            ons_rents_path=tmp_path / "ons.csv",
            ppd_path=tmp_path / "ppd.csv",
            hex_filter_path=tmp_path / "hex.csv",
            out_path=collision if output == "rents.bin" else tmp_path / "rents.bin",
            parquet_out_path=(
                collision if output == "rents.parquet" else tmp_path / "rents.parquet"
            ),
        )
    for name, contents in files.items():
        assert (tmp_path / name).read_bytes() == contents.encode()


def test_build_rents_snapshot_rejects_shared_output(tmp_path: Path) -> None:
    """Reject outputs resolving to the same destination before writing."""
    postcodes = tmp_path / "postcodes.csv"
    postcodes.write_text("postcode,lat,lon,lsoa\n")
    ons = tmp_path / "ons.csv"
    ons.write_text("area_code,median_rent_gbp\n")
    out = tmp_path / "rents.bin"
    out.write_bytes(b"existing snapshot")

    with pytest.raises(ValueError, match="output"):
        rents.build_rents_snapshot(
            postcodes_path=postcodes,
            ons_rents_path=ons,
            out_path=out,
            parquet_out_path=tmp_path / "nested" / ".." / out.name,
        )
    assert out.read_bytes() == b"existing snapshot"
    assert not (tmp_path / "nested").exists()


def _write_minimal_inputs(directory: Path) -> tuple[Path, Path]:
    """Write a valid single-postcode lookup and ONS rents CSV."""
    postcodes = directory / "Postcodes.csv"
    postcodes.write_text("postcode,lat,lon,lsoa\nSW1A 1AA,51.5,-0.1,L1\n")
    ons = directory / "ons.csv"
    ons.write_text("area_code,median_rent_gbp\nL1,2000\n")
    return postcodes, ons


@pytest.mark.parametrize("alias_kind", ["case", "hard_link"])
def test_build_rents_snapshot_preserves_input_with_aliased_name(
    tmp_path: Path, alias_kind: str
) -> None:
    """Preserve an input that the output path names through an alias."""
    postcodes, ons = _write_minimal_inputs(tmp_path)
    original = postcodes.read_bytes()
    alias = tmp_path / "POSTCODES.csv"
    if alias_kind == "hard_link":
        alias = tmp_path / "linked.csv"
        alias.hardlink_to(postcodes)

    # A case-sensitive filesystem treats the upper-case name as a new file.
    if alias.exists():
        with pytest.raises(ValueError, match="overwrite an input"):
            rents.build_rents_snapshot(
                postcodes_path=postcodes, ons_rents_path=ons, out_path=alias
            )
    else:
        rents.build_rents_snapshot(
            postcodes_path=postcodes, ons_rents_path=ons, out_path=alias
        )
    assert postcodes.read_bytes() == original


@pytest.mark.parametrize(
    ("out_name", "parquet_name"),
    [
        ("rents.bin", "Rents.bin"),
        ("caf\u00e9.bin", "cafe\u0301.bin"),
        ("new/rents.bin", "NEW/rents.bin"),
    ],
)
def test_build_rents_snapshot_rejects_missing_output_aliases(
    tmp_path: Path, out_name: str, parquet_name: str
) -> None:
    """Reject missing outputs that differ only by case or normalisation."""
    postcodes, ons = _write_minimal_inputs(tmp_path)

    with pytest.raises(ValueError, match="must be different"):
        rents.build_rents_snapshot(
            postcodes_path=postcodes,
            ons_rents_path=ons,
            out_path=tmp_path / out_name,
            parquet_out_path=tmp_path / parquet_name,
        )
    assert sorted(tmp_path.iterdir()) == [postcodes, ons]


def test_build_rents_snapshot_reads_only_literal_input_paths(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Refuse globs, '~' and directories that hide the source from the check."""
    postcodes, ons = _write_minimal_inputs(tmp_path)
    original = postcodes.read_bytes()
    monkeypatch.setenv("HOME", str(tmp_path))
    for source in (tmp_path / "Post*.csv", Path("~/Postcodes.csv")):
        with pytest.raises(FileNotFoundError):
            rents.build_rents_snapshot(
                postcodes_path=source, ons_rents_path=ons, out_path=postcodes
            )
        assert postcodes.read_bytes() == original

    dataset = tmp_path / "postcodes.parquet"
    dataset.mkdir()
    part = dataset / "part.parquet"
    pl.read_csv(postcodes).write_parquet(part)
    original = part.read_bytes()
    with pytest.raises(ValueError, match="directory"):
        rents.build_rents_snapshot(
            postcodes_path=dataset, ons_rents_path=ons, out_path=part
        )
    assert part.read_bytes() == original


@pytest.mark.parametrize("failure", ["directory", "parent_is_file", "write_error"])
def test_cli_failed_parquet_preserves_existing_binary(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    failure: str,
) -> None:
    """Exit 2 without changing rents.bin when Parquet cannot be written."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    postcodes, ons = _write_minimal_inputs(tmp_path)
    out = tmp_path / "rents.bin"
    out.write_bytes(b"existing snapshot")
    parquet = tmp_path / "rents.parquet"
    if failure == "directory":
        parquet.mkdir()
    elif failure == "parent_is_file":
        parquet = ons / "rents.parquet"
    else:
        parquet.write_bytes(b"existing parquet")

        def fail_write(*_args: object, **_kwargs: object) -> None:
            raise OSError("simulated full disk")

        monkeypatch.setattr(pl.DataFrame, "write_parquet", fail_write)
    before = sorted(tmp_path.iterdir())

    argv = ["rents", "build", "--postcodes", str(postcodes), "--ons-rents", str(ons)]
    argv += ["--out", str(out), "--parquet-out", str(parquet)]
    assert cli.main(argv) == 2
    assert capsys.readouterr().err.startswith("error: ")
    assert out.read_bytes() == b"existing snapshot"
    if failure == "write_error":
        assert parquet.read_bytes() == b"existing parquet"
    assert sorted(tmp_path.iterdir()) == before


def test_build_rents_snapshot_directory_binary_preserves_parquet(
    tmp_path: Path,
) -> None:
    """Reject a directory as the binary output before replacing Parquet."""
    postcodes, ons = _write_minimal_inputs(tmp_path)
    parquet = tmp_path / "rents.parquet"
    parquet.write_bytes(b"existing parquet")

    with pytest.raises(ValueError, match="is a directory"):
        rents.build_rents_snapshot(
            postcodes_path=postcodes,
            ons_rents_path=ons,
            out_path=tmp_path,
            parquet_out_path=parquet,
        )
    assert parquet.read_bytes() == b"existing parquet"
    assert sorted(tmp_path.iterdir()) == [postcodes, ons, parquet]


def test_build_rents_snapshot_writes_bin_and_parquet(tmp_path: Path) -> None:
    """Build rents.bin and ZSTD Parquet export and report coverage counts."""
    (h0, lat0, lon0), (h1, lat1, lon1) = _distinct_london_hexes(2)

    postcodes_csv = tmp_path / "postcodes.csv"
    postcodes_csv.write_text(
        "\n".join(
            [
                "postcode,lat,lon,lsoa21cd",
                f"SW1A 1AA,{lat0},{lon0},L1",
                f"SW1A 2AA,{lat1},{lon1},L2",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    ons_csv = tmp_path / "ons.csv"
    ons_csv.write_text("area_code,median_rent_gbp\nL1,2500\n", encoding="utf-8")
    ppd_csv = tmp_path / "ppd.csv"
    ppd_csv.write_text(
        "price,postcode,date_of_transfer\n"
        "500000,SW1A 2AA,2024-06-01\n"
        "600000,SW1A 2AA,2024-06-02\n",
        encoding="utf-8",
    )

    out_bin = tmp_path / "out" / "rents.bin"
    out_pq = tmp_path / "out" / "rents.parquet"
    result = rents.build_rents_snapshot(
        postcodes_path=postcodes_csv,
        ons_rents_path=ons_csv,
        ppd_path=ppd_csv,
        out_path=out_bin,
        parquet_out_path=out_pq,
        min_ppd_sales=2,
    )

    assert result == rents.RentsBuildResult(
        out_path=out_bin,
        parquet_path=out_pq,
        total_hexes=2,
        hexes_with_rent=1,
        hexes_with_price=1,
        bytes_written=12 + 2 * 22,
    )
    bin_df = rents.read_rents_bin(out_bin)
    pq_df = pl.read_parquet(out_pq)
    assert bin_df.equals(pq_df)
    assert bin_df["hex_h3"].to_list() == sorted([h0, h1])


def test_build_rents_table_requires_at_least_one_metric_source(
    tmp_path: Path,
) -> None:
    """Raise ValueError when neither --ons-rents nor --ppd is provided."""
    postcodes_csv = tmp_path / "postcodes.csv"
    postcodes_csv.write_text("postcode,lat,lon,lsoa21cd\n", encoding="utf-8")

    with pytest.raises(ValueError, match="--ons-rents or --ppd"):
        rents.build_rents_table(postcodes_path=postcodes_csv)


def test_read_hex_filter_rejects_unknown_binary_magic(tmp_path: Path) -> None:
    """Reject a .bin hex filter that is neither LCMW nor LCMR."""
    bad_bin = tmp_path / "unknown.bin"
    bad_bin.write_bytes(b"XXXX\x01\x00\x00\x00\x00\x00\x00\x00")
    with pytest.raises(ValueError, match="Unsupported binary hex filter magic"):
        rents.read_hex_filter(bad_bin)


@pytest.mark.parametrize(
    ("offset", "patch", "message"),
    [
        (4, struct.pack("<H", 99), "version"),
        (6, struct.pack("<H", 1), "flags"),
        (8, struct.pack("<I", 0), "length"),
        (12, struct.pack("<I", 0), "length"),
        (16, struct.pack("<I", 0), "length"),
        # Two u64 cells follow the 20-byte header, then the u32 CSR offsets.
        (20, struct.pack("<Q", 0xFFFFFFFFFFFFFFFF), "strictly ascending"),
        (36, struct.pack("<I", 1), "station_edge_offsets"),
        (44, struct.pack("<H", 9), "edge_hex_ids"),
        (48, b"\xff", "edge_walk_mins"),
    ],
)
def test_read_hex_filter_rejects_corrupt_walks_fields(
    tmp_path: Path, offset: int, patch: bytes, message: str
) -> None:
    """Reject an LCMW filter with any corrupt header, CSR or edge field."""
    path = tmp_path / "h3_walks.bin"
    _write_lcmw_bin(path, [item[0] for item in _distinct_london_hexes(2)])
    data = bytearray(path.read_bytes())
    data[offset : offset + len(patch)] = patch
    path.write_bytes(data)

    with pytest.raises(ValueError, match=message):
        rents.read_hex_filter(path)


def test_read_hex_filter_rejects_walks_length_mismatch(tmp_path: Path) -> None:
    """Reject an LCMW filter truncated at any byte or with trailing data."""
    path = tmp_path / "h3_walks.bin"
    _write_lcmw_bin(path, [item[0] for item in _distinct_london_hexes(2)])
    data = path.read_bytes()

    for bad in (*(data[:size] for size in range(len(data))), data + b"\x00"):
        path.write_bytes(bad)
        with pytest.raises(ValueError):
            rents.read_hex_filter(path)


def test_write_parquet_atomic_cleanup_on_replace_failure(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Remove temp Parquet file when atomic replace fails."""
    df = pl.DataFrame(schema=rents.RENTS_SCHEMA)
    target = tmp_path / "rents.parquet"

    def fail_replace(_src: Path, _dst: Path) -> None:
        raise OSError("simulated parquet replace failure")

    monkeypatch.setattr(os, "replace", fail_replace)
    with pytest.raises(OSError, match="simulated parquet replace failure"):
        rents._write_parquet_atomic(df, target)

    assert not target.exists()
    assert list(tmp_path.iterdir()) == []


def test_load_postcodes_handles_mixed_type_onspd_csv_and_padded_coords(
    tmp_path: Path,
) -> None:
    """Load ONSPD-shaped CSV with late alphanumeric codes and padded coords."""
    (h0, lat0, lon0), (h1, lat1, lon1) = _distinct_london_hexes(2)

    rows = ["pcds,lat,long,lsoa21cd,msoa21cd,oslaua,ru11ind"]
    for idx in range(105):
        rows.append(f"E1 {idx:03d},{lat0},{lon0},E01000001,E02000001,E09000030,6")
    # Row 106 switches ru11ind from numeric to alphanumeric past Polars'
    # 100-row inference window and pads lat/lon with whitespace.
    rows.append(f'SW1A 1AA," {lat1} ","  {lon1}\t",E01000002,E02000002,E09000033,A1')

    onspd_csv = tmp_path / "onspd.csv"
    onspd_csv.write_text("\n".join(rows) + "\n", encoding="utf-8")

    loaded = rents._load_postcodes(onspd_csv)

    assert loaded.height == 106
    sw1a = loaded.filter(pl.col("postcode_norm") == "SW1A1AA")
    assert sw1a.height == 1
    assert sw1a["hex_h3"].to_list() == [h1]
    assert sw1a["lsoa21cd"].to_list() == ["E01000002"]
    assert sw1a["msoa21cd"].to_list() == ["E02000002"]
    assert sw1a["ladcd"].to_list() == ["E09000033"]
    assert loaded.filter(pl.col("postcode_norm") == "E1000")["hex_h3"].to_list() == [h0]


def test_official_onspd_column_aliases_for_postcodes_and_ons(
    tmp_path: Path,
) -> None:
    """Resolve official ONSPD lsoa21/msoa21 and lsoa11/msoa11 aliases."""
    (h0, lat0, lon0), (h1, lat1, lon1) = _distinct_london_hexes(2)

    # Prefer 2021 columns when both 2011 and 2021 ONSPD columns are present.
    onspd_21 = tmp_path / "onspd_21.csv"
    onspd_21.write_text(
        "\n".join(
            [
                "pcd,lat,long,lsoa11,lsoa21,msoa11,msoa21,oslaua",
                f"SW1A 1AA,{lat0},{lon0},"
                "E01_OLD_1,E01_NEW_1,E02_OLD_1,E02_NEW_1,E09000033",
                f"SW1A 2AA,{lat1},{lon1},"
                "E01_OLD_2,E01_NEW_2,E02_OLD_2,E02_NEW_2,E09000033",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    ons_21 = tmp_path / "ons_21.csv"
    ons_21.write_text(
        "\n".join(
            [
                "lsoa21,msoa21,median_rent_gbp",
                "E01_NEW_1,,2300",
                ",E02_NEW_2,1950",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    table_21 = rents.build_rents_table(
        postcodes_path=onspd_21,
        ons_rents_path=ons_21,
    )
    by_hex_21 = dict(
        zip(
            table_21["hex_h3"].to_list(),
            table_21["median_rent_gbp"].to_list(),
            strict=True,
        )
    )
    assert by_hex_21 == {h0: 2300, h1: 1950}

    # Support 2011 ONSPD column names when 2021 columns are absent.
    onspd_11 = tmp_path / "onspd_11.csv"
    onspd_11.write_text(
        "\n".join(
            [
                "pcd,lat,long,lsoa11,msoa11",
                f"SW1A 1AA,{lat0},{lon0},E01_OLD_1,E02_OLD_1",
                f"SW1A 2AA,{lat1},{lon1},E01_OLD_2,E02_OLD_2",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    ons_11 = tmp_path / "ons_11.csv"
    ons_11.write_text(
        "\n".join(
            [
                "lsoa11,msoa11,median_rent_gbp",
                "E01_OLD_1,,2100",
                ",E02_OLD_2,1800",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    table_11 = rents.build_rents_table(
        postcodes_path=onspd_11,
        ons_rents_path=ons_11,
    )
    by_hex_11 = dict(
        zip(
            table_11["hex_h3"].to_list(),
            table_11["median_rent_gbp"].to_list(),
            strict=True,
        )
    )
    assert by_hex_11 == {h0: 2100, h1: 1800}


def _write_onspd_nov_2025(path: Path) -> None:
    """Write two postcodes in different hexes with the real ONSPD header.

    Fill every other column with its own name, so that reading the wrong
    census vintage is visible. Suffix the 2021 codes with the row number, so
    that the postcodes share only their LAD.
    """
    columns = ONSPD_NOV_2025_HEADER.split(",")
    lines = [ONSPD_NOV_2025_HEADER]
    for idx, lat in enumerate(("51.5", "51.52")):
        values = {
            "pcds": f"SW1A {idx}AA",
            "lat": lat,
            "long": "-0.1",
            "lsoa21cd": f"lsoa21cd-{idx}",
            "msoa21cd": f"msoa21cd-{idx}",
        }
        lines.append(",".join(values.get(col, col) for col in columns))
    path.write_text("\n".join(lines) + "\n")


def test_load_postcodes_reads_november_2025_onspd(tmp_path: Path) -> None:
    """Pick 2021 census codes and the yearly LAD code from a real header."""
    postcodes = tmp_path / "onspd.csv"
    _write_onspd_nov_2025(postcodes)

    loaded = rents._load_postcodes(postcodes)
    assert loaded["postcode_norm"].to_list() == ["SW1A0AA", "SW1A1AA"]
    assert loaded["lsoa21cd"].to_list() == ["LSOA21CD-0", "LSOA21CD-1"]
    assert loaded["msoa21cd"].to_list() == ["MSOA21CD-0", "MSOA21CD-1"]
    assert loaded["ladcd"].to_list() == ["LAD25CD", "LAD25CD"]


@pytest.mark.parametrize("rents_column", ["lad25cd", "area_code"])
def test_cli_uses_november_2025_onspd_lad_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rents_column: str
) -> None:
    """Fall back to LAD rents and prices through the yearly LAD column."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    postcodes = tmp_path / "onspd.csv"
    _write_onspd_nov_2025(postcodes)
    ons = tmp_path / "ons.csv"
    ons.write_text(f"{rents_column},median_rent_gbp\nLAD25CD,2000\n")
    ppd = tmp_path / "ppd.csv"
    ppd.write_text("price,postcode\n400000,SW1A 0AA\n600000,SW1A 1AA\n")
    out = tmp_path / "rents.bin"

    argv = ["rents", "build", "--postcodes", str(postcodes), "--out", str(out)]
    argv += ["--ons-rents", str(ons), "--ppd", str(ppd), "--min-ppd-sales", "2"]
    assert cli.main(argv) == 0

    table = rents.read_rents_bin(out)
    assert table["median_rent_gbp"].to_list() == [2000, 2000]
    assert table["median_price_k_gbp"].to_list() == [500, 500]


@pytest.mark.parametrize(
    ("columns", "expected"),
    [
        (["lad24cd", "LAD26CD", "lad25cd"], "LAD26CD"),
        (["lad26cd", "oslaua"], "oslaua"),
        (["lad26cd", "lad", "ladcd"], "ladcd"),
        (["lad26nm", "lad2026cd", "xlad26cd"], None),
    ],
)
def test_lad_column_precedence(
    tmp_path: Path, columns: list[str], expected: str | None
) -> None:
    """Prefer unversioned LAD names, then the latest year, for both inputs."""
    codes = ",".join(columns)
    postcodes = tmp_path / "postcodes.csv"
    postcodes.write_text(
        f"postcode,lat,lon,lsoa,{codes}\nSW1A 1AA,51.5,-0.1,L1,{codes}\n"
    )
    ons = tmp_path / "ons.csv"
    ons.write_text(f"median_rent_gbp,{codes}\n2000,{codes}\n")

    code = expected.upper() if expected is not None else None
    assert rents._load_postcodes(postcodes)["ladcd"].to_list() == [code]
    if code is None:
        with pytest.raises(ValueError, match="must contain one of"):
            rents._load_ons_rents(ons)
    else:
        assert rents._load_ons_rents(ons)["area_code"].to_list() == [code]


def test_read_ppd_raw_skips_leading_blank_lines(tmp_path: Path) -> None:
    """Skip leading blank lines before headerless and titled PPD CSV rows."""
    (h0, lat0, lon0) = _distinct_london_hexes(1)[0]
    postcodes_csv = tmp_path / "postcodes.csv"
    postcodes_csv.write_text(
        f"postcode,lat,lon,lsoa21cd\nSW1A 1AA,{lat0},{lon0},L1\n",
        encoding="utf-8",
    )

    headerless_ppd = tmp_path / "ppd_headerless_blanks.csv"
    headerless_ppd.write_text(
        "\n".join(
            [
                "",
                "   ",
                '"{1}","400000","2024-06-01 00:00","SW1A 1AA","F","N","L",'
                '"1","","STREET","","LONDON","WESTMINSTER","GL","A","A"',
                '"{2}","600000","2024-06-02 00:00","SW1A 1AA","F","N","L",'
                '"2","","STREET","","LONDON","WESTMINSTER","GL","A","A"',
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    raw_headerless = rents._read_ppd_raw(headerless_ppd)
    assert raw_headerless.columns == list(rents.PPD_HEADERLESS_COLUMNS)
    assert raw_headerless.height == 2

    table = rents.build_rents_table(
        postcodes_path=postcodes_csv,
        ppd_path=headerless_ppd,
        min_ppd_sales=2,
    )
    assert table["hex_h3"].to_list() == [h0]
    assert table["median_price_k_gbp"].to_list() == [500]

    titled_ppd = tmp_path / "ppd_titled_blanks.csv"
    titled_ppd.write_text(
        "\n   \nprice,postcode,date_of_transfer\n500000,SW1A 1AA,2024-06-01\n",
        encoding="utf-8",
    )
    raw_titled = rents._read_ppd_raw(titled_ppd)
    assert raw_titled.columns == ["price", "postcode", "date_of_transfer"]
    assert raw_titled.height == 1


@pytest.mark.parametrize(
    "value", ["123", "0x123", "88194ad14dfffff", "0x88194ad14dfffff"]
)
@pytest.mark.parametrize("suffix", [".csv", ".parquet"])
def test_hex_filter_rejects_invalid_string_cells(
    tmp_path: Path, value: str, suffix: str
) -> None:
    """Reject malformed and wrong-resolution H3 cells in textual filters."""
    path = tmp_path / f"filter{suffix}"
    df = pl.DataFrame({"hex_h3": [value]})
    if suffix == ".csv":
        df.write_csv(path)
    else:
        df.write_parquet(path)
    with pytest.raises(ValueError, match="H3"):
        rents.read_hex_filter(path)


@pytest.mark.parametrize("cell", [123, 0x88194AD14DFFFFF])
@pytest.mark.parametrize("kind", ["parquet", "lcmw", "lcmr"])
def test_hex_filter_rejects_invalid_integer_cells(
    tmp_path: Path, cell: int, kind: str
) -> None:
    """Reject invalid and wrong-resolution integers in each filter format."""
    path = tmp_path / f"filter.{kind}"
    if kind == "parquet":
        pl.DataFrame({"hex_h3": [cell]}).write_parquet(path)
    elif kind == "lcmw":
        _write_lcmw_bin(path, [cell])
    else:
        path.write_bytes(struct.pack("<4sHHIQHH", b"LCMR", 1, 0, 1, cell, 0, 0))
        with pytest.raises(ValueError, match="H3"):
            rents.read_rents_bin(path)
    with pytest.raises(ValueError, match="H3"):
        rents.read_hex_filter(path)


@pytest.mark.parametrize("cell", [123, 0x88194AD14DFFFFF])
def test_write_rents_bin_rejects_invalid_cells(tmp_path: Path, cell: int) -> None:
    """Reject invalid and wrong-resolution cells before replacing an LCMR."""
    path = tmp_path / "rents.bin"
    path.write_bytes(b"existing snapshot")
    table = pl.DataFrame(
        {"hex_h3": [cell], "median_rent_gbp": [0], "median_price_k_gbp": [0]}
    )
    with pytest.raises(ValueError, match="H3"):
        rents.write_rents_bin(table, path)
    assert path.read_bytes() == b"existing snapshot"


@pytest.mark.parametrize("kind", ["csv", "string_parquet", "integer_parquet"])
def test_hex_filter_rejects_null_cells(tmp_path: Path, kind: str) -> None:
    """Reject null H3 cells instead of silently dropping them."""
    cell = _distinct_london_hexes(1)[0][0]
    path = tmp_path / f"filter.{kind.removeprefix('string_').removeprefix('integer_')}"
    if kind == "csv":
        path.write_text(f"hex_h3,name\n{cell},a\n,b\n")
    elif kind == "string_parquet":
        pl.DataFrame({"hex_h3": [f"{cell:x}", None]}).write_parquet(path)
    else:
        pl.DataFrame({"hex_h3": [cell, None]}).write_parquet(path)

    with pytest.raises(ValueError, match="null H3 cells"):
        rents.read_hex_filter(path)


def test_hex_filter_accepts_mixed_h3_strings(tmp_path: Path) -> None:
    """Accept decimal, prefixed hex and bare H3 strings in the same filter."""
    a, b, c = [item[0] for item in _distinct_london_hexes(3)]
    path = tmp_path / "filter.csv"
    path.write_text(f"hex_h3\n{a}\n{b:#x}\n{c:x}\n")
    assert rents.read_hex_filter(path) == {a, b, c}


def test_read_hex_filter_rejects_negative_signed_int_and_invalid_inputs(
    tmp_path: Path,
) -> None:
    """Reject negative Int64 hex filters, missing columns, and bad strings."""
    neg_pq = tmp_path / "neg.parquet"
    pl.DataFrame({"hex_h3": pl.Series([-1], dtype=pl.Int64)}).write_parquet(neg_pq)
    with pytest.raises(ValueError, match="negative"):
        rents.read_hex_filter(neg_pq)

    (h0, _lat0, _lon0) = _distinct_london_hexes(1)[0]
    pos_pq = tmp_path / "pos.parquet"
    pl.DataFrame({"hex_h3": pl.Series([h0], dtype=pl.Int64)}).write_parquet(pos_pq)
    assert rents.read_hex_filter(pos_pq) == {h0}

    missing_col_csv = tmp_path / "missing_col.csv"
    missing_col_csv.write_text("other_col\n123\n", encoding="utf-8")
    with pytest.raises(ValueError, match="must contain a 'hex_h3' column"):
        rents.read_hex_filter(missing_col_csv)

    bad_str_csv = tmp_path / "bad_str.csv"
    bad_str_csv.write_text("hex_h3\nnot_a_valid_h3\n", encoding="utf-8")
    with pytest.raises(ValueError, match="Invalid H3 cell string"):
        rents.read_hex_filter(bad_str_csv)

    empty_str_csv = tmp_path / "empty_str.csv"
    empty_str_csv.write_text('hex_h3\n"   "\n', encoding="utf-8")
    with pytest.raises(ValueError, match="Empty H3 cell value"):
        rents.read_hex_filter(empty_str_csv)


def test_numeric_ons_parquet_and_date_ppd_parquet(tmp_path: Path) -> None:
    """Load numeric ONS rent Parquet and pl.Date PPD Parquet cleanly."""
    (h0, lat0, lon0), (h1, lat1, lon1) = _distinct_london_hexes(2)

    postcodes_pq = tmp_path / "postcodes.parquet"
    pl.DataFrame(
        {
            "postcode": ["SW1A 1AA", "SW1A 2AA"],
            "lat": [lat0, lat1],
            "lon": [lon0, lon1],
            "lsoa21cd": ["L1", "L2"],
        }
    ).write_parquet(postcodes_pq)

    ons_pq = tmp_path / "ons_numeric.parquet"
    pl.DataFrame(
        {
            "area_code": ["L1", "L1", "L1", "L2"],
            "median_rent_gbp": pl.Series(
                [2000.0, 2200.0, -50.0, None], dtype=pl.Float64
            ),
        }
    ).write_parquet(ons_pq)

    ppd_pq = tmp_path / "ppd_date.parquet"
    pl.DataFrame(
        {
            "price": [300_000, 500_000, 700_000],
            "postcode": ["SW1A 1AA", "SW1A 1AA", "SW1A 1AA"],
            "date_of_transfer": pl.Series(
                [date(2023, 12, 31), date(2024, 1, 1), date(2024, 6, 15)],
                dtype=pl.Date,
            ),
        }
    ).write_parquet(ppd_pq)

    table = rents.build_rents_table(
        postcodes_path=postcodes_pq,
        ons_rents_path=ons_pq,
        ppd_path=ppd_pq,
        since_date=date(2024, 1, 1),
        min_ppd_sales=2,
    )
    by_hex = {
        row["hex_h3"]: (row["median_rent_gbp"], row["median_price_k_gbp"])
        for row in table.to_dicts()
    }
    assert by_hex == {h0: (2100, 600), h1: (0, 0)}


def test_empty_and_disjoint_inputs_return_empty_or_zero_metrics(
    tmp_path: Path,
) -> None:
    """Handle empty inputs and disjoint hex filters without errors."""
    (h0, lat0, lon0), (h_other, _lat1, _lon1) = _distinct_london_hexes(2)

    valid_postcodes = tmp_path / "postcodes.csv"
    valid_postcodes.write_text(
        f"postcode,lat,lon,lsoa21cd\nSW1A 1AA,{lat0},{lon0},L1\n",
        encoding="utf-8",
    )
    empty_postcodes = tmp_path / "empty_postcodes.csv"
    empty_postcodes.write_text(
        "postcode,lat,lon,lsoa21cd\nZZ99 3CZ,99.999999,0.0,L1\n",
        encoding="utf-8",
    )
    suppressed_ons = tmp_path / "suppressed_ons.csv"
    suppressed_ons.write_text(
        "area_code,median_rent_gbp\nL1,..\nL2,0\n",
        encoding="utf-8",
    )
    blank_ppd = tmp_path / "blank_ppd.csv"
    blank_ppd.write_text("\n\n", encoding="utf-8")
    unmatched_ppd = tmp_path / "unmatched_ppd.csv"
    unmatched_ppd.write_text(
        "price,postcode\n500000,EC1A 1BB\n",
        encoding="utf-8",
    )

    empty_pc_table = rents.build_rents_table(
        postcodes_path=empty_postcodes,
        ons_rents_path=suppressed_ons,
    )
    assert empty_pc_table.height == 0
    assert empty_pc_table.schema == rents.RENTS_SCHEMA

    empty_metrics_table = rents.build_rents_table(
        postcodes_path=valid_postcodes,
        ons_rents_path=suppressed_ons,
        ppd_path=blank_ppd,
    )
    assert empty_metrics_table.to_dicts() == [
        {
            "hex_h3": h0,
            "median_rent_gbp": 0,
            "median_rent_1bed_gbp": 0,
            "median_rent_2bed_gbp": 0,
            "median_rent_3bed_gbp": 0,
            "median_price_k_gbp": 0,
            "price_sales_count": 0,
            "last_sold_days": 0,
        }
    ]

    unmatched_table = rents.build_rents_table(
        postcodes_path=valid_postcodes,
        ppd_path=unmatched_ppd,
        min_ppd_sales=1,
    )
    assert unmatched_table.to_dicts() == [
        {
            "hex_h3": h0,
            "median_rent_gbp": 0,
            "median_rent_1bed_gbp": 0,
            "median_rent_2bed_gbp": 0,
            "median_rent_3bed_gbp": 0,
            "median_price_k_gbp": 0,
            "price_sales_count": 0,
            "last_sold_days": 0,
        }
    ]

    empty_filter = tmp_path / "empty_filter.bin"
    _write_lcmw_bin(empty_filter, [])
    empty_filter_table = rents.build_rents_table(
        postcodes_path=valid_postcodes,
        ons_rents_path=suppressed_ons,
        hex_filter_path=empty_filter,
    )
    assert empty_filter_table.height == 0
    assert empty_filter_table.schema == rents.RENTS_SCHEMA

    disjoint_filter = tmp_path / "disjoint_filter.bin"
    _write_lcmw_bin(disjoint_filter, [h_other])
    disjoint_table = rents.build_rents_table(
        postcodes_path=valid_postcodes,
        ons_rents_path=suppressed_ons,
        hex_filter_path=disjoint_filter,
    )
    assert disjoint_table.height == 0
    assert disjoint_table.schema == rents.RENTS_SCHEMA


@pytest.mark.parametrize("empty_by", ["postcodes", "empty_filter", "disjoint_filter"])
@pytest.mark.parametrize("bad_source", [None, "ons", "ppd", "hex_filter"])
def test_empty_output_still_validates_every_source(
    tmp_path: Path, empty_by: str, bad_source: str | None
) -> None:
    """Reject invalid sources even when no hexes remain in the output."""
    (_cell, lat, lon), (other, _lat, _lon) = _distinct_london_hexes(2)
    postcodes = tmp_path / "postcodes.csv"
    row = "" if empty_by == "postcodes" else f"SW1A 1AA,{lat},{lon},L1\n"
    postcodes.write_text(f"postcode,lat,lon,lsoa\n{row}")
    ons = tmp_path / "ons.csv"
    ons.write_text("area_code,median_rent_gbp\nL1,2000\n")
    ppd = tmp_path / "ppd.csv"
    ppd.write_text("price,postcode,date_of_transfer\n500000,SW1A 1AA,2024-06-01\n")
    hex_filter = tmp_path / "filter.csv"
    hex_filter.write_text(
        "hex_h3\n" if empty_by == "empty_filter" else f"hex_h3\n{other}\n"
    )

    def _build() -> pl.DataFrame:
        return rents.build_rents_table(
            postcodes_path=postcodes,
            ons_rents_path=ons,
            ppd_path=ppd,
            hex_filter_path=hex_filter,
            since_date=date(2024, 1, 1),
        )

    if bad_source is None:
        table = _build()
        assert table.height == 0
        assert table.schema == rents.RENTS_SCHEMA
        return

    if bad_source == "ons":
        ons.write_text("area_code\nL1\n")
        message = "median_rent_gbp"
    elif bad_source == "ppd":
        ppd.write_text("price,postcode\n500000,SW1A 1AA\n")
        message = "date_of_transfer"
    else:
        hex_filter.write_text("other\n1\n")
        message = "hex_h3"
    with pytest.raises(ValueError, match=message):
        _build()


def test_input_schema_validation_errors(tmp_path: Path) -> None:
    """Raise ValueError on missing required columns or malformed PPD CSVs."""
    bad_pc = tmp_path / "bad_postcodes.csv"
    bad_pc.write_text("foo,bar\n1,2\n", encoding="utf-8")
    with pytest.raises(ValueError, match="missing required columns"):
        rents._load_postcodes(bad_pc)

    ons_no_rent = tmp_path / "ons_no_rent.csv"
    ons_no_rent.write_text("area_code,other\nL1,100\n", encoding="utf-8")
    with pytest.raises(ValueError, match="median_rent_gbp"):
        rents._load_ons_rents(ons_no_rent)

    ons_no_geo = tmp_path / "ons_no_geo.csv"
    ons_no_geo.write_text("region,median_rent_gbp\nLondon,2000\n", encoding="utf-8")
    with pytest.raises(ValueError, match="must contain one of"):
        rents._load_ons_rents(ons_no_geo)

    malformed_ppd = tmp_path / "malformed_ppd.csv"
    malformed_ppd.write_text("a,b,c,d,e\n1,2,3,4,5\n", encoding="utf-8")
    with pytest.raises(ValueError, match="headerless 16-column"):
        rents._read_ppd_raw(malformed_ppd)

    ppd_missing_cols = tmp_path / "ppd_missing_cols.parquet"
    pl.DataFrame({"other": [1]}).write_parquet(ppd_missing_cols)
    with pytest.raises(ValueError, match="missing required columns: price, postcode"):
        rents._load_ppd(ppd_missing_cols)

    ppd_missing_date = tmp_path / "ppd_missing_date.parquet"
    pl.DataFrame({"price": [500_000], "postcode": ["SW1A 1AA"]}).write_parquet(
        ppd_missing_date
    )
    with pytest.raises(ValueError, match="date_of_transfer"):
        rents._load_ppd(ppd_missing_date, since_date=date(2024, 1, 1))

    with pytest.raises(ValueError, match="min_ppd_sales must be >= 1"):
        rents.build_rents_table(
            postcodes_path=bad_pc,
            ons_rents_path=ons_no_rent,
            min_ppd_sales=0,
        )


def test_rents_subcommand_registers_prep(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Expose `rents prep` alongside `rents build` under `commute-etl rents`."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    assert cli.main(["rents"]) == 0
    help_text = capsys.readouterr().out
    assert "build" in help_text
    assert "prep" in help_text


def test_bedroom_rent_bands_aliases_dedup_and_independent_fallbacks(
    tmp_path: Path,
) -> None:
    """Propagate 1/2/3-bed rents independently through LSOA -> MSOA -> LAD."""
    (h0, lat0, lon0), (h1, lat1, lon1), (h2, lat2, lon2) = _distinct_london_hexes(3)

    postcodes_csv = tmp_path / "postcodes.csv"
    postcodes_csv.write_text(
        "\n".join(
            [
                "postcode,lat,lon,lsoa21cd,msoa21cd,ladcd",
                # h0: LSOA1 has all + 1bed, MSOA1 has 2bed, LAD1 has 3bed.
                f"SW1A 1AA,{lat0},{lon0},LSOA1,MSOA1,LAD1",
                # h1: LSOA2 has suppressed 1bed and missing 3bed -> falls back.
                f"SW1A 2AA,{lat1},{lon1},LSOA2,MSOA2,LAD1",
                # h2: unknown geography -> all zeros.
                f"SW1A 3AA,{lat2},{lon2},LSOA9,MSOA9,LAD9",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    ons_csv = tmp_path / "ons_aliases.csv"
    ons_csv.write_text(
        "\n".join(
            [
                "area_code,median_rent_gbp,rent_1bed,two_bed_rent,3bed_rent",
                # Duplicate rows for LSOA1 deduplicate per band via median.
                "LSOA1,2400,1800,..,:",
                "LSOA1,2600,2000,[c],-",
                "MSOA1,2300,1750,2550,[c]",
                "LSOA2,..,..,2450,..",
                "LAD1,2100,1600,2200,3100",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    table = rents.build_rents_table(
        postcodes_path=postcodes_csv,
        ons_rents_path=ons_csv,
    )
    assert table.schema == rents.RENTS_SCHEMA
    by_hex = {row["hex_h3"]: row for row in table.to_dicts()}

    assert by_hex[h0] == {
        "hex_h3": h0,
        "median_rent_gbp": 2500,
        "median_rent_1bed_gbp": 1900,
        "median_rent_2bed_gbp": 2550,
        "median_rent_3bed_gbp": 3100,
        "median_price_k_gbp": 0,
        "price_sales_count": 0,
        "last_sold_days": 0,
    }
    assert by_hex[h1] == {
        "hex_h3": h1,
        "median_rent_gbp": 2100,
        "median_rent_1bed_gbp": 1600,
        "median_rent_2bed_gbp": 2450,
        "median_rent_3bed_gbp": 3100,
        "median_price_k_gbp": 0,
        "price_sales_count": 0,
        "last_sold_days": 0,
    }
    assert by_hex[h2] == {
        "hex_h3": h2,
        "median_rent_gbp": 0,
        "median_rent_1bed_gbp": 0,
        "median_rent_2bed_gbp": 0,
        "median_rent_3bed_gbp": 0,
        "median_price_k_gbp": 0,
        "price_sales_count": 0,
        "last_sold_days": 0,
    }

    bin_path = tmp_path / "bands.bin"
    written = rents.write_rents_bin(table, bin_path)
    assert written == 12 + 3 * 22
    assert rents.read_rents_bin(bin_path).equals(table)


def test_lcmr_v2_matches_rust_shared_golden_file(tmp_path: Path) -> None:
    """Verify LCMR v2 decode matches the Rust golden file and writes v3."""
    golden = Path(__file__).parents[2] / "engine/router-core/tests/golden/rents_v2.bin"
    expected = pl.DataFrame(
        {
            "hex_h3": pl.Series(
                [0x0891_94AD_1683_FFFF, 0x0891_94AD_229B_FFFF], dtype=pl.UInt64
            ),
            "median_rent_gbp": pl.Series([2000, 0], dtype=pl.UInt16),
            "median_rent_1bed_gbp": pl.Series([1550, 0], dtype=pl.UInt16),
            "median_rent_2bed_gbp": pl.Series([2100, 0], dtype=pl.UInt16),
            "median_rent_3bed_gbp": pl.Series([2700, 0], dtype=pl.UInt16),
            "median_price_k_gbp": pl.Series([500, 0], dtype=pl.UInt16),
            "price_sales_count": pl.Series([0, 0], dtype=pl.UInt16),
            "last_sold_days": pl.Series([0, 0], dtype=pl.UInt16),
        }
    )

    decoded = rents.read_rents_bin(golden)
    assert decoded.schema == rents.RENTS_SCHEMA
    assert decoded.equals(expected)

    written_path = tmp_path / "rents_v3.bin"
    assert rents.write_rents_bin(expected, written_path) == 12 + 2 * 22
    assert rents.read_rents_bin(written_path).equals(expected)


def _days_since_epoch(d: date) -> int:
    """Return integer days since 1970-01-01 UTC."""
    return (d - date(1970, 1, 1)).days


def test_ppd_sample_metadata_direct_and_deduplicated_fallbacks(
    tmp_path: Path,
) -> None:
    """Track exact count and latest date atomically across fallback levels."""
    hexes = _distinct_london_hexes(7)
    (
        (h_direct, lat0, lon0),
        (h_lsoa_multi_pc, lat1, lon1),
        (h_two_lsoas, lat2, lon2),
        (h_msoa_fb, lat3, lon3),
        (h_lad_fb, lat4, lon4),
        (h_none, lat5, lon5),
        (h_lsoa2_donor, lat6, lon6),
    ) = hexes

    postcodes_csv = tmp_path / "postcodes.csv"
    postcodes_csv.write_text(
        "\n".join(
            [
                "postcode,lat,lon,lsoa21cd,msoa21cd,ladcd",
                # h_direct: 3 direct sales -> wins at hex level.
                f"SW1A 1AA,{lat0},{lon0},LSOA1,MSOA1,LAD1",
                # h_lsoa_multi_pc: 3 postcodes all in LSOA1 (1 sale in hex ->
                # falls back to LSOA1; must not triple-count LSOA1's 4 sales).
                f"SW1A 1AB,{lat1},{lon1},LSOA1,MSOA1,LAD1",
                f"SW1A 1AC,{lat1},{lon1},LSOA1,MSOA1,LAD1",
                f"SW1A 1AD,{lat1},{lon1},LSOA1,MSOA1,LAD1",
                # h_two_lsoas: 2 postcodes in LSOA1 (4 sales, med 475k) and 1
                # in LSOA2 (3 sales, med 800k) -> postcode-weighted median
                # [475k, 475k, 800k] = 475k, deduplicated count = 4 + 3 = 7.
                f"SW1A 2AA,{lat2},{lon2},LSOA1,MSOA1,LAD1",
                f"SW1A 2AB,{lat2},{lon2},LSOA1,MSOA1,LAD1",
                f"SW1A 2AC,{lat2},{lon2},LSOA2,MSOA1,LAD1",
                # h_msoa_fb: 2 postcodes in LSOA3 (0 sales), MSOA1 (7 sales).
                f"SW1A 3AA,{lat3},{lon3},LSOA3,MSOA1,LAD1",
                f"SW1A 3AB,{lat3},{lon3},LSOA3,MSOA1,LAD1",
                # h_lad_fb: 2 postcodes in LSOA4/MSOA2 (0 sales), LAD1 (7).
                f"SW1A 4AA,{lat4},{lon4},LSOA4,MSOA2,LAD1",
                f"SW1A 4AB,{lat4},{lon4},LSOA4,MSOA2,LAD1",
                # h_none: isolated LAD2 with 1 sale (< 3) -> all zeros.
                f"E1 6AN,{lat5},{lon5},LSOA9,MSOA9,LAD2",
                # h_lsoa2_donor: holds the 3 sales in LSOA2 so h_two_lsoas has
                # 0 direct sales and falls back to LSOA1 + LSOA2.
                f"SW1A 5AA,{lat6},{lon6},LSOA2,MSOA1,LAD1",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    ppd_csv = tmp_path / "ppd.csv"
    ppd_csv.write_text(
        "\n".join(
            [
                "price,postcode,date_of_transfer",
                # 3 sales in h_direct (LSOA1): med 450k, max date 2025-03-10.
                "400000,SW1A 1AA,2025-01-15",
                "450000,SW1A 1AA,2025-02-20",
                "500000,SW1A 1AA,2025-03-10",
                # 1 sale in h_lsoa_multi_pc (LSOA1): LSOA1 has 4 sales,
                # prices [400k, 450k, 500k, 900k] -> med 475k, max 2025-04-05.
                "900000,SW1A 1AB,2025-04-05",
                # 1 sale in h_none (LAD2 < 3 -> unqualified).
                "750000,E1 6AN,2025-05-01",
                # 3 sales in h_lsoa2_donor (LSOA2): med 800k, max 2025-08-18.
                "700000,SW1A 5AA,2025-06-01",
                "800000,SW1A 5AA,2025-07-12",
                "900000,SW1A 5AA,2025-08-18",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    table = rents.build_rents_table(
        postcodes_path=postcodes_csv,
        ppd_path=ppd_csv,
        min_ppd_sales=3,
    )
    by_hex = {
        row["hex_h3"]: (
            row["median_price_k_gbp"],
            row["price_sales_count"],
            row["last_sold_days"],
        )
        for row in table.to_dicts()
    }

    # Direct hex wins: 3 sales, max date 2025-03-10 (NOT LSOA1's 2025-04-05).
    assert by_hex[h_direct] == (450, 3, _days_since_epoch(date(2025, 3, 10)))
    # LSOA1 donor fallback with 3 postcodes in LSOA1: 4 sales (NOT 12).
    assert by_hex[h_lsoa_multi_pc] == (475, 4, _days_since_epoch(date(2025, 4, 5)))
    # Hex spanning LSOA1 (2 postcodes, 4 sales, 475k) + LSOA2 (1 postcode,
    # 3 sales, 800k): postcode-weighted median([475, 475, 800]) = 475,
    # deduplicated count = 4 + 3 = 7, max date = 2025-08-18.
    assert by_hex[h_two_lsoas] == (475, 7, _days_since_epoch(date(2025, 8, 18)))
    # MSOA1 fallback with 2 postcodes in same MSOA1: 7 sales (NOT 14),
    # prices [400, 450, 500, 700, 800, 900, 900] -> med 700k.
    assert by_hex[h_msoa_fb] == (700, 7, _days_since_epoch(date(2025, 8, 18)))
    # LAD1 fallback with 2 postcodes in same LAD1: 7 sales (NOT 14).
    assert by_hex[h_lad_fb] == (700, 7, _days_since_epoch(date(2025, 8, 18)))
    # Direct hex donor for LSOA2: 3 sales, med 800k.
    assert by_hex[h_lsoa2_donor] == (800, 3, _days_since_epoch(date(2025, 8, 18)))
    # Unqualified hex: price=0 -> count=0 and last_sold_days=0.
    assert by_hex[h_none] == (0, 0, 0)


def test_ppd_fallback_weights_prices_by_postcode_and_deduplicates_counts(
    tmp_path: Path,
) -> None:
    """Weight fallback prices by postcode count while deduplicating counts."""
    (
        (h_target, lat_t, lon_t),
        (h_donor_a, lat_a, lon_a),
        (h_donor_b, lat_b, lon_b),
    ) = _distinct_london_hexes(3)

    postcodes_csv = tmp_path / "postcodes.csv"
    postcodes_csv.write_text(
        "\n".join(
            [
                "postcode,lat,lon,lsoa21cd",
                # Target hex: 2 postcodes in LSOA_A, 1 postcode in LSOA_B,
                # and 0 direct sales so it falls back to LSOA level.
                f"SW1A 1AA,{lat_t},{lon_t},LSOA_A",
                f"SW1A 1AB,{lat_t},{lon_t},LSOA_A",
                f"SW1A 1AC,{lat_t},{lon_t},LSOA_B",
                # Donor hexes hold the qualifying sales for LSOA_A and LSOA_B.
                f"SW1A 2AA,{lat_a},{lon_a},LSOA_A",
                f"SW1A 3AA,{lat_b},{lon_b},LSOA_B",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    ppd_csv = tmp_path / "ppd.csv"
    ppd_csv.write_text(
        "\n".join(
            [
                "price,postcode,date_of_transfer",
                # LSOA_A: 3 sales, median 400k, max date 2025-05-10.
                "350000,SW1A 2AA,2025-03-01",
                "400000,SW1A 2AA,2025-04-01",
                "450000,SW1A 2AA,2025-05-10",
                # LSOA_B: 4 sales, median 700k, max date 2025-09-20.
                "600000,SW1A 3AA,2025-06-01",
                "650000,SW1A 3AA,2025-07-01",
                "750000,SW1A 3AA,2025-08-01",
                "800000,SW1A 3AA,2025-09-20",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    table = rents.build_rents_table(
        postcodes_path=postcodes_csv,
        ppd_path=ppd_csv,
        min_ppd_sales=3,
    )
    by_hex = {
        row["hex_h3"]: (
            row["median_price_k_gbp"],
            row["price_sales_count"],
            row["last_sold_days"],
        )
        for row in table.to_dicts()
    }

    # Postcode-count weighted median([400, 400, 700]) = 400 (not 550),
    # deduplicated sales count = 3 + 4 = 7 (not 3 + 3 + 4 = 10), and max date
    # across both LSOAs = 2025-09-20.
    assert by_hex[h_target] == (400, 7, _days_since_epoch(date(2025, 9, 20)))
    assert by_hex[h_donor_a] == (400, 3, _days_since_epoch(date(2025, 5, 10)))
    assert by_hex[h_donor_b] == (700, 4, _days_since_epoch(date(2025, 9, 20)))


def test_ppd_winning_level_is_atomic_and_never_mixes_fallback_date(
    tmp_path: Path,
) -> None:
    """Keep null date from winning direct hex instead of LSOA date."""
    (h_direct, lat0, lon0), (h_peer, lat1, lon1) = _distinct_london_hexes(2)

    postcodes_csv = tmp_path / "postcodes.csv"
    postcodes_csv.write_text(
        "\n".join(
            [
                "postcode,lat,lon,lsoa21cd",
                f"SW1A 1AA,{lat0},{lon0},LSOA1",
                f"SW1A 1AB,{lat1},{lon1},LSOA1",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    ppd_csv = tmp_path / "ppd.csv"
    ppd_csv.write_text(
        "\n".join(
            [
                "price,postcode,date_of_transfer",
                # h_direct qualifies with 3 sales, all with blank dates.
                "400000,SW1A 1AA,",
                "450000,SW1A 1AA,",
                "500000,SW1A 1AA,",
                # Sibling hex in LSOA1 has a valid recent date.
                "900000,SW1A 1AB,2026-02-10",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    table = rents.build_rents_table(
        postcodes_path=postcodes_csv,
        ppd_path=ppd_csv,
        min_ppd_sales=3,
    )
    by_hex = {
        row["hex_h3"]: (
            row["median_price_k_gbp"],
            row["price_sales_count"],
            row["last_sold_days"],
        )
        for row in table.to_dicts()
    }
    # h_direct won at hex level: must keep count=3 and last_sold_days=0.
    assert by_hex[h_direct] == (450, 3, 0)
    # h_peer fell back to LSOA1: gets count=4 and LSOA1's 2026-02-10 date.
    assert by_hex[h_peer] == (475, 4, _days_since_epoch(date(2026, 2, 10)))


def test_ppd_last_sold_days_handles_missing_pre_epoch_and_far_future_dates(
    tmp_path: Path,
) -> None:
    """Handle absent, pre-epoch, and far-future PPD transfer dates."""
    (h0, lat0, lon0), (h1, lat1, lon1) = _distinct_london_hexes(2)

    postcodes_csv = tmp_path / "postcodes.csv"
    postcodes_csv.write_text(
        "\n".join(
            [
                "postcode,lat,lon,lsoa21cd",
                f"SW1A 1AA,{lat0},{lon0},L1",
                f"SW1A 2AA,{lat1},{lon1},L2",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    # 1. PPD without date_of_transfer preserves price_sales_count, zeros days.
    ppd_no_date = tmp_path / "ppd_no_date.csv"
    ppd_no_date.write_text(
        "price,postcode\n400000,SW1A 1AA\n500000,SW1A 1AA\n600000,SW1A 1AA\n",
        encoding="utf-8",
    )
    table_no_date = rents.build_rents_table(
        postcodes_path=postcodes_csv,
        ppd_path=ppd_no_date,
        min_ppd_sales=3,
    )
    by_hex = {
        row["hex_h3"]: (
            row["median_price_k_gbp"],
            row["price_sales_count"],
            row["last_sold_days"],
        )
        for row in table_no_date.to_dicts()
    }
    assert by_hex[h0] == (500, 3, 0)
    assert by_hex[h1] == (0, 0, 0)

    # 2. PPD with dates on or before 1970-01-01 clamps last_sold_days to 0.
    ppd_epoch = tmp_path / "ppd_epoch.csv"
    ppd_epoch.write_text(
        "price,postcode,date_of_transfer\n"
        "400000,SW1A 1AA,1969-12-31\n"
        "500000,SW1A 1AA,1970-01-01\n"
        "400000,SW1A 2AA,1970-01-01\n"
        "500000,SW1A 2AA,1970-01-02\n",
        encoding="utf-8",
    )
    table_epoch = rents.build_rents_table(
        postcodes_path=postcodes_csv,
        ppd_path=ppd_epoch,
        min_ppd_sales=2,
    )
    by_hex_epoch = {
        row["hex_h3"]: (
            row["median_price_k_gbp"],
            row["price_sales_count"],
            row["last_sold_days"],
        )
        for row in table_epoch.to_dicts()
    }
    assert by_hex_epoch[h0] == (450, 2, 0)
    assert by_hex_epoch[h1] == (450, 2, 1)

    # 3. PPD dates past 2149-06-06 clamp last_sold_days to U16_MAX (65535).
    ppd_future = tmp_path / "ppd_future.csv"
    ppd_future.write_text(
        "price,postcode,date_of_transfer\n"
        "400000,SW1A 1AA,2149-06-06\n"
        "500000,SW1A 1AA,2150-01-01\n",
        encoding="utf-8",
    )
    table_future = rents.build_rents_table(
        postcodes_path=postcodes_csv,
        ppd_path=ppd_future,
        min_ppd_sales=2,
    )
    by_hex_future = {
        row["hex_h3"]: (
            row["median_price_k_gbp"],
            row["price_sales_count"],
            row["last_sold_days"],
        )
        for row in table_future.to_dicts()
    }
    assert by_hex_future[h0] == (450, 2, rents.U16_MAX)
    assert by_hex_future[h1] == (0, 0, 0)


def test_ppd_sales_count_clamps_above_u16_max(tmp_path: Path) -> None:
    """Clamp sales counts exceeding 65535 to 65535 in table and binary."""
    (h0, lat0, lon0) = _distinct_london_hexes(1)[0]

    postcodes_pq = tmp_path / "postcodes.parquet"
    pl.DataFrame(
        {
            "postcode": ["SW1A 1AA"],
            "lat": [lat0],
            "lon": [lon0],
            "lsoa21cd": ["L1"],
        }
    ).write_parquet(postcodes_pq)

    n_sales = 65_600
    ppd_pq = tmp_path / "ppd_large.parquet"
    pl.DataFrame(
        {
            "price": [500_000] * n_sales,
            "postcode": ["SW1A 1AA"] * n_sales,
            "date_of_transfer": pl.Series([date(2025, 6, 15)] * n_sales, dtype=pl.Date),
        }
    ).write_parquet(ppd_pq)

    table = rents.build_rents_table(
        postcodes_path=postcodes_pq,
        ppd_path=ppd_pq,
        min_ppd_sales=3,
    )
    assert table["hex_h3"].to_list() == [h0]
    assert table["median_price_k_gbp"].to_list() == [500]
    assert table["price_sales_count"].to_list() == [rents.U16_MAX]
    assert table["last_sold_days"].to_list() == [_days_since_epoch(date(2025, 6, 15))]

    bin_path = tmp_path / "clamped_sales.bin"
    rents.write_rents_bin(table, bin_path)
    assert rents.read_rents_bin(bin_path).equals(table)
