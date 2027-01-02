"""Unit and integration tests for commute_etl.housing_prep."""

import time
import zipfile
from collections.abc import Iterator
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any
from xml.sax.saxutils import escape

import h3
import httpx
import polars as pl
import pytest

from commute_etl import cli, housing_prep, rents


def _col_letter(index: int) -> str:
    """Convert a 0-based column index to an Excel column letter (A..AA)."""
    letters: list[str] = []
    n = index + 1
    while n > 0:
        n, rem = divmod(n - 1, 26)
        letters.append(chr(ord("A") + rem))
    return "".join(reversed(letters))


def _write_minimal_xlsx(
    path: Path,
    sheets: list[tuple[str, list[list[object]]]],
    *,
    inline_str_cells: set[tuple[str, int, int]] | None = None,
) -> None:
    """Write a valid OOXML .xlsx workbook using only Python stdlib zipfile.

    Supports shared strings (`t="s"`), inline strings (`t="inlineStr"`),
    numeric values (`t="n"`), and booleans (`t="b"`).
    """
    inline_cells = inline_str_cells or set()
    shared_strings: list[str] = []
    shared_index: dict[str, int] = {}

    def _intern_string(value: str) -> int:
        idx = shared_index.get(value)
        if idx is None:
            idx = len(shared_strings)
            shared_strings.append(value)
            shared_index[value] = idx
        return idx

    sheet_xml_blobs: list[tuple[str, str, str]] = []
    for sheet_num, (sheet_name, rows) in enumerate(sheets, start=1):
        row_xml_parts: list[str] = []
        for row_idx, row in enumerate(rows, start=1):
            cell_xml_parts: list[str] = []
            for col_idx, cell_val in enumerate(row):
                if cell_val is None or cell_val == "":
                    continue
                ref = f"{_col_letter(col_idx)}{row_idx}"
                if isinstance(cell_val, bool):
                    b_val = "1" if cell_val else "0"
                    cell_xml_parts.append(f'<c r="{ref}" t="b"><v>{b_val}</v></c>')
                elif isinstance(cell_val, (int, float)):
                    cell_xml_parts.append(f'<c r="{ref}"><v>{cell_val}</v></c>')
                else:
                    text = str(cell_val)
                    if (sheet_name, row_idx - 1, col_idx) in inline_cells:
                        cell_xml_parts.append(
                            f'<c r="{ref}" t="inlineStr">'
                            f"<is><t>{escape(text)}</t></is></c>"
                        )
                    else:
                        ss_idx = _intern_string(text)
                        cell_xml_parts.append(f'<c r="{ref}" t="s"><v>{ss_idx}</v></c>')
            row_xml_parts.append(f'<row r="{row_idx}">{"".join(cell_xml_parts)}</row>')

        ws_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            f"<sheetData>{''.join(row_xml_parts)}</sheetData>"
            "</worksheet>"
        )
        sheet_xml_blobs.append((sheet_name, f"rId{sheet_num}", ws_xml))

    workbook_sheets = "".join(
        f'<sheet name="{escape(name)}" sheetId="{idx}" r:id="{rid}"/>'
        for idx, (name, rid, _xml) in enumerate(sheet_xml_blobs, start=1)
    )
    workbook_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        f"<sheets>{workbook_sheets}</sheets>"
        "</workbook>"
    )

    ws_rel_type = (
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet"
    )
    rels_items = "".join(
        f'<Relationship Id="{rid}" '
        f'Type="{ws_rel_type}" '
        f'Target="worksheets/sheet{idx}.xml"/>'
        for idx, (_name, rid, _xml) in enumerate(sheet_xml_blobs, start=1)
    )
    rels_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        f"{rels_items}"
        "</Relationships>"
    )

    sst_items = "".join(f"<si><t>{escape(text)}</t></si>" for text in shared_strings)
    shared_strings_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        f'count="{len(shared_strings)}" uniqueCount="{len(shared_strings)}">'
        f"{sst_items}</sst>"
    )

    # DuckDB's reader finds the sheets through these two files.
    office = "application/vnd.openxmlformats-officedocument.spreadsheetml"
    parts = {
        "workbook": f"{office}.sheet.main+xml",
        "sharedStrings": f"{office}.sharedStrings+xml",
        **{
            f"worksheets/sheet{idx}": f"{office}.worksheet+xml"
            for idx in range(1, len(sheets) + 1)
        },
    }
    overrides = "".join(
        f'<Override PartName="/xl/{name}.xml" ContentType="{content_type}"/>'
        for name, content_type in parts.items()
    )
    content_types_xml = (
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        f"{overrides}</Types>"
    )
    root_rels_xml = (
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/'
        'relationships/officeDocument" Target="xl/workbook.xml"/>'
        "</Relationships>"
    )

    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml", content_types_xml)
        archive.writestr("_rels/.rels", root_rels_xml)
        archive.writestr("xl/workbook.xml", workbook_xml)
        archive.writestr("xl/_rels/workbook.xml.rels", rels_xml)
        archive.writestr("xl/sharedStrings.xml", shared_strings_xml)
        for idx, (_name, _rid, ws_xml) in enumerate(sheet_xml_blobs, start=1):
            archive.writestr(f"xl/worksheets/sheet{idx}.xml", ws_xml)


def _ppd_row(
    tx_id: str,
    price: int,
    dt: str,
    pc: str,
    *,
    ppd_cat: str = "A",
    status: str = "A",
) -> str:
    """Build one quoted 16-column headerless HM Land Registry PPD CSV row."""
    fields = [
        f"{{{tx_id}}}",
        str(price),
        dt,
        pc,
        "F",
        "N",
        "L",
        "10",
        "",
        "HIGH STREET",
        "",
        "LONDON",
        "WESTMINSTER",
        "GREATER LONDON",
        ppd_cat,
        status,
    ]
    return ",".join(f'"{val}"' for val in fields)


def test_prepare_ons_rents_pipr_xlsx_selects_latest_period_per_area(
    tmp_path: Path,
) -> None:
    """Parse multi-sheet PIPR .xlsx and keep the latest valid period."""
    xlsx_path = tmp_path / "pipr.xlsx"
    _write_minimal_xlsx(
        xlsx_path,
        [
            (
                "Contents",
                [
                    ["Price Index of Private Rents, UK"],
                    ["Table 1", "Index values"],
                    ["Table 2", "Monthly rental prices"],
                ],
            ),
            (
                "Table 1",
                [
                    ["Table 1: Index of private rents"],
                    ["Time period", "Area code", "Area name", "Index", "Annual change"],
                    ["Jan-25", "E09000033", "Westminster", 125.4, 9.2],
                ],
            ),
            (
                "Table 2",
                [
                    ["Table 2: Monthly rental prices by local authority"],
                    ["Source: Office for National Statistics"],
                    [],
                    [
                        "Time period",
                        "Area code",
                        "Area name",
                        "Index",
                        "Rental price",
                    ],
                    # Chronological order differs from alphabetical order.
                    ["Nov-24", "E09000033", "Westminster", 120.0, 2900],
                    ["Dec-24", "E09000033", "Westminster", 122.0, 2950],
                    ["Jan-25", "E09000033", "Westminster", 125.0, 3100],
                    # Suppressed latest period falls back to Dec-24.
                    ["Dec-24", "E09000007", "Camden", 118.0, 2450],
                    ["Jan-25", "E09000007", "Camden", 119.0, "[c]"],
                    # Excel serial 45658 (2025-01-01) > 45627 (2024-12-01).
                    [45627, "E09000030", "Tower Hamlets", 115.0, 2100],
                    [45658, "E09000030", "Tower Hamlets", 117.0, 2225],
                    # All suppressed -> omitted cleanly.
                    ["Jan-25", "E09000001", "City of London", 110.0, ".."],
                    ["Source: ONS notes"],
                ],
            ),
        ],
        inline_str_cells={("Table 2", 3, 1), ("Table 2", 4, 1)},
    )

    out_pq = tmp_path / "ons_rents.parquet"
    res = housing_prep.prepare_ons_rents(xlsx_path, out_pq)

    assert res.sheet_name == "Table 2"
    assert res.area_column == "Area code"
    assert res.rent_column == "Rental price"
    assert res.period_column == "Time period"
    assert res.latest_period == "2025-01-01"
    assert res.rows_written == 3

    df = pl.read_parquet(out_pq)
    assert df.columns == ["area_code", "median_rent_gbp"]
    by_code = dict(
        zip(
            df["area_code"].to_list(),
            df["median_rent_gbp"].to_list(),
            strict=True,
        )
    )
    assert by_code == {
        "E09000007": 2450.0,
        "E09000030": 2225.0,
        "E09000033": 3100.0,
    }


