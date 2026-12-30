"""Unit tests for LCMN v1 Greater London neighbourhood ETL and CLI."""

from __future__ import annotations

import io
import struct
import zipfile
from pathlib import Path
from typing import Any

import h3
import httpx
import polars as pl
import pytest
from pyproj import Transformer

from commute_etl import cli
from commute_etl.neighbourhood import (
    MAX_HEXES,
    NEIGHBOURHOOD_BIN_MAGIC,
    NEIGHBOURHOOD_BYTES_PER_HEX,
    NEIGHBOURHOOD_HEADER_SIZE,
    NEIGHBOURHOOD_HEADER_STRUCT,
    NO_DATA_U8,
    NeighbourhoodSourceError,
    NeighbourhoodTable,
    build_neighbourhood_snapshot,
    build_neighbourhood_table,
    extract_osm_amenities,
    extract_outcode,
    load_council_tax,
    load_defra_pcm_grid,
    load_ofcom_broadband_coverage,
    load_ofcom_broadband_performance,
    load_onspd_postcodes,
    parse_neighbourhood_binary,
    read_neighbourhood_bin,
    serialize_neighbourhood_binary,
)
from commute_etl.walks import WalksTable, write_walks_bin


def _hex(lat: float, lon: float) -> int:
    """Return H3 Res-9 integer cell for (lat, lon)."""
    return h3.str_to_int(h3.latlng_to_cell(lat, lon, 9))


def _make_walks_bin(path: Path, hexes: list[int]) -> Path:
    """Write a minimal valid LCMW v1 walks binary covering `hexes`."""
    sorted_hexes = tuple(sorted(set(hexes)))
    table = WalksTable(
        hex_h3_indices=sorted_hexes,
        station_edge_offsets=(0, len(sorted_hexes)),
        edge_hex_ids=tuple(range(len(sorted_hexes))),
        edge_walk_mins=(5,) * len(sorted_hexes),
    )
    write_walks_bin(table, path)
    return path


def _make_council_tax_ods(path: Path) -> Path:
    """Write a realistic MHCLG-style ODS with number-columns-repeated."""
    content_xml = """<?xml version="1.0" encoding="UTF-8"?>
<office:document-content
    xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
    xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
    xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
  <office:body>
    <office:spreadsheet>
      <table:table table:name="Cover">
        <table:table-row>
          <table:table-cell><text:p>Council Tax 2026-27</text:p></table:table-cell>
        </table:table-row>
      </table:table>
      <table:table table:name="Data_Billing">
        <table:table-row>
          <table:table-cell><text:p>Table 1 preamble</text:p></table:table-cell>
        </table:table-row>
        <table:table-row>
          <table:table-cell><text:p>E-code</text:p></table:table-cell>
          <table:table-cell><text:p>ONS Code</text:p></table:table-cell>
          <table:table-cell><text:p>Authority</text:p></table:table-cell>
          <table:table-cell table:number-columns-repeated="3"/>
          <table:table-cell>
            <text:p>8. Average (Band D) council tax (previous year)</text:p>
          </table:table-cell>
          <table:table-cell>
            <text:p>17. Average (Band D 2 adult equivalent) council tax for area of the
            billing authority including both local and major precepts.</text:p>
          </table:table-cell>
          <table:table-cell table:number-columns-repeated="16384"/>
        </table:table-row>
        <table:table-row>
          <table:table-cell><text:p>E3831</text:p></table:table-cell>
          <table:table-cell><text:p>E07000223</text:p></table:table-cell>
          <table:table-cell><text:p>Adur</text:p></table:table-cell>
          <table:covered-table-cell table:number-columns-repeated="3"/>
          <table:table-cell office:value-type="float" office:value="2400.00">
            <text:p>2,400.00</text:p>
          </table:table-cell>
          <table:table-cell office:value-type="currency" office:value="2548.28">
            <text:p>2,548.28</text:p>
          </table:table-cell>
        </table:table-row>
        <table:table-row>
          <table:table-cell><text:p>E5021</text:p></table:table-cell>
          <table:table-cell><text:p>E09000032</text:p></table:table-cell>
          <table:table-cell><text:p>Wandsworth</text:p></table:table-cell>
          <table:table-cell table:number-columns-repeated="3"/>
          <table:table-cell office:value-type="float" office:value="990.00">
            <text:p>990.00</text:p>
          </table:table-cell>
          <table:table-cell office:value-type="float" office:value="1028.50">
            <text:p>1,028.50</text:p>
          </table:table-cell>
        </table:table-row>
        <table:table-row>
          <table:table-cell><text:p>E5043</text:p></table:table-cell>
          <table:table-cell><text:p>E09000021</text:p></table:table-cell>
          <table:table-cell><text:p>Kingston upon Thames</text:p></table:table-cell>
          <table:table-cell table:number-columns-repeated="3"/>
          <table:table-cell office:value-type="float" office:value="2500.00">
            <text:p>2,500.00</text:p>
          </table:table-cell>
          <table:table-cell office:value-type="float" office:value="2609.50">
            <text:p>2,609.50</text:p>
          </table:table-cell>
        </table:table-row>
        <table:table-row>
          <table:table-cell><text:p>E5010</text:p></table:table-cell>
          <table:table-cell><text:p>E09000001</text:p></table:table-cell>
          <table:table-cell><text:p>City of London</text:p></table:table-cell>
          <table:table-cell table:number-columns-repeated="3"/>
          <table:table-cell><text:p>1,200.00</text:p></table:table-cell>
          <table:table-cell><text:p>1,329.56</text:p></table:table-cell>
        </table:table-row>
      </table:table>
    </office:spreadsheet>
  </office:body>
</office:document-content>
"""
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("content.xml", content_xml)
    return path


