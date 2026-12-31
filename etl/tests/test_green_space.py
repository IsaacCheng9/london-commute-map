"""Tests for the share of nearby land that is public green space."""

import math
from pathlib import Path

import pytest
from h3.api import basic_int as h3_int

from commute_etl import green_space
from commute_etl.green_space import green_space_shares
from commute_etl.neighbourhood import NeighbourhoodSourceError

CELL = h3_int.latlng_to_cell(51.5, -0.12, 9)
LAT, LON = h3_int.cell_to_latlng(CELL)
STREET = "highway=residential"
# South, north, west and east edges in metres from the middle of the area.
type Box = tuple[int, int, int, int]
ALL: Box = (-1000, 1000, -1000, 1000)
NORTH: Box = (0, 1000, -1000, 1000)
EAST: Box = (-1000, 1000, 0, 1000)


def _map(
    path: Path,
    *shapes: tuple[str, Box],
    street: bool = True,
    centres: tuple[tuple[float, float], ...] = ((LAT, LON),),
) -> Path:
    """Write a street map of boxes with tags such as `leisure=park;name=A`.

    Draw a highway or coastline as a line from the south-west corner of its box
    to the north-east one. Repeat every shape around each centre.
    """
    if street:
        shapes = (*shapes, (STREET, (-10, 10, 0, 0)))
    nodes, ways = [], []
    drawn = [(centre, tags, box) for centre in centres for tags, box in shapes]
    for number, ((mid_lat, mid_lon), tags, box) in enumerate(drawn, start=1):
        south, north, west, east = box
        corners = [(south, west), (north, east)]
        if not tags.startswith(("highway", "natural=coastline")):
            corners = [(south, west), (south, east), (north, east), (north, west)]
        ids = [number * 10 + index for index in range(len(corners))]
        for node, (up, right) in zip(ids, corners, strict=True):
            lat = mid_lat + up / 111_195
            lon = mid_lon + right / 111_195 / math.cos(math.radians(mid_lat))
            nodes.append(f'<node id="{node}" lat="{lat}" lon="{lon}"/>')
        if len(ids) == 4:
            ids.append(ids[0])
        body = "".join(f'<nd ref="{node}"/>' for node in ids)
        for tag in tags.split(";"):
            key, value = tag.split("=")
            body += f'<tag k="{key}" v="{value}"/>'
        ways.append(f'<way id="{number}">{body}</way>')
    path.write_text(f'<osm version="0.6">{"".join((*nodes, *ways))}</osm>')
    return path


def _share(tmp_path: Path, *shapes: tuple[str, Box], street: bool = True) -> int | None:
    """Return the share for one area on a map of these shapes."""
    (share,) = green_space_shares(
        _map(tmp_path / "map.osm", *shapes, street=street), [CELL]
    )
    return share


def test_share_of_circle(tmp_path: Path) -> None:
    """Measure a circle of 900 metres, and count overlapping shapes once."""
    park = ("leisure=park", (-300, 300, -300, 300))
    expected = 100 * 600**2 / (math.pi * 900**2)
    assert _share(tmp_path, park) == pytest.approx(expected, abs=1)
    reserve = ("leisure=nature_reserve", (-300, 0, -300, 300))
    assert _share(tmp_path, park, reserve) == pytest.approx(expected, abs=1)
    path = ("highway=footway", (-300, 300, 0, 0))
    wood = ("natural=wood", park[1])
    assert _share(tmp_path, park, wood, path) == pytest.approx(expected, abs=1)
    assert _share(tmp_path, ("leisure=park", ALL)) == 100
    assert _share(tmp_path, ("leisure=park", (950, 1500, -900, 900))) == 0


@pytest.mark.parametrize(
    "tags",
    [
        "natural=water",
        "natural=wetland;wetland=mud",
        "natural=wetland;wetland=tidalflat",
    ],
)
def test_water_is_neither_green_nor_land(tmp_path: Path, tags: str) -> None:
    """Compare green space with the dry land only, even in a park's lake."""
    water, park = (tags, EAST), ("leisure=park", NORTH)
    assert _share(tmp_path, water) == 0
    assert _share(tmp_path, water, park) == pytest.approx(50, abs=2)
    # A park in a quarter of the circle covers half of its dry land.
    dry_park = ("leisure=park", (0, 1000, -1000, 0))
    assert _share(tmp_path, water, dry_park) == pytest.approx(50, abs=3)


