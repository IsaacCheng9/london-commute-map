"""Test that each named place is the one behind its walking time."""

from __future__ import annotations

import gzip
from pathlib import Path

import pytest
from h3.api import basic_int as h3_int

from commute_etl.neighbourhood import (
    NO_DATA_U8,
    _distance_to_walk_mins,
    build_neighbourhood_snapshot,
)
from commute_etl.places import (
    PLACE_COLUMNS,
    SCHOOL_PHASES,
    Place,
    clean_name,
    osm_place,
    parse_places,
    read_matching_places,
    serialize_places,
)
from commute_etl.walks import haversine_m

_OSM = """<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
  <node id="1" lat="51.4600" lon="-0.1450"/>
  <node id="2" lat="51.4600" lon="-0.1400"/>
  <node id="3" lat="51.4630" lon="-0.1400"/>
  <node id="4" lat="51.4630" lon="-0.1450"/>
  <node id="5" lat="51.4700" lon="-0.1450"/>
  <node id="6" lat="51.4700" lon="-0.1400"/>
  <node id="7" lat="51.4730" lon="-0.1400"/>
  <node id="8" lat="51.4730" lon="-0.1450"/>
  <node id="20" lat="51.4618" lon="-0.1380">
    <tag k="shop" v="supermarket"/><tag k="brand" v="Demo Foods"/>
  </node>
  <node id="21" lat="51.4720" lon="-0.1380">
    <tag k="shop" v="supermarket"/><tag k="name" v="&lt;b&gt;Far&lt;/b&gt; Shop"/>
  </node>
  <node id="22" lat="51.4620" lon="-0.1370">
    <tag k="amenity" v="hospital"/>
  </node>
  <way id="100">
    <nd ref="1"/><nd ref="2"/><nd ref="3"/><nd ref="4"/><nd ref="1"/>
    <tag k="leisure" v="park"/><tag k="name" v="Test Common"/>
  </way>
  <way id="101">
    <nd ref="5"/><nd ref="6"/><nd ref="7"/><nd ref="8"/><nd ref="5"/>
    <tag k="leisure" v="park"/><tag k="operator" v="Some Council"/>
  </way>
</osm>
"""
_SCHOOLS = """URN,School name,Ofsted phase,Statutory lowest age,Latitude,Longitude,\
Latest OEIF overall effectiveness,Curriculum and teaching
1,Near Expected Primary,Primary,4,51.4616,-0.1420,NULL,Expected standard
2,Good Infants,Primary,4,51.4625,-0.1410,2,NULL
3,Top All-through,Secondary,4,51.4650,-0.1400,1,NULL
4,Good Sixth Form,Secondary,16,51.4617,-0.1425,2,NULL
5,Good Special,Special,5,51.4900,-0.1400,2,NULL
"""
_IN_PARK = h3_int.latlng_to_cell(51.4615, -0.1425, 9)
_IN_UNNAMED_PARK = h3_int.latlng_to_cell(51.4715, -0.1425, 9)
_OUTSIDE = h3_int.latlng_to_cell(51.4640, -0.1360, 9)
_FAR = h3_int.latlng_to_cell(51.6000, 0.2000, 9)


def _build(
    tmp_path: Path, format_version: int | None = None
) -> tuple[Path, Path, dict[int, dict[str, tuple[Place | None, int]]]]:
    """Build both files, then pair each place with its walking time."""
    osm = tmp_path / "london.osm"
    osm.write_text(_OSM, encoding="utf-8")
    ofsted = tmp_path / "ofsted.csv"
    ofsted.write_text(_SCHOOLS, encoding="utf-8")
    out, places_out = tmp_path / "neighbourhood.bin", tmp_path / "places.bin"
    table = build_neighbourhood_snapshot(
        out_path=out,
        places_out_path=places_out,
        target_hexes=[_IN_PARK, _IN_UNNAMED_PARK, _OUTSIDE, _FAR],
        osm_path=osm,
        ofsted_source=ofsted,
        council_tax_source=None,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=None,
        format_version=format_version,
    ).table
    columns = parse_places(places_out.read_bytes(), out.read_bytes())
    return (
        out,
        places_out,
        {
            cell: {
                name: (columns[name][row], getattr(table, name)[row])
                for name in PLACE_COLUMNS
            }
            for row, cell in enumerate(table.hex_h3_indices)
        },
    )


def _name(entry: tuple[Place | None, int]) -> str | None:
    return entry[0].name if entry[0] is not None else None