def _make_defra_csv(
    path: Path,
    pollutant_col: str,
    rows: list[tuple[int, float, float, str]],
) -> Path:
    """Write a Defra PCM CSV with 5 metadata header lines."""
    lines = [
        f"{pollutant_col},,,",
        "2024,,,",
        "annual mean,,,",
        "ug m-3,,,",
        ",,,",
        f"gridcode,x,y,{pollutant_col}",
    ]
    for gridcode, x, y, val in rows:
        lines.append(f"{gridcode},{x},{y},{val}")
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path


def _make_synthetic_osm(path: Path) -> Path:
    """Write an OSM XML with a major park (>= 2 ha), pocket park, shop, gym."""
    # Major park rectangle: 51.460..51.463 (~333 m) x -0.145..-0.140 (~347 m)
    # Area ~ 115,000 m^2 (~11.5 ha >= 2 ha).
    # Pocket park rectangle: ~50 m x 50 m = 2,500 m^2 (< 2 ha, ignored).
    xml = """<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
  <node id="1" lat="51.4600" lon="-0.1450"/>
  <node id="2" lat="51.4600" lon="-0.1400"/>
  <node id="3" lat="51.4630" lon="-0.1400"/>
  <node id="4" lat="51.4630" lon="-0.1450"/>

  <node id="11" lat="51.5000" lon="-0.1000"/>
  <node id="12" lat="51.5000" lon="-0.0993"/>
  <node id="13" lat="51.5004" lon="-0.0993"/>
  <node id="14" lat="51.5004" lon="-0.1000"/>

  <node id="20" lat="51.4618" lon="-0.1380">
    <tag k="shop" v="supermarket"/>
  </node>
  <node id="21" lat="51.4620" lon="-0.1370">
    <tag k="leisure" v="fitness_centre"/>
  </node>
  <node id="22" lat="51.5084" lon="-0.1210">
    <tag k="leisure" v="sports_centre"/>
    <tag k="sport" v="fitness;swimming"/>
  </node>
  <node id="23" lat="51.5000" lon="-0.1000">
    <tag k="leisure" v="sports_centre"/>
    <tag k="sport" v="tennis"/>
  </node>

  <node id="31" lat="51.5080" lon="-0.1215"/>
  <node id="32" lat="51.5080" lon="-0.1205"/>
  <node id="33" lat="51.5088" lon="-0.1205"/>
  <node id="34" lat="51.5088" lon="-0.1215"/>

  <way id="100">
    <nd ref="1"/><nd ref="2"/><nd ref="3"/><nd ref="4"/><nd ref="1"/>
    <tag k="leisure" v="park"/>
  </way>
  <way id="101">
    <nd ref="11"/><nd ref="12"/><nd ref="13"/><nd ref="14"/><nd ref="11"/>
    <tag k="leisure" v="park"/>
  </way>
  <way id="102">
    <nd ref="31"/><nd ref="32"/><nd ref="33"/><nd ref="34"/><nd ref="31"/>
    <tag k="shop" v="supermarket"/>
  </way>
</osm>
"""
    path.write_text(xml, encoding="utf-8")
    return path


