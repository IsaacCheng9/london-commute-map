"""Tests for the drives to stations outside London."""

from pathlib import Path

import h3
import polars as pl
import pytest

from commute_etl.drives import find_car_parks, write_drives
from commute_etl.roads import drive_directions, drive_speed_kmh
from commute_etl.walks import Station, extract_walk_graph, read_walks_bin

# Hatfield, Welwyn North and Kings Cross.
HATFIELD = (51.7638, -0.2155)
WELWYN = (51.8235, -0.1922)
KINGS_CROSS = (51.5308, -0.1238)


@pytest.mark.parametrize(
    ("tags", "built_up", "expected"),
    [
        ({"highway": "motorway", "maxspeed": "70 mph"}, False, 84.0),
        ({"highway": "trunk", "maxspeed": "70 mph"}, False, 70.0),
        ({"highway": "primary", "maxspeed": "30 mph"}, False, 25.0),
        ({"highway": "secondary"}, True, 25.0),
        ({"highway": "secondary"}, False, 66.0),
        ({"highway": "tertiary", "maxspeed": "national"}, False, 66.0),
        ({"highway": "tertiary", "maxspeed": "10 mph"}, False, 18.0),
        ({"highway": "unclassified", "maxspeed": "60 mph"}, False, 37.0),
        ({"highway": "residential", "maxspeed": "20 mph"}, True, 18.0),
        ({"highway": "service"}, True, 15.0),
        ({"highway": "service", "access": "private"}, True, None),
        ({"highway": "residential", "motor_vehicle": "no"}, True, None),
        ({"highway": "service", "access": "no", "bus": "yes"}, True, None),
        ({"highway": "primary", "access": "no", "motorcar": "yes"}, True, 25.0),
        ({"highway": "trunk", "toll": "yes", "bridge": "yes"}, True, None),
        ({"highway": "trunk", "toll": "yes", "tunnel": "yes"}, True, None),
        # This only leads to a toll, and the next is free.
        ({"highway": "trunk", "toll": "yes", "bridge": "no"}, True, 25.0),
        ({"highway": "trunk", "bridge": "yes"}, True, 25.0),
        ({"highway": "busway"}, True, None),
        ({"highway": "cycleway"}, True, None),
        ({"highway": "track"}, False, None),
        ({}, False, None),
    ],
)
def test_drive_speed(
    tags: dict[str, str], built_up: bool, expected: float | None
) -> None:
    """Follow the limit, the road type and who may use the road."""
    assert drive_speed_kmh(tags, built_up) == expected


@pytest.mark.parametrize(
    ("tags", "expected"),
    [
        ({}, (True, True)),
        ({"oneway": "yes"}, (True, False)),
        ({"oneway": "-1"}, (False, True)),
        ({"junction": "roundabout"}, (True, False)),
        ({"highway": "motorway"}, (True, False)),
        ({"highway": "motorway", "oneway": "no"}, (True, True)),
        # Contraflow cycling does not let cars through.
        ({"oneway": "yes", "oneway:bicycle": "no"}, (True, False)),
    ],
)
def test_drive_directions(tags: dict[str, str], expected: tuple[bool, bool]) -> None:
    """Read one-way roads, including those that are one-way without a tag."""
    assert drive_directions(tags) == expected


def _write_town(
    path: Path,
    parking: str = "",
    metres: float = 56,
    *,
    as_way: bool = False,
    road: str = "",
) -> Path:
    """Write a street going north from Hatfield, with two car parks.

    The second car park is 10 m further away, and a third, at King's Cross,
    must not count. `as_way` draws the first as an outline, and `road` adds a
    road with no mapped limit along the street.
    """
    lat, lon = HATFIELD
    nodes = "".join(
        f'<node id="{i}" lat="{lat + i * 0.001:.6f}" lon="{lon}"/>'
        for i in range(1, 31)
    )
    refs = "".join(f'<nd ref="{i}"/>' for i in range(1, 31))
    tags = f'<tag k="amenity" v="parking"/>{parking}'
    outline = f'<way id="2"><nd ref="98"/><nd ref="1"/>{tags}</way>'
    path.write_text(
        f'<osm version="0.6">{nodes}'
        f'<node id="98" lat="{lat + metres / 111_195}" lon="{lon}">'
        f"{'' if as_way else tags}</node>"
        f'<node id="99" lat="{lat + (metres + 10) / 111_195}" lon="{lon}">'
        f"{tags}</node>"
        f'<node id="97" lat="{KINGS_CROSS[0]}" lon="{KINGS_CROSS[1]}">{tags}</node>'
        f'<way id="1">{refs}<tag k="highway" v="residential"/>'
        f'<tag k="maxspeed" v="30 mph"/></way>{outline if as_way else ""}'
        f'<way id="3">{refs}<tag k="highway" v="{road}"/></way></osm>',
        encoding="utf-8",
    )
    return path