def test_prepare_ons_rents_prms_xlsx_preamble_all_categories_and_override(
    tmp_path: Path,
) -> None:
    """Handle PRMS preamble rows, suppressed tokens, and column overrides."""
    xlsx_path = tmp_path / "prms.xlsx"
    _write_minimal_xlsx(
        xlsx_path,
        [
            (
                "Table 2.1",
                [
                    ["Table 2.1: Summary of monthly rents - Room"],
                    [],
                    ["LA code", "Local authority", "Count", "Median"],
                    ["E09000033", "Westminster", 120, 1100],
                ],
            ),
            (
                "Table 2.7",
                [
                    ["Table 2.7: Private rental market summary - All categories"],
                    ["Reference period: Apr 2024 to Mar 2025"],
                    [],
                    [
                        "LA code",
                        "Local authority",
                        "Room",
                        "One bedroom",
                        "All categories",
                    ],
                    ["e09000033", "Westminster", 1100, 2250, "\u00a32,850"],
                    ["E09000007", "Camden", 950, 2000, 2400],
                    ["E09000001", "City of London", "[c]", "..", "-"],
                    ["E09000012", "Hackney", 900, 1850, "2,150"],
                ],
            ),
        ],
    )

    # Auto-detect selects Table 2.7 and prefers 'All categories'.
    out_all = tmp_path / "prms_all.csv"
    res_all = housing_prep.prepare_ons_rents(xlsx_path, out_all)
    assert res_all.sheet_name == "Table 2.7"
    assert res_all.rent_column == "All categories"
    assert res_all.rows_written == 3

    df_all = pl.read_csv(out_all)
    assert dict(
        zip(
            df_all["area_code"].to_list(),
            df_all["median_rent_gbp"].to_list(),
            strict=True,
        )
    ) == {
        "E09000007": 2400.0,
        "E09000012": 2150.0,
        "E09000033": 2850.0,
    }

    # Explicit --rent-column and --ons-sheet override.
    out_one_bed = tmp_path / "prms_one_bed.parquet"
    res_one = housing_prep.prepare_ons_rents(
        xlsx_path,
        out_one_bed,
        sheet_name="table 2.7",
        rent_column="One bedroom",
    )
    assert res_one.rent_column == "One bedroom"
    df_one = pl.read_parquet(out_one_bed)
    assert dict(
        zip(
            df_one["area_code"].to_list(),
            df_one["median_rent_gbp"].to_list(),
            strict=True,
        )
    ) == {
        "E09000007": 2000.0,
        "E09000012": 1850.0,
        "E09000033": 2250.0,
    }