def test_lcmn_binary_roundtrip_and_empty() -> None:
    """Round-trip empty and populated LCMN v1 tables with exact byte layout."""
    empty = NeighbourhoodTable.empty()
    empty_bytes = serialize_neighbourhood_binary(empty)
    assert len(empty_bytes) == NEIGHBOURHOOD_HEADER_SIZE + 3
    assert empty_bytes[:4] == NEIGHBOURHOOD_BIN_MAGIC
    assert parse_neighbourhood_binary(empty_bytes) == empty
    assert empty.to_dataframe().height == 0

    h1, h2 = sorted([_hex(51.4618, -0.1384), _hex(51.5084, -0.1210)])
    # Include a non-ASCII UTF-8 string to test UTF-8 byte length encoding.
    strings = ("", "Caf\u00e9 Test", "SW4", "Wandsworth", "Westminster")
    table = NeighbourhoodTable(
        hex_h3_indices=(h1, h2),
        borough_name_idx=(3, 4),
        outcode_idx=(2, 1),
        council_tax_band_d_gbp=(1028, 1050),
        park_walk_mins=(0, 255),
        supermarket_walk_mins=(4, 254),
        gym_walk_mins=(7, 255),
        gigabit_pct=(100, 255),
        median_download_mbps=(480, 0),
        no2_ugm3_x10=(245, 331),
        pm25_ugm3_x10=(89, 105),
        string_table=strings,
    )
    payload = serialize_neighbourhood_binary(table)
    magic, version, flags, num_hexes, str_bytes = (
        NEIGHBOURHOOD_HEADER_STRUCT.unpack_from(payload, 0)
    )
    assert (magic, version, flags, num_hexes) == (b"LCMN", 1, 0, 2)
    assert len(payload) == (
        NEIGHBOURHOOD_HEADER_SIZE + 2 * NEIGHBOURHOOD_BYTES_PER_HEX + str_bytes
    )

    decoded = parse_neighbourhood_binary(payload)
    assert decoded == table
    df = decoded.to_dataframe()
    assert df.height == 2
    assert df["borough_name"].to_list() == ["Wandsworth", "Westminster"]
    assert df["outcode"].to_list() == ["SW4", "Caf\u00e9 Test"]
    assert df["council_tax_band_d_gbp"].to_list() == [1028, 1050]


def test_lcmn_binary_validation_errors() -> None:
    """Reject malformed headers, bounds, sorting, and string tables."""
    h1, h2 = sorted([_hex(51.4618, -0.1384), _hex(51.5084, -0.1210)])
    valid = NeighbourhoodTable(
        hex_h3_indices=(h1, h2),
        borough_name_idx=(2, 0),
        outcode_idx=(1, 0),
        council_tax_band_d_gbp=(1028, 0),
        park_walk_mins=(3, 255),
        supermarket_walk_mins=(5, 255),
        gym_walk_mins=(6, 255),
        gigabit_pct=(95, 255),
        median_download_mbps=(300, 0),
        no2_ugm3_x10=(200, 0),
        pm25_ugm3_x10=(80, 0),
        string_table=("", "SW4", "Wandsworth"),
    )
    raw = serialize_neighbourhood_binary(valid)

    with pytest.raises(ValueError, match="Truncated LCMN header"):
        parse_neighbourhood_binary(raw[:10])
    with pytest.raises(ValueError, match="Invalid LCMN magic"):
        parse_neighbourhood_binary(b"XXXX" + raw[4:])
    with pytest.raises(ValueError, match="Unsupported LCMN version"):
        parse_neighbourhood_binary(
            NEIGHBOURHOOD_HEADER_STRUCT.pack(b"LCMN", 2, 0, 0, 3) + b"\x01\x00\x00"
        )
    with pytest.raises(ValueError, match="Unsupported LCMN flags"):
        parse_neighbourhood_binary(
            NEIGHBOURHOOD_HEADER_STRUCT.pack(b"LCMN", 1, 1, 0, 3) + b"\x01\x00\x00"
        )
    with pytest.raises(ValueError, match="exceeds maximum"):
        parse_neighbourhood_binary(
            NEIGHBOURHOOD_HEADER_STRUCT.pack(b"LCMN", 1, 0, MAX_HEXES + 1, 3)
        )
    with pytest.raises(ValueError, match="Invalid LCMN length"):
        parse_neighbourhood_binary(raw + b"\x00")

    # Trailing unparsed byte inside declared string_table_bytes.
    bad_str_table = struct.pack("<HB", 1, 0) + b"\xff"
    with pytest.raises(ValueError, match="trailing bytes"):
        parse_neighbourhood_binary(
            NEIGHBOURHOOD_HEADER_STRUCT.pack(b"LCMN", 1, 0, 0, len(bad_str_table))
            + bad_str_table
        )

    # Invalid UTF-8 in string table.
    bad_utf8 = struct.pack("<HBB", 2, 0, 1) + b"\xff"
    with pytest.raises(ValueError, match="Invalid UTF-8"):
        parse_neighbourhood_binary(
            NEIGHBOURHOOD_HEADER_STRUCT.pack(b"LCMN", 1, 0, 0, len(bad_utf8)) + bad_utf8
        )

    # Non-empty entry 0.
    bad_entry0 = struct.pack("<HB", 1, 1) + b"A"
    with pytest.raises(ValueError, match="string_table\\[0\\]"):
        parse_neighbourhood_binary(
            NEIGHBOURHOOD_HEADER_STRUCT.pack(b"LCMN", 1, 0, 0, len(bad_entry0))
            + bad_entry0
        )

    # Out-of-range gigabit_pct (101..254).
    bad_gig = NeighbourhoodTable(
        hex_h3_indices=(h1,),
        borough_name_idx=(0,),
        outcode_idx=(0,),
        council_tax_band_d_gbp=(0,),
        park_walk_mins=(255,),
        supermarket_walk_mins=(255,),
        gym_walk_mins=(255,),
        gigabit_pct=(101,),
        median_download_mbps=(0,),
        no2_ugm3_x10=(0,),
        pm25_ugm3_x10=(0,),
        string_table=("",),
    )
    with pytest.raises(ValueError, match="gigabit_pct"):
        serialize_neighbourhood_binary(bad_gig)

    # Non-ascending H3 indices.
    bad_order = NeighbourhoodTable(
        hex_h3_indices=(h2, h1),
        borough_name_idx=(0, 0),
        outcode_idx=(0, 0),
        council_tax_band_d_gbp=(0, 0),
        park_walk_mins=(255, 255),
        supermarket_walk_mins=(255, 255),
        gym_walk_mins=(255, 255),
        gigabit_pct=(255, 255),
        median_download_mbps=(0, 0),
        no2_ugm3_x10=(0, 0),
        pm25_ugm3_x10=(0, 0),
        string_table=("",),
    )
    with pytest.raises(ValueError, match="Non-ascending"):
        serialize_neighbourhood_binary(bad_order)

    # Out-of-bounds string index and unsorted string table.
    bad_idx = NeighbourhoodTable(
        hex_h3_indices=(h1,),
        borough_name_idx=(2,),
        outcode_idx=(0,),
        council_tax_band_d_gbp=(0,),
        park_walk_mins=(255,),
        supermarket_walk_mins=(255,),
        gym_walk_mins=(255,),
        gigabit_pct=(255,),
        median_download_mbps=(0,),
        no2_ugm3_x10=(0,),
        pm25_ugm3_x10=(0,),
        string_table=("", "SW4"),
    )
    with pytest.raises(ValueError, match="out of range"):
        serialize_neighbourhood_binary(bad_idx)

    unsorted_st = NeighbourhoodTable(
        hex_h3_indices=(),
        borough_name_idx=(),
        outcode_idx=(),
        council_tax_band_d_gbp=(),
        park_walk_mins=(),
        supermarket_walk_mins=(),
        gym_walk_mins=(),
        gigabit_pct=(),
        median_download_mbps=(),
        no2_ugm3_x10=(),
        pm25_ugm3_x10=(),
        string_table=("", "Z", "A"),
    )
    with pytest.raises(ValueError, match="unique and sorted"):
        serialize_neighbourhood_binary(unsorted_st)


