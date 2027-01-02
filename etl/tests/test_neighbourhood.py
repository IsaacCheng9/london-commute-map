"""Unit tests for LCMN v1-v8 Greater London neighbourhood ETL and CLI."""

from __future__ import annotations

import errno
import hashlib
import io
import math
import struct
import zipfile
from dataclasses import fields, replace
from pathlib import Path
from typing import Any

import h3
import httpx
import polars as pl
import pytest
from conftest import NhsFiles, branch_row, hospital_row, practice_row

import commute_etl.neighbourhood as nb_mod
from commute_etl import cli
from commute_etl.crs import wgs84_to_osgb
from commute_etl.neighbourhood import (
    _SCHOOL_V3_COLUMNS,
    _V7_COLUMNS,
    BROADBAND_FALLBACK_DIST_M,
    DEFAULT_BROADBAND_PERFORMANCE_URL,
    LONDON_LAD_CODE_TO_NAME,
    MAX_HEXES,
    NEIGHBOURHOOD_BIN_MAGIC,
    NEIGHBOURHOOD_BIN_VERSION,
    NEIGHBOURHOOD_BIN_VERSION_V1,
    NEIGHBOURHOOD_BIN_VERSION_V2,
    NEIGHBOURHOOD_BIN_VERSION_V3,
    NEIGHBOURHOOD_BIN_VERSION_V4,
    NEIGHBOURHOOD_BIN_VERSION_V5,
    NEIGHBOURHOOD_BIN_VERSION_V6,
    NEIGHBOURHOOD_BIN_VERSION_V7,
    NEIGHBOURHOOD_BIN_VERSION_V8,
    NEIGHBOURHOOD_BYTES_PER_HEX,
    NEIGHBOURHOOD_BYTES_PER_HEX_V1,
    NEIGHBOURHOOD_BYTES_PER_HEX_V2,
    NEIGHBOURHOOD_HEADER_SIZE,
    NEIGHBOURHOOD_HEADER_STRUCT,
    NO_DATA_U8,
    NO_DATA_U16,
    OSM_MAX_DIST_M,
    POSTCODE_MAX_DIST_M,
    NeighbourhoodSourceError,
    NeighbourhoodTable,
    OfstedSchool,
    build_neighbourhood_snapshot,
    build_neighbourhood_table,
    check_places,
    extract_osm_amenities,
    extract_outcode,
    load_council_tax,
    load_defra_pcm_grid,
    load_ofcom_broadband_coverage,
    load_ofcom_broadband_performance,
    load_ofsted_schools,
    load_onspd_postcodes,
    parse_neighbourhood_binary,
    read_neighbourhood_bin,
    serialize_neighbourhood_binary,
    shop_kind,
)
from commute_etl.walks import WalksTable, haversine_m, write_walks_bin

# Ofcom's columns for the shares that can get gigabit, 100 Mbps and 30 Mbps.
_OFCOM_SHARES = (
    "Gigabit availability (% premises),"
    "UFBB (100Mbit/s) availability (% premises),"
    "SFBB availability (% premises)"
)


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
    <tag k="shop" v="supermarket"/><tag k="brand" v="Lidl"/>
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
    <tag k="shop" v="convenience"/>
  </way>
