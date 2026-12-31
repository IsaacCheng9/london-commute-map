"""Test that each named place is the one behind its walking time."""

from __future__ import annotations

import gzip
import hashlib
import struct
from pathlib import Path

import pytest
from conftest import nearest_place
from h3.api import basic_int as h3_int

from commute_etl.neighbourhood import (
    NO_DATA_U8,
    _distance_to_walk_mins,
    _point_in_ring,
    _SpatialPointGrid,
    build_neighbourhood_snapshot,
    build_neighbourhood_table,
    check_places,
    parse_neighbourhood_binary,
)
from commute_etl.places import (
    PLACE_COLUMNS,
    SCHOOL_PHASES,
    Place,
    PlaceTable,
    clean_name,
    osm_place,
    parse_places,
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
    <tag k="shop" v="supermarket"/><tag k="brand" v="Aldi"/>
  </node>
  <node id="21" lat="51.4720" lon="-0.1380">
    <tag k="shop" v="supermarket"/><tag k="brand" v="Tesco"/>
    <tag k="name" v="&lt;b&gt;Far&lt;/b&gt; Shop"/>
  </node>
  <node id="23" lat="51.4616" lon="-0.1400">
    <tag k="shop" v="supermarket"/><tag k="name" v="Corner Foods"/>
  </node>
  <node id="22" lat="51.4620" lon="-0.1370">
    <tag k="leisure" v="fitness_centre"/>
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
type _Ring = list[tuple[float, float]]
# Open to the east, so that the middle of its bounding box is outside.
_CURVED: _Ring = [
    (51.495, -0.108),
    (51.495, -0.092),
    (51.497, -0.092),
    (51.497, -0.104),
    (51.503, -0.104),
    (51.503, -0.092),
    (51.505, -0.092),
    (51.505, -0.108),
]
_IN_PARK = h3_int.latlng_to_cell(51.4615, -0.1425, 9)
_IN_UNNAMED_PARK = h3_int.latlng_to_cell(51.4715, -0.1425, 9)
_OUTSIDE = h3_int.latlng_to_cell(51.4640, -0.1360, 9)
_AT_PARK = h3_int.latlng_to_cell(51.5, -0.1, 9)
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
    places = parse_places(places_out.read_bytes(), out.read_bytes())
    return (
        out,
        places_out,
        {
            cell: {
                name: (nearest_place(table, places, name, row), mins[row])
                for name in PLACE_COLUMNS
                for mins in (getattr(table, name),)
            }
            for row, cell in enumerate(table.hex_h3_indices)
        },
    )


def _write_parks(path: Path, parks: list[tuple[str, list[_Ring]]]) -> Path:
    """Write named parks, each an outer ring followed by any holes."""
    nodes: list[str] = []
    ways: list[str] = []
    relations: list[str] = []
    for name, rings in parks:
        members: list[str] = []
        for ring in rings:
            ids = range(len(nodes) + 1, len(nodes) + len(ring) + 1)
            nodes += [
                f'<node id="{i}" lat="{lat}" lon="{lon}"/>'
                for i, (lat, lon) in zip(ids, ring, strict=True)
            ]
            refs = "".join(f'<nd ref="{i}"/>' for i in (*ids, ids[0]))
            ways.append(f'<way id="{len(ways) + 1}">{refs}</way>')
            role = "inner" if members else "outer"
            members.append(f'<member type="way" ref="{len(ways)}" role="{role}"/>')
        relations.append(
            f'<relation id="{len(relations) + 1}">{"".join(members)}'
            '<tag k="type" v="multipolygon"/><tag k="leisure" v="park"/>'
            f'<tag k="name" v="{name}"/></relation>'
        )
    body = "".join((*nodes, *ways, *relations))
    path.write_text(f'<osm version="0.6">{body}</osm>', encoding="utf-8")
    return path


def _square(half: float, lat: float = 51.5, lon: float = -0.1) -> _Ring:
    """Return a ring reaching `half` degrees of latitude from its centre."""
    return [
        (lat + y * half, lon + x * half * 1.6)
        for y, x in ((-1, -1), (-1, 1), (1, 1), (1, -1))
    ]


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
    # The corner shop is nearer, though OSM calls it a supermarket too.
    assert _name(areas[_IN_PARK]["supermarket_walk_mins"]) == "Aldi"
    assert _name(areas[_IN_PARK]["convenience_walk_mins"]) == "Corner Foods"
    assert _name(areas[_IN_UNNAMED_PARK]["supermarket_walk_mins"]) == (
        "<b>Far</b> Shop"
    )
    assert _name(areas[_IN_PARK]["gym_walk_mins"]) == ""


@pytest.mark.parametrize(
    ("rings", "holes"),
    [
        pytest.param([_CURVED], [], id="curved"),
        pytest.param([_square(0.005), _square(0.003)], [_square(0.003)], id="hole"),
        pytest.param(
            [_CURVED, _square(0.0009, lon=-0.106)],
            [_square(0.0009, lon=-0.106)],
            id="curved-with-hole",
        ),
    ],
)
def test_park_pin_is_in_the_park(
    tmp_path: Path, rings: list[_Ring], holes: list[_Ring]
) -> None:
    """Store a point outside every hole, however the park is shaped."""
    out, places_out = tmp_path / "neighbourhood.bin", tmp_path / "places.bin"
    build_neighbourhood_snapshot(
        out_path=out,
        places_out_path=places_out,
        target_hexes=[_AT_PARK],
        osm_path=_write_parks(tmp_path / "parks.osm", [("Test Common", rings)]),
        council_tax_source=None,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=None,
    )
    places = parse_places(places_out.read_bytes(), out.read_bytes())
    [[(_, park)]] = places.parks
    assert park.name == "Test Common"
    assert _point_in_ring(park.lat, park.lon, rings[0])
    assert not any(_point_in_ring(park.lat, park.lon, hole) for hole in holes)


@pytest.mark.parametrize("named_first", [True, False])
def test_named_park_wins_where_parks_overlap(tmp_path: Path, named_first: bool) -> None:
    """Prefer the name, whichever park the map lists first."""
    named = ("Test Common", [_square(0.005)])
    field = ("", [_square(0.003, 51.499)])
    parks = [named, field] if named_first else [field, named]
    osm = _write_parks(tmp_path / "parks.osm", parks)
    table, _, places = build_neighbourhood_table(
        target_hexes=[_AT_PARK],
        osm_path=osm,
        council_tax_source=None,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=None,
    )
    # The other one is the same ground, so don't list it as an alternative.
    [[(_, park)]] = places.parks
    # The field takes the name too, so check whose pin it is.
    assert (park.name, park.lat) == ("Test Common", pytest.approx(51.5))
    assert table.park_walk_mins == (0,)
    # Neither park has the middle of the other, so these are two parks.
    beside = ("", [_square(0.0045, 51.4945)])
    both = _parks(tmp_path, [named, beside] if named_first else [beside, named])
    assert both == [(0, "Test Common"), (0, "")]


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


def _parks(tmp_path: Path, parks: list[tuple[str, list[_Ring]]]) -> list[tuple]:
    """Return the minutes to and names of the parks nearest to `_AT_PARK`."""
    _, _, places = build_neighbourhood_table(
        target_hexes=[_AT_PARK],
        osm_path=_write_parks(tmp_path / "parks.osm", parks),
        council_tax_source=None,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=None,
    )
    return [(mins, park.name) for mins, park in places.parks[0]]


def test_three_parks_are_nearest_first(tmp_path: Path) -> None:
    """Take the three nearest of five, starting with the one around the area."""
    lats = {"Far": 51.53, "Third": 51.52, "Here": 51.5, "Second": 51.51, "Off": 51.6}
    parks = [(name, [_square(0.002, lat)]) for name, lat in lats.items()]
    nearest = _parks(tmp_path, parks)
    assert [name for _, name in nearest] == ["Here", "Second", "Third"]
    mins = [mins for mins, _ in nearest]
    assert mins[0] == 0 < mins[1] < mins[2]
    # Parks over 5 km away leave a gap.
    assert len(_parks(tmp_path, [parks[2], parks[4]])) == 1


def test_one_park_has_a_name_if_any_in_reach_does(tmp_path: Path) -> None:
    """Swap the third unnamed park for a further one that people can look up."""
    lats = (51.5, 51.51, 51.515, 51.52)
    unnamed = [("", [_square(0.002, lat)]) for lat in lats]
    nearest = _parks(tmp_path, unnamed)
    assert [name for _, name in nearest] == ["", "", ""]
    # Without a name to offer, a further park must not take third place.
    assert nearest == _parks(tmp_path, unnamed[:3])
    named = [
        (name, [_square(0.002, lat)]) for name, lat in (("B", 51.53), ("A", 51.525))
    ]
    *first, (mins, name) = _parks(tmp_path, [*unnamed, *named])
    assert (first, name) == (nearest[:2], "A")
    assert mins > nearest[2][0]
    # Keep the nearest three when one of them has a name already.
    second = [unnamed[0], ("Second", unnamed[1][1]), *unnamed[2:], *named]
    assert [name for _, name in _parks(tmp_path, second)] == ["", "Second", ""]


@pytest.mark.parametrize(
    ("parks", "expected"),
    [
        pytest.param(
            [("Common", [_square(0.002), _square(0.002, 51.51)])], 1, id="parts"
        ),
        pytest.param(
            [("", [_square(0.002), _square(0.002, 51.51)])], 1, id="unnamed-parts"
        ),
        pytest.param(
            [("St Ann's", [_square(0.002)]), ("St Anns", [_square(0.002, 51.52)])],
            1,
            id="one-name-2-km-apart",
        ),
        pytest.param(
            [("Green", [_square(0.002)]), ("Green", [_square(0.002, 51.535)])],
            2,
            id="one-name-4-km-apart",
        ),
        pytest.param(
            [("Common", [_square(0.005)]), ("", [_square(0.002, 51.502)])],
            1,
            id="unnamed-inside",
        ),
        pytest.param(
            [
                ("Common", [_square(0.005)]),
                ("Common Cricket Ground", [_square(0.002, 51.502)]),
            ],
            1,
            id="named-after-the-park-around-it",
        ),
        pytest.param(
            [("Common", [_square(0.005)]), ("Wood", [_square(0.002, 51.502)])],
            2,
            id="own-name-inside",
        ),
        pytest.param(
            [("Common", [_square(0.002)]), ("", [_square(0.002, 51.504)])],
            2,
            id="unnamed-next-door",
        ),
    ],
)
def test_one_park_is_listed_once(
    tmp_path: Path, parks: list[tuple[str, list[_Ring]]], expected: int
) -> None:
    """Join the outlines of one park, but not two parks."""
    assert len(_parks(tmp_path, parks)) == expected


def test_unnamed_park_takes_the_name_of_its_closest_copy(tmp_path: Path) -> None:
    """Say which park a nearer field is in, keeping the field's own minutes."""
    # The field touches the area, but the middle of its common is further.
    field = ("", [_square(0.002, 51.504)])
    common = ("Common", [_square(0.004, 51.508)])
    [(mins, name)] = _parks(tmp_path, [field, common])
    assert (mins, name) == (_parks(tmp_path, [field])[0][0], "Common")
    assert mins < _parks(tmp_path, [common])[0][0]
    # A second field of the common is the same park, so it isn't listed too.
    second = ("", [_square(0.0015, 51.5055, -0.105)])
    assert len(_parks(tmp_path, [field, second])) == 2
    assert _parks(tmp_path, [field, second, common]) == [(mins, "Common")]
    # The outline with no name has two named parks in it.
    around = ("", [_square(0.02, 51.525)])
    inside = [("Far", [_square(0.002, 51.54)]), ("Near", [_square(0.002, 51.53)])]
    assert _parks(tmp_path, [around, *inside])[0][1] == "Near"


def test_unnamed_park_keeps_its_own_pin(tmp_path: Path) -> None:
    """Borrow only a name, so that the link still leads to the nearest part."""
    parks = [("", [_square(0.002, 51.504)]), ("Common", [_square(0.004, 51.508)])]
    _, _, places = build_neighbourhood_table(
        target_hexes=[_AT_PARK],
        osm_path=_write_parks(tmp_path / "parks.osm", parks),
        council_tax_source=None,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=None,
    )
    [[(_, park)]] = places.parks
    assert park.name == "Common"
    assert park.lat == pytest.approx(51.504)


def test_nearest_of_each_agrees_with_the_nearest() -> None:
    """Put the same one first when two parks share their nearest edge point."""
    grid: _SpatialPointGrid[str] = _SpatialPointGrid(5_000)
    # Common is seen first, at a further point, but is the last at the shared one.
    for lat, park in ((51.51, "Common"), (51.505, "Field"), (51.505, "Common")):
        grid.add(lat, -0.1, park)
    nearest = grid.nearest(51.5, -0.1)
    assert nearest is not None and nearest[1] == "Common"
    dist = nearest[0]
    assert grid.nearest_each(51.5, -0.1) == [("Common", dist), ("Field", dist)]


def test_walk_is_the_same_from_the_file(tmp_path: Path) -> None:
    """Measure to where the file says a shop is, not to its exact centre."""
    # The building's centre is 51.499772525. That is 3 minutes away, but 2 from
    # the 7 decimals that the file keeps.
    corners = (
        (51.4996725, -0.1001),
        (51.4996725, -0.0999),
        (51.4998725, -0.0999),
        (51.4998726, -0.1001),
    )
    nodes = "".join(
        f'<node id="{i}" lat="{lat}" lon="{lon}"/>'
        for i, (lat, lon) in enumerate(corners, start=1)
    )
    refs = "".join(f'<nd ref="{i}"/>' for i in (1, 2, 3, 4, 1))
    osm = tmp_path / "shop.osm"
    osm.write_text(
        f'<osm version="0.6">{nodes}<way id="1">{refs}<tag k="building" v="yes"/>'
        '<tag k="shop" v="supermarket"/><tag k="brand" v="Aldi"/></way></osm>',
        encoding="utf-8",
    )
    out, places_out = tmp_path / "neighbourhood.bin", tmp_path / "places.bin"
    table = build_neighbourhood_snapshot(
        out_path=out,
        places_out_path=places_out,
        target_hexes=[_AT_PARK],
        osm_path=osm,
        council_tax_source=None,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=None,
    ).table
    assert table.supermarket_walk_mins == (2,)
    check_places(table, parse_places(places_out.read_bytes(), out.read_bytes()))


def test_file_keeps_kinds_order_and_exact_places() -> None:
    """Read back every place, with the nearest of several at one point first."""
    old = Place(51.50000004, -0.1, "First In The List", 6).rounded()
    new = Place(51.5, -0.1, "Last In The List", 5)
    shop = Place(51.4999999, -0.1000001, "Shop")
    park = Place(51.6, -0.2, "Park")
    table = PlaceTable(
        {
            **{name: [] for name in PLACE_COLUMNS if name != "park_walk_mins"},
            "school_walk_mins": [old],
            "school_expected_walk_mins": [old, new],
            "gym_walk_mins": [shop],
            "convenience_walk_mins": [shop],
        },
        [[(0, park), (12, park._replace(name=""))], []],
    )
    data = serialize_places(table, b"")
    assert parse_places(data, b"") == table
    raw = gzip.decompress(data)
    # The website takes the first at one point, which is today's nearest.
    assert raw.index(b"Last In") < raw.index(b"First In")


def test_places_must_give_the_published_minutes(tmp_path: Path) -> None:
    """Refuse places that would contradict the figure they explain."""
    out, places_out, _ = _build(tmp_path)
    places = parse_places(places_out.read_bytes(), out.read_bytes())
    table = parse_neighbourhood_binary(out.read_bytes())
    check_places(table, places)
    # An older file has no kinds, but it still needs every area.
    older = PlaceTable({}, [[]] * table.num_hexes)
    check_places(table, older)
    for whole in (places, older):
        for parks in (whole.parks[:-1], [*whole.parks, []]):
            with pytest.raises(ValueError, match=f"{len(parks)} areas, not 4"):
                check_places(table, whole._replace(parks=parks))
    row = next(row for row, parks in enumerate(places.parks) if len(parks) > 1)
    first, second = places.parks[row]
    late, early = (9, second[1]), (5, second[1])
    for parks in ([second, first], [first, late, early], []):
        changed = [*places.parks]
        changed[row] = parks
        with pytest.raises(ValueError, match="has parks"):
            check_places(table, places._replace(parks=changed))
    here = Place(*h3_int.cell_to_latlng(table.hex_h3_indices[0]))
    for name, kind in places.kinds.items():
        kinds = {**places.kinds, name: [*kind, here]}
        with pytest.raises(ValueError, match=f"another {name}: 0"):
            check_places(table, places._replace(kinds=kinds))


@pytest.mark.parametrize(("version", "num_columns"), [(1, 14), (2, 15)])
def test_accepts_files_with_one_place_each(version: int, num_columns: int) -> None:
    """Check a published older file, so that a refresh can keep it."""

    def pack(first: int, version: int = version) -> bytes:
        digest = hashlib.sha256(b"").digest()
        header = struct.pack("<4sHHII32s", b"LCMP", version, 0, 1, 1, digest)
        indexes = struct.pack(f"<{num_columns}H", first, *(0,) * (num_columns - 1))
        return gzip.compress(header + indexes + struct.pack("<iiB", 1, 2, 0) + b"\1A")

    assert parse_places(pack(1), b"") == PlaceTable({}, [[]])
    with pytest.raises(ValueError, match="does not have"):
        parse_places(pack(2), b"")
    # A version that nobody has written yet could mean anything.
    with pytest.raises(ValueError, match="v4"):
        parse_places(pack(1, version=4), b"")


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


def test_serialize_places_rejects_too_many() -> None:
    """Refuse more places than an area can refer to."""
    many = [Place(51.0, i / 1000, "") for i in range(65_536)]
    with pytest.raises(ValueError, match="cannot index"):
        serialize_places(PlaceTable({"gym_walk_mins": many}, []), b"")