def test_council_tax_ods_and_csv_parsing(tmp_path: Path) -> None:
    """Parse ODS repeats and CSV values with half-to-even rounding."""
    ods_path = _make_council_tax_ods(tmp_path / "Table_10.ods")
    ct = load_council_tax(ods_path)
    # 1028.50 -> 1028, 2609.50 -> 2610 (half-to-even), 1329.56 -> 1330.
    assert ct == {
        "Wandsworth": 1028,
        "Kingston upon Thames": 2610,
        "City of London": 1330,
    }

    csv_path = tmp_path / "ct.csv"
    csv_path.write_text(
        "Authority,Band D\n"
        "City of Westminster,1049.55\n"
        "Royal Borough of Kensington & Chelsea,1666.65\n"
        "Manchester,2100.00\n",
        encoding="utf-8",
    )
    ct_csv = load_council_tax(csv_path)
    assert ct_csv == {
        "Westminster": 1050,
        "Kensington and Chelsea": 1667,
    }


def test_council_tax_error_translation(tmp_path: Path) -> None:
    """Translate local ODS, missing file, and remote Council Tax errors."""
    bad_ods = tmp_path / "corrupt.ods"
    bad_ods.write_bytes(b"not a zip")
    with pytest.raises(ValueError, match="Could not parse Council Tax"):
        load_council_tax(bad_ods)

    with pytest.raises(FileNotFoundError):
        load_council_tax(tmp_path / "missing.ods")

    transport = httpx.MockTransport(lambda _req: httpx.Response(503))
    with (
        httpx.Client(transport=transport) as client,
        pytest.raises(NeighbourhoodSourceError, match="Failed to download"),
    ):
        load_council_tax("https://example.test/Table_10.ods", client=client)

    bad_remote = httpx.MockTransport(
        lambda _req: httpx.Response(200, content=b"not an ods")
    )
    with (
        httpx.Client(transport=bad_remote) as client,
        pytest.raises(NeighbourhoodSourceError, match="Could not parse"),
    ):
        load_council_tax("https://example.test/Table_10.ods", client=client)