# Edges end in 25 or 75, to fall between grid points. Swap south and north to
# draw a coastline southwards, with the sea to its west.
SEA_STARTS = "natural=coastline", (-1525, 1525, -25, -25)
SEA_ENDS = "natural=coastline", (1525, -1525, 475, 475)


@pytest.mark.parametrize(
    ("coastlines", "park", "expected"),
    [
        # A park on half of the dry land west of the sea.
        ([SEA_STARTS], (-25, 1025, -1025, -25), 50),
        ([SEA_STARTS], (-1025, 1025, -25, 1025), 0),
        # An estuary 500 metres wide leaves land on both sides.
        ([SEA_STARTS, SEA_ENDS], (-1025, 1025, 475, 1025), 27),
        # A park on half of an island, drawn anticlockwise, in the sea.
        (
            [
                ("natural=coastline", (-1525, 1525, -1525, -1525)),
                ("natural=coastline", (375, -325, -325, -325)),
                ("natural=coastline", (-325, 375, 325, 325)),
            ],
            (-325, 25, -325, 325),
            50,
        ),
        # The coastline is cut off halfway north, so the rest stays land.
        ([("natural=coastline", (-1525, -25, -25, -25))], (-25, 1025, -1025, 1025), 67),
        # Its start is cut off, so nothing is known to be sea.
        ([SEA_ENDS], ALL, 100),
        ([SEA_ENDS], (-1025, 1025, -1025, -25), 49),
        # One end is cut off, so only the part past the second start is sea.
        (
            [SEA_STARTS, ("natural=coastline", (-1525, 1525, 475, 475))],
            (-1025, 1025, -25, 475),
            41,
        ),
    ],
)
def test_sea_is_right_of_the_coastline(
    tmp_path: Path, coastlines: list[tuple[str, Box]], park: Box, expected: int
) -> None:
    """Leave out the sea, but never flood land where a coastline is cut off."""
    share = _share(tmp_path, *coastlines, ("leisure=park", park))
    assert share == pytest.approx(expected, abs=3)