@pytest.mark.parametrize(
    ("parking", "metres", "as_way", "found"),
    [
        ("", 140, False, True),
        ("", 160, False, False),
        ("", 40, True, True),
        ('<tag k="access" v="customers"/>', 40, False, True),
        # Probably a shop's or a pub's.
        ('<tag k="access" v="customers"/>', 60, False, False),
        ('<tag k="access" v="private"/>', 40, False, False),
        ('<tag k="parking" v="street_side"/>', 40, False, False),
    ],
)
def test_find_car_parks(
    tmp_path: Path, parking: str, metres: float, as_way: bool, found: bool
) -> None:
    """Find the nearest public car park to stations outside London only."""
    osm = _write_town(tmp_path / "town.osm", parking, metres, as_way=as_way)
    stations = [
        Station(0, *KINGS_CROSS),
        Station(1, *HATFIELD),
        Station(2, *WELWYN),
    ]

    car_parks, home_cells = find_car_parks([osm], stations)

    assert list(car_parks) == ([1] if found else [])
    if found:
        nearest = HATFIELD[0] + metres / 111_195
        assert car_parks[1].lat == pytest.approx(nearest, abs=1e-6)
    assert h3.latlng_to_cell(HATFIELD[0] + 0.001, HATFIELD[1], 9) in home_cells


@pytest.mark.parametrize(
    ("road", "expected"),
    [
        # 3.2 km at 22 km/h is 9 minutes, plus the 5 to park and walk in.
        ("", 14),
        # Beside homes this counts as 30 mph, so 25 km/h. At 66 it would take 8.
        ("secondary", 13),
    ],
)
def test_write_drives(tmp_path: Path, road: str, expected: int) -> None:
    """Give a station with a car park times from 5 to 20 minutes, and others none."""
    osm = _write_town(tmp_path / "town.osm", road=road)
    stations = tmp_path / "stations.csv"
    pl.DataFrame(
        [(0, *KINGS_CROSS), (1, *HATFIELD), (2, *WELWYN)],
        schema=["station_id", "lat", "lon"],
        orient="row",
    ).write_csv(stations)

    table = write_drives([osm], stations, tmp_path / "h3_drives.bin")

    assert read_walks_bin(tmp_path / "h3_drives.bin") == table
    assert table.num_stations == 3
    assert table.station_edges(0) == table.station_edges(2) == []
    mins = dict(table.station_edges(1))
    far = h3.str_to_int(h3.latlng_to_cell(HATFIELD[0] + 0.029, HATFIELD[1], 9))
    assert mins[far] == expected
    assert min(mins.values()) >= 5


def test_drives_follow_one_way_streets_towards_the_station(tmp_path: Path) -> None:
    """Time the drive from home, so a street leading away from it is no use."""
    path = tmp_path / "oneway.osm"
    path.write_text(
        '<osm version="0.6"><node id="1" lat="51.80" lon="-0.2"/>'
        '<node id="2" lat="51.81" lon="-0.2"/><way id="1"><nd ref="1"/>'
        '<nd ref="2"/><tag k="highway" v="primary"/>'
        '<tag k="oneway" v="yes"/></way></osm>',
        encoding="utf-8",
    )
    graph = extract_walk_graph(path, access_mode="drive")
    # Searching outward from the second point must reach the first.
    assert list(graph.offsets) == [0, 0, 1]
    assert list(graph.neighbours) == [0]
    # Without homes nearby, an unmapped limit is 60 mph.
    assert graph.secs[0] == pytest.approx(1112 / (66 / 3.6), rel=0.01)