def test_onspd_loaders_and_outcode_extraction(tmp_path: Path) -> None:
    """Load ONSPD from CSV, ZIP, and Parquet, filtering doterm and bbox."""
    assert extract_outcode("sw4 7ab") == "SW4"
    assert extract_outcode("N1 9GU") == "N1"
    assert extract_outcode("EC1A1BB") == "EC1A"
    assert extract_outcode("E14 5AB") == "E14"
    assert extract_outcode("INVALID") is None

    csv_text = (
        "pcds,lat,long,oslaua,oa21,doterm\n"
        "SW4 7AB,51.4618,-0.1384,E09000032,E00022901,\n"
        "SW1A 1AA,51.5010,-0.1416,E09000033,E00023901,202001\n"
        "EH1 1AA,55.9533,-3.1883,S12000036,S00000001,\n"
        "WC2N 5DU,51.5084,-0.1210,E09000033,E00023902,\n"
    )
    csv_path = tmp_path / "onspd.csv"
    csv_path.write_text(csv_text, encoding="utf-8")

    zip_path = tmp_path / "onspd.zip"
    with zipfile.ZipFile(zip_path, "w") as zf:
        zf.writestr("Data/ONSPD_test.csv", csv_text)

    pq_path = tmp_path / "onspd.parquet"
    pl.read_csv(io.StringIO(csv_text)).write_parquet(pq_path)

    for src in (csv_path, zip_path, pq_path):
        rows = load_onspd_postcodes(src)
        assert len(rows) == 2
        by_pc = {r.postcode_norm: r for r in rows}
        assert by_pc["SW47AB"].outcode == "SW4"
        assert by_pc["SW47AB"].borough_name == "Wandsworth"
        assert by_pc["SW47AB"].oa21 == "E00022901"
        assert by_pc["WC2N5DU"].borough_name == "Westminster"


def test_osm_amenities_extraction_and_park_edge_distance(tmp_path: Path) -> None:
    """Extract major parks >= 2 ha, supermarkets, gyms; skip small parks."""
    osm_path = _make_synthetic_osm(tmp_path / "london.osm")
    amenities = extract_osm_amenities(osm_path)
    assert len(amenities.park_polygons) == 1
    assert len(amenities.park_points) > 4
    assert len(amenities.supermarket_points) == 2
    assert len(amenities.gym_points) == 2

    # Hex inside park -> 0 mins; hex ~300 m east -> small mins; far -> 255.
    inside_hex = _hex(51.4615, -0.1425)
    near_edge_hex = _hex(51.4618, -0.1350)
    far_hex = _hex(51.6000, 0.2000)

    tbl, stats = build_neighbourhood_table(
        target_hexes=[inside_hex, near_edge_hex, far_hex],
        council_tax_source=None,
        onspd_path=None,
        osm_path=osm_path,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=None,
        broadband_performance_source=None,
    )
    df = tbl.to_dataframe()
    by_hex = {row["hex_h3"]: row for row in df.iter_rows(named=True)}
    assert by_hex[inside_hex]["park_walk_mins"] == 0
    assert 1 <= by_hex[near_edge_hex]["park_walk_mins"] <= 8
    assert 1 <= by_hex[near_edge_hex]["supermarket_walk_mins"] <= 5
    assert 1 <= by_hex[near_edge_hex]["gym_walk_mins"] <= 5
    assert by_hex[far_hex]["park_walk_mins"] == NO_DATA_U8
    assert by_hex[far_hex]["supermarket_walk_mins"] == NO_DATA_U8
    assert by_hex[far_hex]["gym_walk_mins"] == NO_DATA_U8
    assert stats["park_hexes"] == 2


def test_defra_pcm_header_missing_and_osgb_projection(tmp_path: Path) -> None:
    """Skip metadata lines, ignore MISSING and outside-London OSGB cells."""
    no2_path = _make_defra_csv(
        tmp_path / "mapno22024.csv",
        "no22024",
        [
            (1, 400_000, 600_000, "10.0"),  # Outside London.
            (2, 530_500, 180_500, "33.08"),  # Central London.
            (3, 531_500, 180_500, "MISSING"),  # Missing value.
        ],
    )
    cells = load_defra_pcm_grid(no2_path)
    assert len(cells) == 1
    lat, lon, val = cells[0]
    assert 51.50 < lat < 51.52
    assert -0.13 < lon < -0.11
    assert val == pytest.approx(33.08)

    bad_csv = tmp_path / "bad_defra.csv"
    bad_csv.write_text("just,garbage\n1,2\n", encoding="utf-8")
    with pytest.raises(ValueError, match="Could not parse Defra PCM"):
        load_defra_pcm_grid(bad_csv)

    remote_bad = httpx.MockTransport(lambda _r: httpx.Response(500))
    with (
        httpx.Client(transport=remote_bad) as client,
        pytest.raises(NeighbourhoodSourceError),
    ):
        load_defra_pcm_grid("https://example.test/no2.csv", client=client)


