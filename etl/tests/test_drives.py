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


def _write_town(path: Path, parking: str = "", metres: float = 56) -> Path:
    """Write streets going north from Hatfield, with a car park by the station."""
    lat, lon = HATFIELD
    nodes = "".join(
        f'<node id="{i}" lat="{lat + i * 0.001:.6f}" lon="{lon}"/>'
        for i in range(1, 31)
    )
    refs = "".join(f'<nd ref="{i}"/>' for i in range(1, 31))
    path.write_text(
        f'<osm version="0.6">{nodes}'
        f'<node id="99" lat="{lat + metres / 111_195}" lon="{lon}">'
        f'<tag k="amenity" v="parking"/>{parking}</node>'
        f'<way id="1">{refs}<tag k="highway" v="residential"/>'
        '<tag k="maxspeed" v="30 mph"/></way></osm>',
        encoding="utf-8",
    )
    return path


@pytest.mark.parametrize(
    ("parking", "metres", "found"),
    [
        ("", 280, True),
        ("", 320, False),
        ('<tag k="access" v="customers"/>', 40, True),
        # Probably a shop's or a pub's.
        ('<tag k="access" v="customers"/>', 60, False),
        ('<tag k="access" v="private"/>', 40, False),
        ('<tag k="parking" v="street_side"/>', 40, False),
    ],
)
def test_find_car_parks(
    tmp_path: Path, parking: str, metres: float, found: bool
) -> None:
    """Find public car parks near stations outside London only."""
    osm = _write_town(tmp_path / "town.osm", parking, metres)
    stations = [
        Station(0, *KINGS_CROSS),
        Station(1, *HATFIELD),
        Station(2, *WELWYN),
    ]

    car_parks, home_cells = find_car_parks([osm], stations)

    assert list(car_parks) == ([1] if found else [])
    if found:
        assert car_parks[1].lat == pytest.approx(HATFIELD[0] + metres / 111_195)
    assert h3.latlng_to_cell(HATFIELD[0] + 0.001, HATFIELD[1], 9) in home_cells


def test_write_drives(tmp_path: Path) -> None:
    """Give a station with a car park times from 5 to 20 minutes, and others none."""
    osm = _write_town(tmp_path / "town.osm")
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
    # 3 km at 22 km/h is 8 minutes, plus the 5 to park and walk in.
    far = h3.str_to_int(h3.latlng_to_cell(HATFIELD[0] + 0.029, HATFIELD[1], 9))
    assert mins[far] in (13, 14)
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