def test_prepare_ons_rents_grouped_super_header_and_csv_long_category(
    tmp_path: Path,
) -> None:
    """Disambiguate grouped super-headers in .xlsx and long category CSVs."""
    xlsx_path = tmp_path / "grouped.xlsx"
    _write_minimal_xlsx(
        xlsx_path,
        [
            (
                "Summary",
                [
                    ["Private Rental Market Summary"],
                    ["", "", "One bedroom", "", "All categories", ""],
                    ["Area code", "Area name", "Count", "Median", "Count", "Median"],
                    ["E01000001", "LSOA 1", 50, 1700, 200, 2350],
                    ["E01000002", "LSOA 2", 40, 1600, 180, "[x]"],
                ],
            )
        ],
    )
    out_grouped = tmp_path / "grouped.parquet"
    res_grouped = housing_prep.prepare_ons_rents(xlsx_path, out_grouped)
    assert res_grouped.rent_column == "All categories - Median"
    assert res_grouped.bedroom_columns == ("median_rent_1bed_gbp",)
    df_grouped = pl.read_parquet(out_grouped)
    assert df_grouped.to_dicts() == [
        {
            "area_code": "E01000001",
            "median_rent_gbp": 2350.0,
            "median_rent_1bed_gbp": 1700.0,
        },
        {
            "area_code": "E01000002",
            "median_rent_gbp": None,
            "median_rent_1bed_gbp": 1600.0,
        },
    ]

    csv_path = tmp_path / "ons_long.csv"
    csv_path.write_text(
        "\n".join(
            [
                "Title,ONS Private Rental Market Summary",
                "Notes,Confidential figures suppressed with [c]",
                "",
                "Period,Area code,Bedroom category,Median",
                "Apr 2023 to Mar 2024,E09000033,All categories,2600",
                "Apr 2024 to Mar 2025,E09000033,Room,1100",
                "Apr 2024 to Mar 2025,E09000033,All categories,2800",
                "Apr 2024 to Mar 2025,E09000007,All categories,[c]",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    out_csv_pq = tmp_path / "ons_long.parquet"
    res_csv = housing_prep.prepare_ons_rents(csv_path, out_csv_pq)
    assert res_csv.latest_period == "2025-03-01"
    df_csv = pl.read_parquet(out_csv_pq)
    assert df_csv.to_dicts() == [{"area_code": "E09000033", "median_rent_gbp": 2800.0}]


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("2025-01-15", date(2025, 1, 15)),
        ("2025-01-15 00:00", date(2025, 1, 15)),
        ("2025-01-15T12:30:45Z", date(2025, 1, 15)),
        ("2025-01-15T12:30:45.123+01:00", date(2025, 1, 15)),
        ("2024-04-01 to 2025-03-31", date(2025, 3, 31)),
        ("2024-04-01 - 2025-03-31", date(2025, 3, 31)),
        ("2025-01", date(2025, 1, 1)),
        ("Jan-25", date(2025, 1, 1)),
        ("Sept 2024", date(2024, 9, 1)),
        ("2024 Dec", date(2024, 12, 1)),
        ("Apr 2024 to Mar 2025", date(2025, 3, 1)),
        ("YE Mar 2025", date(2025, 3, 1)),
        ("2025 Q2", date(2025, 6, 1)),
        ("Q4 2024", date(2024, 12, 1)),
        ("01/02/2025", date(2025, 2, 1)),
        ("45658", date(2025, 1, 1)),
        ("2025", date(2025, 12, 31)),
    ],
)
def test_parse_ons_period_formats(raw: str, expected: date) -> None:
    """Parse standard ONS period labels into comparable dates."""
    assert housing_prep.parse_ons_period(raw) == expected


@pytest.mark.parametrize(
    "raw",
    [
        "2024-04-01 garbage",
        "2024-04-01T12:30 extra",
    ],
)
def test_parse_ons_period_rejects_trailing_garbage(raw: str) -> None:
    """Reject ISO date prefixes followed by unrecognised trailing text."""
    with pytest.raises(ValueError, match="Unrecognised ONS time period format"):
        housing_prep.parse_ons_period(raw)


def test_prepare_onspd_zip_single_csv_and_multi_csv(tmp_path: Path) -> None:
    """Stream ONSPD single-CSV and multi_csv zips with live/bbox filtering."""
    header = "pcds,doterm,lat,long,lsoa11cd,lsoa21cd,msoa21cd,lad24cd,lad25cd"
    london_row = (
        "SW1A 1AA,,51.5014,-0.1419,E01_11,E01004736,E02000977,E09000033,E09000033"
    )
    commuter_row = (
        "GU1 4AA,,51.2362,-0.5704,E01_11B,E01030400,E02006350,E07000209,E07000209"
    )
    terminated_row = (
        "SW1A 2AA,202105,51.5030,-0.1270,E01_11,E01004736,E02000977,E09000033,E09000033"
    )
    manchester_row = (
        "M1 1AE,,53.4808,-2.2426,E01_M,E01005123,E02001050,E08000003,E08000003"
    )
    pseudo_row = "ZZ99 3CZ,,99.999999,0.0,E01_Z,E01000001,E02000001,E09000001,E09000001"

    # Archive containing BOTH Data/ONSPD_*.csv and Data/multi_csv/*.csv:
    # should read only Data/ONSPD_*.csv without duplicating work.
    single_zip = tmp_path / "ONSPD_NOV_2025_UK.zip"
    with zipfile.ZipFile(single_zip, "w") as zf:
        zf.writestr("Documents/LA_names.csv", "code,name\nE09000033,Westminster\n")
        zf.writestr(
            "Data/ONSPD_NOV_2025_UK.csv",
            "\n".join(
                [
                    header,
                    london_row,
                    commuter_row,
                    terminated_row,
                    manchester_row,
                    pseudo_row,
                ]
            )
            + "\n",
        )
        zf.writestr(
            "Data/multi_csv/ONSPD_NOV_2025_UK_SW.csv",
            f"{header}\n{london_row}\n",
        )

    out_single = tmp_path / "postcodes_single.parquet"
    res_single = housing_prep.prepare_onspd(single_zip, out_single)
    assert res_single.files_read == 1
    assert res_single.rows_scanned == 5
    assert res_single.rows_written == 2
    assert res_single.lsoa_column == "lsoa21cd"
    assert res_single.msoa_column == "msoa21cd"
    assert res_single.lad_column == "lad25cd"

    df_single = pl.read_parquet(out_single)
    assert df_single.columns == [
        "postcode",
        "lat",
        "lon",
        "lsoa21cd",
        "msoa21cd",
        "lad25cd",
    ]
    assert df_single["postcode"].to_list() == ["SW1A 1AA", "GU1 4AA"]

    # Archive with ONLY Data/multi_csv/*.csv shards (2011 census + oslaua).
    multi_header = "pcd,doterm,lat,long,lsoa11cd,msoa11cd,oslaua"
    multi_zip = tmp_path / "ONSPD_MULTI.zip"
    with zipfile.ZipFile(multi_zip, "w") as zf:
        zf.writestr(
            "Data/multi_csv/ONSPD_SW.csv",
            "\n".join(
                [
                    multi_header,
                    "SW1A 1AA,,51.5014,-0.1419,E01004736,E02000977,E09000033",
                    "SW1A 2AA,202001,51.5020,-0.1410,E01004736,E02000977,E09000033",
                ]
            )
            + "\n",
        )
        zf.writestr(
            "Data/multi_csv/ONSPD_M.csv",
            f"{multi_header}\nM1 1AE,,53.4808,-2.2426,E01005123,E02001050,E08000003\n",
        )
        zf.writestr(
            "Data/multi_csv/ONSPD_E.csv",
            f"{multi_header}\nE1 6AN,,51.5194,-0.0754,E01004200,E02000870,E09000030\n",
        )

    out_multi = tmp_path / "postcodes_multi.parquet"
    res_multi = housing_prep.prepare_onspd(multi_zip, out_multi)
    assert res_multi.files_read == 3
    assert res_multi.rows_scanned == 4
    assert res_multi.rows_written == 2
    assert res_multi.lsoa_column == "lsoa11cd"
    assert res_multi.msoa_column == "msoa11cd"
    assert res_multi.lad_column == "oslaua"

    df_multi = pl.read_parquet(out_multi)
    assert sorted(df_multi["postcode"].to_list()) == ["E1 6AN", "SW1A 1AA"]


def test_prepare_onspd_parquet_and_custom_bbox(tmp_path: Path) -> None:
    """Filter an ONSPD Parquet input with a custom bounding box."""
    raw_pq = tmp_path / "raw_onspd.parquet"
    pl.DataFrame(
        {
            "pcds": ["SW1A 1AA", "GU1 4AA", "SW1A 2AA"],
            "doterm": ["", None, "202301"],
            "lat": [51.5014, 51.2362, 51.5020],
            "long": [-0.1419, -0.5704, -0.1410],
            "lsoa21cd": ["L1", "L2", "L1"],
            "lad25cd": ["E09000033", "E07000209", "E09000033"],
        }
    ).write_parquet(raw_pq)

    out_pq = tmp_path / "tight.parquet"
    tight_bbox = housing_prep.parse_bbox("51.4,-0.3,51.6,0.1")
    res = housing_prep.prepare_onspd(raw_pq, out_pq, bbox=tight_bbox)
    assert res.rows_written == 1
    df = pl.read_parquet(out_pq)
    assert df["postcode"].to_list() == ["SW1A 1AA"]


def test_prepare_ppd_filters_category_status_since_date_and_postcodes(
    tmp_path: Path,
) -> None:
    """Filter headerless 16-col PPD CSV by category, status, date, postcodes."""
    ppd_csv = tmp_path / "pp-2025.csv"
    ppd_csv.write_text(
        "\n".join(
            [
                # Keep: Cat A, status A, on cutoff date, in allowed postcodes.
                _ppd_row("1", 450_000, "2024-06-01 00:00", "sw1a 1aa"),
                # Keep: Cat A, status C (change), after cutoff.
                _ppd_row("2", 550_000, "2024-09-15 00:00", "SW1A1AA", status="C"),
                # Drop: Cat B.
                _ppd_row("3", 9_900_000, "2024-09-20 00:00", "SW1A 1AA", ppd_cat="B"),
                # Drop: Deletion status D.
                _ppd_row("4", 8_800_000, "2024-09-21 00:00", "SW1A 1AA", status="D"),
                # Drop: Before since_date.
                _ppd_row("5", 300_000, "2024-05-31 00:00", "SW1A 1AA"),
                # Drop: Outside allowed ONSPD postcodes (Manchester).
                _ppd_row("6", 250_000, "2024-10-01 00:00", "M1 1AE"),
                # Drop: Blank date under since_date.
                _ppd_row("7", 400_000, "", "SW1A 1AA"),
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    onspd_pq = tmp_path / "postcodes.parquet"
    pl.DataFrame(
        {
            "postcode": ["SW1A 1AA", "E1 6AN"],
            "lat": [51.5014, 51.5194],
            "lon": [-0.1419, -0.0754],
            "lsoa21cd": ["E01004736", "E01004200"],
        }
    ).write_parquet(onspd_pq)

    out_pq = tmp_path / "ppd_filtered.parquet"
    res = housing_prep.prepare_ppd(
        out_pq,
        raw_path=ppd_csv,
        since_date=date(2024, 6, 1),
        postcodes_path=onspd_pq,
    )

    assert res.rows_scanned == 7
    assert res.rows_written == 2
    assert res.filtered_by_postcodes is True

    df = pl.read_parquet(out_pq)
    assert df.schema == housing_prep.PPD_OUTPUT_SCHEMA
    assert df["Price"].to_list() == [450_000, 550_000]
    assert df["Postcode"].to_list() == ["SW1A 1AA", "SW1A1AA"]
    assert df["Date of Transfer"].to_list() == [date(2024, 6, 1), date(2024, 9, 15)]
    assert df["PPD Category Type"].to_list() == ["A", "A"]
    assert df["Record Status"].to_list() == ["A", "C"]


def test_prepare_ppd_postcode_prefix_distinguishes_e_from_ec(
    tmp_path: Path,
) -> None:
    """Match postcode area 'E' strictly without matching 'EC' postcodes."""
    ppd_csv = tmp_path / "ppd.csv"
    ppd_csv.write_text(
        "\n".join(
            [
                _ppd_row("1", 500_000, "2025-01-10 00:00", "E1 6AN"),
                _ppd_row("2", 900_000, "2025-01-11 00:00", "EC1A 1BB"),
                _ppd_row("3", 700_000, "2025-01-12 00:00", "SW1A 1AA"),
                _ppd_row("4", 600_000, "2025-01-13 00:00", "SW2 1AA"),
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    out_pq = tmp_path / "ppd_prefix.parquet"
    housing_prep.prepare_ppd(
        out_pq,
        raw_path=ppd_csv,
        postcode_prefixes=["E", "SW1"],
    )
    df = pl.read_parquet(out_pq)
    assert df["Postcode"].to_list() == ["E1 6AN", "SW1A 1AA"]


def test_prepare_ppd_streaming_from_url_and_mock_transport(tmp_path: Path) -> None:
    """Stream PPD CSV from an HTTP URL via MockTransport to staged Parquet."""
    payload = (
        "\n".join(
            [
                _ppd_row("1", 620_000, "2025-02-01 00:00", "SW1A 1AA"),
                _ppd_row("2", 990_000, "2025-02-02 00:00", "SW1A 1AA", ppd_cat="B"),
            ]
        )
        + "\n"
    ).encode("utf-8")

    seen_headers: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_headers.append(request.headers.get("User-Agent", ""))
        return httpx.Response(200, content=payload)

    transport = httpx.MockTransport(handler)
    out_pq = tmp_path / "ppd_streamed.parquet"
    with httpx.Client(transport=transport) as client:
        res = housing_prep.prepare_ppd(
            out_pq,
            url="http://prod.publicdata.landregistry.gov.uk.s3-website-eu-west-1.amazonaws.com/pp-2025.csv",
            since_date=date(2025, 1, 1),
            client=client,
        )

    assert res.rows_written == 1
    assert seen_headers == [housing_prep.DEFAULT_USER_AGENT]
    df = pl.read_parquet(out_pq)
    assert df["Price"].to_list() == [620_000]


def test_download_file_streaming_skip_force_retries_and_errors(
    tmp_path: Path,
) -> None:
    """Verify streaming download, skip/--force, Retry-After, and cleanup."""
    calls = 0
    sleeps: list[float] = []

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        assert request.headers["User-Agent"] == housing_prep.DEFAULT_USER_AGENT
        if request.url.path == "/flaky":
            if calls == 1:
                return httpx.Response(429, headers={"Retry-After": "2"})
            if calls == 2:
                raise httpx.ConnectError("transient network drop")
            return httpx.Response(200, content=b"chunk-one-chunk-two")
        if request.url.path == "/missing":
            return httpx.Response(404)
        return httpx.Response(200, content=b"fresh-body")

    dest = tmp_path / "downloads" / "sample.bin"
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        first = housing_prep.download_file(
            "https://example.test/flaky",
            dest,
            chunk_size=6,
            client=client,
            sleep=sleeps.append,
            jitter=lambda d: d,
            now=lambda: datetime(2026, 1, 1, tzinfo=UTC),
        )
        assert first.skipped is False
        assert first.bytes_written == len(b"chunk-one-chunk-two")
        assert dest.read_bytes() == b"chunk-one-chunk-two"
        assert calls == 3
        assert sleeps == [2.0, 1.0]

        # Subsequent call without force skips HTTP entirely.
        second = housing_prep.download_file(
            "https://example.test/flaky",
            dest,
            client=client,
        )
        assert second.skipped is True
        assert second.bytes_written == len(b"chunk-one-chunk-two")
        assert calls == 3

        # force=True re-downloads and atomically replaces dest.
        third = housing_prep.download_file(
            "https://example.test/updated",
            dest,
            force=True,
            client=client,
        )
        assert third.skipped is False
        assert dest.read_bytes() == b"fresh-body"
        assert calls == 4

        # Non-retryable 404 fails immediately without leaving temp files.
        missing_dest = tmp_path / "downloads" / "missing.bin"
        with pytest.raises(httpx.HTTPStatusError):
            housing_prep.download_file(
                "https://example.test/missing",
                missing_dest,
                client=client,
                sleep=sleeps.append,
            )
        assert not missing_dest.exists()
        assert calls == 5
        assert [p.name for p in (tmp_path / "downloads").iterdir()] == ["sample.bin"]

    with pytest.raises(ValueError, match="Unsupported download URL"):
        housing_prep.download_file("ftp://example.test/file", tmp_path / "x.bin")


def test_end_to_end_rents_prep_into_rents_build(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Run `rents prep` on all 3 raw sources and build a valid rents.bin."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    origin = h3.latlng_to_cell(51.5074, -0.1278, 9)
    cells = sorted(h3.grid_disk(origin, 2), key=h3.str_to_int)
    h0, h1 = int(h3.str_to_int(cells[0])), int(h3.str_to_int(cells[1]))
    lat0, lon0 = h3.cell_to_latlng(cells[0])
    lat1, lon1 = h3.cell_to_latlng(cells[1])

    # 1. Synthetic ONSPD zip with London, terminated, and Manchester rows.
    onspd_zip = tmp_path / "onspd.zip"
    with zipfile.ZipFile(onspd_zip, "w") as zf:
        zf.writestr(
            "Data/ONSPD_NOV_2025_UK.csv",
            "\n".join(
                [
                    "pcds,doterm,lat,long,lsoa21cd,msoa21cd,lad25cd",
                    f"SW1A 1AA,,{lat0},{lon0},E01000001,E02000001,E09000033",
                    f"SW1A 2AA,,{lat1},{lon1},E01000002,E02000001,E09000033",
                    f"SW1A 3AA,202204,{lat1},{lon1},E01000003,E02000001,E09000033",
                    "M1 1AE,,53.4808,-2.2426,E01005123,E02001050,E08000003",
                ]
            )
            + "\n",
        )

    # 2. Synthetic ONS PIPR .xlsx with multi-period LAD & LSOA rents.
    ons_xlsx = tmp_path / "ons_pipr.xlsx"
    _write_minimal_xlsx(
        ons_xlsx,
        [
            ("Contents", [["ONS Private Rents"]]),
            (
                "Rental prices",
                [
                    ["Table 1: Monthly private rents"],
                    [],
                    ["Time period", "Area code", "Area name", "Rental price"],
                    ["2024-12", "E01000001", "LSOA 1", 2300],
                    ["2025-01", "E01000001", "LSOA 1", 2500],
                    ["2025-01", "E01000002", "LSOA 2", "[c]"],
                    ["2024-12", "E09000033", "Westminster", 2050],
                    ["2025-01", "E09000033", "Westminster", 2200],
                ],
            ),
        ],
    )

    # 3. Synthetic 16-column headerless PPD CSV.
    ppd_csv = tmp_path / "pp-2025.csv"
    ppd_csv.write_text(
        "\n".join(
            [
                _ppd_row("1", 500_000, "2024-07-01 00:00", "SW1A 1AA"),
                _ppd_row("2", 600_000, "2024-08-01 00:00", "SW1A 1AA"),
                _ppd_row("3", 700_000, "2024-09-01 00:00", "SW1A 1AA"),
                # Excluded: Cat B, Deletion, old date, Manchester postcode.
                _ppd_row("4", 9_900_000, "2024-10-01 00:00", "SW1A 1AA", ppd_cat="B"),
                _ppd_row("5", 9_800_000, "2024-10-02 00:00", "SW1A 1AA", status="D"),
                _ppd_row("6", 100_000, "2023-12-01 00:00", "SW1A 1AA"),
                _ppd_row("7", 200_000, "2024-08-01 00:00", "M1 1AE"),
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    prep_dir = tmp_path / "prepared"
    exit_prep = cli.main(
        [
            "rents",
            "prep",
            "--onspd-raw",
            str(onspd_zip),
            "--ons-raw",
            str(ons_xlsx),
            "--ppd-raw",
            str(ppd_csv),
            "--since-date",
            "2024-01-01",
            "--out-dir",
            str(prep_dir),
        ]
    )
    assert exit_prep == 0
    stdout = capsys.readouterr().out
    assert "Prepared ONSPD" in stdout
    assert "Prepared ONS rents" in stdout
    assert "Prepared PPD" in stdout

    # Verify PPD was automatically filtered to the prepared ONSPD postcodes.
    ppd_prepared = pl.read_parquet(prep_dir / "ppd.parquet")
    assert ppd_prepared.height == 3
    assert set(ppd_prepared["Postcode"].to_list()) == {"SW1A 1AA"}

    # Feed all three prepared files straight into rents.build_rents_snapshot.
    rents_bin = tmp_path / "rents.bin"
    build_res = rents.build_rents_snapshot(
        postcodes_path=prep_dir / "postcodes.parquet",
        ons_rents_path=prep_dir / "ons_rents.parquet",
        ppd_path=prep_dir / "ppd.parquet",
        out_path=rents_bin,
        min_ppd_sales=3,
    )
    assert build_res.total_hexes == 2
    assert build_res.hexes_with_rent == 2
    assert build_res.hexes_with_price == 2

    loaded = rents.read_rents_bin(rents_bin)
    by_hex = {
        row["hex_h3"]: (row["median_rent_gbp"], row["median_price_k_gbp"])
        for row in loaded.to_dicts()
    }
    # h0 gets LSOA rent (2500) and direct hex median price (600k).
    # h1 has suppressed LSOA rent -> falls back to LAD (2200),
    # and 0 direct sales -> falls back to MSOA1/LAD1 median price (600k).
    assert by_hex[h0] == (2500, 600)
    assert by_hex[h1] == (2200, 600)


def test_rents_prep_cli_validation_errors(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Return exit code 2 when sources, outputs, or bbox args are invalid."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    assert cli.main(["rents", "prep"]) == 2
    assert "At least one source" in capsys.readouterr().err

    ons_csv = tmp_path / "ons.csv"
    ons_csv.write_text("area_code,median_rent_gbp\nL1,2000\n", encoding="utf-8")
    assert cli.main(["rents", "prep", "--ons-raw", str(ons_csv)]) == 2
    assert "--ons-out" in capsys.readouterr().err

    shared_out = tmp_path / "same.parquet"
    ppd_csv = tmp_path / "ppd.csv"
    ppd_csv.write_text("price,postcode\n500000,SW1A 1AA\n", encoding="utf-8")
    assert (
        cli.main(
            [
                "rents",
                "prep",
                "--ons-raw",
                str(ons_csv),
                "--ons-out",
                str(shared_out),
                "--ppd-raw",
                str(ppd_csv),
                "--ppd-out",
                str(shared_out),
            ]
        )
        == 2
    )
    assert "distinct" in capsys.readouterr().err

    with pytest.raises(SystemExit) as exc_info:
        cli.main(
            [
                "rents",
                "prep",
                "--ons-raw",
                str(ons_csv),
                "--ons-out",
                str(tmp_path / "out.parquet"),
                "--bbox",
                "52.0,-1.0,51.0,0.7",
            ]
        )
    assert exc_info.value.code == 2


def test_download_file_cleans_up_on_mid_stream_error(tmp_path: Path) -> None:
    """Preserve existing destination and remove temp files on stream error."""

    class _FailingStream(httpx.SyncByteStream):
        def __iter__(self):
            yield b"partial-bytes"
            raise httpx.ReadError("connection reset mid-stream")

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, stream=_FailingStream())

    dest = tmp_path / "data.csv"
    dest.write_bytes(b"original-content")

    with (
        httpx.Client(transport=httpx.MockTransport(handler)) as client,
        pytest.raises(httpx.ReadError),
    ):
        housing_prep.download_file(
            "https://example.test/broken.csv",
            dest,
            force=True,
            max_retries=1,
            client=client,
            sleep=lambda _s: None,
        )

    assert dest.read_bytes() == b"original-content"
    assert [p.name for p in tmp_path.iterdir()] == ["data.csv"]


@pytest.mark.real_sleep
def test_download_file_stops_a_slow_response_early(tmp_path: Path) -> None:
    """Notice the deadline even if the data never fills a download chunk."""
    sent = 0

    class _SlowStream(httpx.SyncByteStream):
        def __iter__(self) -> Iterator[bytes]:
            nonlocal sent
            for _ in range(100):
                time.sleep(0.005)
                sent += 1
                yield b"x"

    transport = httpx.MockTransport(lambda _: httpx.Response(200, stream=_SlowStream()))
    with (
        httpx.Client(transport=transport) as client,
        pytest.raises(RuntimeError, match="longer than 0.05 s"),
    ):
        housing_prep.download_file(
            "https://example.test/feed.zip",
            tmp_path / "feed.zip",
            client=client,
            deadline_s=0.05,
        )
    assert sent < 100
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize(
    ("response", "limits", "message"),
    [
        (
            {"status_code": 200, "content": b"x" * 101},
            {"max_bytes": 100},
            "larger than 100 bytes",
        ),
        (
            {"status_code": 503, "headers": {"Retry-After": "20"}},
            {"deadline_s": 10.0},
            "longer than 10 s",
        ),
    ],
)
def test_download_file_stops_at_its_limits(
    tmp_path: Path, response: dict[str, Any], limits: dict[str, Any], message: str
) -> None:
    """Give up without a retry, a long wait, or damage to the existing file."""
    dest = tmp_path / "feed.zip"
    dest.write_bytes(b"original-content")
    requests = 0

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal requests
        requests += 1
        return httpx.Response(**response)

    with (
        httpx.Client(transport=httpx.MockTransport(handler)) as client,
        pytest.raises(RuntimeError, match=message),
    ):
        housing_prep.download_file(
            "https://example.test/feed.zip",
            dest,
            force=True,
            client=client,
            sleep=lambda _s: None,
            **limits,
        )
    assert requests == 1
    assert dest.read_bytes() == b"original-content"
    assert list(tmp_path.iterdir()) == [dest]


def test_download_file_accepts_a_body_at_the_size_limit(tmp_path: Path) -> None:
    """Allow a response that is exactly as large as the limit."""
    transport = httpx.MockTransport(lambda _: httpx.Response(200, content=b"x" * 100))
    with httpx.Client(transport=transport) as client:
        result = housing_prep.download_file(
            "https://example.test/feed.zip",
            tmp_path / "feed.zip",
            client=client,
            max_bytes=100,
            deadline_s=60.0,
        )
    assert result.bytes_written == 100


def test_prepare_edge_cases_and_error_handling(tmp_path: Path) -> None:
    """Validate error handling across ONS, ONSPD, and PPD prep functions."""
    # Corrupt .xlsx archive raises ValueError.
    bad_xlsx = tmp_path / "bad.xlsx"
    bad_xlsx.write_bytes(b"not-a-zip")
    with pytest.raises(ValueError, match="Could not read workbook"):
        housing_prep.prepare_ons_rents(bad_xlsx, tmp_path / "ons.parquet")

    # Missing explicit sheet raises ValueError listing available sheets.
    valid_xlsx = tmp_path / "valid.xlsx"
    _write_minimal_xlsx(
        valid_xlsx,
        [("Summary", [["Area code", "Median"], ["E09000033", 2500]])],
    )
    with pytest.raises(ValueError, match="Summary"):
        housing_prep.prepare_ons_rents(
            valid_xlsx,
            tmp_path / "ons.parquet",
            sheet_name="DoesNotExist",
        )

    # Output colliding with input raises ValueError.
    ons_csv = tmp_path / "ons.csv"
    ons_csv.write_text("Area code,Median\nE09000033,2500\n", encoding="utf-8")
    with pytest.raises(ValueError, match="overwrite an input"):
        housing_prep.prepare_ons_rents(ons_csv, ons_csv)

    # Local ONSPD CSV input and missing-column rejection.
    onspd_csv = tmp_path / "onspd.csv"
    onspd_csv.write_text(
        "pcds,doterm,lat,long,lsoa21cd\nSW1A 1AA,,51.5,-0.1,E01000001\n",
        encoding="utf-8",
    )
    onspd_out = tmp_path / "onspd.parquet"
    onspd_res = housing_prep.prepare_onspd(onspd_csv, onspd_out)
    assert onspd_res.rows_written == 1

    bad_onspd = tmp_path / "bad_onspd.csv"
    bad_onspd.write_text("foo,bar\n1,2\n", encoding="utf-8")
    with pytest.raises(ValueError, match="missing required columns"):
        housing_prep.prepare_onspd(bad_onspd, tmp_path / "bad_out.parquet")

    # PPD Parquet input + invalid date rejection under since_date.
    ppd_pq = tmp_path / "raw_ppd.parquet"
    pl.DataFrame(
        {
            "price": [450_000, 600_000],
            "postcode": ["SW1A 1AA", "SW1A 1AA"],
            "date_of_transfer": ["2024-05-01", "2024-08-01"],
        }
    ).write_parquet(ppd_pq)
    ppd_out = tmp_path / "ppd_from_pq.parquet"
    ppd_res = housing_prep.prepare_ppd(
        ppd_out,
        raw_path=ppd_pq,
        since_date=date(2024, 6, 1),
    )
    assert ppd_res.rows_written == 1
    assert pl.read_parquet(ppd_out)["Price"].to_list() == [600_000]

    bad_date_ppd = tmp_path / "bad_date_ppd.csv"
    bad_date_ppd.write_text(
        "Price,Postcode,Date of Transfer\n500000,SW1A 1AA,01/06/2024\n",
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="not YYYY-MM-DD"):
        housing_prep.prepare_ppd(
            tmp_path / "bad_date_out.parquet",
            raw_path=bad_date_ppd,
            since_date=date(2024, 1, 1),
        )


def test_filename_from_url_query_params_and_extensionless_fallback() -> None:
    """Resolve ONS query filenames and fall back on extensionless URLs."""
    ons_url = (
        "https://www.ons.gov.uk/file?uri=/economy/inflationandpriceindices/"
        "datasets/priceindexofprivaterentsuk/current/pipr.xlsx"
    )
    assert housing_prep._filename_from_url(ons_url, "ons_rents.xlsx") == "pipr.xlsx"

    arcgis_url = "https://www.arcgis.com/sharing/rest/content/items/abc123/data"
    assert housing_prep._filename_from_url(arcgis_url, "onspd.zip") == "onspd.zip"

    query_filename_url = "https://example.test/download?filename=ONSPD_NOV_2025.zip"
    assert (
        housing_prep._filename_from_url(query_filename_url, "onspd.zip")
        == "ONSPD_NOV_2025.zip"
    )

    query_file_url = "https://example.test/get?file=rents_2025.csv"
    assert (
        housing_prep._filename_from_url(query_file_url, "ons_rents.xlsx")
        == "rents_2025.csv"
    )

    direct_url = "https://example.test/datasets/pp-2025.csv"
    assert housing_prep._filename_from_url(direct_url, "ppd.csv") == "pp-2025.csv"


def test_prepare_ons_and_onspd_sniff_extensionless_files_and_keep_suffix_errors(
    tmp_path: Path,
) -> None:
    """Sniff magic bytes for extensionless files while rejecting bad suffixes."""
    # Extensionless ONS .xlsx file.
    ons_xlsx_no_ext = tmp_path / "file"
    _write_minimal_xlsx(
        ons_xlsx_no_ext,
        [
            (
                "Summary",
                [
                    ["Area code", "Rental price"],
                    ["E09000033", 2950],
                ],
            )
        ],
    )
    ons_from_xlsx = tmp_path / "ons_from_no_ext_xlsx.parquet"
    res_xlsx = housing_prep.prepare_ons_rents(ons_xlsx_no_ext, ons_from_xlsx)
    assert res_xlsx.sheet_name == "Summary"
    assert pl.read_parquet(ons_from_xlsx).to_dicts() == [
        {"area_code": "E09000033", "median_rent_gbp": 2950.0}
    ]

    # Extensionless ONS .parquet file.
    ons_pq_no_ext = tmp_path / "ons_blob"
    pl.DataFrame(
        {
            "Area code": ["E09000007"],
            "Rental price": [2400.0],
        }
    ).write_parquet(ons_pq_no_ext)
    ons_from_pq = tmp_path / "ons_from_no_ext_pq.parquet"
    res_ons_pq = housing_prep.prepare_ons_rents(ons_pq_no_ext, ons_from_pq)
    assert res_ons_pq.sheet_name is None
    assert pl.read_parquet(ons_from_pq).to_dicts() == [
        {"area_code": "E09000007", "median_rent_gbp": 2400.0}
    ]

    # Extensionless ONSPD .zip file.
    onspd_zip_no_ext = tmp_path / "data"
    with zipfile.ZipFile(onspd_zip_no_ext, "w") as zf:
        zf.writestr(
            "Data/ONSPD_NOV_2025_UK.csv",
            "pcds,doterm,lat,long,lsoa21cd\nSW1A 1AA,,51.5014,-0.1419,E01004736\n",
        )
    onspd_from_zip = tmp_path / "onspd_from_no_ext_zip.parquet"
    res_zip = housing_prep.prepare_onspd(onspd_zip_no_ext, onspd_from_zip)
    assert res_zip.rows_written == 1
    assert pl.read_parquet(onspd_from_zip)["postcode"].to_list() == ["SW1A 1AA"]

    # Extensionless ONSPD .parquet file.
    onspd_pq_no_ext = tmp_path / "onspd_blob"
    pl.DataFrame(
        {
            "pcds": ["E1 6AN"],
            "doterm": [""],
            "lat": [51.5194],
            "long": [-0.0754],
            "lsoa21cd": ["E01004200"],
        }
    ).write_parquet(onspd_pq_no_ext)
    onspd_from_pq = tmp_path / "onspd_from_no_ext_pq.parquet"
    res_onspd_pq = housing_prep.prepare_onspd(onspd_pq_no_ext, onspd_from_pq)
    assert res_onspd_pq.rows_written == 1
    assert pl.read_parquet(onspd_from_pq)["postcode"].to_list() == ["E1 6AN"]

    # Explicitly suffixed corrupt files still fail format checks.
    bad_zip = tmp_path / "corrupt.zip"
    bad_zip.write_bytes(b"not-a-zip")
    with pytest.raises(ValueError, match="Could not read ONSPD archive"):
        housing_prep.prepare_onspd(bad_zip, tmp_path / "bad_zip_out.parquet")

    bad_pq = tmp_path / "corrupt.parquet"
    bad_pq.write_bytes(ons_xlsx_no_ext.read_bytes())
    with pytest.raises(ValueError, match="Could not read"):
        housing_prep.prepare_ons_rents(bad_pq, tmp_path / "bad_pq_out.parquet")


def test_prepare_ppd_excludes_null_parquet_cat_and_truncated_csv_rows(
    tmp_path: Path,
) -> None:
    """Exclude missing/null PPD category values when the column exists."""
    # Parquet with explicit ppd_cat column containing None and 'A' and 'B'.
    ppd_pq = tmp_path / "ppd_null_cat.parquet"
    pl.DataFrame(
        {
            "price": [500_000, 600_000, 700_000],
            "postcode": ["SW1A 1AA", "SW1A 1AA", "SW1A 1AA"],
            "date_of_transfer": ["2025-01-10", "2025-01-11", "2025-01-12"],
            "ppd_cat": ["A", None, "B"],
            "record_status": ["A", "A", "A"],
        }
    ).write_parquet(ppd_pq)

    out_pq = tmp_path / "ppd_null_cat_out.parquet"
    res_pq = housing_prep.prepare_ppd(out_pq, raw_path=ppd_pq)
    assert res_pq.rows_written == 1
    assert pl.read_parquet(out_pq)["Price"].to_list() == [500_000]

    # Headerless 16-col CSV with a truncated row missing the ppd_cat column.
    truncated_row = ",".join(
        f'"{val}"' for val in ["{2}", "650000", "2025-01-15 00:00", "SW1A 1AA", "F"]
    )
    ppd_csv = tmp_path / "ppd_truncated.csv"
    ppd_csv.write_text(
        "\n".join(
            [
                _ppd_row("1", 480_000, "2025-01-10 00:00", "SW1A 1AA"),
                truncated_row,
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    out_csv = tmp_path / "ppd_truncated_out.parquet"
    res_csv = housing_prep.prepare_ppd(out_csv, raw_path=ppd_csv)
    assert res_csv.rows_written == 1
    assert pl.read_parquet(out_csv)["Price"].to_list() == [480_000]

    # Titled CSV with ppd_cat column and a truncated row missing ppd_cat.
    titled_csv = tmp_path / "ppd_titled_truncated.csv"
    titled_csv.write_text(
        "\n".join(
            [
                "Price,Postcode,Date of Transfer,PPD Category Type",
                "510000,SW1A 1AA,2025-01-10,A",
                "520000,SW1A 1AA,2025-01-11",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    out_titled = tmp_path / "ppd_titled_truncated_out.parquet"
    res_titled = housing_prep.prepare_ppd(out_titled, raw_path=titled_csv)
    assert res_titled.rows_written == 1
    assert pl.read_parquet(out_titled)["Price"].to_list() == [510_000]


@pytest.mark.parametrize(
    "header",
    [
        "Monthly rent",
        "Median monthly rent",
        "Monthly rent (\u00a3)",
        "Average monthly rental price",
        "Monthly rent (\u00a3 per month)",
        "Median rent (\u00a3/month)",
        "Rental price (\u00a3 pcm)",
        "Median rent per month (\u00a3)",
        "Median rent per calendar month (\u00a3)",
        "Private rent per month",
        "Rental price per calendar month",
    ],
)
def test_score_rent_header_accepts_monthly_and_combined_units(
    header: str,
) -> None:
    """Accept monthly rent headers and combined currency-period units."""
    score = housing_prep._score_rent_header(header)
    assert score is not None
    assert score > 0


@pytest.mark.parametrize(
    "header",
    [
        "Month",
        "Rent month",
        "Count",
        "Annual change (%)",
        "Rent index",
        "Area code",
    ],
)
def test_score_rent_header_rejects_disqualified_headers(header: str) -> None:
    """Reject standalone disqualifier words and percentage columns."""
    assert housing_prep._score_rent_header(header) is None


def test_prepare_ons_rents_parquet_valid_and_missing_columns(
    tmp_path: Path,
) -> None:
    """Prepare ONS time-series Parquet and reject Parquet missing columns."""
    valid_pq = tmp_path / "ons_ts.parquet"
    pl.DataFrame(
        {
            "Time period": ["2024-12", "2025-01", "2024-12", "2025-01"],
            "Area code": ["E09000033", "E09000033", "E09000007", "E09000007"],
            "Monthly rent (\u00a3/month)": ["2900", "3150", "2400", "[c]"],
        }
    ).write_parquet(valid_pq)

    out_pq = tmp_path / "ons_ts_out.parquet"
    res = housing_prep.prepare_ons_rents(valid_pq, out_pq)
    assert res.sheet_name is None
    assert res.latest_period == "2025-01-01"
    assert res.rows_written == 2
    df = pl.read_parquet(out_pq)
    assert df.to_dicts() == [
        {"area_code": "E09000007", "median_rent_gbp": 2400.0},
        {"area_code": "E09000033", "median_rent_gbp": 3150.0},
    ]

    bad_pq = tmp_path / "ons_missing.parquet"
    pl.DataFrame({"foo": ["a"], "bar": [1]}).write_parquet(bad_pq)
    with pytest.raises(
        ValueError,
        match="Could not detect ONS area code and rent columns",
    ):
        housing_prep.prepare_ons_rents(bad_pq, tmp_path / "ons_bad_out.parquet")


def test_rents_prep_cli_url_downloads_and_raw_dir_cache(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Download ONS, ONSPD, and PPD via CLI URLs into --raw-dir and prep."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    # Build real payloads in memory for MockTransport.
    ons_tmp = tmp_path / "src_ons.xlsx"
    _write_minimal_xlsx(
        ons_tmp,
        [
            (
                "Rental prices",
                [
                    ["Time period", "Area code", "Monthly rent (\u00a3 pcm)"],
                    ["2025-01", "E01004736", 2650],
                ],
            )
        ],
    )
    ons_bytes = ons_tmp.read_bytes()

    onspd_tmp = tmp_path / "src_onspd.zip"
    with zipfile.ZipFile(onspd_tmp, "w") as zf:
        zf.writestr(
            "Data/ONSPD_NOV_2025_UK.csv",
            "pcds,doterm,lat,long,lsoa21cd\nSW1A 1AA,,51.5014,-0.1419,E01004736\n",
        )
    onspd_bytes = onspd_tmp.read_bytes()

    ppd_bytes = (
        "\n".join(
            [
                _ppd_row("1", 550_000, "2025-01-10 00:00", "SW1A 1AA"),
                _ppd_row("2", 250_000, "2025-01-11 00:00", "M1 1AE"),
            ]
        )
        + "\n"
    ).encode("utf-8")

    ons_url = (
        "https://www.ons.gov.uk/file?uri=/economy/inflationandpriceindices/"
        "datasets/priceindexofprivaterentsuk/current/pipr.xlsx"
    )
    onspd_url = "https://www.arcgis.com/sharing/rest/content/items/abc123/data"
    ppd_url = "https://example.test/downloads/pp-2025.csv"

    requested_urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requested_urls.append(str(request.url))
        if request.url.host == "www.ons.gov.uk":
            return httpx.Response(200, content=ons_bytes)
        if request.url.host == "www.arcgis.com":
            return httpx.Response(200, content=onspd_bytes)
        if request.url.path == "/downloads/pp-2025.csv":
            return httpx.Response(200, content=ppd_bytes)
        return httpx.Response(404)

    transport = httpx.MockTransport(handler)
    real_client = httpx.Client

    def mock_client(*args: Any, **kwargs: Any) -> httpx.Client:
        kwargs["transport"] = transport
        return real_client(*args, **kwargs)

    monkeypatch.setattr(housing_prep.httpx, "Client", mock_client)

    raw_dir = tmp_path / "raw_cache"
    out_dir = tmp_path / "prepared"
    argv = [
        "rents",
        "prep",
        "--ons-url",
        ons_url,
        "--onspd-url",
        onspd_url,
        "--ppd-url",
        ppd_url,
        "--raw-dir",
        str(raw_dir),
        "--out-dir",
        str(out_dir),
    ]

    assert cli.main(argv) == 0
    stdout = capsys.readouterr().out
    assert "Prepared ONSPD" in stdout
    assert "Prepared ONS rents" in stdout
    assert "Prepared PPD" in stdout
    assert len(requested_urls) == 3

    # Verify raw cache filenames avoided 'file'/'data' collisions.
    assert sorted(p.name for p in raw_dir.iterdir()) == [
        "onspd.zip",
        "pipr.xlsx",
        "pp-2025.csv",
    ]
    assert pl.read_parquet(out_dir / "postcodes.parquet").height == 1
    assert pl.read_parquet(out_dir / "ons_rents.parquet").to_dicts() == [
        {"area_code": "E01004736", "median_rent_gbp": 2650.0}
    ]
    assert pl.read_parquet(out_dir / "ppd.parquet")["Price"].to_list() == [550_000]

    # Second run reuses cached raw files without issuing HTTP requests.
    assert cli.main(argv) == 0
    assert len(requested_urls) == 3


def test_rents_prep_cli_rejects_bad_outputs_before_downloading(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Fail fast on directory or colliding outputs without downloading."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    download_calls: list[tuple[str, Path]] = []

    def fail_if_called(url: str, dest: Path, **_kwargs: Any) -> Any:
        download_calls.append((url, dest))
        raise AssertionError("download_file should not be called")

    monkeypatch.setattr(housing_prep, "download_file", fail_if_called)

    # Output path is an existing directory.
    dir_out = tmp_path / "existing_dir"
    dir_out.mkdir()
    assert (
        cli.main(
            [
                "rents",
                "prep",
                "--ons-url",
                "https://example.test/pipr.xlsx",
                "--ons-out",
                str(dir_out),
            ]
        )
        == 2
    )
    assert "directory" in capsys.readouterr().err
    assert download_calls == []

    # Output path collides with --raw-dir download cache target.
    raw_dir = tmp_path / "raw"
    assert (
        cli.main(
            [
                "rents",
                "prep",
                "--onspd-url",
                "https://example.test/onspd.zip",
                "--raw-dir",
                str(raw_dir),
                "--onspd-out",
                str(raw_dir / "onspd.zip"),
            ]
        )
        == 2
    )
    assert "overwrite an input" in capsys.readouterr().err
    assert download_calls == []

    # Later source (--ppd-out) colliding with --postcodes aborts before earlier
    # sources (--onspd-url) download.
    postcodes_file = tmp_path / "postcodes.parquet"
    postcodes_file.write_bytes(b"placeholder")
    assert (
        cli.main(
            [
                "rents",
                "prep",
                "--onspd-url",
                "https://example.test/onspd.zip",
                "--onspd-out",
                str(tmp_path / "good_onspd.parquet"),
                "--ppd-url",
                "https://example.test/ppd.csv",
                "--postcodes",
                str(postcodes_file),
                "--ppd-out",
                str(postcodes_file),
            ]
        )
        == 2
    )
    assert "overwrite an input" in capsys.readouterr().err
    assert download_calls == []


def test_parse_ppd_price_float_fallback_rejects_rounding_to_zero() -> None:
    """Reject small positive decimals that round down to 0 GBP."""
    assert housing_prep._parse_ppd_price("0.4") is None
    assert housing_prep._parse_ppd_price("0.5") is None
    assert housing_prep._parse_ppd_price("0.6") == 1
    assert housing_prep._parse_ppd_price("450000.6") == 450_001
    assert housing_prep._parse_ppd_price("0") is None
    assert housing_prep._parse_ppd_price("-100.5") is None


def test_grouped_super_header_preserves_unique_columns_and_respects_omitted_rows(
    tmp_path: Path,
) -> None:
    """Prefix only repeated sub-headers and respect omitted XML rows."""
    # 'Geography' over unique 'Region'/'Area code' must not rename 'Area code'.
    rows = [
        ["Geography", "", "One bedroom", "", "All categories", ""],
        ["Region", "Area code", "Count", "Median", "Count", "Median"],
    ]
    combined = housing_prep._combine_grouped_super_header(rows, 1)
    assert combined == (
        "Region",
        "Area code",
        "One bedroom - Count",
        "One bedroom - Median",
        "All categories - Count",
        "All categories - Median",
    )

    xlsx_grouped = tmp_path / "geography_grouped.xlsx"
    _write_minimal_xlsx(
        xlsx_grouped,
        [
            (
                "Summary",
                [
                    ["Geography", "", "One bedroom", "", "All categories", ""],
                    ["Region", "Area code", "Count", "Median", "Count", "Median"],
                    ["London", "E09000033", 50, 2100, 200, 2850],
                ],
            )
        ],
    )
    out_grouped = tmp_path / "geography_grouped.parquet"
    res = housing_prep.prepare_ons_rents(xlsx_grouped, out_grouped)
    assert res.area_column == "Area code"
    assert res.rent_column == "All categories - Median"
    assert res.bedroom_columns == ("median_rent_1bed_gbp",)
    assert pl.read_parquet(out_grouped).to_dicts() == [
        {
            "area_code": "E09000033",
            "median_rent_gbp": 2850.0,
            "median_rent_1bed_gbp": 2100.0,
        }
    ]

    # Omitted blank XML row (row 2 absent between r="1" and r="3") must prevent
    # row 1 from being merged as a super-header onto row 3.
    xlsx_gap = tmp_path / "omitted_row_gap.xlsx"
    ws_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        "<sheetData>"
        '<row r="1">'
        '<c r="A1" t="inlineStr"><is><t>ONS Table</t></is></c>'
        '<c r="C1" t="inlineStr"><is><t>All categories title</t></is></c>'
        "</row>"
        '<row r="3">'
        '<c r="A3" t="inlineStr"><is><t>Area code</t></is></c>'
        '<c r="B3" t="inlineStr"><is><t>Area name</t></is></c>'
        '<c r="C3" t="inlineStr"><is><t>Count</t></is></c>'
        '<c r="D3" t="inlineStr"><is><t>Median</t></is></c>'
        '<c r="E3" t="inlineStr"><is><t>Count</t></is></c>'
        '<c r="F3" t="inlineStr"><is><t>Median</t></is></c>'
        "</row>"
        '<row r="4">'
        '<c r="A4" t="inlineStr"><is><t>E09000033</t></is></c>'
        '<c r="B4" t="inlineStr"><is><t>Westminster</t></is></c>'
        '<c r="C4"><v>10</v></c>'
        '<c r="D4"><v>2500</v></c>'
        '<c r="E4"><v>20</v></c>'
        '<c r="F4"><v>2600</v></c>'
        "</row>"
        "</sheetData>"
        "</worksheet>"
    )
    workbook_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        '<sheets><sheet name="Summary" sheetId="1" r:id="rId1"/></sheets>'
        "</workbook>"
    )
    ws_rel_type = (
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet"
    )
    rels_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" '
        f'Type="{ws_rel_type}" '
        'Target="worksheets/sheet1.xml"/>'
        "</Relationships>"
    )
    with zipfile.ZipFile(xlsx_gap, "w") as zf:
        zf.writestr("xl/workbook.xml", workbook_xml)
        zf.writestr("xl/_rels/workbook.xml.rels", rels_xml)
        zf.writestr("xl/worksheets/sheet1.xml", ws_xml)

    with zipfile.ZipFile(xlsx_gap, "r") as zf:
        parsed_rows = housing_prep._read_xlsx_sheet_rows(
            zf, "xl/worksheets/sheet1.xml", []
        )
    assert parsed_rows[1] == []
    assert housing_prep._combine_grouped_super_header(parsed_rows, 2) == (
        "Area code",
        "Area name",
        "Count",
        "Median",
        "Count",
        "Median",
    )


def test_download_file_strips_surrounding_url_whitespace(tmp_path: Path) -> None:
    """Strip URL whitespace once for validation, HTTP request, and result."""
    seen_urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_urls.append(str(request.url))
        return httpx.Response(200, content=b"ok")

    dest = tmp_path / "trimmed.csv"
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        first = housing_prep.download_file(
            "  https://example.test/data.csv  \n",
            dest,
            client=client,
        )
        assert first.url == "https://example.test/data.csv"
        assert seen_urls == ["https://example.test/data.csv"]

        skipped = housing_prep.download_file(
            "  https://example.test/data.csv  ",
            dest,
            client=client,
        )
        assert skipped.skipped is True
        assert skipped.url == "https://example.test/data.csv"


def test_rents_prep_cli_rejects_download_cache_collisions_before_downloading(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Abort before downloading when distinct URLs resolve to one cache file."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    download_calls: list[tuple[str, Path]] = []

    def fail_if_called(url: str, dest: Path, **_kwargs: Any) -> Any:
        download_calls.append((url, dest))
        raise AssertionError("download_file should not be called")

    monkeypatch.setattr(housing_prep, "download_file", fail_if_called)

    raw_dir = tmp_path / "raw"
    out_dir = tmp_path / "out"
    assert (
        cli.main(
            [
                "rents",
                "prep",
                "--onspd-url",
                "https://a.example.test/data.csv",
                "--ons-url",
                "https://b.example.test/data.csv",
                "--raw-dir",
                str(raw_dir),
                "--out-dir",
                str(out_dir),
            ]
        )
        == 2
    )
    assert "distinct" in capsys.readouterr().err
    assert download_calls == []

    assert (
        cli.main(
            [
                "rents",
                "prep",
                "--ons-url",
                "https://a.example.test/shared.csv",
                "--ppd-url",
                "https://b.example.test/shared.csv",
                "--raw-dir",
                str(raw_dir),
                "--out-dir",
                str(out_dir),
            ]
        )
        == 2
    )
    assert "distinct" in capsys.readouterr().err
    assert download_calls == []


def test_read_xlsx_sheet_rows_rejects_negative_shared_string_index(
    tmp_path: Path,
) -> None:
    """Raise ValueError when a corrupt workbook uses a negative SST index."""
    xlsx_path = tmp_path / "neg_sst.xlsx"
    ws_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        "<sheetData>"
        '<row r="1">'
        '<c r="A1" t="s"><v>-1</v></c>'
        '<c r="B1" t="s"><v>1</v></c>'
        "</row>"
        "</sheetData>"
        "</worksheet>"
    )
    workbook_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        '<sheets><sheet name="Summary" sheetId="1" r:id="rId1"/></sheets>'
        "</workbook>"
    )
    ws_rel_type = (
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet"
    )
    rels_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        f'<Relationship Id="rId1" Type="{ws_rel_type}" '
        'Target="worksheets/sheet1.xml"/>'
        "</Relationships>"
    )
    sst_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'count="2" uniqueCount="2">'
        "<si><t>Area code</t></si>"
        "<si><t>Median</t></si>"
        "</sst>"
    )
    with zipfile.ZipFile(xlsx_path, "w") as zf:
        zf.writestr("xl/workbook.xml", workbook_xml)
        zf.writestr("xl/_rels/workbook.xml.rels", rels_xml)
        zf.writestr("xl/sharedStrings.xml", sst_xml)
        zf.writestr("xl/worksheets/sheet1.xml", ws_xml)

    with (
        zipfile.ZipFile(xlsx_path, "r") as zf,
        pytest.raises(ValueError, match="Invalid sharedStrings index '-1'"),
    ):
        housing_prep._read_xlsx_sheet_rows(
            zf,
            "xl/worksheets/sheet1.xml",
            ["Area code", "Median"],
        )

    with pytest.raises(ValueError, match="Invalid sharedStrings index '-1'"):
        housing_prep.prepare_ons_rents(xlsx_path, tmp_path / "out.parquet")


def test_prepare_ons_rents_wide_pipr_bedroom_bands_and_four_bed_exclusion(
    tmp_path: Path,
) -> None:
    """Extract 1/2/3-bed PIPR wide columns without blending 4+ into 3-bed."""
    xlsx_path = tmp_path / "pipr_bedrooms.xlsx"
    _write_minimal_xlsx(
        xlsx_path,
        [
            (
                "Table 2",
                [
                    ["Table 2: Monthly rental prices by bedroom category"],
                    [],
                    [
                        "Time period",
                        "Area code",
                        "Area name",
                        "Index one bed",
                        "Rental price",
                        "Rental price one bed",
                        "Rental price two bed",
                        "Rental price three bed",
                        "Rental price four or more bed",
                    ],
                    [
                        "Dec-24",
                        "E09000033",
                        "Westminster",
                        120.0,
                        3000,
                        2300,
                        3100,
                        4200,
                        5900,
                    ],
                    [
                        "Jan-25",
                        "E09000033",
                        "Westminster",
                        122.0,
                        3100,
                        2400,
                        3200,
                        "[c]",
                        6100,
                    ],
                    [
                        "Jan-25",
                        "E09000007",
                        "Camden",
                        118.0,
                        2500,
                        1950,
                        2600,
                        3400,
                        4800,
                    ],
                ],
            )
        ],
    )

    out_pq = tmp_path / "pipr_beds.parquet"
    res = housing_prep.prepare_ons_rents(xlsx_path, out_pq)
    assert res.rent_column == "Rental price"
    assert res.bedroom_columns == (
        "median_rent_1bed_gbp",
        "median_rent_2bed_gbp",
        "median_rent_3bed_gbp",
    )
    df = pl.read_parquet(out_pq)
    assert df.columns == [
        "area_code",
        "median_rent_gbp",
        "median_rent_1bed_gbp",
        "median_rent_2bed_gbp",
        "median_rent_3bed_gbp",
    ]
    assert df.to_dicts() == [
        {
            "area_code": "E09000007",
            "median_rent_gbp": 2500.0,
            "median_rent_1bed_gbp": 1950.0,
            "median_rent_2bed_gbp": 2600.0,
            "median_rent_3bed_gbp": 3400.0,
        },
        {
            "area_code": "E09000033",
            "median_rent_gbp": 3100.0,
            "median_rent_1bed_gbp": 2400.0,
            "median_rent_2bed_gbp": 3200.0,
            # Suppressed Jan-25 3-bed falls back to Dec-24 (4200), not 4+ (6100).
            "median_rent_3bed_gbp": 4200.0,
        },
    ]

    # Explicit --rent-column override keeps single-column output.
    override_pq = tmp_path / "override.parquet"
    res_override = housing_prep.prepare_ons_rents(
        xlsx_path,
        override_pq,
        rent_column="Rental price two bed",
    )
    assert res_override.bedroom_columns == ()
    assert pl.read_parquet(override_pq).columns == ["area_code", "median_rent_gbp"]


def test_prepare_ons_rents_grouped_prms_mean_vs_median_and_three_plus(
    tmp_path: Path,
) -> None:
    """Prefer Median over Mean in grouped super-headers and map 3+ to 3-bed."""
    xlsx_path = tmp_path / "prms_grouped_beds.xlsx"
    _write_minimal_xlsx(
        xlsx_path,
        [
            (
                "Summary",
                [
                    [
                        "",
                        "One bedroom",
                        "",
                        "Two bedrooms",
                        "",
                        "Three or more bedrooms",
                        "",
                        "All categories",
                        "",
                    ],
                    [
                        "Area code",
                        "Mean",
                        "Median",
                        "Mean",
                        "Median",
                        "Mean",
                        "Median",
                        "Mean",
                        "Median",
                    ],
                    ["E09000033", 2500, 2350, 3400, 3150, 4800, 4300, 3200, 2950],
                ],
            )
        ],
    )
    out_pq = tmp_path / "prms_beds.parquet"
    res = housing_prep.prepare_ons_rents(xlsx_path, out_pq)
    assert res.rent_column == "All categories - Median"
    assert res.bedroom_columns == (
        "median_rent_1bed_gbp",
        "median_rent_2bed_gbp",
        "median_rent_3bed_gbp",
    )
    assert pl.read_parquet(out_pq).to_dicts() == [
        {
            "area_code": "E09000033",
            "median_rent_gbp": 2950.0,
            "median_rent_1bed_gbp": 2350.0,
            "median_rent_2bed_gbp": 3150.0,
            "median_rent_3bed_gbp": 4300.0,
        }
    ]


def test_prepare_ons_rents_long_format_bedroom_categories_into_rents_build(
    tmp_path: Path,
) -> None:
    """Pivot long-format ONS bedroom rows and propagate into LCMR v2."""
    csv_path = tmp_path / "ons_long_beds.csv"
    csv_path.write_text(
        "\n".join(
            [
                "Period,Area code,Bedroom category,Median",
                "Apr 2023 to Mar 2024,E09000033,All categories,2600",
                "Apr 2023 to Mar 2024,E09000033,Three bedrooms,3900",
                "Apr 2024 to Mar 2025,E09000033,Room,1150",
                "Apr 2024 to Mar 2025,E09000033,All categories,2850",
                "Apr 2024 to Mar 2025,E09000033,One bedroom,2150",
                "Apr 2024 to Mar 2025,E09000033,Two bedrooms,2950",
                "Apr 2024 to Mar 2025,E09000033,Three bedrooms,4100",
                "Apr 2024 to Mar 2025,E09000033,Four or more bedrooms,5600",
                "Apr 2024 to Mar 2025,E09000007,All categories,2400",
                "Apr 2024 to Mar 2025,E09000007,One bedroom,1900",
                "Apr 2024 to Mar 2025,E09000007,Two bedrooms,[c]",
                "Apr 2024 to Mar 2025,E09000007,Three or more bedrooms,3350",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    ons_out = tmp_path / "ons_beds.parquet"
    res = housing_prep.prepare_ons_rents(csv_path, ons_out)
    assert res.latest_period == "2025-03-01"
    assert res.bedroom_columns == (
        "median_rent_1bed_gbp",
        "median_rent_2bed_gbp",
        "median_rent_3bed_gbp",
    )

    df = pl.read_parquet(ons_out)
    assert df.to_dicts() == [
        {
            "area_code": "E09000007",
            "median_rent_gbp": 2400.0,
            "median_rent_1bed_gbp": 1900.0,
            "median_rent_2bed_gbp": None,
            "median_rent_3bed_gbp": 3350.0,
        },
        {
            "area_code": "E09000033",
            "median_rent_gbp": 2850.0,
            "median_rent_1bed_gbp": 2150.0,
            "median_rent_2bed_gbp": 2950.0,
            "median_rent_3bed_gbp": 4100.0,
        },
    ]

    # Feed prepared bedroom Parquet straight into rents.build_rents_snapshot.
    origin = h3.latlng_to_cell(51.5074, -0.1278, 9)
    cells = sorted(h3.grid_disk(origin, 1), key=h3.str_to_int)
    h0, h1 = int(h3.str_to_int(cells[0])), int(h3.str_to_int(cells[1]))
    lat0, lon0 = h3.cell_to_latlng(cells[0])
    lat1, lon1 = h3.cell_to_latlng(cells[1])

    postcodes_csv = tmp_path / "postcodes.csv"
    postcodes_csv.write_text(
        "\n".join(
            [
                "postcode,lat,lon,lsoa21cd,ladcd",
                f"SW1A 1AA,{lat0},{lon0},L1,E09000033",
                f"NW1 1AA,{lat1},{lon1},L2,E09000007",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    rents_bin = tmp_path / "rents.bin"
    build_res = rents.build_rents_snapshot(
        postcodes_path=postcodes_csv,
        ons_rents_path=ons_out,
        out_path=rents_bin,
    )
    assert build_res.bytes_written == 12 + 2 * 22
    loaded = rents.read_rents_bin(rents_bin)
    by_hex = {row["hex_h3"]: row for row in loaded.to_dicts()}
    assert by_hex[h0] == {
        "hex_h3": h0,
        "median_rent_gbp": 2850,
        "median_rent_1bed_gbp": 2150,
        "median_rent_2bed_gbp": 2950,
        "median_rent_3bed_gbp": 4100,
        "median_price_k_gbp": 0,
        "price_sales_count": 0,
        "last_sold_days": 0,
    }
    assert by_hex[h1] == {
        "hex_h3": h1,
        "median_rent_gbp": 2400,
        "median_rent_1bed_gbp": 1900,
        "median_rent_2bed_gbp": 0,
        "median_rent_3bed_gbp": 3350,
        "median_price_k_gbp": 0,
        "price_sales_count": 0,
        "last_sold_days": 0,
    }


def test_prepare_ons_rents_explicit_rent_column_on_long_format_categories(
    tmp_path: Path,
) -> None:
    """Keep only 'All categories' rows when --rent-column overrides long CSV."""
    csv_path = tmp_path / "ons_long_override.csv"
    csv_path.write_text(
        "\n".join(
            [
                "Period,Area code,Bedroom category,Median,Upper quartile",
                "Apr 2024 to Mar 2025,E09000033,All categories,2850,3400",
                "Apr 2024 to Mar 2025,E09000033,One bedroom,2150,2500",
                "Apr 2024 to Mar 2025,E09000033,Two bedrooms,2950,3600",
                "Apr 2024 to Mar 2025,E09000033,Three bedrooms,4100,4900",
                "Apr 2024 to Mar 2025,E09000007,All categories,2400,2900",
                "Apr 2024 to Mar 2025,E09000007,One bedroom,1900,2200",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    out_pq = tmp_path / "ons_override.parquet"
    result = housing_prep.prepare_ons_rents(
        csv_path,
        out_pq,
        rent_column="Upper quartile",
    )
    assert result.rent_column == "Upper quartile"
    assert result.bedroom_columns == ()
    df = pl.read_parquet(out_pq)
    assert df.columns == ["area_code", "median_rent_gbp"]
    assert df.to_dicts() == [
        {"area_code": "E09000007", "median_rent_gbp": 2900.0},
        {"area_code": "E09000033", "median_rent_gbp": 3400.0},
    ]


def test_prepare_ons_rents_wide_table_with_hyphenated_category_column(
    tmp_path: Path,
) -> None:
    """Filter hybrid wide+category tables consistently with hyphen/underscore."""
    csv_path = tmp_path / "ons_wide_with_category.csv"
    csv_path.write_text(
        "\n".join(
            [
                "Area code,Property type,Rental price,Rental price one bed,"
                "Rental price two bed",
                "E09000033,all-categories,3100,2400,3200",
                "E09000033,Detached,5500,4000,5200",
                "E09000007,all_property_types,2500,1950,2600",
                "E09000007,Flat,2200,1700,2300",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    out_pq = tmp_path / "ons_wide_cat.parquet"
    result = housing_prep.prepare_ons_rents(csv_path, out_pq)
    assert result.bedroom_columns == (
        "median_rent_1bed_gbp",
        "median_rent_2bed_gbp",
    )
    assert pl.read_parquet(out_pq).to_dicts() == [
        {
            "area_code": "E09000007",
            "median_rent_gbp": 2500.0,
            "median_rent_1bed_gbp": 1950.0,
            "median_rent_2bed_gbp": 2600.0,
        },
        {
            "area_code": "E09000033",
            "median_rent_gbp": 3100.0,
            "median_rent_1bed_gbp": 2400.0,
            "median_rent_2bed_gbp": 3200.0,
        },
    ]

    # Explicit --rent-column uses the same category normalisation.
    override_pq = tmp_path / "ons_wide_cat_override.parquet"
    res_override = housing_prep.prepare_ons_rents(
        csv_path,
        override_pq,
        rent_column="Rental price",
    )
    assert res_override.bedroom_columns == ()
    assert pl.read_parquet(override_pq).to_dicts() == [
        {"area_code": "E09000007", "median_rent_gbp": 2500.0},
        {"area_code": "E09000033", "median_rent_gbp": 3100.0},
    ]


def test_prepare_ons_rents_long_format_unrecognised_categories_fallback(
    tmp_path: Path,
) -> None:
    """Fall back to overall median when long-format categories match no band."""
    csv_path = tmp_path / "ons_unrecognised_cats.csv"
    csv_path.write_text(
        "\n".join(
            [
                "Area code,Property type,Median",
                "E09000033,Detached,4000",
                "E09000033,Terraced,3000",
                "E09000007,Flat,2200",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    out_pq = tmp_path / "ons_unrecognised.parquet"
    result = housing_prep.prepare_ons_rents(csv_path, out_pq)
    assert result.bedroom_columns == ()
    df = pl.read_parquet(out_pq)
    assert df.columns == ["area_code", "median_rent_gbp"]
    assert df.to_dicts() == [
        {"area_code": "E09000007", "median_rent_gbp": 2200.0},
        {"area_code": "E09000033", "median_rent_gbp": 3500.0},
    ]