def test_every_named_place_gives_the_published_minutes(tmp_path: Path) -> None:
    """Recompute each walk from the stored place, not from the lookup."""
    _, _, areas = _build(tmp_path)
    checked = 0
    for cell, columns in areas.items():
        for name, (place, mins) in columns.items():
            assert (place is None) == (mins == NO_DATA_U8)
            # A park's minutes are to its edge, which the file leaves out.
            if place is not None and name != "park_walk_mins":
                lat, lon = h3_int.cell_to_latlng(cell)
                dist = haversine_m(lat, lon, place.lat, place.lon)
                assert _distance_to_walk_mins(dist) == mins
                checked += 1
    assert checked > 25
    assert all(entry == (None, NO_DATA_U8) for entry in areas[_FAR].values())


def test_names_come_from_the_right_source(tmp_path: Path) -> None:
    """Name the park around an area, and leave unnamed places blank."""
    _, _, areas = _build(tmp_path)
    park, mins = areas[_IN_PARK]["park_walk_mins"]
    assert park is not None and (park.name, mins) == ("Test Common", 0)
    # Never call a park by its council's name.
    assert _name(areas[_IN_UNNAMED_PARK]["park_walk_mins"]) == ""
    assert _name(areas[_IN_PARK]["supermarket_walk_mins"]) == "Demo Foods"
    assert _name(areas[_IN_UNNAMED_PARK]["supermarket_walk_mins"]) == (
        "<b>Far</b> Shop"
    )
    assert _name(areas[_IN_PARK]["hospital_walk_mins"]) == ""


def test_each_school_choice_names_its_own_school(tmp_path: Path) -> None:
    """Follow the minimum rating and type, and record each school's own."""
    _, _, areas = _build(tmp_path)
    schools = areas[_IN_PARK]
    expected = {
        "school_expected_primary_walk_mins": ("Near Expected Primary", 1, "Primary"),
        "school_good_primary_walk_mins": ("Good Infants", 2, "Primary"),
        "school_walk_mins": ("Good Sixth Form", 2, "Sixth form"),
        "school_good_secondary_walk_mins": ("Top All-through", 3, "All-through"),
        "school_outstanding_walk_mins": ("Top All-through", 3, "All-through"),
    }
    for column, (name, rating, phase) in expected.items():
        place, _ = schools[column]
        assert place is not None
        assert (place.name, place.detail % 4) == (name, rating), column
        assert SCHOOL_PHASES[place.detail // 4] == phase


def test_older_formats_leave_out_places_without_minutes(tmp_path: Path) -> None:
    """Drop the names of any walking time that the format cannot store."""
    _, _, areas = _build(tmp_path, format_version=2)
    assert _name(areas[_IN_PARK]["school_walk_mins"]) == "Good Sixth Form"
    assert areas[_IN_PARK]["school_outstanding_walk_mins"] == (None, NO_DATA_U8)


def test_clean_name_treats_text_as_untrusted() -> None:
    """Drop hidden characters and cut long names between characters."""
    assert clean_name("  Caf\u0065\u0301 \n\tGym\u202e\u200b\x00 ") == "Caf\u00e9 Gym"
    assert clean_name("\u200b") == clean_name(None) == ""
    assert clean_name("\u00e9" * 200) == "\u00e9" * 127
    assert osm_place(1, 2, {"name": "\u200b", "operator": "GLL"}).name == "GLL"


def test_places_file_rejects_other_builds_and_damage(tmp_path: Path) -> None:
    """Refuse a file from another build, and one that is cut or altered."""
    out, places_out, _ = _build(tmp_path)
    data, neighbourhood = places_out.read_bytes(), out.read_bytes()
    assert read_matching_places(out, places_out) == data
    with pytest.raises(ValueError, match="different neighbourhood.bin"):
        parse_places(data, neighbourhood + b"x")

    raw = gzip.decompress(data)
    for damaged in (
        data[:-20],
        data + b"x",
        b"not gzip",
        gzip.compress(raw[:-3]),
        gzip.compress(raw + b"x"),
        gzip.compress(b"XXXX" + raw[4:]),
        gzip.compress(raw[:20]),
        gzip.compress(bytes(17 * 1024 * 1024)),
        # Point the first area's park at a place that does not exist.
        gzip.compress(raw[:48] + b"\xff\xff" + raw[50:]),
    ):
        with pytest.raises(ValueError):
            parse_places(damaged, neighbourhood)

    places_out.write_bytes(data[:-20])
    assert read_matching_places(out, places_out) is None
    assert read_matching_places(out, tmp_path / "missing.bin") is None


def test_serialize_places_rejects_bad_columns() -> None:
    """Refuse columns of different lengths and more places than fit."""
    columns: dict[str, list[Place | None]] = {name: [None] for name in PLACE_COLUMNS}
    with pytest.raises(ValueError, match="differ in length"):
        serialize_places({**columns, "gp_walk_mins": []}, b"")
    many: list[Place | None] = [Place(51.0, i / 1000, "") for i in range(65_536)]
    with pytest.raises(ValueError, match="cannot index"):
        serialize_places(dict.fromkeys(PLACE_COLUMNS, many), b"")