</osm>
"""
    path.write_text(xml, encoding="utf-8")
    return path


def test_lcmn_binary_roundtrip_and_empty() -> None:
    """Round-trip empty and populated LCMN v8 tables with exact byte layout."""
    assert NEIGHBOURHOOD_BIN_VERSION == NEIGHBOURHOOD_BIN_VERSION_V8 == 8
    assert NEIGHBOURHOOD_BYTES_PER_HEX == 47
    assert NEIGHBOURHOOD_BYTES_PER_HEX_V2 == 27
    assert NEIGHBOURHOOD_BYTES_PER_HEX_V1 == 24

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
        school_walk_mins=(6, 255),
        gp_walk_mins=(3, 254),
        hospital_walk_mins=(18, 255),
        string_table=strings,
        school_good_primary_walk_mins=(8, 9),
        school_good_secondary_walk_mins=(11, 12),
        school_outstanding_walk_mins=(13, 14),
        school_outstanding_primary_walk_mins=(15, 255),
        school_outstanding_secondary_walk_mins=(21, 22),
        school_expected_walk_mins=(1, 2),
        school_expected_primary_walk_mins=(5, 10),
        school_expected_secondary_walk_mins=(16, 17),
        noise_db=(0, 63),
        flood_pct=(255, 100),
        convenience_walk_mins=(2, 255),
        broadband_100_pct=(100, 0),
        broadband_30_pct=(255, 99),
        pubs_within_15_mins=(0, 323),
        restaurants_within_15_mins=(65535, 896),
        cafes_within_15_mins=(255, 1),
        green_space_pct=(0, 24),
    )
    payload = serialize_neighbourhood_binary(table)
    magic, version, flags, num_hexes, str_bytes = (
        NEIGHBOURHOOD_HEADER_STRUCT.unpack_from(payload, 0)
    )
    assert (magic, version, flags, num_hexes) == (b"LCMN", 8, 0, 2)
    assert len(payload) == (
        NEIGHBOURHOOD_HEADER_SIZE + 2 * NEIGHBOURHOOD_BYTES_PER_HEX + str_bytes
    )

    # Pin exact LCMN v8 column byte offsets so swapping any two columns fails.
    n = num_hexes
    assert struct.unpack_from(f"<{n}Q", payload, 16) == (h1, h2)
    assert struct.unpack_from(f"<{n}H", payload, 16 + 8 * n) == (3, 4)
    assert struct.unpack_from(f"<{n}H", payload, 16 + 10 * n) == (2, 1)
    assert struct.unpack_from(f"<{n}H", payload, 16 + 12 * n) == (1028, 1050)
    assert struct.unpack_from(f"<{n}B", payload, 16 + 14 * n) == (0, 255)
    assert struct.unpack_from(f"<{n}B", payload, 16 + 15 * n) == (4, 254)
    assert struct.unpack_from(f"<{n}B", payload, 16 + 16 * n) == (7, 255)
    assert struct.unpack_from(f"<{n}B", payload, 16 + 17 * n) == (100, 255)
    assert struct.unpack_from(f"<{n}H", payload, 16 + 18 * n) == (480, 0)
    assert struct.unpack_from(f"<{n}H", payload, 16 + 20 * n) == (245, 331)
    assert struct.unpack_from(f"<{n}H", payload, 16 + 22 * n) == (89, 105)
    assert struct.unpack_from(f"<{n}B", payload, 16 + 24 * n) == (6, 255)
    assert struct.unpack_from(f"<{n}B", payload, 16 + 25 * n) == (3, 254)
    assert struct.unpack_from(f"<{n}B", payload, 16 + 26 * n) == (18, 255)
    # The v3 school columns follow, grouped by rating and then type.
    assert payload[16 + 27 * n : 16 + 35 * n] == bytes(
        (8, 9, 11, 12, 13, 14, 15, 255, 21, 22, 1, 2, 5, 10, 16, 17)
    )
    # Noise and then flood risk are the only columns v4 adds.
    assert payload[16 + 35 * n : 16 + 37 * n] == bytes((0, 63, 255, 100))
    # Convenience stores are the only column v5 adds.
    assert payload[16 + 37 * n : 16 + 38 * n] == bytes((2, 255))
    # Version 6 adds who can get 100 Mbps, and then 30 Mbps.
    assert payload[16 + 38 * n : 16 + 40 * n] == bytes((100, 0, 255, 99))
    # Version 7 adds counts of pubs, restaurants and then cafes.
    assert struct.unpack_from(f"<{3 * n}H", payload, 16 + 40 * n) == (
        *(0, 323),
        *(65535, 896),
        *(255, 1),
    )
    # Version 8 adds the share of the land nearby that is green space.
    assert payload[16 + 46 * n : 16 + 47 * n] == bytes((0, 24))
    expected_str_table = struct.pack("<H", len(strings)) + b"".join(
        bytes([len(enc)]) + enc for enc in (s.encode("utf-8") for s in strings)
    )
    assert struct.unpack_from("<H", payload, 16 + 47 * n) == (len(strings),)
    assert payload[16 + 47 * n :] == expected_str_table
    assert len(expected_str_table) == str_bytes

    decoded = parse_neighbourhood_binary(payload)
    assert decoded == table
    df = decoded.to_dataframe()
    assert df.height == 2
    assert df["borough_name"].to_list() == ["Wandsworth", "Westminster"]
    assert df["outcode"].to_list() == ["SW4", "Caf\u00e9 Test"]
    assert df["council_tax_band_d_gbp"].to_list() == [1028, 1050]
    assert df["school_walk_mins"].to_list() == [6, 255]
    assert df["gp_walk_mins"].to_list() == [3, 254]
    assert df["hospital_walk_mins"].to_list() == [18, 255]
    assert df["school_outstanding_primary_walk_mins"].to_list() == [15, 255]

    # Writing v2 drops only the new columns, and reading it leaves them blank.
    v2_payload = serialize_neighbourhood_binary(
        table, version=NEIGHBOURHOOD_BIN_VERSION_V2
    )
    assert v2_payload[4:6] == b"\x02\x00"
    assert v2_payload[16:] == payload[16 : 16 + 27 * n] + expected_str_table
    from_v2 = parse_neighbourhood_binary(v2_payload)
    assert from_v2.school_walk_mins == (6, 255)
    assert from_v2.hospital_walk_mins == (18, 255)
    for name in _SCHOOL_V3_COLUMNS:
        assert getattr(from_v2, name) == (NO_DATA_U8, NO_DATA_U8)

    # A published v3 file still reads in full, with noise and flood unknown.
    v3_payload = serialize_neighbourhood_binary(
        table, version=NEIGHBOURHOOD_BIN_VERSION_V3
    )
    assert v3_payload[4:6] == b"\x03\x00"
    assert v3_payload[16:] == payload[16 : 16 + 35 * n] + expected_str_table
    unknown = (NO_DATA_U8, NO_DATA_U8)
    no_counts: dict[str, Any] = dict.fromkeys(_V7_COLUMNS, (NO_DATA_U16, NO_DATA_U16))
    assert parse_neighbourhood_binary(v3_payload) == replace(
        table,
        noise_db=unknown,
        flood_pct=unknown,
        convenience_walk_mins=unknown,
        broadband_100_pct=unknown,
        broadband_30_pct=unknown,
        green_space_pct=unknown,
        **no_counts,
    )

    # So does a published v4 file, with convenience stores unknown.
    v4_payload = serialize_neighbourhood_binary(
        table, version=NEIGHBOURHOOD_BIN_VERSION_V4
    )
    assert v4_payload[4:6] == b"\x04\x00"
    assert v4_payload[16:] == payload[16 : 16 + 37 * n] + expected_str_table
    assert parse_neighbourhood_binary(v4_payload) == replace(
        table,
        convenience_walk_mins=unknown,
        broadband_100_pct=unknown,
        broadband_30_pct=unknown,
        green_space_pct=unknown,
        **no_counts,
    )

    # And a v5 file, without 100 and 30 Mbps.
    v5_payload = serialize_neighbourhood_binary(
        table, version=NEIGHBOURHOOD_BIN_VERSION_V5
    )
    assert v5_payload[4:6] == b"\x05\x00"
    assert v5_payload[16:] == payload[16 : 16 + 38 * n] + expected_str_table
    assert parse_neighbourhood_binary(v5_payload) == replace(
        table,
        broadband_100_pct=unknown,
        broadband_30_pct=unknown,
        green_space_pct=unknown,
        **no_counts,
    )

    # And a v6 file, where 255 would be a count and not a gap.
    v6_payload = serialize_neighbourhood_binary(
        table, version=NEIGHBOURHOOD_BIN_VERSION_V6
    )
    assert v6_payload[4:6] == b"\x06\x00"
    assert v6_payload[16:] == payload[16 : 16 + 40 * n] + expected_str_table
    assert parse_neighbourhood_binary(v6_payload) == replace(
        table, green_space_pct=unknown, **no_counts
    )

    # And a v7 file, without green space.
    v7_payload = serialize_neighbourhood_binary(
        table, version=NEIGHBOURHOOD_BIN_VERSION_V7
    )
    assert v7_payload[4:6] == b"\x07\x00"
    assert v7_payload[16:] == payload[16 : 16 + 46 * n] + expected_str_table
    assert parse_neighbourhood_binary(v7_payload) == replace(
        table, green_space_pct=unknown
    )

    # Reject cut-short files, older bytes that claim to be newer, and v3 files
    # from before the Expected standard columns.
    for damaged in (
        payload[:-1],
        payload + b"\x00",
        b"LCMN\x03" + v2_payload[5:],
        b"LCMN\x04" + v3_payload[5:],
        b"LCMN\x05" + v4_payload[5:],
        b"LCMN\x06" + v5_payload[5:],
        b"LCMN\x07" + v6_payload[5:],
        b"LCMN\x08" + v7_payload[5:],
        v3_payload[: 16 + 32 * n] + expected_str_table,
    ):
        with pytest.raises(ValueError, match="Invalid LCMN length"):
            parse_neighbourhood_binary(damaged)
    with pytest.raises(ValueError, match="school_outstanding_walk_mins"):
        serialize_neighbourhood_binary(
            replace(table, school_outstanding_walk_mins=(1, 256))
        )
    with pytest.raises(ValueError, match="flood_pct"):
        serialize_neighbourhood_binary(replace(table, flood_pct=(1, 101)))
    with pytest.raises(ValueError, match="broadband_30_pct"):
        serialize_neighbourhood_binary(replace(table, broadband_30_pct=(1, 101)))
    with pytest.raises(ValueError, match="green_space_pct"):
        serialize_neighbourhood_binary(replace(table, green_space_pct=(1, 101)))


def test_lcmn_v1_backward_compatible_decode() -> None:
    """Decode hand-crafted LCMN v1 payloads with 255 for v2 walk columns."""
    # Empty LCMN v1 payload.
    empty_v1 = (
        NEIGHBOURHOOD_HEADER_STRUCT.pack(b"LCMN", NEIGHBOURHOOD_BIN_VERSION_V1, 0, 0, 3)
        + b"\x01\x00\x00"
    )
    assert parse_neighbourhood_binary(empty_v1) == NeighbourhoodTable.empty()

    # Populated 2-hex LCMN v1 payload (24 bytes per hex).
    h1, h2 = sorted([_hex(51.4618, -0.1384), _hex(51.5084, -0.1210)])
    strings = ("", "SW4", "Wandsworth", "Westminster")
    str_buf = struct.pack("<H", len(strings)) + b"".join(
        bytes([len(enc)]) + enc for enc in (s.encode("utf-8") for s in strings)
    )
    v1_payload = bytearray(
        NEIGHBOURHOOD_HEADER_STRUCT.pack(
            b"LCMN", NEIGHBOURHOOD_BIN_VERSION_V1, 0, 2, len(str_buf)
        )
    )
    v1_payload.extend(struct.pack("<2Q", h1, h2))
    v1_payload.extend(struct.pack("<2H", 2, 3))
    v1_payload.extend(struct.pack("<2H", 1, 0))
    v1_payload.extend(struct.pack("<2H", 1028, 1050))
    v1_payload.extend(bytes((0, 12)))
    v1_payload.extend(bytes((4, 255)))
    v1_payload.extend(bytes((7, 9)))
    v1_payload.extend(bytes((95, 255)))
    v1_payload.extend(struct.pack("<2H", 400, 0))
    v1_payload.extend(struct.pack("<2H", 245, 331))
    v1_payload.extend(struct.pack("<2H", 89, 105))
    v1_payload.extend(str_buf)
    assert len(v1_payload) == (
        NEIGHBOURHOOD_HEADER_SIZE + 2 * NEIGHBOURHOOD_BYTES_PER_HEX_V1 + len(str_buf)
    )

    decoded = parse_neighbourhood_binary(bytes(v1_payload))
    assert decoded.hex_h3_indices == (h1, h2)
    assert decoded.borough_name_idx == (2, 3)
    assert decoded.outcode_idx == (1, 0)
    assert decoded.council_tax_band_d_gbp == (1028, 1050)
    assert decoded.park_walk_mins == (0, 12)
    assert decoded.supermarket_walk_mins == (4, 255)
    assert decoded.gym_walk_mins == (7, 9)
    assert decoded.gigabit_pct == (95, 255)
    assert decoded.median_download_mbps == (400, 0)
    assert decoded.no2_ugm3_x10 == (245, 331)
    assert decoded.pm25_ugm3_x10 == (89, 105)
    assert decoded.school_walk_mins == (NO_DATA_U8, NO_DATA_U8)
    assert decoded.gp_walk_mins == (NO_DATA_U8, NO_DATA_U8)
    assert decoded.hospital_walk_mins == (NO_DATA_U8, NO_DATA_U8)
    assert decoded.string_table == strings

    # Re-serialising a decoded v1 table upgrades it to the newest version by
    # default, while version=1 reproduces exact 24 B/hex v1 bytes.
    re_encoded_v1 = serialize_neighbourhood_binary(
        decoded, version=NEIGHBOURHOOD_BIN_VERSION_V1
    )
    assert re_encoded_v1 == bytes(v1_payload)
    assert parse_neighbourhood_binary(re_encoded_v1) == decoded

    re_encoded = serialize_neighbourhood_binary(decoded)
    _, ver, _, _, _ = NEIGHBOURHOOD_HEADER_STRUCT.unpack_from(re_encoded, 0)
    assert ver == NEIGHBOURHOOD_BIN_VERSION
    assert parse_neighbourhood_binary(re_encoded) == decoded

    for bad_ver in (0, NEIGHBOURHOOD_BIN_VERSION + 1, True):
        with pytest.raises(ValueError, match="Unsupported LCMN version"):
            serialize_neighbourhood_binary(decoded, version=bad_ver)

    # A v1-sized payload claiming version 2 must fail length validation.
    bad_v2_header = NEIGHBOURHOOD_HEADER_STRUCT.pack(
        b"LCMN", NEIGHBOURHOOD_BIN_VERSION_V2, 0, 2, len(str_buf)
    ) + bytes(v1_payload[NEIGHBOURHOOD_HEADER_SIZE:])
    with pytest.raises(ValueError, match="Invalid LCMN length"):
        parse_neighbourhood_binary(bad_v2_header)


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
            NEIGHBOURHOOD_HEADER_STRUCT.pack(b"LCMN", 9, 0, 0, 3) + b"\x01\x00\x00"
        )
    with pytest.raises(ValueError, match="Unsupported LCMN version"):
        parse_neighbourhood_binary(
            NEIGHBOURHOOD_HEADER_STRUCT.pack(b"LCMN", 0, 0, 0, 3) + b"\x01\x00\x00"
        )
    with pytest.raises(ValueError, match="Unsupported LCMN flags"):
        parse_neighbourhood_binary(
            NEIGHBOURHOOD_HEADER_STRUCT.pack(b"LCMN", 2, 1, 0, 3) + b"\x01\x00\x00"
        )
    with pytest.raises(ValueError, match="exceeds maximum"):
        parse_neighbourhood_binary(
            NEIGHBOURHOOD_HEADER_STRUCT.pack(b"LCMN", 2, 0, MAX_HEXES + 1, 3)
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

    # Explicit empty or out-of-range v2 walk columns fail strict validation.
    bad_v2_len = NeighbourhoodTable(
        hex_h3_indices=(h1,),
        borough_name_idx=(0,),
        outcode_idx=(0,),
        council_tax_band_d_gbp=(0,),
        park_walk_mins=(255,),
        supermarket_walk_mins=(255,),
        gym_walk_mins=(255,),
        gigabit_pct=(255,),
        median_download_mbps=(0,),
        no2_ugm3_x10=(0,),
        pm25_ugm3_x10=(0,),
        school_walk_mins=(),
        string_table=("",),
    )
    with pytest.raises(ValueError, match="school_walk_mins"):
        serialize_neighbourhood_binary(bad_v2_len)

    bad_v2_range = NeighbourhoodTable(
        hex_h3_indices=(h1,),
        borough_name_idx=(0,),
        outcode_idx=(0,),
        council_tax_band_d_gbp=(0,),
        park_walk_mins=(255,),
        supermarket_walk_mins=(255,),
        gym_walk_mins=(255,),
        gigabit_pct=(255,),
        median_download_mbps=(0,),
        no2_ugm3_x10=(0,),
        pm25_ugm3_x10=(0,),
        gp_walk_mins=(256,),
        string_table=("",),
    )
    with pytest.raises(ValueError, match="gp_walk_mins"):
        serialize_neighbourhood_binary(bad_v2_range)


def test_council_tax_ods_and_csv_parsing(tmp_path: Path) -> None:
    """Parse ODS repeats and CSV values with half-to-even rounding."""
    ods_path = _make_council_tax_ods(tmp_path / "Table_10.ods")
    ct = load_council_tax(ods_path)
    # 1028.50 -> 1028, 2609.50 -> 2610 (half-to-even), 1329.56 -> 1330.
    assert ct == {
        "Wandsworth": 1028,
        "Kingston upon Thames": 2610,
        "City of London": 1330,
        "Adur": 2548,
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
        assert by_pc["WC2N5DU"].borough_name == "Westminster"
        with_ended = load_onspd_postcodes(src, include_ended=True)
        assert [r.postcode_norm for r in with_ended if r.ended] == ["SW1A1AA"]


def test_osm_amenities_extraction_and_park_edge_distance(tmp_path: Path) -> None:
    """Extract major parks >= 2 ha, supermarkets, gyms; skip small parks."""
    osm_path = _make_synthetic_osm(tmp_path / "london.osm")
    amenities = extract_osm_amenities(osm_path)
    assert len(amenities.park_polygons) == 1
    assert len(amenities.park_points) > 4
    assert len(amenities.supermarkets) == 1
    assert len(amenities.convenience_stores) == 1
    assert len(amenities.gyms) == 2

    # Hex inside park -> 0 mins; hex ~300 m east -> small mins; far -> 255.
    inside_hex = _hex(51.4615, -0.1425)
    near_edge_hex = _hex(51.4618, -0.1350)
    far_hex = _hex(51.6000, 0.2000)

    tbl, stats, _places = build_neighbourhood_table(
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


@pytest.mark.parametrize(
    ("shop", "brand", "name", "operator", "kind"),
    [
        ("supermarket", "Tesco", "Tesco Superstore Finchley", None, "supermarket"),
        ("supermarket", None, "Sainsburys", None, "supermarket"),
        ("supermarket", None, "SAINSBURY\u2019S", None, "supermarket"),
        ("supermarket", "ALDI", None, None, "supermarket"),
        ("supermarket", None, "Morr\u00edson's", None, "supermarket"),
        ("supermarket", "Waitrose & Partners", "Waitrose", None, "supermarket"),
        ("supermarket", "Marks & Spencer", "M&S", None, "supermarket"),
        ("supermarket", None, "M & S Foodhall", None, "supermarket"),
        ("supermarket", "Wholefoods Market", None, None, "supermarket"),
        ("supermarket", None, None, "Lidl UK GmbH", "supermarket"),
        ("frozen_food", "Iceland", "Iceland", None, "supermarket"),
        ("frozen_food", None, "The Food Warehouse", None, "supermarket"),
        # Small shops of the same chains, however they are tagged.
        ("supermarket", "Tesco", "Tesco Wood Green Express", None, "convenience"),
        ("supermarket", "Tesco Metro", "Tesco", None, "convenience"),
        ("supermarket", None, "Sainsbury\u2019s Local", None, "convenience"),
        ("supermarket", None, None, "Asda Express", "convenience"),
        ("supermarket", "Asda", "Asda On the Move", None, "convenience"),
        ("supermarket", "Morrisons Daily", None, None, "convenience"),
        ("supermarket", "Together with Morrisons", "Kim's", None, "convenience"),
        ("supermarket", "Waitrose & Partners", "Little Waitrose", None, "convenience"),
        ("convenience", "Tesco", "Tesco Extra", None, "convenience"),
        ("convenience", "M&S Simply Food", "M&S Simply Food", "BP", "convenience"),
        # Every other chain and independent shop.
        ("supermarket", "Co-op Food", "Co-op Food", None, "convenience"),
        ("supermarket", "One Stop", "One Stop", "Tesco", "convenience"),
        ("supermarket", None, "Masdar Foods", None, "convenience"),
        ("supermarket", None, "Village Wholefoods", None, "convenience"),
        ("supermarket", None, "S M & Sons", None, "convenience"),
        ("supermarket", None, None, None, "convenience"),
        # Not food shops, or not known to be.
        ("frozen_food", "Farmfoods", "Farmfoods", None, None),
        ("frozen_food", None, "Tesco", None, None),
        ("wholesale", "Costco", "Costco", None, None),
        ("department_store", "Marks & Spencer", "Marks & Spencer", None, None),
        ("department_store", "John Lewis", "John Lewis Food Hall", None, None),
        (None, "Tesco", "Tesco", None, None),
    ],
)
def test_tells_supermarkets_from_convenience_stores(
    shop: str | None,
    brand: str | None,
    name: str | None,
    operator: str | None,
    kind: str | None,
) -> None:
    """Count only the big shops of major chains as supermarkets."""
    tags = {"shop": shop, "brand": brand, "name": name, "operator": operator}
    assert shop_kind(tags) == kind


@pytest.mark.parametrize(
    ("brand", "extra"),
    [
        ("Waitrose & Partners", {"branch": "Little Waitrose Crouch End"}),
        ("Waitrose & Partners", {"alt_name": "Little Waitrose Hampton"}),
        ("Tesco", {"branch": "Romford Collier Row Metro"}),
    ],
)
def test_finds_a_small_shop_by_its_branch_or_other_name(
    brand: str, extra: dict[str, str]
) -> None:
    """Read every tag that may say a shop is small."""
    tags = {"shop": "supermarket", "brand": brand, "name": brand}
    assert shop_kind(tags) == "supermarket"
    assert shop_kind({**tags, **extra}) == "convenience"


@pytest.mark.parametrize("shop", ["supermarket", "convenience", "frozen_food"])
def test_leaves_out_a_shop_marked_as_disused(shop: str) -> None:
    """Keep an open shop whose tag names the shop that was there before."""
    tags = {"shop": shop, "brand": "Iceland"}
    assert shop_kind({**tags, "disused:shop": "yes"}) is None
    assert shop_kind({**tags, "disused:shop": "supermarket"}) == shop_kind(tags)
    assert shop_kind(tags) is not None


def test_counts_an_m_and_s_department_store_only_if_it_sells_food() -> None:
    """Need a tag to say so, because many of them only sell clothes."""
    tags = {"shop": "department_store", "brand": "Marks & Spencer"}
    assert shop_kind(tags) is None
    assert shop_kind({**tags, "food": "yes"}) == "supermarket"
    assert shop_kind({**tags, "branch": "Simply Food"}) == "supermarket"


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


def test_ofcom_nested_coverage_and_postcode_performance(tmp_path: Path) -> None:
    """Filter London areas, load postcode speeds, reject tier-only ZIPs."""
    assert DEFAULT_BROADBAND_PERFORMANCE_URL is None

    # Build nested postcode coverage ZIP matching Ofcom 2026 layout.
    nested_buf = io.BytesIO()
    with zipfile.ZipFile(nested_buf, "w") as nzf:
        cov_header = f"postcode,postcode_space,postcode area,{_OFCOM_SHARES}\n"
        nzf.writestr(
            "postcode_files/202607_fixed_pc_coverage_r1_SW.csv",
            cov_header
            + "SW47AB,SW4 7AB,SW,92.4,92.4,92.4\nSW47AC,SW4 7AC,SW,0.0,0.0,0.0\n",
        )
        # Residential duplicate dir is skipped when postcode_files/ exists.
        nzf.writestr(
            "postcode_res_files/202607_fixed_pc_coverage_res_r1_SW.csv",
            cov_header + "SW47AB,SW4 7AB,SW,10.0,10.0,10.0\n",
        )
        # Non-London area must be ignored.
        nzf.writestr(
            "postcode_files/202607_fixed_pc_coverage_r1_AB.csv",
            cov_header + "AB101AA,AB10 1AA,AB,100.0,100.0,100.0\n",
        )
    cov_zip = tmp_path / "coverage.zip"
    with zipfile.ZipFile(cov_zip, "w") as zf:
        zf.writestr("202607_fixed_postcode_coverage_r1.zip", nested_buf.getvalue())

    shares = load_ofcom_broadband_coverage(cov_zip)
    assert set(shares) == {"SW47AB", "SW47AC"}
    assert shares["SW47AB"] == pytest.approx((92.4, 92.4, 92.4))

    # Tier-only 2026 performance ZIP has no postcode median column: reject it.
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
    with pytest.raises(ValueError, match="median download speed"):
        load_ofcom_broadband_performance(perf_2026_zip)

    tier_bytes = perf_2026_zip.read_bytes()
    remote_tier = httpx.MockTransport(
        lambda _req: httpx.Response(200, content=tier_bytes)
    )
    with (
        httpx.Client(transport=remote_tier) as client,
        pytest.raises(NeighbourhoodSourceError, match="median download speed"),
    ):
        load_ofcom_broadband_performance(
            "https://example.test/perf_2026.zip", client=client
        )

    # Real postcode-level median download speed CSV succeeds.
    perf_direct_csv = tmp_path / "perf_direct.csv"
    perf_direct_csv.write_text(
        "postcode,Median download speed (Mbit/s)\nSW4 7AB,350.4\nAB10 1AA,999.0\n",
        encoding="utf-8",
    )
    perf_a = load_ofcom_broadband_performance(perf_direct_csv)
    assert perf_a == {"SW47AB": pytest.approx(350.4)}


def test_end_to_end_snapshot_and_cli_dispatch(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Build full LCMN v3 snapshot + Parquet via CLI and verify exit codes."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    clapham_hex = _hex(51.4618, -0.1384)
    charing_hex = _hex(51.5084, -0.1210)
    # ~2.5 km east of Charing Cross: beyond 1.5 km postcode/Defra cutoffs.
    far_cycles_hex = _hex(51.5084, -0.0850)
    walks_bin = _make_walks_bin(tmp_path / "h3_walks.bin", [clapham_hex])
    buses_bin = _make_walks_bin(tmp_path / "h3_walks_buses.bin", [charing_hex])
    cycles_bin = _make_walks_bin(tmp_path / "h3_cycles.bin", [far_cycles_hex])

    ct_ods = _make_council_tax_ods(tmp_path / "ct.ods")
    osm_xml = _make_synthetic_osm(tmp_path / "london.osm")

    onspd_csv = tmp_path / "onspd.csv"
    onspd_csv.write_text(
        "pcds,lat,long,lad25cd,oa21,doterm\n"
        "SW4 7AB,51.4618,-0.1384,E09000032,E00022901,\n"
        "WC2N 5DU,51.5084,-0.1210,E09000001,E00000001,\n",
        encoding="utf-8",
    )

    to_osgb = wgs84_to_osgb()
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
        f"postcode,{_OFCOM_SHARES}\nSW4 7AB,95.6,95.6,95.6\nWC2N 5DU,88.2,88.2,88.2\n",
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
            "--cycles-walks-bin",
            str(cycles_bin),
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
    assert "3 hexes" in capsys.readouterr().out

    # Default CLI build without --ofsted-csv or --format-version emits v8.
    _, out_ver, _, _, _ = NEIGHBOURHOOD_HEADER_STRUCT.unpack_from(
        out_bin.read_bytes(), 0
    )
    assert out_ver == NEIGHBOURHOOD_BIN_VERSION_V8

    parsed = read_neighbourhood_bin(out_bin)
    assert parsed.num_hexes == 3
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

    assert by_hex[far_cycles_hex]["borough_name"] == ""
    assert by_hex[far_cycles_hex]["outcode"] == ""
    assert by_hex[far_cycles_hex]["council_tax_band_d_gbp"] == 0
    assert by_hex[far_cycles_hex]["gigabit_pct"] == NO_DATA_U8
    assert by_hex[far_cycles_hex]["median_download_mbps"] == 0
    assert by_hex[far_cycles_hex]["no2_ugm3_x10"] == 0
    assert by_hex[far_cycles_hex]["pm25_ugm3_x10"] == 0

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
            "--onspd-path",
            str(onspd_csv),
            "--council-tax-source",
            str(corrupt_ods),
            "--no2-source",
            str(no2_csv),
            "--pm25-source",
            str(pm25_csv),
            "--broadband-coverage-source",
            str(cov_csv),
        ]
    )
    assert rc_bad == 2
    assert "Could not parse Council Tax" in capsys.readouterr().err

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
    """Reject overwriting inputs or mixing target_hexes with extra bins."""
    target_hex = _hex(51.4618, -0.1384)
    walks_bin = _make_walks_bin(tmp_path / "h3_walks.bin", [target_hex])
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

    for buses_path, cycles_path in ((walks_bin, None), (None, walks_bin)):
        with pytest.raises(
            ValueError,
            match="Cannot combine target_hexes with buses_walks_path or "
            "cycles_walks_path.",
        ):
            build_neighbourhood_snapshot(
                out_path=tmp_path / "out.bin",
                target_hexes=[target_hex],
                buses_walks_path=buses_path,
                cycles_walks_path=cycles_path,
                council_tax_source=None,
                no2_source=None,
                pm25_source=None,
                broadband_coverage_source=None,
                broadband_performance_source=None,
            )


@pytest.mark.parametrize("withdrawn", ["", "202207"])
def test_warns_when_postcodes_leave_out_withdrawn_ones(
    tmp_path: Path, caplog: pytest.LogCaptureFixture, withdrawn: str
) -> None:
    """Say when a prepared postcode file would hide some hospitals."""
    onspd_csv = tmp_path / "onspd.csv"
    onspd_csv.write_text(
        "pcds,lat,long,lad25cd,doterm\n"
        "SW4 7AB,51.4618,-0.1384,E09000032,\n"
        f"SW4 7AC,51.4618,-0.1384,E09000032,{withdrawn}\n",
        encoding="utf-8",
    )
    build_neighbourhood_table(
        target_hexes=[_hex(51.4618, -0.1384)],
        council_tax_source=None,
        onspd_path=onspd_csv,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=None,
    )
    assert ("no withdrawn postcodes" in caplog.text) == (not withdrawn)


def test_broadband_default_no_speed_fmean_and_fallback(tmp_path: Path) -> None:
    """Default build leaves speed 0, averages each share, and falls back."""
    onspd_csv = tmp_path / "onspd.csv"
    onspd_csv.write_text(
        "pcds,lat,long,lad25cd,oa21,doterm\n"
        "SW4 7AB,51.4618,-0.1384,E09000032,E00022901,\n"
        "SW4 7AC,51.4618,-0.1384,E09000032,E00022901,\n"
        "SW4 7AD,51.4618,-0.1384,E09000032,E00022901,\n",
        encoding="utf-8",
    )
    cov_csv = tmp_path / "cov.csv"
    # Ofcom's other 'UFBB' column is for 300 Mbps, which the map leaves out.
    cov_csv.write_text(
        f"postcode,UFBB availability (% premises),{_OFCOM_SHARES}\n"
        "SW4 7AB,55.0,100.0,100.0,100.0\n"
        "SW4 7AC,55.0,100.0,100.0,100.0\n"
        "SW4 7AD,55.0,0.0,40.0,99.0\n",
        encoding="utf-8",
    )
    perf_csv = tmp_path / "perf.csv"
    perf_csv.write_text(
        "postcode,Median download speed (Mbit/s)\n"
        "SW4 7AB,900.0\n"
        "SW4 7AC,110.0\n"
        "SW4 7AD,100.0\n",
        encoding="utf-8",
    )

    direct_hex = _hex(51.4618, -0.1384)
    # Adjacent hex ~280 m away (within 500 m broadband fallback radius).
    nearby_hex = _hex(51.4643, -0.1384)
    assert nearby_hex != direct_hex
    # Hex ~1 km away (beyond 500 m broadband fallback, within 1500 m postcode).
    mid_hex = _hex(51.4708, -0.1384)
    mid_lat, mid_lon = h3.cell_to_latlng(h3.int_to_str(mid_hex))
    assert (
        BROADBAND_FALLBACK_DIST_M
        < haversine_m(mid_lat, mid_lon, 51.4618, -0.1384)
        < POSTCODE_MAX_DIST_M
    )
    far_hex = _hex(51.5500, -0.1384)

    # Default broadband_performance_source (None): gigabit populated, speed 0.
    tbl_default, stats_default, _places = build_neighbourhood_table(
        target_hexes=[direct_hex, nearby_hex, mid_hex, far_hex],
        council_tax_source=None,
        onspd_path=onspd_csv,
        osm_path=None,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=cov_csv,
    )
    by_hex_default = {
        row["hex_h3"]: row for row in tbl_default.to_dataframe().iter_rows(named=True)
    }
    # fmean(100, 100, 0) = 66.67 -> 67 (median would have snapped to 100).
    shares = ("gigabit_pct", "broadband_100_pct", "broadband_30_pct")
    assert [by_hex_default[direct_hex][name] for name in shares] == [67, 80, 100]
    assert by_hex_default[direct_hex]["median_download_mbps"] == 0
    assert [by_hex_default[nearby_hex][name] for name in shares] in (
        [0, 40, 99],
        [100, 100, 100],
    )
    assert by_hex_default[nearby_hex]["median_download_mbps"] == 0
    assert by_hex_default[mid_hex]["borough_name"] == "Wandsworth"
    assert {by_hex_default[mid_hex][name] for name in shares} == {NO_DATA_U8}
    assert by_hex_default[mid_hex]["median_download_mbps"] == 0
    assert by_hex_default[far_hex]["gigabit_pct"] == NO_DATA_U8
    assert by_hex_default[far_hex]["median_download_mbps"] == 0
    assert stats_default["broadband_hexes"] == 2

    # Skip local broadband files too when there are no postcodes to join them.
    _table, stats_no_postcodes, _places = build_neighbourhood_table(
        target_hexes=[direct_hex],
        council_tax_source=None,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=cov_csv,
        broadband_performance_source=perf_csv,
    )
    assert stats_no_postcodes["broadband_hexes"] == 0

    # Explicit postcode performance CSV populates median_download_mbps.
    tbl_perf, stats_perf, _places = build_neighbourhood_table(
        target_hexes=[direct_hex, nearby_hex, mid_hex, far_hex],
        council_tax_source=None,
        onspd_path=onspd_csv,
        osm_path=None,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=cov_csv,
        broadband_performance_source=perf_csv,
    )
    by_hex_perf = {
        row["hex_h3"]: row for row in tbl_perf.to_dataframe().iter_rows(named=True)
    }
    # median(100, 110, 900) = 110 (mean would be 370).
    assert by_hex_perf[direct_hex]["gigabit_pct"] == 67
    assert by_hex_perf[direct_hex]["median_download_mbps"] == 110
    assert by_hex_perf[nearby_hex]["median_download_mbps"] in (100, 110, 900)
    assert by_hex_perf[mid_hex]["gigabit_pct"] == NO_DATA_U8
    assert by_hex_perf[mid_hex]["median_download_mbps"] == 0
    assert by_hex_perf[far_hex]["median_download_mbps"] == 0
    assert stats_perf["broadband_hexes"] == 2

    # Keep an earlier map's figures, and leave areas it does not have unknown.
    # A map from before version 6 says nothing about 100 or 30 Mbps, which must
    # not look like nobody can get them.
    earlier = tmp_path / "neighbourhood.bin"
    at = tbl_perf.hex_h3_indices.index(direct_hex)
    only_direct = replace(
        tbl_perf,
        **{
            field.name: (getattr(tbl_perf, field.name)[at],)
            for field in fields(NeighbourhoodTable)
            if field.name != "string_table"
        },
    )
    for version, kept_shares in ((5, (67, 255, 255)), (6, (67, 80, 100))):
        earlier.write_bytes(
            serialize_neighbourhood_binary(only_direct, version=version)
        )
        tbl_kept, stats_kept, _places = build_neighbourhood_table(
            target_hexes=[direct_hex, nearby_hex],
            council_tax_source=None,
            onspd_path=onspd_csv,
            no2_source=None,
            pm25_source=None,
            broadband_coverage_source=earlier,
        )
        kept = {
            row["hex_h3"]: tuple(
                row[name] for name in (*shares, "median_download_mbps")
            )
            for row in tbl_kept.to_dataframe().iter_rows(named=True)
        }
        assert kept == {
            direct_hex: (*kept_shares, 110),
            nearby_hex: (NO_DATA_U8, NO_DATA_U8, NO_DATA_U8, 0),
        }
        assert stats_kept["broadband_hexes"] == 1


def test_remote_cache_hit_no_poisoning_and_corrupt_recovery(tmp_path: Path) -> None:
    """Cache valid remote payloads, avoid poisoning, recover corrupt cache."""
    url = "https://example.test/no2.csv"
    valid_csv = (
        b"no22024,,,\n"
        b"2024,,,\n"
        b"annual mean,,,\n"
        b"ug m-3,,,\n"
        b",,,\n"
        b"gridcode,x,y,no22024\n"
        b"1,530500,180500,24.5\n"
    )
    cache_dir = tmp_path / "cache"

    # (b) HTTP 200 HTML response must fail and not poison cache_dir.
    calls = 0

    def _html_then_valid(_req: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls == 1:
            return httpx.Response(
                200, content=b"<html><body>Rate limited</body></html>"
            )
        return httpx.Response(200, content=valid_csv)

    with httpx.Client(transport=httpx.MockTransport(_html_then_valid)) as client:
        with pytest.raises(NeighbourhoodSourceError, match="Could not parse"):
            load_defra_pcm_grid(url, cache_dir=cache_dir, client=client)
        assert list(cache_dir.iterdir()) == []

        # Subsequent valid response succeeds and populates cache.
        cells = load_defra_pcm_grid(url, cache_dir=cache_dir, client=client)
        assert len(cells) == 1
        assert calls == 2

        # (a) Valid cache hit avoids a third HTTP request.
        cells_cached = load_defra_pcm_grid(url, cache_dir=cache_dir, client=client)
        assert cells_cached == cells
        assert calls == 2

    # (c) Pre-existing corrupt file in cache_dir is unlinked and recovered.
    digest = hashlib.sha256(url.encode("utf-8")).hexdigest()[:16]
    cache_file = cache_dir / f"{digest}_no2.csv"
    assert cache_file.exists()
    cache_file.write_bytes(b"corrupted,garbage\n1,2\n")

    recovery_calls = 0

    def _valid_recovery(_req: httpx.Request) -> httpx.Response:
        nonlocal recovery_calls
        recovery_calls += 1
        return httpx.Response(200, content=valid_csv)

    with httpx.Client(transport=httpx.MockTransport(_valid_recovery)) as client:
        recovered = load_defra_pcm_grid(url, cache_dir=cache_dir, client=client)
        assert len(recovered) == 1
        assert recovery_calls == 1
        # Recovered cache is now valid and reused on the next call.
        assert load_defra_pcm_grid(url, cache_dir=cache_dir, client=client) == recovered
        assert recovery_calls == 1

    # (d) Cached file raising OSError (e.g. corrupt ZIP seek) is re-fetched.
    oserr_url = "https://example.test/corrupt_seek.zip"
    oserr_digest = hashlib.sha256(oserr_url.encode("utf-8")).hexdigest()[:16]
    oserr_cache = cache_dir / f"{oserr_digest}_corrupt_seek.zip"
    oserr_cache.write_bytes(b"corrupt")
    oserr_fetches = 0

    def _oserr_remote(_req: httpx.Request) -> httpx.Response:
        nonlocal oserr_fetches
        oserr_fetches += 1
        return httpx.Response(200, content=b"valid-payload")

    def _oserr_parser(path: Path) -> bytes:
        data = path.read_bytes()
        if data == b"corrupt":
            raise OSError(errno.EINVAL, "Invalid argument")
        return data

    with httpx.Client(transport=httpx.MockTransport(_oserr_remote)) as client:
        result = nb_mod._load_source(
            oserr_url,
            _oserr_parser,
            fallback_name="corrupt_seek.zip",
            label="Test",
            cache_dir=cache_dir,
            client=client,
        )
        assert result == b"valid-payload"
        assert oserr_fetches == 1
        assert oserr_cache.read_bytes() == b"valid-payload"
        # Re-read hits healed cache without another HTTP request.
        assert (
            nb_mod._load_source(
                oserr_url,
                _oserr_parser,
                fallback_name="corrupt_seek.zip",
                label="Test",
                cache_dir=cache_dir,
                client=client,
            )
            == b"valid-payload"
        )
        assert oserr_fetches == 1


def test_council_tax_remote_requires_all_33_boroughs(tmp_path: Path) -> None:
    """Require all 33 Greater London boroughs for remote Council Tax loads."""
    partial_ods = _make_council_tax_ods(tmp_path / "partial.ods")
    partial_bytes = partial_ods.read_bytes()
    remote_partial = httpx.MockTransport(
        lambda _req: httpx.Response(200, content=partial_bytes)
    )
    with (
        httpx.Client(transport=remote_partial) as client,
        pytest.raises(NeighbourhoodSourceError, match="Westminster"),
    ):
        load_council_tax("https://example.test/Table_10.ods", client=client)

    # Full 33-borough remote CSV succeeds.
    lines = ["ONS Code,Authority,Band D"]
    for idx, (code, name) in enumerate(sorted(LONDON_LAD_CODE_TO_NAME.items())):
        lines.append(f"{code},{name},{1500 + idx}.00")
    full_csv_bytes = ("\n".join(lines) + "\n").encode("utf-8")
    remote_full = httpx.MockTransport(
        lambda _req: httpx.Response(200, content=full_csv_bytes)
    )
    with httpx.Client(transport=remote_full) as client:
        ct = load_council_tax("https://example.test/Table_10.csv", client=client)
    assert len(ct) == 33
    assert set(ct) == set(LONDON_LAD_CODE_TO_NAME.values())


def test_counts_pubs_restaurants_and_cafes_within_15_minutes(tmp_path: Path) -> None:
    """Count what the public can use now, and tell none from unknown."""
    home, far = _hex(51.5000, -0.1000), _hex(51.6000, -0.1000)
    lat, lon = h3.cell_to_latlng(h3.int_to_str(home))
    # A walk of 929 m rounds down to 15 minutes, and one of 931 m up to 16.
    m = math.degrees(1 / 6_371_008.8)
    nodes = [
        (0, {"amenity": "pub"}),
        (100, {"amenity": "bar", "access": "customers"}),
        (929, {"amenity": "biergarten"}),
        (931, {"amenity": "pub"}),
        (-929, {"amenity": "restaurant"}),
        (-931, {"amenity": "restaurant"}),
        (50, {"amenity": "cafe", "access": "private"}),
        (50, {"amenity": "cafe", "access": "no"}),
        (50, {"disused:amenity": "cafe"}),
        (50, {"amenity": "fast_food"}),
        (50, {"amenity": "nightclub"}),
        (50, {"amenity": "food_court"}),
    ]
    points = [(lat + metres * m, lon, tags) for metres, tags in nodes]
    # Look to the east and west too.
    m_lon = m / math.cos(math.radians(lat))
    points += [
        (lat, lon + metres * m_lon, {"amenity": amenity})
        for metres, amenity in (
            (920, "restaurant"),
            (-920, "cafe"),
            (940, "restaurant"),
            (-940, "cafe"),
        )
    ]
    xml = "".join(
        f'<node id="{i}" lat="{y:.7f}" lon="{x:.7f}">'
        + "".join(f'<tag k="{k}" v="{v}"/>' for k, v in tags.items())
        + "</node>"
        for i, (y, x, tags) in enumerate(points, 1)
    )
    # Most large pubs and cafes are drawn as buildings.
    corners = ((0, 0), (0, 0.0002), (0.0002, 0.0002), (0.0002, 0))
    xml += "".join(
        f'<node id="{i}" lat="{lat + dy:.7f}" lon="{lon + dx:.7f}"/>'
        for i, (dy, dx) in enumerate(corners, 101)
    )
    ring = "".join(f'<nd ref="{i}"/>' for i in (101, 102, 103, 104, 101))
    xml += f'<way id="1">{ring}<tag k="amenity" v="cafe"/></way>'
    osm_path = tmp_path / "places.osm"
    osm_path.write_text(f'<osm version="0.6">{xml}</osm>', encoding="utf-8")

    def counts(osm: Path | None) -> dict[int, tuple[int, ...]]:
        table, _, _ = build_neighbourhood_table(
            target_hexes=[home, far],
            council_tax_source=None,
            no2_source=None,
            pm25_source=None,
            broadband_coverage_source=None,
            osm_path=osm,
        )
        columns = [getattr(table, name) for name in _V7_COLUMNS]
        return dict(zip(table.hex_h3_indices, zip(*columns, strict=True), strict=True))

    assert counts(osm_path) == {home: (3, 2, 2), far: (0, 0, 0)}
    unknown = (NO_DATA_U16,) * 3
    assert counts(None) == {home: unknown, far: unknown}


def test_green_space_comes_from_the_street_map(tmp_path: Path) -> None:
    """Store the share for each area, and tell none from unknown."""
    green, built_up, far = (_hex(lat, -0.1) for lat in (51.5, 51.6, 51.7))
    corners = ((51.48, -0.13), (51.48, -0.07), (51.52, -0.07), (51.52, -0.13))
    streets = ((51.5, -0.1), (51.501, -0.1), (51.6, -0.1), (51.601, -0.1))
    xml = "".join(
        f'<node id="{i}" lat="{lat}" lon="{lon}"/>'
        for i, (lat, lon) in enumerate((*corners, *streets), 1)
    )
    for way, refs, key, value in (
        (1, (1, 2, 3, 4, 1), "leisure", "park"),
        (2, (5, 6), "highway", "residential"),
        (3, (7, 8), "highway", "residential"),
    ):
        xml += f'<way id="{way}">' + "".join(f'<nd ref="{i}"/>' for i in refs)
        xml += f'<tag k="{key}" v="{value}"/></way>'
    osm_path = tmp_path / "green.osm"
    osm_path.write_text(f'<osm version="0.6">{xml}</osm>', encoding="utf-8")

    def shares(osm: Path | None, version: int | None = None) -> dict[int, int]:
        table = build_neighbourhood_snapshot(
            out_path=tmp_path / "neighbourhood.bin",
            target_hexes=[green, built_up, far],
            council_tax_source=None,
            no2_source=None,
            pm25_source=None,
            broadband_coverage_source=None,
            osm_path=osm,
            format_version=version,
        ).table
        return dict(zip(table.hex_h3_indices, table.green_space_pct, strict=True))

    assert shares(osm_path) == {green: 100, built_up: 0, far: NO_DATA_U8}
    unknown = dict.fromkeys((green, built_up, far), NO_DATA_U8)
    assert shares(None) == unknown
    assert shares(osm_path, NEIGHBOURHOOD_BIN_VERSION_V7) == unknown


def test_osm_park_multipolygon_holes_multi_outer_and_access(tmp_path: Path) -> None:
    """Handle multipolygon holes, multi-outer parks, and private access."""
    # 1. Park with large hole (outer ~1 km x 1 km = 100 ha, hole ~600 m x 600 m
    #    = 36 ha, net ~64 ha >= 2 ha): hex in hole must get non-zero walk mins.
    # 2. Park whose outer is ~2.5 ha minus ~1.5 ha hole (net < 2 ha):
    #    must be excluded.
    # 3. Multipolygon with two disjoint outer rings (~1.5 ha each = ~3.0 ha),
    #    each centred on a real H3 Res-9 cell centre so the hex centre is
    #    guaranteed inside the polygon.
    in_outer_a = _hex(51.4505, -0.1991)
    in_outer_b = _hex(51.4505, -0.1941)
    a_lat, a_lon = h3.cell_to_latlng(h3.int_to_str(in_outer_a))
    b_lat, b_lon = h3.cell_to_latlng(h3.int_to_str(in_outer_b))
    # +-0.00055 lat (~122 m) x +-0.00090 lon (~125 m) -> ~1.52 ha each.
    d_lat, d_lon = 0.00055, 0.00090
    # 4. Private / access=no large parks (~11 ha): must be excluded.
    xml = f"""<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
  <!-- Park 1: Donut around (51.505, -0.105), outer +-0.0045 lat / +-0.0072 lon -->
  <node id="1" lat="51.5005" lon="-0.1122"/>
  <node id="2" lat="51.5005" lon="-0.0978"/>
  <node id="3" lat="51.5095" lon="-0.0978"/>
  <node id="4" lat="51.5095" lon="-0.1122"/>
  <node id="5" lat="51.5023" lon="-0.1093"/>
  <node id="6" lat="51.5023" lon="-0.1007"/>
  <node id="7" lat="51.5077" lon="-0.1007"/>
  <node id="8" lat="51.5077" lon="-0.1093"/>
  <way id="10"><nd ref="1"/><nd ref="2"/><nd ref="3"/><nd ref="4"/><nd ref="1"/></way>
  <way id="11"><nd ref="5"/><nd ref="6"/><nd ref="7"/><nd ref="8"/><nd ref="5"/></way>
  <relation id="100">
    <member type="way" ref="10" role="outer"/>
    <member type="way" ref="11" role="inner"/>
    <tag k="type" v="multipolygon"/>
    <tag k="leisure" v="park"/>
  </relation>

  <!-- Park 2: Outer ~2.5 ha minus hole ~1.6 ha -> net ~0.9 ha < 2 ha -->
  <node id="21" lat="51.4000" lon="-0.1000"/>
  <node id="22" lat="51.4000" lon="-0.0977"/>
  <node id="23" lat="51.4014" lon="-0.0977"/>
  <node id="24" lat="51.4014" lon="-0.1000"/>
  <node id="25" lat="51.4002" lon="-0.0997"/>
  <node id="26" lat="51.4002" lon="-0.0980"/>
  <node id="27" lat="51.4012" lon="-0.0980"/>
  <node id="28" lat="51.4012" lon="-0.0997"/>
  <way id="20">
    <nd ref="21"/><nd ref="22"/><nd ref="23"/><nd ref="24"/><nd ref="21"/>
  </way>
  <way id="21">
    <nd ref="25"/><nd ref="26"/><nd ref="27"/><nd ref="28"/><nd ref="25"/>
  </way>
  <relation id="200">
    <member type="way" ref="20" role="outer"/>
    <member type="way" ref="21" role="inner"/>
    <tag k="type" v="multipolygon"/>
    <tag k="leisure" v="park"/>
  </relation>

  <!-- Park 3: Two disjoint outer rings, ~1.5 ha each -> ~3.0 ha total -->
  <node id="31" lat="{a_lat - d_lat:.6f}" lon="{a_lon - d_lon:.6f}"/>
  <node id="32" lat="{a_lat - d_lat:.6f}" lon="{a_lon + d_lon:.6f}"/>
  <node id="33" lat="{a_lat + d_lat:.6f}" lon="{a_lon + d_lon:.6f}"/>
  <node id="34" lat="{a_lat + d_lat:.6f}" lon="{a_lon - d_lon:.6f}"/>
  <node id="35" lat="{b_lat - d_lat:.6f}" lon="{b_lon - d_lon:.6f}"/>
  <node id="36" lat="{b_lat - d_lat:.6f}" lon="{b_lon + d_lon:.6f}"/>
  <node id="37" lat="{b_lat + d_lat:.6f}" lon="{b_lon + d_lon:.6f}"/>
  <node id="38" lat="{b_lat + d_lat:.6f}" lon="{b_lon - d_lon:.6f}"/>
  <way id="30">
    <nd ref="31"/><nd ref="32"/><nd ref="33"/><nd ref="34"/><nd ref="31"/>
  </way>
  <way id="31">
    <nd ref="35"/><nd ref="36"/><nd ref="37"/><nd ref="38"/><nd ref="35"/>
  </way>
  <relation id="300">
    <member type="way" ref="30" role="outer"/>
    <member type="way" ref="31" role="outer"/>
    <tag k="type" v="multipolygon"/>
    <tag k="leisure" v="park"/>
  </relation>

  <!-- Park 4: access=private (~11 ha) -> excluded -->
  <node id="41" lat="51.5500" lon="-0.2000"/>
  <node id="42" lat="51.5500" lon="-0.1950"/>
  <node id="43" lat="51.5530" lon="-0.1950"/>
  <node id="44" lat="51.5530" lon="-0.2000"/>
  <way id="40">
    <nd ref="41"/><nd ref="42"/><nd ref="43"/><nd ref="44"/><nd ref="41"/>
    <tag k="leisure" v="park"/>
    <tag k="access" v="private"/>
  </way>

  <!-- Park 5: access=no (~11 ha) -> excluded -->
  <node id="51" lat="51.5600" lon="-0.2000"/>
  <node id="52" lat="51.5600" lon="-0.1950"/>
  <node id="53" lat="51.5630" lon="-0.1950"/>
  <node id="54" lat="51.5630" lon="-0.2000"/>
  <way id="50">
    <nd ref="51"/><nd ref="52"/><nd ref="53"/><nd ref="54"/><nd ref="51"/>
    <tag k="leisure" v="park"/>
    <tag k="access" v="no"/>
  </way>
