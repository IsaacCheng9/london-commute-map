"""Tests for the share of nearby land that is public green space."""

import math
from pathlib import Path

import pytest
from h3.api import basic_int as h3_int

from commute_etl.green_space import green_space_shares

CELL = h3_int.latlng_to_cell(51.5, -0.12, 9)
LAT, LON = h3_int.cell_to_latlng(CELL)
STREET = "highway=residential"
# South, north, west and east edges in metres from the middle of the area.
type Box = tuple[int, int, int, int]
ALL: Box = (-1000, 1000, -1000, 1000)
NORTH: Box = (0, 1000, -1000, 1000)
EAST: Box = (-1000, 1000, 0, 1000)


def _map(path: Path, *shapes: tuple[str, Box], street: bool = True) -> Path:
    """Write a street map of boxes with tags such as `leisure=park;name=A`.

    Draw a highway or coastline as a line from the south-west corner of its box
    to the north-east one.
    """
    if street:
        shapes = (*shapes, (STREET, (-10, 10, 0, 0)))
    nodes, ways = [], []
    for number, (tags, (south, north, west, east)) in enumerate(shapes, start=1):
        corners = [(south, west), (north, east)]
        if not tags.startswith(("highway", "natural=coastline")):
            corners = [(south, west), (south, east), (north, east), (north, west)]
        ids = [number * 10 + index for index in range(len(corners))]
        for node, (up, right) in zip(ids, corners, strict=True):
            lat = LAT + up / 111_195
            lon = LON + right / 111_195 / math.cos(math.radians(LAT))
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


@pytest.mark.parametrize(
    ("tags", "expected"),
    [
        ("leisure=park", 100),
        ("leisure=nature_reserve", 100),
        ("landuse=recreation_ground", 100),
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
        ("highway=track;foot=yes", True),
        ("highway=track;designation=public_bridleway", True),
        ("highway=track;designation=restricted_byway", True),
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


def test_unknown_differs_from_none(tmp_path: Path) -> None:
    """Return None off the edge of the street map, or with nothing but water."""
    assert _share(tmp_path) == 0
    assert _share(tmp_path, ("leisure=park", ALL), street=False) is None
    assert _share(tmp_path, ("natural=water", ALL)) is None


def test_no_areas(tmp_path: Path) -> None:
    """Return nothing for a map without areas."""
    assert green_space_shares(tmp_path / "missing.osm", []) == []