def test_ofcom_nested_coverage_and_both_performance_formats(tmp_path: Path) -> None:
    """Filter London areas and support direct plus 2026 OA/LAUA perf."""
    # Build nested postcode coverage ZIP matching Ofcom 2026 layout.
    nested_buf = io.BytesIO()
    with zipfile.ZipFile(nested_buf, "w") as nzf:
        cov_header = (
            "postcode,postcode_space,postcode area,"
            "% of premises unable to receive 10Mbit/s,"
            "% of premises with 10<30Mbit/s download speed,"
            "SFBB availability (% premises),"
            "UFBB (100Mbit/s) availability (% premises),"
            "UFBB availability (% premises),"
            "Gigabit availability (% premises)\n"
        )
        nzf.writestr(
            "postcode_files/202607_fixed_pc_coverage_r1_SW.csv",
            cov_header
            + "SW47AB,SW4 7AB,SW,0,0,100,100,100,92.4\n"
            + "SW47AC,SW4 7AC,SW,0,0,100,50,10,0.0\n",
        )
        # Residential duplicate dir is skipped when postcode_files/ exists.
        nzf.writestr(
            "postcode_res_files/202607_fixed_pc_coverage_res_r1_SW.csv",
            cov_header + "SW47AB,SW4 7AB,SW,0,0,100,100,100,10.0\n",
        )
        # Non-London area must be ignored.
        nzf.writestr(
            "postcode_files/202607_fixed_pc_coverage_r1_AB.csv",
            cov_header + "AB101AA,AB10 1AA,AB,0,0,100,100,100,100.0\n",
        )
    cov_zip = tmp_path / "coverage.zip"
    with zipfile.ZipFile(cov_zip, "w") as zf:
        zf.writestr("202607_fixed_postcode_coverage_r1.zip", nested_buf.getvalue())

    gig, tiers = load_ofcom_broadband_coverage(cov_zip)
    assert set(gig) == {"SW47AB", "SW47AC"}
    assert gig["SW47AB"] == pytest.approx(92.4)
    assert "SW47AB" in tiers

    # Performance Format B: Ofcom 2026 OA + LAUA tier ZIP.
    perf_2026_zip = tmp_path / "perf_2026.zip"
    tier_hdr = (
        "Average max download speed (Mbit/s) for lines <10Mbit/s,"
        "Average max download speed (Mbit/s) for lines 10<30Mbit/s,"
        "Average max download speed (Mbit/s) for lines 30<100Mbit/s,"
        "Average max download speed (Mbit/s) for lines 100<300Mbit/s,"
        "Average max download speed (Mbit/s) for lines 300<900Mbit/s,"
        "Average max download speed (Mbit/s) for lines >=900Mbit/s\n"
    )
    with zipfile.ZipFile(perf_2026_zip, "w") as zf:
        zf.writestr(
            "202607_fixed_performance_oa_r01.csv",
            "output_area," + tier_hdr + "E00022901,6,20,65,180,480,1020\n",
        )
        zf.writestr(
            "202607_fixed_performance_laua_r01.csv",
            "laua,laua_name,"
            + tier_hdr
            + "E09000032,WANDSWORTH,5,19,60,175,470,1000\n",
        )
    perf_b = load_ofcom_broadband_performance(perf_2026_zip)
    assert "E00022901" in perf_b.by_oa_tiers
    assert "E09000032" in perf_b.by_laua_tiers

    # Performance Format A: direct postcode median CSV.
    perf_direct_csv = tmp_path / "perf_direct.csv"
    perf_direct_csv.write_text(
        "postcode,Median download speed (Mbit/s)\nSW4 7AB,350.4\nAB10 1AA,999.0\n",
        encoding="utf-8",
    )
    perf_a = load_ofcom_broadband_performance(perf_direct_csv)
    assert perf_a.by_postcode == {"SW47AB": pytest.approx(350.4)}