def test_streets_in_the_sea_are_an_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Refuse a stray coastline inland, which would flood many areas."""
    # The end of each street marks nine points.
    monkeypatch.setattr(green_space, "_MAX_STREETS_IN_SEA", 9)
    streets = [(STREET, (up, up, 425, 425)) for up in (-425, 425)]
    # Streets on dry land or by inland water don't count.
    others = [
        (STREET, (-425, -425, -825, -825)),
        (STREET, (425, 425, -825, -825)),
        ("natural=water", (325, 525, -925, -725)),
    ]
    assert _share(tmp_path, SEA_STARTS, *others, streets[0], street=False) == 0
    with pytest.raises(NeighbourhoodSourceError, match="puts 18 points"):
        _share(tmp_path, SEA_STARTS, *streets, street=False)


def test_park_in_two_parts_with_a_hole(tmp_path: Path) -> None:
    """Count every part of a park drawn as a relation, but not its holes."""
    # Leave a small south part, and a large north part with a hole in it.
    parts = ((-625, -325, -325, 325), (25, 625, -525, 525), (125, 525, -425, 425))
    path = _map(tmp_path / "map.osm", *(("note=outline", box) for box in parts))
    members = "".join(
        f'<member type="way" ref="{way}" role="{role}"/>'
        for way, role in ((1, "outer"), (2, "outer"), (3, "inner"))
    )
    relation = (
        f'<relation id="1">{members}<tag k="type" v="multipolygon"/>'
        '<tag k="leisure" v="park"/></relation></osm>'
    )
    path.write_text(path.read_text().replace("</osm>", relation))
    green = 300 * 650 + 600 * 1050 - 400 * 850
    (share,) = green_space_shares(path, [CELL])
    assert share == pytest.approx(100 * green / (math.pi * 900**2), abs=1)


def test_same_share_at_different_latitudes(tmp_path: Path) -> None:
    """Allow for lines of longitude being closer together further north."""
    cells = [h3_int.latlng_to_cell(lat, -0.12, 9) for lat in (45, 50, 55)]
    centres = tuple(h3_int.cell_to_latlng(cell) for cell in cells)
    strip = ("leisure=park", (-1000, 1000, -525, 525))
    shares = green_space_shares(
        _map(tmp_path / "map.osm", strip, centres=centres), cells
    )
    assert shares == pytest.approx([70, 70, 70], abs=2)


@pytest.mark.parametrize(
    ("tags", "expected"),
    [
        ("leisure=park", 100),
        ("leisure=nature_reserve", 100),
        ("landuse=recreation_ground", 100),
        ("landuse=village_green", 100),
        ("landuse=common", 100),
        ("leisure=common", 100),
        ("landuse=forest;designation=common", 100),
        ("leisure=garden;access=yes", 100),
        ("leisure=garden", 0),
        ("leisure=park;access=private", 0),
        ("landuse=recreation_ground;leisure=sports_centre", 0),
        ("landuse=meadow", 0),
        ("landuse=farmland", 0),
        ("landuse=grass", 0),
        ("landuse=cemetery", 0),
        ("natural=wood", 0),
    ],
)
def test_kinds_of_land(tmp_path: Path, tags: str, expected: int) -> None:
    """Count land that anyone can use, and leave out the rest."""
    assert _share(tmp_path, (tags, ALL)) == expected


@pytest.mark.parametrize(
    "tags",
    ["leisure=golf_course", "amenity=school", "leisure=garden;access=customers"],
)
def test_closed_land_inside_a_park(tmp_path: Path, tags: str) -> None:
    """Leave out a golf course, school or ticketed garden drawn over a park."""
    share = _share(tmp_path, ("leisure=park", ALL), (tags, NORTH))
    assert share == pytest.approx(50, abs=3)


@pytest.mark.parametrize(
    ("path", "is_open"),
    [
        ("highway=footway", True),
        ("highway=path", True),
        ("highway=bridleway", True),
        ("highway=cycleway", True),
        ("highway=steps", True),
        ("highway=track;foot=yes", True),
        ("highway=track;designation=public_bridleway", True),
        ("highway=track;designation=restricted_byway", True),
        ("highway=track;designation=byway_open_to_all_traffic", True),
        ("highway=path;access=private;foot=permissive", True),
        ("highway=residential;foot=yes", False),
        ("highway=track", False),
        ("highway=path;access=private", False),
        ("highway=footway;foot=no", False),
    ],
)
def test_woods_count_beside_public_paths(
    tmp_path: Path, path: str, is_open: bool
) -> None:
    """Count a strip of wood about 150 metres wide along a public path."""
    share = _share(tmp_path, ("natural=wood", ALL), (path, (-1000, 1000, 0, 0)))
    strip = 100 * 150 * 1800 / (math.pi * 900**2)
    assert share == (pytest.approx(strip, abs=2) if is_open else 0)


@pytest.mark.parametrize(
    "tags",
    [
        "landuse=forest",
        "natural=wood",
        "natural=heath",
        "natural=scrub",
        "natural=grassland",
    ],
)
def test_wild_land_counts_only_beside_a_path(tmp_path: Path, tags: str) -> None:
    """Treat every kind of wild land like woods."""
    path = ("highway=footway", (-1000, 1000, 0, 0))
    assert _share(tmp_path, (tags, ALL)) == 0
    assert _share(tmp_path, (tags, ALL), path) == pytest.approx(10.6, abs=2)


def test_unknown_differs_from_none(tmp_path: Path) -> None:
    """Return None off the edge of the street map, or with nothing but water."""
    assert _share(tmp_path) == 0
    assert _share(tmp_path, ("leisure=park", ALL), street=False) is None
    assert _share(tmp_path, ("natural=water", ALL)) is None


def test_no_areas(tmp_path: Path) -> None:
    """Return nothing for a map without areas."""
    assert green_space_shares(tmp_path / "missing.osm", []) == []