</osm>
"""
    osm_path = tmp_path / "multipolygon_parks.osm"
    osm_path.write_text(xml, encoding="utf-8")
    amenities = extract_osm_amenities(osm_path)
    # Only Park 1 (1 outer with 1 inner) + Park 3 (2 outers) = 3 polygons.
    assert len(amenities.park_polygons) == 3
    assert any(len(poly.inner_rings) == 1 for poly in amenities.park_polygons)

    in_donut_ring = _hex(51.5014, -0.1050)
    in_donut_hole = _hex(51.5050, -0.1050)
    in_net_too_small = _hex(51.4001, -0.0988)
    in_private = _hex(51.5515, -0.1975)
    in_no_access = _hex(51.5615, -0.1975)

    tbl, _, _places = build_neighbourhood_table(
        target_hexes=[
            in_donut_ring,
            in_donut_hole,
            in_net_too_small,
            in_outer_a,
            in_outer_b,
            in_private,
            in_no_access,
        ],
        council_tax_source=None,
        onspd_path=None,
        osm_path=osm_path,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=None,
        broadband_performance_source=None,
    )
    by_hex = {row["hex_h3"]: row for row in tbl.to_dataframe().iter_rows(named=True)}
    assert by_hex[in_donut_ring]["park_walk_mins"] == 0
    # Hole hex centre is ~176 m from inner ring (~3 mins; outer ring is ~6).
    assert 3 <= by_hex[in_donut_hole]["park_walk_mins"] <= 4
    assert by_hex[in_net_too_small]["park_walk_mins"] == NO_DATA_U8
    assert by_hex[in_outer_a]["park_walk_mins"] == 0
    assert by_hex[in_outer_b]["park_walk_mins"] == 0
    assert by_hex[in_private]["park_walk_mins"] == NO_DATA_U8
    assert by_hex[in_no_access]["park_walk_mins"] == NO_DATA_U8


def test_osm_concave_c_shaped_park_no_phantom_centroid(tmp_path: Path) -> None:
    """Hex inside a concave C-shaped cavity measures distance to perimeter."""
    # C-shaped park facing east:
    # West spine: lon -0.1500..-0.1485, lat 51.4500..51.4600 (~1.1 km tall)
    # South arm:  lon -0.1500..-0.1380, lat 51.4500..51.4515
    # North arm:  lon -0.1500..-0.1380, lat 51.4585..51.4600
    # Vertex average sits inside the open courtyard (~51.4550, -0.1446), ~300 m
    # from the west spine and ~390 m from the north/south arms.
    coords = [
        (51.4500, -0.1500),
        (51.4500, -0.1380),
        (51.4515, -0.1380),
        (51.4515, -0.1485),
        (51.4585, -0.1485),
        (51.4585, -0.1380),
        (51.4600, -0.1380),
        (51.4600, -0.1500),
    ]
    node_lines = [
        f'  <node id="{idx}" lat="{lat}" lon="{lon}"/>'
        for idx, (lat, lon) in enumerate(coords, start=1)
    ]
    nd_refs = "".join(f'<nd ref="{idx}"/>' for idx in range(1, len(coords) + 1))
    xml = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<osm version="0.6">\n'
        + "\n".join(node_lines)
        + f'\n  <way id="10">{nd_refs}<nd ref="1"/>'
        + '<tag k="leisure" v="park"/></way>\n'
        + "</osm>\n"
    )
    osm_path = tmp_path / "c_park.osm"
    osm_path.write_text(xml, encoding="utf-8")

    centroid_lat = sum(pt[0] for pt in coords) / len(coords)
    centroid_lon = sum(pt[1] for pt in coords) / len(coords)
    cavity_hex = _hex(centroid_lat, centroid_lon)
    inside_spine_hex = _hex(51.4550, -0.1492)

    tbl, _, _places = build_neighbourhood_table(
        target_hexes=[cavity_hex, inside_spine_hex],
        council_tax_source=None,
        onspd_path=None,
        osm_path=osm_path,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=None,
        broadband_performance_source=None,
    )
    by_hex = {row["hex_h3"]: row for row in tbl.to_dataframe().iter_rows(named=True)}
    assert by_hex[inside_spine_hex]["park_walk_mins"] == 0
    # ~270 m from the inner west edge -> ~4-5 mins (never 0 from centroid).
    assert 3 <= by_hex[cavity_hex]["park_walk_mins"] <= 7


def test_zip_decompression_size_limits_rejected(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reject oversized ODS content.xml, nested Ofcom ZIPs, and inner CSVs."""
    # 1. Oversized ODS content.xml (both local ValueError and remote error).
    ods_path = _make_council_tax_ods(tmp_path / "big.ods")
    monkeypatch.setattr(nb_mod, "MAX_ODS_CONTENT_BYTES", 64)
    with pytest.raises(ValueError, match="exceeds limit"):
        load_council_tax(ods_path)

    ods_bytes = ods_path.read_bytes()
    remote_ods = httpx.MockTransport(
        lambda _req: httpx.Response(200, content=ods_bytes)
    )
    with (
        httpx.Client(transport=remote_ods) as client,
        pytest.raises(NeighbourhoodSourceError, match="exceeds limit"),
    ):
        load_council_tax("https://example.test/big.ods", client=client)

    # 2. Oversized nested Ofcom ZIP and oversized inner CSV.
    inner_buf = io.BytesIO()
    with zipfile.ZipFile(inner_buf, "w", compression=zipfile.ZIP_DEFLATED) as nzf:
        nzf.writestr(
            "postcode_files/202607_fixed_pc_coverage_r1_SW.csv",
            f"postcode,{_OFCOM_SHARES}\n" + ("SW4 7AB,95.0,95.0,95.0\n" * 20),
        )
    outer_zip = tmp_path / "ofcom_big.zip"
    with zipfile.ZipFile(outer_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("202607_fixed_postcode_coverage_r1.zip", inner_buf.getvalue())

    monkeypatch.setattr(nb_mod, "MAX_OFCOM_NESTED_ZIP_BYTES", 64)
    with pytest.raises(ValueError, match="exceeds limit"):
        load_ofcom_broadband_coverage(outer_zip)

    monkeypatch.setattr(nb_mod, "MAX_OFCOM_NESTED_ZIP_BYTES", 10 * 1024 * 1024)
    monkeypatch.setattr(nb_mod, "MAX_OFCOM_CSV_BYTES", 64)
    with pytest.raises(ValueError, match="exceeds limit"):
        load_ofcom_broadband_coverage(outer_zip)

    # 3. Oversized ONSPD CSV inside ZIP.
    # ONSPD November 2026 UK CSV is 1,484,728,512 bytes uncompressed.
    assert nb_mod.MAX_ONSPD_CSV_BYTES > 1_484_728_512
    onspd_zip = tmp_path / "onspd_big.zip"
    with zipfile.ZipFile(onspd_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "Data/ONSPD_test.csv",
            "pcds,lat,long,oslaua\n" + ("SW4 7AB,51.4618,-0.1384,E09000032\n" * 20),
        )

    monkeypatch.setattr(nb_mod, "MAX_ONSPD_CSV_BYTES", 64)
    with pytest.raises(ValueError, match="exceeds limit"):
        load_onspd_postcodes(onspd_zip)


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


def test_ofcom_zip_selection_suffixes_macos_and_res_priority(tmp_path: Path) -> None:
    """Ignore _uk/_oa false shards, filter __MACOSX, prefer non-res ZIPs."""
    # Single UK/OA-suffixed postcode CSV must not be dropped as non-London.
    uk_zip = tmp_path / "speeds_uk.zip"
    with zipfile.ZipFile(uk_zip, "w") as zf:
        zf.writestr(
            "202607_fixed_postcode_performance_uk.csv",
            "postcode,Median download speed (Mbit/s)\nSW4 7AB,250.0\n",
        )
    assert load_ofcom_broadband_performance(uk_zip) == {"SW47AB": pytest.approx(250.0)}

    oa_zip = tmp_path / "coverage_oa.zip"
    with zipfile.ZipFile(oa_zip, "w") as zf:
        zf.writestr(
            "202607_fixed_postcode_coverage_oa.csv",
            f"postcode,{_OFCOM_SHARES}\nSW4 7AB,88.0,88.0,88.0\n",
        )
    assert load_ofcom_broadband_coverage(oa_zip) == {
        "SW47AB": pytest.approx((88.0, 88.0, 88.0))
    }

    # Outer ZIP with __MACOSX AppleDouble entry and res vs non-res nested ZIPs.
    res_buf = io.BytesIO()
    with zipfile.ZipFile(res_buf, "w") as zf:
        zf.writestr(
            "postcode_res_files/202607_fixed_pc_coverage_res_SW.csv",
            f"postcode,{_OFCOM_SHARES}\nSW4 7AB,12.0,12.0,12.0\n",
        )
    all_buf = io.BytesIO()
    with zipfile.ZipFile(all_buf, "w") as zf:
        zf.writestr(
            "postcode_files/202607_fixed_pc_coverage_SW.csv",
            f"postcode,{_OFCOM_SHARES}\nSW4 7AB,94.0,94.0,94.0\n",
        )

    outer_zip = tmp_path / "outer_priority.zip"
    with zipfile.ZipFile(outer_zip, "w") as zf:
        zf.writestr("__MACOSX/._202607_fixed_postcode_coverage.zip", b"not a zip")
        zf.writestr("._202607_fixed_postcode_coverage.zip", b"not a zip")
        # Deliberately put the residential ZIP first in archive order.
        zf.writestr("202607_a_fixed_postcode_res_coverage.zip", res_buf.getvalue())
        zf.writestr("202607_z_fixed_postcode_coverage.zip", all_buf.getvalue())

    cov = load_ofcom_broadband_coverage(outer_zip)
    assert cov == {"SW47AB": pytest.approx((94.0, 94.0, 94.0))}

    # Residential CSV in any folder is skipped when non-res CSVs exist.
    flat_res_zip = tmp_path / "flat_res_exclusion.zip"
    with zipfile.ZipFile(flat_res_zip, "w") as zf:
        zf.writestr(
            "alt_dir/202607_fixed_pc_coverage_SW.csv",
            f"postcode,{_OFCOM_SHARES}\nSW4 7AB,97.0,97.0,97.0\n",
        )
        zf.writestr(
            "other_res/202607_fixed_pc_coverage_res_SW.csv",
            f"postcode,{_OFCOM_SHARES}\nSW4 7AB,15.0,15.0,15.0\n",
        )
    assert load_ofcom_broadband_coverage(flat_res_zip) == {
        "SW47AB": pytest.approx((97.0, 97.0, 97.0))
    }

    # Non-London shard only archive raises no London rows.
    ab_only_zip = tmp_path / "ab_only.zip"
    with zipfile.ZipFile(ab_only_zip, "w") as zf:
        zf.writestr(
            "postcode_files/202607_fixed_pc_coverage_r1_AB.csv",
            f"postcode,{_OFCOM_SHARES}\nAB10 1AA,100.0,100.0,100.0\n",
        )
    with pytest.raises(ValueError, match="contained no postcode rows"):
        load_ofcom_broadband_coverage(ab_only_zip)

    # Stop if Ofcom renames a column, rather than leave its figures out.
    renamed = tmp_path / "renamed.csv"
    renamed.write_text(
        f"postcode,{_OFCOM_SHARES.replace('100Mbit/s', '100 Mbps')}\n"
        "SW4 7AB,97.0,97.0,97.0\n",
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match=r"UFBB \(100Mbit/s\)"):
        load_ofcom_broadband_coverage(renamed)

    # Leave out a postcode if any of its three figures is blank or impossible.
    damaged = tmp_path / "damaged.csv"
    damaged.write_text(
        f"postcode,{_OFCOM_SHARES}\n"
        "SW4 7AB,97.0,98.0,99.0\nSW4 7AC,97.0,,99.0\nSW4 7AD,97.0,101,99.0\n",
        encoding="utf-8",
    )
    assert load_ofcom_broadband_coverage(damaged) == {
        "SW47AB": pytest.approx((97.0, 98.0, 99.0))
    }


def test_council_tax_ods_header_rows_and_row_groups(tmp_path: Path) -> None:
    """Parse ODS tables with table-header-rows and table-row-group wrappers."""
    content_xml = """<?xml version="1.0" encoding="UTF-8"?>
<office:document-content
    xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
    xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
    xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
  <office:body>
    <office:spreadsheet>
      <table:table table:name="Data_Billing">
        <table:table-header-rows>
          <table:table-row>
            <table:table-cell><text:p>ONS Code</text:p></table:table-cell>
            <table:table-cell><text:p>Authority</text:p></table:table-cell>
            <table:table-cell><text:p>Band D</text:p></table:table-cell>
          </table:table-row>
        </table:table-header-rows>
        <table:table-row-group>
          <table:table-row>
            <table:table-cell><text:p>E09000032</text:p></table:table-cell>
            <table:table-cell><text:p>Wandsworth</text:p></table:table-cell>
            <table:table-cell office:value-type="float" office:value="1028.40">
              <text:p>1,028.40</text:p>
            </table:table-cell>
          </table:table-row>
        </table:table-row-group>
      </table:table>
    </office:spreadsheet>
  </office:body>
</office:document-content>
"""
    ods_path = tmp_path / "grouped.ods"
    with zipfile.ZipFile(ods_path, "w") as zf:
        zf.writestr("content.xml", content_xml)
    assert load_council_tax(ods_path) == {"Wandsworth": 1028}


def test_tiny_positive_speed_and_pollutants_clamp_to_one(tmp_path: Path) -> None:
    """Clamp tiny positive speeds and pollutants to 1 instead of 0 sentinel."""
    target = _hex(51.4618, -0.1384)
    onspd_csv = tmp_path / "onspd.csv"
    onspd_csv.write_text(
        "pcds,lat,long,lad25cd,doterm\nSW4 7AB,51.4618,-0.1384,E09000032,\n",
        encoding="utf-8",
    )
    perf_csv = tmp_path / "perf_tiny.csv"
    perf_csv.write_text(
        "postcode,Median download speed (Mbit/s)\nSW4 7AB,0.4\n",
        encoding="utf-8",
    )
    to_osgb = wgs84_to_osgb()
    x_coord, y_coord = to_osgb.transform(-0.1384, 51.4618)
    no2_csv = _make_defra_csv(
        tmp_path / "no2_tiny.csv", "no22024", [(1, x_coord, y_coord, "0.04")]
    )
    pm25_csv = _make_defra_csv(
        tmp_path / "pm25_tiny.csv", "pm252024g", [(1, x_coord, y_coord, "0.03")]
    )

    tbl, stats, _places = build_neighbourhood_table(
        target_hexes=[target],
        council_tax_source=None,
        onspd_path=onspd_csv,
        osm_path=None,
        no2_source=no2_csv,
        pm25_source=pm25_csv,
        broadband_coverage_source=None,
        broadband_performance_source=perf_csv,
    )
    row = tbl.to_dataframe().row(0, named=True)
    assert row["median_download_mbps"] == 1
    assert row["no2_ugm3_x10"] == 1
    assert row["pm25_ugm3_x10"] == 1
    assert stats["broadband_hexes"] == 1
    assert stats["air_quality_hexes"] == 1


def test_cli_onspd_omission_rejects_explicit_and_warns_on_defaults(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Reject explicit ONSPD-dependent flags or warn on defaults."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    walks_bin = _make_walks_bin(tmp_path / "walks.bin", [_hex(51.4618, -0.1384)])
    to_osgb = wgs84_to_osgb()
    x_coord, y_coord = to_osgb.transform(-0.1384, 51.4618)
    no2_csv = _make_defra_csv(
        tmp_path / "no2.csv", "no22024", [(1, x_coord, y_coord, "20.0")]
    )
    pm25_csv = _make_defra_csv(
        tmp_path / "pm25.csv", "pm252024g", [(1, x_coord, y_coord, "8.0")]
    )

    for flag in (
        "--council-tax-source",
        "--broadband-coverage-source",
        "--broadband-performance-source",
    ):
        rc = cli.main(
            [
                "neighbourhood",
                "build",
                "--walks-bin",
                str(walks_bin),
                "--output",
                str(tmp_path / "fail.bin"),
                flag,
                str(tmp_path / "dummy.csv"),
                "--no2-source",
                str(no2_csv),
                "--pm25-source",
                str(pm25_csv),
            ]
        )
        assert rc == 2
        err = capsys.readouterr().err
        assert "--onspd-path" in err
        assert flag in err

    out_bin = tmp_path / "no_onspd.bin"
    rc_ok = cli.main(
        [
            "neighbourhood",
            "build",
            "--walks-bin",
            str(walks_bin),
            "--output",
            str(out_bin),
            "--no2-source",
            str(no2_csv),
            "--pm25-source",
            str(pm25_csv),
        ]
    )
    assert rc_ok == 0
    captured = capsys.readouterr()
    assert "warning:" in captured.err
    assert "--onspd-path" in captured.err
    assert "borough" in captured.err
    assert "council tax" in captured.err
    assert "broadband" in captured.err
    assert read_neighbourhood_bin(out_bin).num_hexes == 1


def test_osm_gym_detection_whole_word_regex(tmp_path: Path) -> None:
    """Exclude gymnastics clubs while matching gym/fitness/weightlifting."""
    xml = """<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
  <node id="1" lat="51.5000" lon="-0.1000">
    <tag k="leisure" v="sports_centre"/>
    <tag k="sport" v="gymnastics"/>
    <tag k="name" v="London Gymnastics Club"/>
  </node>
  <node id="2" lat="51.5010" lon="-0.1000">
    <tag k="leisure" v="sports_centre"/>
    <tag k="name" v="Camden Gym"/>
  </node>
  <node id="3" lat="51.5020" lon="-0.1000">
    <tag k="leisure" v="sports_centre"/>
    <tag k="sport" v="weightlifting"/>
  </node>
</osm>
"""
    osm_path = tmp_path / "gyms.osm"
    osm_path.write_text(xml, encoding="utf-8")
    amenities = extract_osm_amenities(osm_path)
    assert len(amenities.gyms) == 2
    gym_points = {gym[:2] for gym in amenities.gyms}
    assert gym_points == {(51.5010, -0.1000), (51.5020, -0.1000)}


def test_archive_runtime_errors_and_source_error_passthrough(tmp_path: Path) -> None:
    """Translate encrypted/unsupported ZIP RuntimeErrors; keep source err."""
    # Craft a ZIP whose member header marks bit 0 (encrypted) so ZipFile.open
    # raises RuntimeError("... is encrypted, password required ...").
    raw_buf = io.BytesIO()
    with zipfile.ZipFile(raw_buf, "w") as zf:
        zf.writestr("coverage.csv", f"postcode,{_OFCOM_SHARES}\n")
    raw_bytes = bytearray(raw_buf.getvalue())
    # Set general purpose bit 0 (encrypted) in local header (offset 6)
    # and central directory header (signature PK\x01\x02 + offset 8).
    raw_bytes[6] |= 0x01
    cd_offset = raw_bytes.index(b"PK\x01\x02")
    raw_bytes[cd_offset + 8] |= 0x01

    encrypted_zip = tmp_path / "encrypted.zip"
    encrypted_zip.write_bytes(bytes(raw_bytes))

    with pytest.raises(ValueError, match="Could not parse Ofcom coverage"):
        load_ofcom_broadband_coverage(encrypted_zip)

    enc_bytes = bytes(raw_bytes)
    remote_enc = httpx.MockTransport(lambda _r: httpx.Response(200, content=enc_bytes))
    with (
        httpx.Client(transport=remote_enc) as client,
        pytest.raises(NeighbourhoodSourceError, match="Could not parse Ofcom coverage"),
    ):
        load_ofcom_broadband_coverage(
            "https://example.test/encrypted.zip", client=client
        )

    # NeighbourhoodSourceError from _load_source parser passes through.
    dummy = tmp_path / "dummy.txt"
    dummy.write_text("ok", encoding="utf-8")

    def _raise_source_err(_path: Path) -> None:
        raise NeighbourhoodSourceError("custom upstream error")

    with pytest.raises(NeighbourhoodSourceError, match="^custom upstream error$"):
        nb_mod._load_source(
            dummy,
            _raise_source_err,
            fallback_name="dummy.txt",
            label="Test",
            cache_dir=None,
            client=None,
        )


def test_outer_london_postcode_areas_bromley_tn16_coverage(tmp_path: Path) -> None:
    """Populate gigabit_pct for outer-London TN, WD, and CM postcode shards."""
    cov_zip = tmp_path / "outer_london_coverage.zip"
    with zipfile.ZipFile(cov_zip, "w") as zf:
        zf.writestr(
            "postcode_files/202607_fixed_pc_coverage_r1_TN.csv",
            f"postcode,postcode_space,postcode area,{_OFCOM_SHARES}\n"
            "TN163AA,TN16 3AA,TN,84.6,84.6,84.6\n",
        )
        zf.writestr(
            "postcode_files/202607_fixed_pc_coverage_r1_WD.csv",
            f"postcode,postcode_space,postcode area,{_OFCOM_SHARES}\n"
            "WD231AA,WD23 1AA,WD,91.0,91.0,91.0\n",
        )
        zf.writestr(
            "postcode_files/202607_fixed_pc_coverage_r1_CM.csv",
            f"postcode,postcode_space,postcode area,{_OFCOM_SHARES}\n"
            "CM145AA,CM14 5AA,CM,76.0,76.0,76.0\n",
        )

    cov = load_ofcom_broadband_coverage(cov_zip)
    assert cov == {
        "TN163AA": pytest.approx((84.6, 84.6, 84.6)),
        "WD231AA": pytest.approx((91.0, 91.0, 91.0)),
        "CM145AA": pytest.approx((76.0, 76.0, 76.0)),
    }

    biggin_hill_hex = _hex(51.3127, 0.0329)
    onspd_csv = tmp_path / "bromley_onspd.csv"
    onspd_csv.write_text(
        "pcds,lat,long,lad25cd,doterm\nTN16 3AA,51.3127,0.0329,E09000006,\n",
        encoding="utf-8",
    )

    tbl, stats, _places = build_neighbourhood_table(
        target_hexes=[biggin_hill_hex],
        council_tax_source=None,
        onspd_path=onspd_csv,
        osm_path=None,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=cov_zip,
        broadband_performance_source=None,
    )
    row = tbl.to_dataframe().row(0, named=True)
    assert row["borough_name"] == "Bromley"
    assert row["outcode"] == "TN16"
    assert row["gigabit_pct"] == 85
    assert row["gigabit_pct"] != NO_DATA_U8
    assert stats["broadband_hexes"] == 1


def test_onspd_zip_preserves_neighbouring_commuter_outcodes(
    tmp_path: Path,
) -> None:
    """Read full ONSPD CSV from ZIP so non-London border postcodes remain."""
    slough_lat, slough_lon = 51.4840, -0.5170
    ub7_lat, ub7_lon = 51.4840, -0.5047
    dist_m = haversine_m(slough_lat, slough_lon, ub7_lat, ub7_lon)
    assert 800.0 < dist_m < POSTCODE_MAX_DIST_M

    full_csv = (
        "pcds,lat,long,oslaua,doterm\n"
        f"SL3 0AA,{slough_lat},{slough_lon},E06000039,\n"
        f"UB7 0AA,{ub7_lat},{ub7_lon},E09000017,\n"
    )
    ub_shard_csv = (
        f"pcds,lat,long,oslaua,doterm\nUB7 0AA,{ub7_lat},{ub7_lon},E09000017,\n"
    )
    onspd_zip = tmp_path / "ONSPD_NOV_2026.zip"
    with zipfile.ZipFile(onspd_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("Data/ONSPD_NOV_2026_UK.csv", full_csv)
        zf.writestr("Data/multi_csv/ONSPD_NOV_2026_UK_UB.csv", ub_shard_csv)

    ct_csv = tmp_path / "council_tax.csv"
    ct_csv.write_text("Authority,Band D\nHillingdon,1950.00\n", encoding="utf-8")

    slough_hex = _hex(slough_lat, slough_lon)
    hillingdon_hex = _hex(ub7_lat, ub7_lon)
    tbl, _stats, _places = build_neighbourhood_table(
        target_hexes=[slough_hex, hillingdon_hex],
        council_tax_source=ct_csv,
        onspd_path=onspd_zip,
        osm_path=None,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=None,
        broadband_performance_source=None,
    )
    by_hex = {row["hex_h3"]: row for row in tbl.to_dataframe().iter_rows(named=True)}
    assert by_hex[slough_hex]["outcode"] == "SL3"
    assert by_hex[slough_hex]["borough_name"] == ""
    assert by_hex[slough_hex]["council_tax_band_d_gbp"] == 0
    assert by_hex[hillingdon_hex]["outcode"] == "UB7"
    assert by_hex[hillingdon_hex]["borough_name"] == "Hillingdon"
    assert by_hex[hillingdon_hex]["council_tax_band_d_gbp"] == 1950


def test_osm_clinics_skip_vets_and_need_postcodes_to_count(
    tmp_path: Path,
) -> None:
    """Extract human clinics from OSM, but never publish them unconfirmed."""
    xml = """<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
  <!-- Human GP surgeries / clinics (nodes) -->
  <node id="1" lat="51.4618" lon="-0.1380">
    <tag k="amenity" v="doctors"/>
  </node>
  <node id="2" lat="51.4700" lon="-0.1380">
    <tag k="healthcare" v="doctor"/>
  </node>
  <node id="3" lat="51.4750" lon="-0.1380">
    <tag k="amenity" v="clinic"/>
  </node>
  <node id="4" lat="51.4800" lon="-0.1380">
    <tag k="healthcare" v="clinic"/>
  </node>

  <!-- Veterinary clinics / hospitals must be excluded -->
  <node id="5" lat="51.5500" lon="-0.2500">
    <tag k="amenity" v="veterinary"/>
  </node>
  <node id="6" lat="51.5501" lon="-0.2500">
    <tag k="amenity" v="veterinary"/>
    <tag k="healthcare" v="clinic"/>
  </node>
  <node id="7" lat="51.5502" lon="-0.2500">
    <tag k="healthcare" v="veterinary"/>
    <tag k="amenity" v="clinic"/>
  </node>
  <node id="8" lat="51.5503" lon="-0.2500">
    <tag k="amenity" v="veterinary"/>
    <tag k="healthcare" v="hospital"/>
  </node>

  <!-- Closed way GP clinic -->
  <node id="21" lat="51.5080" lon="-0.1215"/>
  <node id="22" lat="51.5080" lon="-0.1205"/>
  <node id="23" lat="51.5088" lon="-0.1205"/>
  <node id="24" lat="51.5088" lon="-0.1215"/>
  <way id="200">
    <nd ref="21"/><nd ref="22"/><nd ref="23"/><nd ref="24"/><nd ref="21"/>
    <tag k="amenity" v="doctors"/>
  </way>
</osm>
"""
    osm_path = tmp_path / "healthcare.osm"
    osm_path.write_text(xml, encoding="utf-8")

    amenities = extract_osm_amenities(osm_path)
    # 4 GP nodes + 1 GP area = 5 GP points; veterinary nodes excluded.
    assert len(amenities.gps) == 5

    near_clapham = _hex(51.4618, -0.1384)

    tbl, stats, _places = build_neighbourhood_table(
        target_hexes=[near_clapham],
        council_tax_source=None,
        onspd_path=None,
        osm_path=osm_path,
        ofsted_source=None,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=None,
        broadband_performance_source=None,
    )
    # Without postcodes, leave both unknown instead of guessing from OSM.
    assert tbl.gp_walk_mins == tbl.hospital_walk_mins == (NO_DATA_U8,)
    assert stats["gp_hexes"] == stats["hospital_hexes"] == 0
    assert stats["school_hexes"] == 0


def test_ofsted_schools_legacy_post2024_postcode_and_coords(
    tmp_path: Path,
) -> None:
    """Parse legacy and post-2024 Ofsted CSVs via postcode, lat/lon, OSGB."""
    onspd_csv = tmp_path / "onspd.csv"
    onspd_csv.write_text(
        "pcds,lat,long,lad25cd,doterm\n"
        "SW4 7AB,51.4618,-0.1384,E09000032,\n"
        "SW4 7AC,51.4630,-0.1390,E09000032,\n"
        "WC2N 5DU,51.5084,-0.1210,E09000033,\n"
        "N1 9GU,51.5340,-0.1200,E09000019,\n"
        "E14 5AB,51.5050,-0.0200,E09000030,\n"
        "SE1 9RT,51.5045,-0.0865,E09000028,\n",
        encoding="utf-8",
    )
    postcodes = load_onspd_postcodes(onspd_csv)

    # 1. Mixed legacy + post-Sep-2024 CSV joined via Postcode.
    ofsted_pc_csv = tmp_path / "ofsted_postcodes.csv"
    ofsted_pc_csv.write_text(
        "URN,School name,Postcode,Overall effectiveness,"
        "Quality of education,Curriculum and teaching\n"
        "100001,Clapham Outstanding,sw4  7ab,1,1,\n"
        "100002,Clapham Good,SW4 7AC,Good,2,\n"
        "100003,Requires Imp Not Fallback,WC2N 5DU,3,2,\n"
        "100004,Inadequate Excluded,WC2N 5DU,4,1,\n"
        "100005,Post2024 Blank Overall,N1 9GU,,2,\n"
        "100006,Post2024 Not Judged Report Card,E14 5AB,Not judged,"
        "Strong standard,\n"
        "100007,Post2024 Curriculum Exceptional,SE1 9RT,Not judged,"
        "Not judged,Exceptional\n"
        "100008,Non-London Manchester,M1 1AE,1,1,\n",
        encoding="utf-8",
    )
    pts_pc = load_ofsted_schools(ofsted_pc_csv, postcodes=postcodes)
    assert {school[:2] for school in pts_pc} == {
        (51.4618, -0.1384),
        (51.4630, -0.1390),
        (51.5340, -0.1200),
        (51.5050, -0.0200),
        (51.5045, -0.0865),
    }
    # WC2N 5DU had only Overall=3 and Overall=4 -> must NOT be included.
    assert (51.5084, -0.1210) not in {school[:2] for school in pts_pc}

    # 2. Explicit Latitude/Longitude CSV (works without ONSPD, skips outside).
    ofsted_latlon_csv = tmp_path / "ofsted_latlon.csv"
    ofsted_latlon_csv.write_text(
        "URN,School name,Latitude,Longitude,Quality of education\n"
        "200001,London Primary,51.4618,-0.1384,Outstanding\n"
        "200002,London RI,51.5084,-0.1210,3\n"
        "200003,Edinburgh Primary,55.9533,-3.1883,1\n",
        encoding="utf-8",
    )
    pts_ll = load_ofsted_schools(ofsted_latlon_csv)
    assert pts_ll == [
        OfstedSchool(51.4618, -0.1384, outstanding=True, name="London Primary")
    ]

    # 3. OSGB36 Easting/Northing CSV (works without ONSPD).
    to_osgb = wgs84_to_osgb()
    lx, ly = to_osgb.transform(-0.1384, 51.4618)
    ofsted_osgb_csv = tmp_path / "ofsted_osgb.csv"
    ofsted_osgb_csv.write_text(
        "URN,Easting,Northing,Overall effectiveness\n"
        f"300001,{lx:.1f},{ly:.1f},2\n"
        "300002,325000,673000,1\n",
        encoding="utf-8",
    )
    pts_osgb = load_ofsted_schools(ofsted_osgb_csv)
    assert len(pts_osgb) == 1
    assert pts_osgb[0][0] == pytest.approx(51.4618, abs=1e-3)
    assert pts_osgb[0][1] == pytest.approx(-0.1384, abs=1e-3)

    # 4. Remote HTTP(S) load with caching and error translation.
    csv_bytes = ofsted_latlon_csv.read_bytes()
    transport = httpx.MockTransport(lambda _req: httpx.Response(200, content=csv_bytes))
    cache_dir = tmp_path / "ofsted_cache"
    with httpx.Client(transport=transport) as client:
        remote_pts = load_ofsted_schools(
            "https://example.test/ofsted.csv", cache_dir=cache_dir, client=client
        )
    assert remote_pts == pts_ll

    bad_transport = httpx.MockTransport(lambda _req: httpx.Response(503))
    with (
        httpx.Client(transport=bad_transport) as client,
        pytest.raises(NeighbourhoodSourceError, match="Failed to download"),
    ):
        load_ofsted_schools("https://example.test/down.csv", client=client)

    # 5. Postcode-only Ofsted CSV without ONSPD postcodes raises ValueError.
    with pytest.raises(ValueError, match="ONSPD postcodes"):
        load_ofsted_schools(ofsted_pc_csv, postcodes=None)

    # 6. Missing rating/location columns raises ValueError.
    bad_csv = tmp_path / "bad_ofsted.csv"
    bad_csv.write_text("URN,School name\n1,Test\n", encoding="utf-8")
    with pytest.raises(ValueError, match="Could not parse Ofsted schools"):
        load_ofsted_schools(bad_csv)

    # 7. End-to-end table build: near school vs far hex, and omitted -> 255.
    clapham_hex = _hex(51.4618, -0.1384)
    far_hex = _hex(51.6000, 0.2500)
    tbl_with, stats_with, _places = build_neighbourhood_table(
        target_hexes=[clapham_hex, far_hex],
        council_tax_source=None,
        onspd_path=onspd_csv,
        osm_path=None,
        ofsted_source=ofsted_pc_csv,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=None,
        broadband_performance_source=None,
    )
    by_hex_with = {
        row["hex_h3"]: row for row in tbl_with.to_dataframe().iter_rows(named=True)
    }
    assert by_hex_with[clapham_hex]["school_walk_mins"] <= 2
    assert by_hex_with[far_hex]["school_walk_mins"] == NO_DATA_U8
    assert stats_with["school_hexes"] == 1

    tbl_without, stats_without, _places = build_neighbourhood_table(
        target_hexes=[clapham_hex, far_hex],
        council_tax_source=None,
        onspd_path=onspd_csv,
        osm_path=None,
        ofsted_source=None,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=None,
        broadband_performance_source=None,
    )
    assert tbl_without.school_walk_mins == (NO_DATA_U8, NO_DATA_U8)
    assert stats_without["school_hexes"] == 0


def test_cli_neighbourhood_build_with_ofsted_csv_and_healthcare(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
    nhs_files: NhsFiles,
) -> None:
    """Run CLI `neighbourhood build --ofsted-csv` and verify v2 outputs."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    clapham_hex = _hex(51.4618, -0.1384)
    far_hex = _hex(51.6000, 0.2500)
    walks_bin = _make_walks_bin(tmp_path / "h3_walks.bin", [clapham_hex, far_hex])

    onspd_csv = tmp_path / "onspd.csv"
    onspd_csv.write_text(
        "pcds,lat,long,lad25cd,doterm\nSW4 7AB,51.4618,-0.1384,E09000032,\n"
        # Still place the hospital below, whose postcode has been withdrawn.
        "SW4 7AC,51.4640,-0.1390,E09000032,202207\n",
        encoding="utf-8",
    )
    ct_csv = tmp_path / "ct.csv"
    ct_csv.write_text("Authority,Band D\nWandsworth,1028.00\n", encoding="utf-8")
    cov_csv = tmp_path / "cov.csv"
    cov_csv.write_text(
        f"postcode,{_OFCOM_SHARES}\nSW4 7AB,95.0,95.0,95.0\n",
        encoding="utf-8",
    )
    to_osgb = wgs84_to_osgb()
    cx, cy = to_osgb.transform(-0.1384, 51.4618)
    no2_csv = _make_defra_csv(tmp_path / "no2.csv", "no22024", [(1, cx, cy, "22.0")])
    pm25_csv = _make_defra_csv(tmp_path / "pm25.csv", "pm252024g", [(1, cx, cy, "8.5")])
    nhs_files.write(
        practice_row("A1", "CLAPHAM SURGERY", "SW4 7AB"),
        branch_row("BRANCH", "SW4 7AB", "A1"),
        hospital_row("R1", "A Hospital", "SW4 7AC", "General acute hospital"),
    )
    osm_xml = tmp_path / "empty.osm"
    osm_xml.write_text('<osm version="0.6"></osm>', encoding="utf-8")
    ofsted_csv = tmp_path / "ofsted.csv"
    ofsted_csv.write_text(
        "URN,School name,Postcode,Overall effectiveness,Quality of education\n"
        "100001,Clapham Academy,SW4 7AB,,1\n",
        encoding="utf-8",
    )

    out_bin = tmp_path / "neighbourhood.bin"
    out_pq = tmp_path / "neighbourhood.parquet"
    rc = cli.main(
        [
            "neighbourhood",
            "build",
            "--walks-bin",
            str(walks_bin),
            "--output",
            str(out_bin),
            "--parquet-output",
            str(out_pq),
            "--onspd-path",
            str(onspd_csv),
            "--council-tax-source",
            str(ct_csv),
            "--osm-path",
            str(osm_xml),
            "--ofsted-csv",
            str(ofsted_csv),
            "--no2-source",
            str(no2_csv),
            "--pm25-source",
            str(pm25_csv),
            "--broadband-coverage-source",
            str(cov_csv),
        ]
    )
    assert rc == 0
    stdout = capsys.readouterr().out
    assert "school=1" in stdout
    assert "gp=1" in stdout
    assert "hospital=1" in stdout

    # Passing --ofsted-csv defaults output format to LCMN v8.
    _, out_ver, _, _, _ = NEIGHBOURHOOD_HEADER_STRUCT.unpack_from(
        out_bin.read_bytes(), 0
    )
    assert out_ver == NEIGHBOURHOOD_BIN_VERSION_V8

    parsed = read_neighbourhood_bin(out_bin)
    df = parsed.to_dataframe()
    assert df.equals(pl.read_parquet(out_pq))
    by_hex = {row["hex_h3"]: row for row in df.iter_rows(named=True)}
    assert by_hex[clapham_hex]["school_walk_mins"] <= 2
    assert by_hex[clapham_hex]["gp_walk_mins"] <= 2
    assert 3 <= by_hex[clapham_hex]["hospital_walk_mins"] <= 6
    assert by_hex[far_hex]["school_walk_mins"] == NO_DATA_U8
    assert by_hex[far_hex]["gp_walk_mins"] == NO_DATA_U8
    assert by_hex[far_hex]["hospital_walk_mins"] == NO_DATA_U8

    # Refuses to overwrite --ofsted-csv as output.
    rc_overwrite = cli.main(
        [
            "neighbourhood",
            "build",
            "--walks-bin",
            str(walks_bin),
            "--output",
            str(ofsted_csv),
            "--onspd-path",
            str(onspd_csv),
            "--council-tax-source",
            str(ct_csv),
            "--ofsted-csv",
            str(ofsted_csv),
            "--no2-source",
            str(no2_csv),
            "--pm25-source",
            str(pm25_csv),
            "--broadband-coverage-source",
            str(cov_csv),
        ]
    )
    assert rc_overwrite == 2
    assert "overwrite an input" in capsys.readouterr().err


def test_snapshot_format_version_v8_default_and_older_opt_in(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Default snapshots to LCMN v8 unless an older version is requested."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    clapham_hex = _hex(51.4618, -0.1384)
    walks_bin = _make_walks_bin(tmp_path / "h3_walks.bin", [clapham_hex])
    ofsted_csv = tmp_path / "ofsted.csv"
    ofsted_csv.write_text(
        "URN,School name,Latitude,Longitude,Overall effectiveness\n"
        "100001,Clapham Academy,51.4618,-0.1384,1\n",
        encoding="utf-8",
    )
    to_osgb = wgs84_to_osgb()
    cx, cy = to_osgb.transform(-0.1384, 51.4618)
    no2_csv = _make_defra_csv(tmp_path / "no2.csv", "no22024", [(1, cx, cy, "22.0")])
    pm25_csv = _make_defra_csv(tmp_path / "pm25.csv", "pm252024g", [(1, cx, cy, "8.5")])

    # 1. Explicit format_version=1 -> LCMN v1.
    v1_explicit_path = tmp_path / "explicit_v1.bin"
    build_neighbourhood_snapshot(
        out_path=v1_explicit_path,
        target_hexes=[clapham_hex],
        council_tax_source=None,
        no2_source=no2_csv,
        pm25_source=pm25_csv,
        broadband_coverage_source=None,
        broadband_performance_source=None,
        format_version=NEIGHBOURHOOD_BIN_VERSION_V1,
    )
    v1_bytes = v1_explicit_path.read_bytes()
    _, ver_v1, _, num_hexes, str_bytes = NEIGHBOURHOOD_HEADER_STRUCT.unpack_from(
        v1_bytes, 0
    )
    assert ver_v1 == NEIGHBOURHOOD_BIN_VERSION_V1
    assert len(v1_bytes) == (
        NEIGHBOURHOOD_HEADER_SIZE
        + num_hexes * NEIGHBOURHOOD_BYTES_PER_HEX_V1
        + str_bytes
    )
    assert parse_neighbourhood_binary(v1_bytes).num_hexes == 1

    # 2. Default build_neighbourhood_snapshot without ofsted_source -> LCMN v8.
    v8_default_path = tmp_path / "default_v8.bin"
    build_neighbourhood_snapshot(
        out_path=v8_default_path,
        target_hexes=[clapham_hex],
        council_tax_source=None,
        no2_source=no2_csv,
        pm25_source=pm25_csv,
        broadband_coverage_source=None,
        broadband_performance_source=None,
    )
    v8_default_bytes = v8_default_path.read_bytes()
    _, ver_exp, _, num_hexes_exp, str_bytes_exp = (
        NEIGHBOURHOOD_HEADER_STRUCT.unpack_from(v8_default_bytes, 0)
    )
    assert ver_exp == NEIGHBOURHOOD_BIN_VERSION_V8
    assert len(v8_default_bytes) == (
        NEIGHBOURHOOD_HEADER_SIZE
        + num_hexes_exp * NEIGHBOURHOOD_BYTES_PER_HEX
        + str_bytes_exp
    )
    clapham = parse_neighbourhood_binary(v8_default_bytes)
    assert clapham.num_hexes == 1
    # The stored summary fills noise and flood without any download.
    assert clapham.noise_db[0] != NO_DATA_U8
    assert clapham.flood_pct[0] != NO_DATA_U8

    # 3. Supplying ofsted_source also emits LCMN v8.
    v8_ofsted_path = tmp_path / "ofsted_v8.bin"
    build_neighbourhood_snapshot(
        out_path=v8_ofsted_path,
        target_hexes=[clapham_hex],
        council_tax_source=None,
        ofsted_source=ofsted_csv,
        no2_source=no2_csv,
        pm25_source=pm25_csv,
        broadband_coverage_source=None,
        broadband_performance_source=None,
    )
    v8_ofsted_bytes = v8_ofsted_path.read_bytes()
    _, ver_ofsted, _, _, _ = NEIGHBOURHOOD_HEADER_STRUCT.unpack_from(v8_ofsted_bytes, 0)
    assert ver_ofsted == NEIGHBOURHOOD_BIN_VERSION_V8
    assert parse_neighbourhood_binary(v8_ofsted_bytes).school_walk_mins[0] <= 2

    # 4. Invalid format_version raises ValueError.
    for bad_ver in (0, NEIGHBOURHOOD_BIN_VERSION + 1, True):
        with pytest.raises(ValueError, match="Unsupported LCMN version"):
            build_neighbourhood_snapshot(
                out_path=tmp_path / "bad_ver.bin",
                target_hexes=[clapham_hex],
                council_tax_source=None,
                no2_source=None,
                pm25_source=None,
                broadband_coverage_source=None,
                broadband_performance_source=None,
                format_version=bad_ver,
            )

    # 5. CLI --format-version 2 without --ofsted-csv emits LCMN v2, and
    #    --format-version 1 with --ofsted-csv forces LCMN v1.
    cli_v2_path = tmp_path / "cli_v2.bin"
    rc_v2 = cli.main(
        [
            "neighbourhood",
            "build",
            "--walks-bin",
            str(walks_bin),
            "--output",
            str(cli_v2_path),
            "--no2-source",
            str(no2_csv),
            "--pm25-source",
            str(pm25_csv),
            "--format-version",
            "2",
        ]
    )
    assert rc_v2 == 0
    assert (
        NEIGHBOURHOOD_HEADER_STRUCT.unpack_from(cli_v2_path.read_bytes(), 0)[1]
        == NEIGHBOURHOOD_BIN_VERSION_V2
    )

    cli_v1_path = tmp_path / "cli_v1_override.bin"
    rc_v1 = cli.main(
        [
            "neighbourhood",
            "build",
            "--walks-bin",
            str(walks_bin),
            "--output",
            str(cli_v1_path),
            "--ofsted-csv",
            str(ofsted_csv),
            "--no2-source",
            str(no2_csv),
            "--pm25-source",
            str(pm25_csv),
            "--format-version",
            "1",
        ]
    )
    assert rc_v1 == 0
    assert (
        NEIGHBOURHOOD_HEADER_STRUCT.unpack_from(cli_v1_path.read_bytes(), 0)[1]
        == NEIGHBOURHOOD_BIN_VERSION_V1
    )


def test_ofsted_2026_govuk_headers_and_precedence(tmp_path: Path) -> None:
    """Verify 2026 GOV.UK Ofsted headers and all five precedence rules."""
    onspd_csv = tmp_path / "onspd_2026.csv"
    onspd_csv.write_text(
        "pcds,lat,long,lad25cd,doterm\n"
        "SW4 1AA,51.4601,-0.1381,E09000032,\n"
        "SW4 1AB,51.4602,-0.1382,E09000032,\n"
        "SW4 1AC,51.4603,-0.1383,E09000032,\n"
        "SW4 1AD,51.4604,-0.1384,E09000032,\n"
        "SW4 1AE,51.4605,-0.1385,E09000032,\n"
        "SW4 1AF,51.4606,-0.1386,E09000032,\n"
        "SW4 1AG,51.4607,-0.1387,E09000032,\n"
        "SW4 1AH,51.4608,-0.1388,E09000032,\n"
        "SW4 1AJ,51.4609,-0.1389,E09000032,\n"
        "SW4 1AK,51.4610,-0.1390,E09000032,\n"
        "SW4 1AL,51.4611,-0.1391,E09000032,\n"
        "SW4 1AM,51.4612,-0.1392,E09000032,\n"
        "SW4 1AN,51.4613,-0.1393,E09000032,\n"
        "SW4 1AP,51.4614,-0.1394,E09000032,\n"
        "SW4 1AQ,51.4615,-0.1395,E09000032,\n"
        "SW4 1AR,51.4616,-0.1396,E09000032,\n"
        "SW4 1AS,51.4617,-0.1397,E09000032,\n"
        "SW4 1AT,51.4618,-0.1398,E09000032,\n",
        encoding="utf-8",
    )
    postcodes = load_onspd_postcodes(onspd_csv)

    ofsted_2026 = tmp_path / "ofsted_2026.csv"
    ofsted_2026.write_text(
        "URN,School name,Postcode,Latest OEIF overall effectiveness,"
        "Latest OEIF quality of education,Curriculum and teaching,"
        "Ungraded inspection overall outcome\n"
        # Branch 1 positive: newer report card overrides old OEIF 3.
        "101,Report Card Strong,SW4 1AA,3,3,Strong standard,NULL\n"
        "102,Report Card Exceptional,SW4 1AB,Requires improvement,3,"
        "Exceptional,NULL\n"
        # Branch 1 negative: newer Expected/Needs attention overrides OEIF 1.
        "103,Report Card Expected,SW4 1AC,1,1,Expected standard,"
        "School remains Outstanding\n"
        "104,Report Card Needs Attn,SW4 1AD,Outstanding,Outstanding,"
        "Needs attention,School remains Good\n"
        # Branch 2 positive: unjudged report card, judged OEIF overall.
        "105,OEIF Overall Good,SW4 1AE,2,3,Not applicable,NULL\n"
        # Branch 2 negative: OEIF overall 3 does not fall back to quality 1.
        "106,OEIF Overall RI,SW4 1AF,3,1,N/A,School remains Good\n"
        # Branch 3 positive: unjudged curriculum/overall, judged OEIF quality.
        "107,OEIF Quality Good,SW4 1AG,Not judged,Good,NULL,\n"
        # Branch 3 negative: OEIF quality RI does not fall back to ungraded.
        "108,OEIF Quality RI,SW4 1AH,NULL,Requires improvement,Not judged,"
        "School remains Good\n"
        # Branch 4 positive: ungraded outcome indicates Good or Outstanding.
        "109,Ungraded Remains Good,SW4 1AJ,NULL,Not applicable,Not judged,"
        "School remains Good\n"
        "110,Ungraded Remains Out,SW4 1AK,N/A,,NULL,"
        "School remains Outstanding\n"
        "114,Ungraded Standards,SW4 1AP,NULL,NULL,NULL,"
        "Standards maintained\n"
        "115,Ungraded Improved,SW4 1AQ,NULL,NULL,NULL,"
        "Improved significantly\n"
        "116,Ungraded Concerns S5,SW4 1AR,NULL,NULL,NULL,"
        "School remains Good (Concerns) - S5 Next\n"
        # Branch 4 negative: negated or non-good ungraded outcome.
        "111,Ungraded No Longer Good,SW4 1AL,NULL,NULL,NULL,"
        "School may no longer be Good\n"
        "112,Ungraded Not Good,SW4 1AM,Not judged,Not judged,Not judged,"
        "Evidence suggests school is not Good\n"
        "117,Ungraded Aspects,SW4 1AS,NULL,NULL,NULL,"
        "Some aspects not as strong\n"
        "118,Ungraded Bare Concerns,SW4 1AT,NULL,NULL,NULL,"
        "Concerns - S5 Next\n"
        # Branch 5: all columns unjudged/absent.
        "113,All Unjudged,SW4 1AN,Not judged,NULL,,\n",
        encoding="utf-8",
    )
    pts = load_ofsted_schools(ofsted_2026, postcodes=postcodes)
    # Every Good or better school is also Expected standard or better, which
    # only adds the Expected standard report card (103).
    assert {school[:2] for school in pts if not school.good} == {(51.4603, -0.1383)}
    assert all(school.expected for school in pts)
    assert {school[:2] for school in pts if school.good} == {
        (51.4601, -0.1381),  # 101: Curriculum Strong standard
        (51.4602, -0.1382),  # 102: Curriculum Exceptional
        (51.4605, -0.1385),  # 105: OEIF overall 2
        (51.4607, -0.1387),  # 107: OEIF quality Good
        (51.4609, -0.1389),  # 109: Ungraded remains Good
        (51.4610, -0.1390),  # 110: Ungraded remains Outstanding
        (51.4614, -0.1394),  # 114: Ungraded Standards maintained
        (51.4615, -0.1395),  # 115: Ungraded Improved significantly
        (51.4616, -0.1396),  # 116: Ungraded remains Good (Concerns) - S5 Next
    }


@pytest.mark.parametrize(
    ("overall", "quality", "curriculum", "ungraded", "good", "outstanding"),
    [
        # Newer report cards replace every older judgement.
        ("NULL", "NULL", "Exceptional", "NULL", True, True),
        ("1", "1", "Strong standard", "NULL", True, False),
        ("1", "1", "Expected standard", "School remains Outstanding", False, False),
        ("4", "4", "Exceptional", "NULL", True, True),
        # Grades fall back from overall to quality of education.
        ("1", "NULL", "NULL", "NULL", True, True),
        ("Outstanding", "2", "NULL", "NULL", True, True),
        ("2", "1", "NULL", "School remains Outstanding", True, False),
        ("Not judged", "1", "NULL", "NULL", True, True),
        ("Not judged", "2", "NULL", "NULL", True, False),
        ("Not judged", "3", "NULL", "School remains Outstanding", False, False),
        # A later ungraded inspection can keep or cancel Outstanding.
        ("1", "1", "NULL", "Standards maintained", True, True),
        ("1", "1", "NULL", "Improved significantly", True, True),
        ("1", "1", "NULL", "School remains Outstanding", True, True),
        ("1", "1", "NULL", "Some aspects not as strong", True, False),
        ("1", "1", "NULL", "School remains Good", True, False),
        ("Not judged", "1", "NULL", "Some aspects not as strong", True, False),
        # An ungraded outcome alone must name the grade.
        ("NULL", "NULL", "NULL", "School remains Outstanding", True, True),
        (
            "NULL",
            "NULL",
            "NULL",
            "School remains Outstanding (Concerns) - S5 Next",
            True,
            True,
        ),
        ("NULL", "NULL", "NULL", "School remains Good", True, False),
        ("NULL", "NULL", "NULL", "Standards maintained", True, False),
        ("NULL", "NULL", "NULL", "Improved significantly", True, False),
        ("NULL", "NULL", "NULL", "NULL", False, False),
    ],
)
def test_ofsted_outstanding_rules(
    overall: str,
    quality: str,
    curriculum: str,
    ungraded: str,
    good: bool,
    outstanding: bool,
) -> None:
    """Rate Outstanding from the newest judgement that names a grade."""
    judgements = (overall, quality, curriculum, ungraded)
    assert nb_mod._is_ofsted_good_or_outstanding(*judgements) is good
    assert nb_mod._is_ofsted_outstanding(*judgements) is outstanding


@pytest.mark.parametrize(
    ("phase", "min_age", "primary", "secondary"),
    [
        ("Primary", "3", True, False),
        ("Primary", "7", True, False),
        ("Secondary", "11", False, True),
        ("Secondary", "9", False, True),
        ("Secondary", "NULL", False, True),
        ("Secondary", "", False, True),
        # All-through schools, which Ofsted files under Secondary.
        ("Secondary", "4", True, True),
        ("Secondary", "7", True, True),
        # Sixth forms take nobody of secondary starting age.
        ("Secondary", "16", False, False),
        ("16 plus", "16", False, False),
        ("Nursery", "3", False, False),
    ],
)
def test_ofsted_school_types(
    tmp_path: Path, phase: str, min_age: str, primary: bool, secondary: bool
) -> None:
    """Sort schools by Ofsted phase, using the youngest age for mixed ones."""
    path = tmp_path / "phases.csv"
    path.write_text(
        "URN,Ofsted phase,Latitude,Longitude,Statutory lowest age,"
        "Latest OEIF overall effectiveness\n"
        f"1,{phase},51.4618,-0.1384,{min_age},2\n",
        encoding="utf-8",
    )
    (school,) = load_ofsted_schools(path)
    assert (school.primary, school.secondary) == (primary, secondary)


def test_schools_children_are_placed_in_do_not_count(tmp_path: Path) -> None:
    """Skip special schools and alternative provision, however close."""
    path = tmp_path / "placements.csv"
    path.write_text(
        "School name,Ofsted phase,Latitude,Longitude,Statutory lowest age,"
        "Latest OEIF overall effectiveness\n"
        "Hospital School,Special,51.4618,-0.1384,4,1\n"
        "Referral Unit,Alternative provision,51.4618,-0.1384,11,1\n"
        "Open Primary,Primary,51.4668,-0.1384,4,1\n",
        encoding="utf-8",
    )
    (school,) = load_ofsted_schools(path)
    assert school.name == "Open Primary"


def test_school_columns_add_expected_standard_without_changing_good(
    tmp_path: Path,
) -> None:
    """Count Expected standard schools only where they are asked for."""
    path = tmp_path / "schools.csv"
    header = (
        "Ofsted phase,Statutory lowest age,Latitude,Longitude,"
        "Curriculum and teaching,Overall effectiveness\n"
    )
    # The nearest school of each type is Expected standard, and the next is
    # Good. One below both must not count, though it is the closest of all.
    body = (
        "Primary,4,51.4618,-0.1384,Needs attention,1\n"
        "Primary,4,51.4668,-0.1384,Expected standard,1\n"
        "Secondary,11,51.4718,-0.1384,Expected standard,3\n"
        "Primary,4,51.4768,-0.1384,NULL,2\n"
        "Secondary,11,51.4818,-0.1384,Strong standard,3\n"
    )

    def _build() -> dict[str, int]:
        table, _stats, _places = build_neighbourhood_table(
            target_hexes=[_hex(51.4618, -0.1384)],
            council_tax_source=None,
            ofsted_source=path,
            no2_source=None,
            pm25_source=None,
            broadband_coverage_source=None,
        )
        return table.to_dataframe().row(0, named=True)

    path.write_text(header + body, encoding="utf-8")
    row = _build()
    assert (
        2
        < row["school_expected_primary_walk_mins"]
        < row["school_expected_secondary_walk_mins"]
        < row["school_good_primary_walk_mins"]
        < row["school_good_secondary_walk_mins"]
        < NO_DATA_U8
    )
    assert row["school_expected_walk_mins"] == row["school_expected_primary_walk_mins"]
    assert row["school_walk_mins"] == row["school_good_primary_walk_mins"]
    assert row["school_outstanding_walk_mins"] == NO_DATA_U8

    # A file from before report cards cannot say, so leave the choice blank.
    path.write_text(
        header.replace("Curriculum and teaching", "Notes") + body, encoding="utf-8"
    )
    older = _build()
    assert older["school_walk_mins"] < NO_DATA_U8
    for name in _SCHOOL_V3_COLUMNS:
        assert "expected" not in name or older[name] == NO_DATA_U8

    # A file with nothing Good or better is still rejected as broken.
    path.write_text(header + body.splitlines()[1], encoding="utf-8")
    with pytest.raises(ValueError, match="no Good/Outstanding"):
        load_ofsted_schools(path)


def test_school_columns_find_nearest_match_for_each_choice(tmp_path: Path) -> None:
    """Fill each v3 column from its own schools, and blank it without types."""
    to_osgb = wgs84_to_osgb()
    rows = [
        # Good primary, Outstanding secondary, and Outstanding primary, each
        # further from the target. Two share a location but differ in type.
        ("Primary", 51.4618, "2"),
        ("Secondary", 51.4718, "1"),
        ("Primary", 51.4818, "1"),
        ("Secondary", 51.4818, "2"),
    ]
    header = (
        "Ofsted phase,Statutory lowest age,Easting,Northing,Overall effectiveness\n"
    )
    body = ""
    for phase, lat, rating in rows:
        x, y = to_osgb.transform(-0.1384, lat)
        body += f"{phase},,{x:.1f},{y:.1f},{rating}\n"
    path = tmp_path / "schools.csv"
    path.write_text(header + body, encoding="utf-8")

    def _build() -> NeighbourhoodTable:
        table, _stats, _places = build_neighbourhood_table(
            target_hexes=[_hex(51.4618, -0.1384)],
            council_tax_source=None,
            ofsted_source=path,
            no2_source=None,
            pm25_source=None,
            broadband_coverage_source=None,
        )
        return table

    table = _build()
    near, middle, far = (
        table.school_walk_mins[0],
        table.school_outstanding_walk_mins[0],
        table.school_outstanding_primary_walk_mins[0],
    )
    assert near < 5 < middle < 25 < far < 45
    assert table.school_good_primary_walk_mins == (near,)
    assert table.school_good_secondary_walk_mins == (middle,)
    assert table.school_outstanding_secondary_walk_mins == (middle,)

    # Without phases or ages, ratings still work and types stay blank.
    for missing in ("Ofsted phase", "Statutory lowest age"):
        path.write_text(header.replace(missing, "Notes") + body, encoding="utf-8")
        untyped = _build()
        assert untyped.school_walk_mins == (near,)
        assert untyped.school_outstanding_walk_mins == (middle,)
        for name, (_rating, school_type) in _SCHOOL_V3_COLUMNS.items():
            if school_type is not None:
                assert getattr(untyped, name) == (NO_DATA_U8,), missing


def test_ofsted_cp1252_unjudged_and_remote_cache_paths(tmp_path: Path) -> None:
    """Cover cp1252 fallback, all-unjudged exclusion, and remote caching."""
    # 1. cp1252-encoded CSV (0x92 smart apostrophe) + all-unjudged row.
    cp1252_csv = tmp_path / "ofsted_cp1252.csv"
    cp1252_csv.write_bytes(
        b"URN,School name,Latitude,Longitude,Overall effectiveness,"
        b"Quality of education,Curriculum and teaching,"
        b"Ungraded inspection overall outcome\n"
        b"400001,St Mary\x92s Primary,51.4618,-0.1384,Good,2,,\n"
        b"400002,Unjudged Academy,51.5084,-0.1210,Not judged,NULL,,\n"
    )
    pts = load_ofsted_schools(cp1252_csv)
    assert pts == [
        OfstedSchool(51.4618, -0.1384, expected=True, name="St Mary\u2019s Primary")
    ]

    # 2. Remote cache_dir hit (calls == 1 across two loads).
    valid_bytes = (
        b"URN,School name,Latitude,Longitude,Overall effectiveness\n"
        b"500001,Cached School,51.4618,-0.1384,1\n"
    )
    cache_dir = tmp_path / "ofsted_remote_cache"
    calls = 0

    def _valid_handler(_req: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(200, content=valid_bytes)

    url = "https://example.test/ofsted_cached.csv"
    with httpx.Client(transport=httpx.MockTransport(_valid_handler)) as client:
        first = load_ofsted_schools(url, cache_dir=cache_dir, client=client)
        second = load_ofsted_schools(url, cache_dir=cache_dir, client=client)
    assert first == [
        OfstedSchool(51.4618, -0.1384, outstanding=True, name="Cached School")
    ]
    assert second == first
    assert calls == 1

    # 3. Invalid remote CSV raises NeighbourhoodSourceError without caching.
    bad_cache_dir = tmp_path / "ofsted_bad_cache"
    bad_transport = httpx.MockTransport(
        lambda _req: httpx.Response(200, content=b"<html>error</html>")
    )
    with (
        httpx.Client(transport=bad_transport) as client,
        pytest.raises(NeighbourhoodSourceError, match="Could not parse Ofsted"),
    ):
        load_ofsted_schools(
            "https://example.test/invalid_ofsted.csv",
            cache_dir=bad_cache_dir,
            client=client,
        )
    assert list(bad_cache_dir.iterdir()) == []


def test_ofsted_empty_csv_widened_osgb_and_cache_preserved_without_postcodes(
    tmp_path: Path,
) -> None:
    """Reject empty Ofsted CSVs, include Reading OSGB, preserve cache."""
    # 1. Local empty (no qualifying London schools) CSV raises ValueError.
    empty_local = tmp_path / "ofsted_empty.csv"
    empty_local.write_text(
        "URN,School name,Latitude,Longitude,Overall effectiveness\n"
        "600001,Outside London,55.9533,-3.1883,1\n"
        "600002,London RI,51.4618,-0.1384,3\n",
        encoding="utf-8",
    )
    with pytest.raises(
        ValueError,
        match="Ofsted CSV contained no Good/Outstanding schools",
    ):
        load_ofsted_schools(empty_local)

    # 2. Remote header-only CSV raises NeighbourhoodSourceError, not cached.
    empty_cache_dir = tmp_path / "ofsted_empty_cache"
    header_only = b"URN,School name,Latitude,Longitude,Overall effectiveness\n"
    empty_transport = httpx.MockTransport(
        lambda _req: httpx.Response(200, content=header_only)
    )
    with (
        httpx.Client(transport=empty_transport) as client,
        pytest.raises(
            NeighbourhoodSourceError,
            match="Ofsted CSV contained no Good/Outstanding",
        ),
    ):
        load_ofsted_schools(
            "https://example.test/empty_ofsted.csv",
            cache_dir=empty_cache_dir,
            client=client,
        )
    assert list(empty_cache_dir.iterdir()) == []

    # 3. Widened OSGB36 pre-filter accepts Reading (E=471102, N=173308).
    reading_csv = tmp_path / "ofsted_reading.csv"
    reading_csv.write_text(
        "URN,Easting,Northing,Overall effectiveness\n"
        "700001,471102,173308,1\n"
        "700002,325000,673000,1\n",
        encoding="utf-8",
    )
    reading_pts = load_ofsted_schools(reading_csv)
    assert len(reading_pts) == 1
    assert reading_pts[0][0] == pytest.approx(51.4543, abs=1e-3)
    assert reading_pts[0][1] == pytest.approx(-0.9781, abs=1e-3)

    # 4. Calling cached remote postcode-only Ofsted CSV with postcodes=None
    #    raises ValueError without deleting or re-downloading the cached file.
    onspd_csv = tmp_path / "onspd_cache_test.csv"
    onspd_csv.write_text(
        "pcds,lat,long,lad25cd,doterm\nSW4 7AB,51.4618,-0.1384,E09000032,\n",
        encoding="utf-8",
    )
    postcodes = load_onspd_postcodes(onspd_csv)
    pc_csv_bytes = (
        b"URN,School name,Postcode,Overall effectiveness\n"
        b"800001,Clapham Good,SW4 7AB,2\n"
    )
    pc_cache_dir = tmp_path / "ofsted_pc_cache"
    pc_calls = 0

    def _pc_handler(_req: httpx.Request) -> httpx.Response:
        nonlocal pc_calls
        pc_calls += 1
        return httpx.Response(200, content=pc_csv_bytes)

    pc_url = "https://example.test/ofsted_pc_cached.csv"
    with httpx.Client(transport=httpx.MockTransport(_pc_handler)) as client:
        loaded = load_ofsted_schools(
            pc_url, postcodes=postcodes, cache_dir=pc_cache_dir, client=client
        )
        assert loaded == [OfstedSchool(51.4618, -0.1384, name="Clapham Good")]
        assert pc_calls == 1
        cached_files = list(pc_cache_dir.iterdir())
        assert len(cached_files) == 1

        with pytest.raises(ValueError, match="ONSPD postcodes"):
            load_ofsted_schools(
                pc_url, postcodes=None, cache_dir=pc_cache_dir, client=client
            )
        assert pc_calls == 1
        assert list(pc_cache_dir.iterdir()) == cached_files

        # Cache remains intact for subsequent calls with postcodes.
        reloaded = load_ofsted_schools(
            pc_url, postcodes=postcodes, cache_dir=pc_cache_dir, client=client
        )
        assert reloaded == loaded
        assert pc_calls == 1


def test_v1_snapshot_masks_dropped_v2_columns_and_counts(tmp_path: Path) -> None:
    """Mask v2 walk columns and counts in Parquet and result for LCMN v1."""
    clapham_hex = _hex(51.4618, -0.1384)
    osm_xml = tmp_path / "healthcare_v1.osm"
    osm_xml.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<osm version="0.6">\n'
        '  <node id="1" lat="51.4620" lon="-0.1380">'
        '<tag k="amenity" v="doctors"/></node>\n'
        '  <node id="2" lat="51.4640" lon="-0.1390">'
        '<tag k="amenity" v="hospital"/></node>\n'
        '  <node id="3" lat="51.4619" lon="-0.1383">'
        '<tag k="shop" v="supermarket"/><tag k="brand" v="Aldi"/></node>\n'
        "</osm>\n",
        encoding="utf-8",
    )
    bin_path = tmp_path / "v1_masked.bin"
    parquet_path = tmp_path / "v1_masked.parquet"
    result = build_neighbourhood_snapshot(
        out_path=bin_path,
        target_hexes=[clapham_hex],
        council_tax_source=None,
        osm_path=osm_xml,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=None,
        broadband_performance_source=None,
        parquet_out_path=parquet_path,
        format_version=NEIGHBOURHOOD_BIN_VERSION_V1,
    )
    assert (
        NEIGHBOURHOOD_HEADER_STRUCT.unpack_from(bin_path.read_bytes(), 0)[1]
        == NEIGHBOURHOOD_BIN_VERSION_V1
    )
    assert result.supermarket_hexes == 1
    assert result.school_hexes == 0
    assert result.gp_hexes == 0
    assert result.hospital_hexes == 0
    assert result.table.school_walk_mins == (NO_DATA_U8,)
    assert result.table.gp_walk_mins == (NO_DATA_U8,)
    assert result.table.hospital_walk_mins == (NO_DATA_U8,)
    assert (
        read_neighbourhood_bin(bin_path)
        .to_dataframe()
        .equals(pl.read_parquet(parquet_path))
    )

    # Older versions mask the school and broadband columns they cannot store.
    ofsted_csv = tmp_path / "ofsted_v1.csv"
    ofsted_csv.write_text(
        "URN,School name,Latitude,Longitude,Overall effectiveness\n"
        "100001,Clapham Academy,51.4618,-0.1384,1\n",
        encoding="utf-8",
    )
    known_broadband = tmp_path / "known_broadband.bin"
    known_broadband.write_bytes(
        serialize_neighbourhood_binary(
            replace(
                result.table,
                gigabit_pct=(95,),
                broadband_100_pct=(96,),
                broadband_30_pct=(97,),
            )
        )
    )
    forced_bin = tmp_path / "v1_forced.bin"
    forced_parquet = tmp_path / "v1_forced.parquet"
    forced = build_neighbourhood_snapshot(
        out_path=forced_bin,
        target_hexes=[clapham_hex],
        council_tax_source=None,
        osm_path=osm_xml,
        ofsted_source=ofsted_csv,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=known_broadband,
        broadband_performance_source=None,
        parquet_out_path=forced_parquet,
        format_version=NEIGHBOURHOOD_BIN_VERSION_V1,
    )
    assert forced.supermarket_hexes == 1
    assert forced.school_hexes == 0
    assert forced.gp_hexes == 0
    assert forced.hospital_hexes == 0
    assert (
        read_neighbourhood_bin(forced_bin)
        .to_dataframe()
        .equals(pl.read_parquet(forced_parquet))
    )
    broadband = pl.read_parquet(forced_parquet).select(
        "gigabit_pct", "broadband_100_pct", "broadband_30_pct"
    )
    assert broadband.rows() == [(95, NO_DATA_U8, NO_DATA_U8)]
    opted_v2 = build_neighbourhood_snapshot(
        out_path=tmp_path / "v2.bin",
        target_hexes=[clapham_hex],
        council_tax_source=None,
        ofsted_source=ofsted_csv,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=None,
        format_version=NEIGHBOURHOOD_BIN_VERSION_V2,
    )
    assert opted_v2.school_hexes == 1
    assert opted_v2.table.school_walk_mins[0] <= 2
    assert opted_v2.table.school_outstanding_walk_mins == (NO_DATA_U8,)
    assert read_neighbourhood_bin(tmp_path / "v2.bin") == opted_v2.table


@pytest.mark.parametrize(
    ("tags", "expected"),
    [
        ({"amenity": "doctors"}, True),
        ({"healthcare": "doctor"}, True),
        ({"amenity": "clinic"}, True),
        ({"amenity": "clinic", "healthcare:speciality": " "}, True),
        ({"amenity": "clinic", "healthcare:speciality": "general"}, True),
        ({"healthcare": "clinic", "healthcare:speciality": "General_Practice"}, True),
        ({"amenity": "clinic", "healthcare:speciality": "general; podiatry"}, True),
        ({"amenity": "clinic", "healthcare:speciality": "fertility"}, False),
        ({"healthcare": "clinic", "healthcare:speciality": "podiatry;x_ray"}, False),
        (
            {
                "amenity": "clinic",
                "healthcare": "doctor",
                "healthcare:speciality": "dermatology",
            },
            False,
        ),
        ({"amenity": "doctors", "healthcare": "veterinary"}, False),
        ({"amenity": "pharmacy"}, False),
    ],
)
def test_is_gp_tags_excludes_specialist_clinics(
    tags: dict[str, str], expected: bool
) -> None:
    """Keep GP surgeries and general clinics but drop specialist clinics."""
    assert nb_mod._is_gp_tags(tags) is expected


def test_towns_outside_london_get_their_own_figures(tmp_path: Path) -> None:
    """Cover a town from every source, by council code rather than by outline."""
    onspd = tmp_path / "onspd.csv"
    onspd.write_text(
        "pcds,lat,lon,lad25cd\n"
        "AL1 3JE,51.7517,-0.3363,E07000240\n"
        "N1C 4AG,51.5308,-0.1238,E09000007\n"
        "CB2 3QJ,52.2053,0.1218,E07000008\n"
        "EH1 1YZ,55.9533,-3.1883,S12000036\n",
        encoding="utf-8",
    )
    council_tax = tmp_path / "council_tax.csv"
    council_tax.write_text(
        "ONS Code,Authority,Band D\n"
        "E09000007,Camden,2207.55\n"
        "E07000240,St Albans,2419.22\n"
        "E07000008,Cambridge,2300.40\n"
        "E10000015,Hertfordshire,1858.19\n",
        encoding="utf-8",
    )
    broadband = tmp_path / "broadband.csv"
    broadband.write_text(
        f"postcode,{_OFCOM_SHARES}\n"
        "AL1 3JE,54,54,54\nN1C 4AG,95,95,95\nCB2 3QJ,80,80,80\n",
        encoding="utf-8",
    )
    # On the British National Grid, St Albans is at 514900, 207200 and Cambridge
    # at 545100, 258500.
    no2, pm25 = (
        _make_defra_csv(
            tmp_path / f"{column}.csv",
            column,
            [(1, 514_500, 207_500, town_value), (2, 545_500, 258_500, far_value)],
        )
        for column, town_value, far_value in (
            ("no22024", "11.6", "12.7"),
            ("pm252024g", "7.1", "7.9"),
        )
    )
    schools = tmp_path / "schools.csv"
    schools.write_text(
        "URN,School name,Latitude,Longitude,Overall effectiveness\n"
        "1,Near St Albans,51.7530,-0.3380,1\n"
        "2,Near Cambridge,52.2060,0.1230,1\n",
        encoding="utf-8",
    )
    town, camden = _hex(51.7517, -0.3363), _hex(51.5308, -0.1238)
    # Cambridge is outside the default box, so each source must follow the map.
    far_town = _hex(52.2053, 0.1218)
    table, _, _ = build_neighbourhood_table(
        target_hexes=[town, camden, far_town],
        council_tax_source=council_tax,
        onspd_path=onspd,
        ofsted_source=schools,
        no2_source=no2,
        pm25_source=pm25,
        broadband_coverage_source=broadband,
    )
    rows = {row["hex_h3"]: row for row in table.to_dataframe().iter_rows(named=True)}

    assert rows[camden]["borough_name"] == "Camden"
    assert rows[camden]["council_tax_band_d_gbp"] == 2208
    assert rows[town]["borough_name"] == "St Albans"
    assert rows[town]["council_tax_band_d_gbp"] == 2419
    assert rows[town]["gigabit_pct"] == 54
    assert rows[town]["no2_ugm3_x10"] == 116
    assert rows[town]["pm25_ugm3_x10"] == 71
    assert rows[town]["school_walk_mins"] <= 5
    assert rows[far_town]["borough_name"] == "Cambridge"
    assert rows[far_town]["council_tax_band_d_gbp"] == 2300
    assert rows[far_town]["gigabit_pct"] == 80
    assert rows[far_town]["no2_ugm3_x10"] == 127
    assert rows[far_town]["pm25_ugm3_x10"] == 79
    assert rows[far_town]["school_walk_mins"] <= 5
    # County councils only charge part of the bill, so none is a council here.
    assert set(load_council_tax(council_tax)) == {"Camden", "St Albans", "Cambridge"}


def test_thames_crossings_for_amenities_and_going_out(tmp_path: Path) -> None:
    """Route cross-Thames amenities and going-out counts via pedestrian crossings."""
    rotherhithe = int("89194ad22cfffff", 16)
    waterloo = _hex(51.5031, -0.1132)

    # Park polygon on the north bank (Canary Wharf, ~810 m straight-line from
    # Rotherhithe, >4.5 km via Greenwich Foot Tunnel).
    osm_xml = tmp_path / "thames_amenities.osm"
    osm_xml.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<osm version="0.6">\n'
        # Canary Wharf (north bank): closer straight-line to Rotherhithe.
        '  <node id="1" lat="51.5035" lon="-0.0195">'
        '<tag k="shop" v="supermarket"/><tag k="brand" v="Waitrose"/>'
        '<tag k="name" v="Waitrose Canary Wharf"/></node>\n'
        '  <node id="2" lat="51.5035" lon="-0.0195">'
        '<tag k="amenity" v="pub"/><tag k="name" v="Canary Wharf Pub"/></node>\n'
        # Surrey Quays / Rotherhithe (south bank): farther straight-line but same bank.
        '  <node id="3" lat="51.4932" lon="-0.0478">'
        '<tag k="shop" v="supermarket"/><tag k="brand" v="Tesco"/>'
        '<tag k="name" v="Tesco Surrey Quays"/></node>\n'
        '  <node id="4" lat="51.4995" lon="-0.0360">'
        '<tag k="amenity" v="pub"/><tag k="name" v="Rotherhithe Pub"/></node>\n'
        # Wapping (north bank): across the river from Rotherhithe, ~4.5 km via Tower Br.
        '  <node id="5" lat="51.5043" lon="-0.0558">'
        '<tag k="leisure" v="fitness_centre"/><tag k="name" v="Wapping Gym"/></node>\n'
        # Embankment (north bank): ~790 m from Waterloo via Golden Jubilee Bridges.
        '  <node id="6" lat="51.5074" lon="-0.1223">'
        '<tag k="amenity" v="pub"/><tag k="name" v="Embankment Pub"/></node>\n'
        # Large park on the Isle of Dogs (north bank, ~40,000 m2).
        '  <node id="10" lat="51.5025" lon="-0.0210"/>\n'
        '  <node id="11" lat="51.5025" lon="-0.0180"/>\n'
        '  <node id="12" lat="51.5045" lon="-0.0180"/>\n'
        '  <node id="13" lat="51.5045" lon="-0.0210"/>\n'
        '  <way id="100">'
        '<nd ref="10"/><nd ref="11"/><nd ref="12"/><nd ref="13"/><nd ref="10"/>'
        '<tag k="leisure" v="park"/><tag k="name" v="Canary Wharf Park"/></way>\n'
        "</osm>\n",
        encoding="utf-8",
    )
    schools_csv = tmp_path / "thames_schools.csv"
    schools_csv.write_text(
        "URN,School name,Latitude,Longitude,Overall effectiveness\n"
        "900001,Canary Wharf School,51.5035,-0.0195,1\n"
        "900002,Rotherhithe Primary,51.4945,-0.0440,2\n",
        encoding="utf-8",
    )

    table, _, places = build_neighbourhood_table(
        target_hexes=[rotherhithe, waterloo],
        council_tax_source=None,
        osm_path=osm_xml,
        ofsted_source=schools_csv,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=None,
        broadband_performance_source=None,
    )
    check_places(table, places)
    rows = {row["hex_h3"]: row for row in table.to_dataframe().iter_rows(named=True)}

    # Rotherhithe must pick same-bank Surrey Quays supermarket (~25 min) over
    # cross-Thames Canary Wharf (~79 min via Greenwich Foot Tunnel).
    assert 20 <= rows[rotherhithe]["supermarket_walk_mins"] <= 30
    # Same-bank Rotherhithe Primary (~20 min) beats cross-Thames Canary Wharf School.
    assert 15 <= rows[rotherhithe]["school_walk_mins"] <= 26
    # Gym across the river in Wapping must detour via Tower Bridge (>65 min).
    assert rows[rotherhithe]["gym_walk_mins"] > 65
    # Park across the river in Canary Wharf must detour via Greenwich Foot Tunnel.
    assert rows[rotherhithe]["park_walk_mins"] > 65
    # Only the same-bank Rotherhithe pub counts within 15 min (not Canary Wharf pub).
    assert rows[rotherhithe]["pubs_within_15_mins"] == 1
    # Embankment pub IS within 15 min of Waterloo via Golden Jubilee Bridges.
    assert rows[waterloo]["pubs_within_15_mins"] == 1


def test_thames_same_bank_postcode_and_borough_preference(tmp_path: Path) -> None:
    """Prefer same-bank postcodes so river-edge hexes keep their own borough."""
    rotherhithe = int("89194ad22cfffff", 16)
    greenwich_peninsula = int("89194ad2053ffff", 16)
    # Fallback cell on north bank near Wapping with only a south-bank postcode nearby.
    wapping = _hex(51.5043, -0.0558)

    onspd = tmp_path / "thames_onspd.csv"
    onspd.write_text(
        "pcds,lat,long,lad25cd,doterm\n"
        # North-bank E14 postcodes closer straight-line to Rotherhithe and GP.
        "E14 8AA,51.5022,-0.0255,E09000030,\n"
        "E14 9BB,51.5030,-0.0085,E09000030,\n"
        # Same-bank south postcodes slightly farther away on their own banks.
        "SE16 7CC,51.4985,-0.0365,E09000028,\n"
        "SE10 0DD,51.4980,0.0020,E09000011,\n"
        # Only postcode near Wapping is across the river in SE16 (~700 m south).
        "SE16 4EE,51.4980,-0.0558,E09000028,\n",
        encoding="utf-8",
    )

    table, _, _ = build_neighbourhood_table(
        target_hexes=[rotherhithe, greenwich_peninsula, wapping],
        council_tax_source=None,
        onspd_path=onspd,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=None,
        broadband_performance_source=None,
    )
    rows = {row["hex_h3"]: row for row in table.to_dataframe().iter_rows(named=True)}

    assert rows[rotherhithe]["outcode"] == "SE16"
    assert rows[rotherhithe]["borough_name"] == "Southwark"
    assert rows[greenwich_peninsula]["outcode"] == "SE10"
    assert rows[greenwich_peninsula]["borough_name"] == "Greenwich"
    # When no same-bank postcode exists in range, fall back to opposite bank.
    assert rows[wapping]["outcode"] == "SE16"
    assert rows[wapping]["borough_name"] == "Southwark"


def test_thames_nearest_rejects_over_range_and_worse_opposite_bank(
    tmp_path: Path,
) -> None:
    """Reject opposite-bank amenities beyond max range or worse than best."""
    # Case (a): Thamesmead (south bank) to Barking Riverside (north bank) is
    # about 1.8 km straight-line (< 5 km), but about 8.2 km via Woolwich Foot
    # Tunnel (> OSM_MAX_DIST_M), so the amenity must yield NO_DATA_U8.
    thamesmead = _hex(51.5030, 0.1150)
    # Case (b): Rotherhithe (south bank) has same-bank Surrey Quays (about
    # 1.5 km) visited before opposite-bank Canary Wharf (about 0.8 km
    # straight-line < best_dist, about 4.7 km via crossing > best_dist) in the
    # same spatial bucket, exercising the post-crossing best_dist rejection.
    rotherhithe = int("89194ad22cfffff", 16)

    osm_xml = tmp_path / "thames_reject.osm"
    osm_xml.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<osm version="0.6">\n'
        # Opposite-bank supermarket within 5 km straight-line of Thamesmead,
        # but > 5 km via crossing.
        '  <node id="1" lat="51.5190" lon="0.1150">'
        '<tag k="shop" v="supermarket"/><tag k="brand" v="Tesco"/>'
        '<tag k="name" v="Tesco Barking Riverside"/></node>\n'
        # Same-bank supermarket inserted BEFORE opposite-bank Canary Wharf.
        '  <node id="2" lat="51.4932" lon="-0.0478">'
        '<tag k="shop" v="supermarket"/><tag k="brand" v="Tesco"/>'
        '<tag k="name" v="Tesco Surrey Quays"/></node>\n'
        '  <node id="3" lat="51.5035" lon="-0.0195">'
        '<tag k="shop" v="supermarket"/><tag k="brand" v="Waitrose"/>'
        '<tag k="name" v="Waitrose Canary Wharf"/></node>\n'
        "</osm>\n",
        encoding="utf-8",
    )

    table, _, places = build_neighbourhood_table(
        target_hexes=[thamesmead, rotherhithe],
        council_tax_source=None,
        osm_path=osm_xml,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=None,
        broadband_performance_source=None,
    )
    check_places(table, places)
    rows = {row["hex_h3"]: row for row in table.to_dataframe().iter_rows(named=True)}

    assert rows[thamesmead]["supermarket_walk_mins"] == NO_DATA_U8
    assert 20 <= rows[rotherhithe]["supermarket_walk_mins"] <= 30

    # Verify _SpatialPointGrid.nearest directly so visit order is explicit.
    grid: nb_mod._SpatialPointGrid[str] = nb_mod._SpatialPointGrid(
        OSM_MAX_DIST_M, thames_aware=True
    )
    grid.add(51.5190, 0.1150, "barking_opp")
    assert grid.nearest(*h3.cell_to_latlng(f"{thamesmead:x}")) is None

    order_grid: nb_mod._SpatialPointGrid[str] = nb_mod._SpatialPointGrid(
        OSM_MAX_DIST_M, thames_aware=True
    )
    order_grid.add(51.4932, -0.0478, "surrey_quays_same")
    order_grid.add(51.5035, -0.0195, "canary_wharf_opp")
    assert len(order_grid._buckets) == 1
    nearest = order_grid.nearest(*h3.cell_to_latlng(f"{rotherhithe:x}"))
    assert nearest is not None
    dist_m, label = nearest
    assert label == "surrey_quays_same"
    assert 1_400.0 <= dist_m <= 1_600.0