def test_end_to_end_snapshot_and_cli_dispatch(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Build full LCMN v1 snapshot + Parquet via CLI and verify exit codes."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    clapham_hex = _hex(51.4618, -0.1384)
    charing_hex = _hex(51.5084, -0.1210)
    walks_bin = _make_walks_bin(tmp_path / "h3_walks.bin", [clapham_hex])
    buses_bin = _make_walks_bin(tmp_path / "h3_walks_buses.bin", [charing_hex])

    ct_ods = _make_council_tax_ods(tmp_path / "ct.ods")
    osm_xml = _make_synthetic_osm(tmp_path / "london.osm")

    onspd_csv = tmp_path / "onspd.csv"
    onspd_csv.write_text(
        "pcds,lat,long,lad25cd,oa21,doterm\n"
        "SW4 7AB,51.4618,-0.1384,E09000032,E00022901,\n"
        "WC2N 5DU,51.5084,-0.1210,E09000001,E00000001,\n",
        encoding="utf-8",
    )

    to_osgb = Transformer.from_crs("EPSG:4326", "EPSG:27700", always_xy=True)
    cx, cy = to_osgb.transform(-0.1384, 51.4618)
    wx, wy = to_osgb.transform(-0.1210, 51.5084)
    no2_csv = _make_defra_csv(
        tmp_path / "no2.csv",
        "no22024",
        [(1, cx, cy, "21.4"), (2, wx, wy, "33.1")],
    )
    pm25_csv = _make_defra_csv(
        tmp_path / "pm25.csv",
        "pm252024g",
        [(1, cx, cy, "8.2"), (2, wx, wy, "10.5")],
    )

    cov_csv = tmp_path / "cov.csv"
    cov_csv.write_text(
        "postcode,Gigabit availability (% premises)\nSW4 7AB,95.6\nWC2N 5DU,88.2\n",
        encoding="utf-8",
    )
    perf_csv = tmp_path / "perf.csv"
    perf_csv.write_text(
        "postcode,Median download speed (Mbit/s)\nSW4 7AB,420.2\nWC2N 5DU,310.7\n",
        encoding="utf-8",
    )

    out_bin = tmp_path / "neighbourhood.bin"
    out_pq = tmp_path / "neighbourhood.parquet"

    # Subcommand group without action prints help and returns 0.
    assert cli.main(["neighbourhood"]) == 0
    assert "build" in capsys.readouterr().out

    rc = cli.main(
        [
            "neighbourhood",
            "build",
            "--walks-bin",
            str(walks_bin),
            "--buses-walks-bin",
            str(buses_bin),
            "--output",
            str(out_bin),
            "--parquet-output",
            str(out_pq),
            "--council-tax-source",
            str(ct_ods),
            "--onspd-path",
            str(onspd_csv),
            "--osm-path",
            str(osm_xml),
            "--no2-source",
            str(no2_csv),
            "--pm25-source",
            str(pm25_csv),
            "--broadband-coverage-source",
            str(cov_csv),
            "--broadband-performance-source",
            str(perf_csv),
        ]
    )
    assert rc == 0
    assert "2 hexes" in capsys.readouterr().out

    parsed = read_neighbourhood_bin(out_bin)
    assert parsed.num_hexes == 2
    df = parsed.to_dataframe()
    pq_df = pl.read_parquet(out_pq)
    assert df.equals(pq_df)

    by_hex = {row["hex_h3"]: row for row in df.iter_rows(named=True)}
    assert by_hex[clapham_hex]["borough_name"] == "Wandsworth"
    assert by_hex[clapham_hex]["outcode"] == "SW4"
    assert by_hex[clapham_hex]["council_tax_band_d_gbp"] == 1028
    assert by_hex[clapham_hex]["gigabit_pct"] == 96
    assert by_hex[clapham_hex]["median_download_mbps"] == 420
    assert by_hex[clapham_hex]["no2_ugm3_x10"] == 214
    assert by_hex[clapham_hex]["pm25_ugm3_x10"] == 82

    assert by_hex[charing_hex]["borough_name"] == "City of London"
    assert by_hex[charing_hex]["outcode"] == "WC2N"
    assert by_hex[charing_hex]["council_tax_band_d_gbp"] == 1330
    assert by_hex[charing_hex]["no2_ugm3_x10"] == 331
    assert by_hex[charing_hex]["pm25_ugm3_x10"] == 105

    # Local bad ODS -> exit 2 (ValueError).
    corrupt_ods = tmp_path / "bad.ods"
    corrupt_ods.write_bytes(b"corrupt")
    rc_bad = cli.main(
        [
            "neighbourhood",
            "build",
            "--walks-bin",
            str(walks_bin),
            "--output",
            str(tmp_path / "out2.bin"),
            "--council-tax-source",
            str(corrupt_ods),
            "--no2-source",
            str(no2_csv),
            "--pm25-source",
            str(pm25_csv),
        ]
    )
    assert rc_bad == 2
    assert "error:" in capsys.readouterr().err

    # Genuine missing local file -> exit 1 (OSError / FileNotFoundError).
    rc_missing = cli.main(
        [
            "neighbourhood",
            "build",
            "--walks-bin",
            str(tmp_path / "does_not_exist.bin"),
            "--output",
            str(tmp_path / "out3.bin"),
            "--no2-source",
            str(no2_csv),
            "--pm25-source",
            str(pm25_csv),
        ]
    )
    assert rc_missing == 1
    assert "error:" in capsys.readouterr().err

    # Remote NeighbourhoodSourceError -> exit 1.
    def _raise_remote(**_kwargs: Any) -> Any:
        raise NeighbourhoodSourceError("upstream 503")

    monkeypatch.setattr(
        "commute_etl.neighbourhood.build_neighbourhood_snapshot",
        _raise_remote,
    )
    rc_remote = cli.main(
        [
            "neighbourhood",
            "build",
            "--walks-bin",
            str(walks_bin),
            "--output",
            str(tmp_path / "out4.bin"),
        ]
    )
    assert rc_remote == 1
    assert "upstream 503" in capsys.readouterr().err


def test_build_snapshot_rejects_output_overwriting_input(tmp_path: Path) -> None:
    """Reject writing neighbourhood.bin over an input file."""
    walks_bin = _make_walks_bin(tmp_path / "h3_walks.bin", [_hex(51.4618, -0.1384)])
    with pytest.raises(ValueError, match="overwrite an input"):
        build_neighbourhood_snapshot(
            out_path=walks_bin,
            walks_path=walks_bin,
            council_tax_source=None,
            no2_source=None,
            pm25_source=None,
            broadband_coverage_source=None,
            broadband_performance_source=None,
        )


def test_ofcom_2026_tier_resolution_and_spatial_fallback(tmp_path: Path) -> None:
    """Resolve 2026 OA/LAUA tier speeds and 500 m broadband fallback."""
    onspd_csv = tmp_path / "onspd.csv"
    onspd_csv.write_text(
        "pcds,lat,long,lad25cd,oa21,doterm\n"
        "SW4 7AB,51.4618,-0.1384,E09000032,E00022901,\n"
        "SW4 7AC,51.4618,-0.1384,E09000032,E00099999,\n",
        encoding="utf-8",
    )
    cov_csv = tmp_path / "cov.csv"
    cov_csv.write_text(
        "postcode,"
        "% of premises unable to receive 10Mbit/s,"
        "% of premises with 10<30Mbit/s download speed,"
        "SFBB availability (% premises),"
        "UFBB (100Mbit/s) availability (% premises),"
        "UFBB availability (% premises),"
        "Gigabit availability (% premises)\n"
        "SW4 7AB,0,0,100,100,100,90.0\n"
        "SW4 7AC,0,0,100,100,20,0.0\n",
        encoding="utf-8",
    )
    tier_hdr = (
        "Average max download speed (Mbit/s) for lines <10Mbit/s,"
        "Average max download speed (Mbit/s) for lines 10<30Mbit/s,"
        "Average max download speed (Mbit/s) for lines 30<100Mbit/s,"
        "Average max download speed (Mbit/s) for lines 100<300Mbit/s,"
        "Average max download speed (Mbit/s) for lines 300<900Mbit/s,"
        "Average max download speed (Mbit/s) for lines >=900Mbit/s\n"
    )
    perf_zip = tmp_path / "perf.zip"
    with zipfile.ZipFile(perf_zip, "w") as zf:
        zf.writestr(
            "202607_fixed_performance_oa_r01.csv",
            "output_area," + tier_hdr + "E00022901,5,20,65,180,480,1040\n",
        )
        zf.writestr(
            "202607_fixed_performance_laua_r01.csv",
            "laua,laua_name,"
            + tier_hdr
            + "E09000032,WANDSWORTH,5,19,60,170,470,1000\n",
        )

    direct_hex = _hex(51.4618, -0.1384)
    # Adjacent hex ~280 m away (within 500 m broadband fallback radius).
    nearby_hex = _hex(51.4643, -0.1384)
    assert nearby_hex != direct_hex
    far_hex = _hex(51.5500, -0.1384)

    tbl, stats = build_neighbourhood_table(
        target_hexes=[direct_hex, nearby_hex, far_hex],
        council_tax_source=None,
        onspd_path=onspd_csv,
        osm_path=None,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=cov_csv,
        broadband_performance_source=perf_zip,
    )
    by_hex = {row["hex_h3"]: row for row in tbl.to_dataframe().iter_rows(named=True)}
    # SW4 7AB -> gig=90, spd=1040 (OA); SW4 7AC -> gig=0, spd=170 (LAUA).
    # Median gigabit=45, median speed=605.
    assert by_hex[direct_hex]["gigabit_pct"] == 45
    assert by_hex[direct_hex]["median_download_mbps"] == 605
    # Nearby hex gets 500 m spatial fallback; far hex has no data.
    assert by_hex[nearby_hex]["gigabit_pct"] in (0, 90)
    assert by_hex[nearby_hex]["median_download_mbps"] in (170, 1040)
    assert by_hex[far_hex]["gigabit_pct"] == NO_DATA_U8
    assert by_hex[far_hex]["median_download_mbps"] == 0
    assert stats["broadband_hexes"] == 2


def test_local_corrupt_onspd_osm_and_ofcom_raise_value_error(
    tmp_path: Path,
) -> None:
    """Translate corrupt local ZIP/OSM files to ValueError."""
    bad_zip = tmp_path / "bad.zip"
    bad_zip.write_bytes(b"not a zip")
    with pytest.raises(ValueError, match="Could not read ONSPD"):
        load_onspd_postcodes(bad_zip)
    with pytest.raises(ValueError, match="Could not parse Ofcom coverage"):
        load_ofcom_broadband_coverage(bad_zip)
    with pytest.raises(ValueError, match="Could not parse Ofcom performance"):
        load_ofcom_broadband_performance(bad_zip)

    bad_osm = tmp_path / "bad.osm"
    bad_osm.write_text("not xml at all", encoding="utf-8")
    with pytest.raises(ValueError, match="Could not parse OSM"):
        extract_osm_amenities(bad_osm)
