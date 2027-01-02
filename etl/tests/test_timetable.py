"""Tests for the timetable.bin snapshot builder."""

import struct
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import polars as pl
import pytest

from commute_etl import cli, timetable
from commute_etl.delays import (
    WINDOW_ALL,
    WINDOW_WEEKDAY_AM,
    DelayProfile,
    load_delay_profiles,
    parse_delays_binary,
    serialize_delays,
)
from commute_etl.tfl import STATUS_SCHEMA
from commute_etl.timetable import (
    NO_DELAY_PROFILE,
    NOT_SERVED,
    Route,
    Trip,
    build_late_timetable,
    build_timetable,
    serialize_timetable,
)
from commute_etl.transxchange import STOP_TIMES_SCHEMA
from commute_etl.walks import WalkGraph, haversine_m, pack_walk_graph

_GOLDEN = Path(__file__).parents[2] / "engine/router-core/tests/golden/timetable.bin"

# Station ID -> (name, latitude). A and B are about 222 m apart, and C and D
# are each more than 1 km from any other station.
_STATIONS = {
    "S1": ("A", 51.500),
    "S2": ("B", 51.502),
    "S3": ("C", 51.520),
    "S4": ("D", 51.540),
}


def _trip(
    trip_id: str,
    line: str,
    calls: list[tuple[str, int]],
    *,
    day: str = "weekday",
    mode: str = "tube",
) -> pl.DataFrame:
    """Build stop times for one trip from (station ID, minute) calls."""
    return pl.DataFrame(
        [
            {
                "service_day": day,
                "trip_id": trip_id,
                "line": line,
                "mode": mode,
                "stop_sequence": sequence,
                "station_id": station,
                "station_name": _STATIONS[station][0],
                "lat": _STATIONS[station][1],
                "lon": -0.1,
                "arrival_mins": minute,
                "departure_mins": minute,
            }
            for sequence, (station, minute) in enumerate(calls)
        ],
        schema=STOP_TIMES_SCHEMA,
    )


def _capture(
    monkeypatch: pytest.MonkeyPatch, *trips: pl.DataFrame
) -> tuple[list[str], list[Route], dict[tuple[str, str], int], pl.DataFrame]:
    """Build a timetable, returning the network passed to the serialiser."""
    captured: list[Any] = []

    def fake_serialize(names: Any, routes: Any, transfers: Any) -> bytes:
        captured.extend((names, routes, transfers))
        return b""

    monkeypatch.setattr(timetable, "serialize_timetable", fake_serialize)
    _, stations = build_timetable(pl.concat(trips))
    names, routes, transfers = captured
    walks = {(names[a], names[b]): mins for a, b, mins in transfers}
    assert len(walks) == len(transfers)
    return names, routes, walks, stations


def test_serialize_matches_rust_golden_file() -> None:
    """Write the same bytes as the encoder in router-core."""
    trips = [
        Trip(mask, [t, t + 8, t + 20], [t + 1, t + 10, t + 20])
        for mask, t in ((1, 480), (4, 1000))
    ]
    route = Route(name="R", mode=3, line_id=1, stops=[0, 1, 2], trips=trips)
    unordered_walks = [(2, 0, 7), (0, 2, 9), (0, 1, 5)]

    assert serialize_timetable(["A", "B", "C"], [route], unordered_walks) == (
        _GOLDEN.read_bytes()
    )


def test_serialize_lists_a_loop_route_once_per_stop() -> None:
    """Avoid repeating a route at a stop it calls at twice."""
    route = Route("Loop", 0, 0, [0, 1, 0], [Trip(1, [1, 2, 3], [1, 2, 3])])
    payload = serialize_timetable(["A", "B"], [route], [])

    num_stop_routes = struct.unpack_from("<I", payload, 32)[0]
    assert num_stop_routes == 2
    assert struct.unpack_from("<3I2H", payload, 36) == (0, 1, 2, 0, 0)


def test_build_groups_trips_with_the_same_stops(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Create one route per line and ordered list of stops."""
    _, routes, _, _ = _capture(
        monkeypatch,
        _trip("T1", "Victoria", [("S1", 480), ("S3", 490)]),
        _trip("T2", "Victoria", [("S1", 500), ("S3", 510)]),
        _trip("T3", "Victoria", [("S3", 480), ("S1", 490)]),
        _trip("T4", "DLR", [("S1", 480), ("S3", 490)], mode="dlr"),
    )

    assert [(r.name, r.mode, r.line_id, len(r.trips)) for r in routes] == [
        ("DLR to C", 3, 0, 1),
        ("Victoria line to C", 0, 1, 2),
        ("Victoria line to A", 0, 1, 1),
    ]
    assert [trip.arrivals for trip in routes[1].trips] == [[480, 490], [500, 510]]


def test_late_timetable_keeps_only_late_trains_on_the_same_stations(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Match the main file's stations, and tell the two nights' trains apart."""
    by_day = [
        _trip("DAY", "Victoria", [("S1", 480), ("S2", 482), ("S3", 490)]),
        _trip("BOAT", "RB1", [("S1", 1080), ("S3", 1090)], mode="river_bus"),
    ]
    late = [
        _trip("LATE", "Victoria", [("S3", 1410), ("S1", 1420)]),
        _trip("NIGHT", "Victoria", [("S3", 1500), ("S1", 1510)]),
        # Keep trains on their way at 22:00, and those from 03:00 to 04:00.
        _trip("RUNNING", "Victoria", [("S3", 1315), ("S1", 1325)]),
        _trip("LAST", "Victoria", [("S3", 1650), ("S1", 1660)]),
        _trip("SAT", "Victoria", [("S3", 1600), ("S1", 1610)], day="saturday"),
        _trip("SAT-RUNNING", "DLR", [("S3", 1315), ("S1", 1325)], day="saturday"),
        _trip("SAT-DAY", "Victoria", [("S3", 800), ("S1", 810)], day="saturday"),
        # Belongs to the night before this weekday.
        _trip("BEFORE", "Victoria", [("S3", 30), ("S1", 40)]),
        _trip("EARLIER", "Victoria", [("S3", 1300), ("S1", 1310)]),
        _trip("LATE-BOAT", "RB1", [("S1", 1410), ("S3", 1420)], mode="river_bus"),
        # No other train calls at S4, so the main file doesn't know it.
        _trip("BRANCH", "DLR", [("S4", 1410), ("S3", 1415), ("S1", 1425)], mode="dlr"),
    ]
    names, *_ = _capture(monkeypatch, *by_day, *late)
    assert names[:3] == ["A", "B", "C"]
    captured: list[Any] = []
    monkeypatch.setattr(
        timetable, "serialize_timetable", lambda *args: captured.append(args) or b""
    )
    build_late_timetable(pl.concat([*by_day, *late]))
    late_names, routes, _ = captured[0]
    assert late_names[:3] == names[:3]
    assert [
        (route.name, trip.window_mask, list(trip.arrivals))
        for route in routes
        for trip in route.trips
    ] == [
        ("DLR to A", 2, [1315, 1325]),
        ("DLR to A", 4, [1415, 1425]),
        ("Victoria line to A", 2, [1600, 1610]),
        ("Victoria line to A", 4, [1650, 1660]),
        ("Victoria line to A", 4, [1410, 1420]),
        ("Victoria line to A", 4, [1500, 1510]),
        ("Victoria line to A", 4, [1315, 1325]),
    ]


def test_build_orders_calls_and_keeps_dwell_times(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Sort calls along the trip, with arrivals apart from departures."""
    trip = _trip("T1", "Victoria", [("S1", 480), ("S3", 490), ("S4", 500)])
    shuffled = trip.with_columns(pl.col("departure_mins") + 1)[[2, 0, 1]]
    names, routes, _, _ = _capture(monkeypatch, shuffled)

    assert [names[stop] for stop in routes[0].stops] == [
        "A (Victoria)",
        "C (Victoria)",
        "D (Victoria)",
    ]
    assert routes[0].trips[0].arrivals == [480, 490, 500]
    assert routes[0].trips[0].departures == [481, 491, 501]


def test_build_links_entrances_and_platforms(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Charge platform access for entering/leaving and CHANGE_MINS for changes."""
    names, _, walks, stations = _capture(
        monkeypatch,
        _trip("T1", "Victoria", [("S1", 480), ("S3", 490)]),
        _trip("T2", "Circle", [("S1", 480), ("S3", 490)]),
        _trip("T3", "District", [("S1", 480), ("S3", 490)]),
        _trip("T4", "Central", [("S2", 480), ("S4", 490)]),
    )

    # Entrances come first, so walking-shed station IDs match stop IDs.
    assert names[:4] == ["A", "B", "C", "D"]
    assert stations.columns == ["station_id", "name", "lat", "lon"]
    assert stations["station_id"].to_list() == [0, 1, 2, 3]
    assert stations["name"].to_list() == names[:4]
    assert set(names[4:]) == {
        "A (Circle, District)",
        "A (Victoria)",
        "B (Central)",
        "C (Circle, District)",
        "C (Victoria)",
        "D (Central)",
    }

    # Deep-level Tube defaults to 2 min access; sub-surface defaults to 1 min.
    assert walks["A", "A (Victoria)"] == walks["A (Victoria)", "A"] == 2
    assert walks["A", "A (Circle, District)"] == walks["A (Circle, District)", "A"] == 1
    assert walks["A (Victoria)", "A (Circle, District)"] == 4
    # Walk 222 m x 1.3 at 80 m a minute, rounded up (4 min), plus access/change.
    assert walks["A (Victoria)", "B"] == walks["B", "A (Victoria)"] == 6
    assert walks["A (Circle, District)", "B"] == walks["B", "A (Circle, District)"] == 5
    assert walks["A", "B (Central)"] == walks["B (Central)", "A"] == 6
    assert walks["A (Victoria)", "B (Central)"] == 8
    assert ("A", "B") not in walks
    assert ("A (Victoria)", "C (Victoria)") not in walks


def test_build_models_station_platform_access_and_hub_interchanges(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Apply deep-level, sub-surface, station access, and mega-hub overrides."""
    monkeypatch.setitem(_STATIONS, "S1", ("King's Cross St. Pancras", 51.5308))
    monkeypatch.setitem(_STATIONS, "S2", ("Angel", 51.5322))
    monkeypatch.setitem(_STATIONS, "S3", ("Hampstead", 51.5568))
    monkeypatch.setitem(_STATIONS, "S4", ("Bank", 51.5133))
    monkeypatch.setitem(_STATIONS, "S5", ("Regular Hub", 51.4800))
    monkeypatch.setitem(_STATIONS, "S6", ("Canary Wharf DLR", 51.5050))
    monkeypatch.setitem(_STATIONS, "S7", ("Old Street", 51.5263))
    monkeypatch.setitem(_STATIONS, "S8", ("Camden Town", 51.5392))
    monkeypatch.setitem(_STATIONS, "S9", ("Canary Wharf", 51.5035))

    _, _, walks, _ = _capture(
        monkeypatch,
        _trip(
            "N1",
            "Northern",
            [
                ("S1", 480),
                ("S2", 483),
                ("S7", 486),
                ("S8", 491),
                ("S3", 495),
                ("S4", 510),
            ],
        ),
        _trip("V1", "Victoria", [("S1", 480), ("S5", 490)]),
        _trip("C1", "Circle", [("S1", 480), ("S5", 490)]),
        _trip("M1", "Metropolitan", [("S1", 480), ("S5", 490)]),
        _trip("CE1", "Central", [("S4", 480), ("S5", 490)]),
        _trip(
            "E1",
            "Elizabeth",
            [("S5", 480), ("S9", 490)],
            mode="elizabeth",
        ),
        _trip("D1", "DLR", [("S5", 480), ("S6", 490)], mode="dlr"),
        _trip("R1", "Great Northern", [("S5", 480), ("S6", 490)], mode="national_rail"),
    )

    # Regular station defaults (entry and exit): 2 min deep Tube / Elizabeth,
    # 1 min sub-surface / DLR / National Rail.
    assert walks["Regular Hub", "Regular Hub (Victoria)"] == 2
    assert walks["Regular Hub (Victoria)", "Regular Hub"] == 2
    assert walks["Regular Hub", "Regular Hub (Elizabeth)"] == 2
    assert walks["Regular Hub (Elizabeth)", "Regular Hub"] == 2
    assert walks["Regular Hub", "Regular Hub (Circle, Metropolitan)"] == 1
    assert walks["Regular Hub (Circle, Metropolitan)", "Regular Hub"] == 1
    assert walks["Regular Hub", "Regular Hub (DLR)"] == 1
    assert walks["Regular Hub (DLR)", "Regular Hub"] == 1
    assert walks["Regular Hub", "Regular Hub (Great Northern)"] == 1
    assert walks["Regular Hub (Great Northern)", "Regular Hub"] == 1
    assert walks["Canary Wharf DLR", "Canary Wharf DLR (DLR)"] == 1
    assert walks["Canary Wharf DLR (DLR)", "Canary Wharf DLR"] == 1

    # 3-min tier: smaller single-concourse deep stations (entry and exit).
    assert walks["Old Street", "Old Street (Northern)"] == 3
    assert walks["Old Street (Northern)", "Old Street"] == 3
    assert walks["Camden Town", "Camden Town (Northern)"] == 3
    assert walks["Camden Town (Northern)", "Camden Town"] == 3

    # 4-min tier: major hubs and deep lift/long-escalator stations.
    assert walks["Angel", "Angel (Northern)"] == 4
    assert walks["Angel (Northern)", "Angel"] == 4
    assert walks["King's Cross St. Pancras", "King's Cross St. Pancras (Northern)"] == 4
    assert walks["King's Cross St. Pancras (Northern)", "King's Cross St. Pancras"] == 4
    assert walks["King's Cross St. Pancras", "King's Cross St. Pancras (Victoria)"] == 4
    assert walks["King's Cross St. Pancras (Victoria)", "King's Cross St. Pancras"] == 4
    assert (
        walks[
            "King's Cross St. Pancras",
            "King's Cross St. Pancras (Circle, Metropolitan)",
        ]
        == 1
    )
    assert (
        walks[
            "King's Cross St. Pancras (Circle, Metropolitan)",
            "King's Cross St. Pancras",
        ]
        == 1
    )
    assert walks["Bank", "Bank (Central)"] == 4
    assert walks["Bank (Central)", "Bank"] == 4
    assert walks["Bank", "Bank (Northern)"] == 4
    assert walks["Bank (Northern)", "Bank"] == 4
    assert walks["Canary Wharf", "Canary Wharf (Elizabeth)"] == 4
    assert walks["Canary Wharf (Elizabeth)", "Canary Wharf"] == 4

    # 5-min tier: Hampstead, deepest lift-only station (entry and exit).
    assert walks["Hampstead", "Hampstead (Northern)"] == 5
    assert walks["Hampstead (Northern)", "Hampstead"] == 5

    # Mega-hub same-station interchanges vs regular 4 min and shared 0 min.
    assert walks["Bank (Central)", "Bank (Northern)"] == 6
    assert walks["Bank (Northern)", "Bank (Central)"] == 6
    assert (
        walks[
            "King's Cross St. Pancras (Northern)",
            "King's Cross St. Pancras (Victoria)",
        ]
        == 5
    )
    assert (
        walks[
            "King's Cross St. Pancras (Victoria)",
            "King's Cross St. Pancras (Circle, Metropolitan)",
        ]
        == 5
    )
    assert walks["Regular Hub (Victoria)", "Regular Hub (Central)"] == 4
    kx_shared = "King's Cross St. Pancras (Circle, Metropolitan)"
    assert (kx_shared, kx_shared) not in walks


def test_platform_access_normalises_station_suffixes_and_whitespace() -> None:
    """Normalise case, whitespace, and trailing Underground/DLR suffixes."""
    assert (
        timetable._platform_access_mins("  angel underground station ", "Northern") == 4
    )
    assert (
        timetable._platform_access_mins(
            "King's Cross   St. Pancras Underground Station", "Victoria"
        )
        == 4
    )
    assert (
        timetable._platform_access_mins(
            "King's Cross St. Pancras Underground Station", "shared"
        )
        == 1
    )
    assert timetable._platform_access_mins("HAMPSTEAD", "Northern") == 5
    assert timetable._platform_access_mins("Canary Wharf DLR Station", "DLR") == 1
    assert timetable._platform_access_mins("Canary Wharf", "Elizabeth") == 4
    assert (
        timetable._platform_access_mins("Old Street Underground Station", "Northern")
        == 3
    )
    assert timetable._platform_access_mins("Camden Town", "Northern") == 3
    assert timetable._platform_access_mins("Monument", "shared") == 1
    assert timetable._interchange_mins("  BANK underground station ") == 6
    assert timetable._interchange_mins("Euston Underground Station") == 5
    assert timetable._interchange_mins("Finchley Central") == timetable.CHANGE_MINS


def test_platform_access_separates_the_elizabeth_line_canary_wharf() -> None:
    """Keep the Jubilee line station's longer time to that station."""
    name = "Canary Wharf (Elizabeth line)"
    assert timetable._platform_access_mins(name, "Elizabeth") == 2


def test_platform_access_handles_london_terminus_prefix() -> None:
    """Match ATOC CIF 'London <Terminus>' names while keeping London Bridge."""
    assert timetable._platform_access_mins("London Paddington", "Elizabeth") == 4
    assert timetable._platform_access_mins("London Paddington", "shared") == 1
    assert timetable._interchange_mins("London Paddington") == 5
    assert timetable._platform_access_mins("London Liverpool Street", "Central") == 4
    assert timetable._platform_access_mins("London Liverpool Street", "Elizabeth") == 4
    assert timetable._interchange_mins("London Liverpool Street") == 5
    assert timetable._platform_access_mins("London Bridge", "Jubilee") == 4
    assert timetable._platform_access_mins("London Bridge", "Northern") == 4
    assert timetable._interchange_mins("London Bridge") == timetable.CHANGE_MINS


def test_deep_station_access_tiers_cover_all_curated_stations() -> None:
    """Verify 5/4/3-min deep tiers plus 2-min deep and 1-min surface."""
    expected_curated = {
        "Hampstead": 5,
        "Angel": 4,
        "Bank": 4,
        "Bond Street": 4,
        "Canary Wharf": 4,
        "Covent Garden": 4,
        "Euston": 4,
        "Green Park": 4,
        "Holborn": 4,
        "King's Cross St. Pancras": 4,
        "Liverpool Street": 4,
        "London Bridge": 4,
        "Oxford Circus": 4,
        "Paddington": 4,
        "Russell Square": 4,
        "Tottenham Court Road": 4,
        "Victoria": 4,
        "Waterloo": 4,
        "Westminster": 4,
        "Archway": 3,
        "Belsize Park": 3,
        "Camden Town": 3,
        "Chalk Farm": 3,
        "Charing Cross": 3,
        "Elephant & Castle": 3,
        "Goodge Street": 3,
        "Leicester Square": 3,
        "Moorgate": 3,
        "Old Street": 3,
        "Piccadilly Circus": 3,
        "Warren Street": 3,
    }
    expected_table = {
        station.lower(): mins for station, mins in expected_curated.items()
    }
    assert expected_table == timetable._DEEP_STATION_ACCESS_MINS
    for station, expected in expected_curated.items():
        assert timetable._platform_access_mins(station, "Northern") == expected
    assert timetable._platform_access_mins("Highgate", "Northern") == 2

    # Surface/sub-surface lines stay at 1 min even at major deep hubs.
    for line in ("shared", "Circle", "District", "DLR", "Overground", "Thameslink"):
        assert timetable._platform_access_mins("King's Cross St. Pancras", line) == 1


def test_build_out_of_station_transfer_from_mega_hub_uses_change_mins(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Use walk + CHANGE_MINS (+4) for out-of-station hub transfers."""
    monkeypatch.setitem(_STATIONS, "S1", ("Bank", 51.500))
    monkeypatch.setitem(_STATIONS, "S2", ("Cannon Street", 51.502))

    _, _, walks, _ = _capture(
        monkeypatch,
        _trip("C1", "Central", [("S1", 480), ("S3", 490)]),
        _trip("N1", "Northern", [("S1", 480), ("S3", 490)]),
        _trip("D1", "District", [("S2", 480), ("S4", 490)]),
    )

    # Same-station Bank interchange uses the 6-minute mega-hub override.
    assert walks["Bank (Central)", "Bank (Northern)"] == 6
    # S1 and S2 are about 222 m apart (4 min walk); out-of-station transfer
    # adds CHANGE_MINS (4), not Bank's same-station interchange (6).
    expected_osi = 4 + timetable.CHANGE_MINS
    assert walks["Bank (Central)", "Cannon Street (District)"] == expected_osi
    assert walks["Cannon Street (District)", "Bank (Central)"] == expected_osi


def test_build_clamps_transfer_weights_to_u8_max(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Clamp extreme transfer times to 255 so LCMT v1 u8 packing succeeds."""
    monkeypatch.setitem(timetable._DEEP_STATION_ACCESS_MINS, "a", 300)
    monkeypatch.setitem(timetable._INTERCHANGE_MINS, "a", 400)
    _, _, walks, _ = _capture(
        monkeypatch,
        _trip("T1", "Victoria", [("S1", 480), ("S3", 490)]),
        _trip("T2", "Central", [("S1", 480), ("S3", 490)]),
    )

    assert walks["A", "A (Victoria)"] == 255
    assert walks["A (Victoria)", "A"] == 255
    assert walks["A (Victoria)", "A (Central)"] == 255


def test_build_shares_platforms_between_sub_surface_lines(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Give the four lines that share platforms one stop per station."""
    lines = ["Circle", "District", "Hammersmith & City", "Metropolitan"]
    names, _, _, _ = _capture(
        monkeypatch,
        *(_trip(line, line, [("S3", 480), ("S4", 490)]) for line in lines),
    )

    shared = "Circle, District, Hammersmith & City, Metropolitan"
    assert names == ["C", "D", f"C ({shared})", f"D ({shared})"]


@pytest.mark.parametrize(("latitude", "linked"), [(51.5244, True), (51.5246, False)])
def test_build_links_stations_within_500_metres(
    monkeypatch: pytest.MonkeyPatch, latitude: float, linked: bool
) -> None:
    """Link stations 489 m apart but not 511 m apart."""
    monkeypatch.setitem(_STATIONS, "S4", ("D", latitude))
    _, _, walks, _ = _capture(
        monkeypatch, _trip("T1", "Victoria", [("S3", 480), ("S4", 490)])
    )

    assert (("C (Victoria)", "D") in walks) is linked


@pytest.mark.parametrize(
    ("day", "start", "end", "mask"),
    [
        ("weekday", 330, 359, None),
        ("weekday", 330, 360, 1),
        ("weekday", 600, 630, 1),
        ("weekday", 601, 630, None),
        ("weekday", 930, 959, None),
        ("weekday", 930, 960, 4),
        ("weekday", 1350, 1380, 4),
        ("weekday", 1351, 1380, None),
        ("saturday", 480, 500, None),
        ("saturday", 690, 719, None),
        ("saturday", 690, 720, 8),
        ("saturday", 840, 870, 8),
        ("saturday", 841, 870, None),
        ("weekday", 720, 840, None),
        ("saturday", 1320, 1349, None),
        ("saturday", 1320, 1350, 2),
        ("saturday", 1620, 1650, 2),
        ("saturday", 1621, 1650, None),
    ],
)
def test_build_assigns_time_windows(
    monkeypatch: pytest.MonkeyPatch, day: str, start: int, end: int, mask: int | None
) -> None:
    """Keep trips that overlap a window on the right day."""
    trip = _trip("T1", "Victoria", [("S1", start), ("S3", end)], day=day)
    if mask is None:
        with pytest.raises(ValueError, match="No trips run"):
            build_timetable(trip)
        return

    _, routes, _, _ = _capture(monkeypatch, trip)
    assert [t.window_mask for r in routes for t in r.trips] == [mask]


def test_build_puts_saturday_afternoon_last(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep the places of other trips, which their random delays depend on."""
    usual = [
        _trip("T2", "Victoria", [("S1", 1400), ("S3", 1420)], day="saturday"),
        _trip("T3", "Victoria", [("S1", 500), ("S3", 520)]),
    ]
    afternoon = [
        _trip("T0", "Bakerloo", [("S1", 780), ("S2", 800)], day="saturday"),
        _trip("T1", "Victoria", [("S1", 790), ("S3", 810)], day="saturday"),
    ]
    _, before, _, _ = _capture(monkeypatch, pl.concat(usual))
    _, after, _, _ = _capture(monkeypatch, pl.concat([*afternoon, *usual]))
    order = [[t.window_mask for t in route.trips] for route in after]
    assert [[t.window_mask for t in route.trips] for route in before] == [[2, 1]]
    assert order == [[2, 1, 8], [8]]


def test_build_ignores_unusable_calls_when_choosing_windows(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Keep the not-served marker from looking like a very late time."""
    trip = _trip("T1", "Victoria", [("S1", 300), ("S3", 310), ("S4", 330)])
    trip = trip.with_columns(
        # Set down only at the end, which is before the morning window.
        arrival_mins=pl.Series([NOT_SERVED, 310, 330], dtype=pl.UInt16),
        departure_mins=pl.Series([300, 310, NOT_SERVED], dtype=pl.UInt16),
    )
    kept = _trip("T2", "Victoria", [("S1", 480), ("S3", 490)])
    _, routes, _, _ = _capture(monkeypatch, trip, kept)
    assert [trip.departures for route in routes for trip in route.trips] == [[480, 490]]


def test_build_drops_times_past_the_engine_limit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Mark calls after 04:00 as not served and keep the rest of the trip."""
    trip = _trip(
        "T1", "Central", [("S1", 1600), ("S3", 1680), ("S4", 1681)], day="saturday"
    )
    _, routes, _, _ = _capture(monkeypatch, trip)

    assert routes[0].trips[0].arrivals == [1600, 1680, NOT_SERVED]


def test_main_timetable_build(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Write both outputs, and neither when the input is unusable."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    source = tmp_path / "stop_times.parquet"
    out = tmp_path / "out" / "timetable.bin"
    stations_out = tmp_path / "out" / "stations.parquet"
    argv = ["timetable", "build", "--stop-times", str(source), "--out", str(out)]
    argv += ["--stations-out", str(stations_out)]

    _trip("T1", "Victoria", [("S1", 700), ("S3", 710)]).write_parquet(source)
    assert cli.main(argv) == 2
    assert "No trips run" in capsys.readouterr().err
    assert not out.exists() and not stations_out.exists()

    _trip("T1", "Victoria", [("S1", 480), ("S3", 490)]).write_parquet(source)
    assert cli.main(argv) == 0
    assert "2 stations, 4 stops, 1 routes, 1 trips" in capsys.readouterr().out
    assert out.read_bytes()[:4] == b"LCMT"
    assert pl.read_parquet(stations_out)["name"].to_list() == ["A", "C"]


@pytest.mark.parametrize(
    ("out", "stations_out", "message"),
    [
        ("directory", "stations.parquet", "is a directory"),
        ("timetable.bin", "directory", "is a directory"),
        ("timetable.bin", "stop_times.parquet", "would overwrite the input"),
        ("stop_times.parquet", "stations.parquet", "would overwrite the input"),
        ("timetable.bin", "./timetable.bin", "must be different files"),
        ("timetable.bin", "stations.parquet", "disk full"),
    ],
)
def test_main_timetable_build_failure_keeps_existing_files(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    out: str,
    stations_out: str,
    message: str,
) -> None:
    """Leave the input and both old outputs unchanged when a build fails."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    source = tmp_path / "stop_times.parquet"
    _trip("T1", "Victoria", [("S1", 480), ("S3", 490)]).write_parquet(source)
    (tmp_path / "timetable.bin").write_text("old timetable")
    (tmp_path / "stations.parquet").write_text("old stations")
    (tmp_path / "directory").mkdir()
    before = {p: p.read_bytes() for p in tmp_path.iterdir() if p.is_file()}

    def fail_to_write(*_args: Any, **_kwargs: Any) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(pl.DataFrame, "write_parquet", fail_to_write)
    argv = ["timetable", "build", "--stop-times", str(source)]
    argv += ["--out", str(tmp_path / out)]
    argv += ["--stations-out", str(tmp_path / stations_out)]

    assert cli.main(argv) == 2
    assert message in capsys.readouterr().err
    assert {p: p.read_bytes() for p in tmp_path.iterdir() if p.is_file()} == before


def test_serialize_writes_trip_delay_profile_ids() -> None:
    """Write explicit per-trip delay_profile_id values into LCMT v1 bytes."""
    trips = [
        Trip(1, [480, 490], [481, 490], delay_profile_id=3),
        Trip(4, [1000, 1010], [1001, 1010]),
    ]
    route = Route(name="R", mode=0, line_id=0, stops=[0, 1], trips=trips)
    payload = serialize_timetable(["A", "B"], [route], [])

    # Header (36) + stop_route_offsets (3*4) + stop_routes (2*2)
    # + route_stop_offsets (2*4) + route_trip_offsets (2*4) + route_mode (1)
    # + route_line_id (2) + route_stops (2*2) + trip_stop_time_offsets (3*4)
    # + trip_window_mask (2) = 89 bytes before trip_delay_profile_id.
    assert struct.unpack_from("<2H", payload, 89) == (3, NO_DELAY_PROFILE)


@pytest.mark.parametrize("bad_profile_id", [-1, NO_DELAY_PROFILE + 1, True])
def test_serialize_rejects_out_of_range_trip_delay_profile_id(
    bad_profile_id: Any,
) -> None:
    """Reject out-of-range or boolean Trip.delay_profile_id before packing."""
    route = Route(
        name="R",
        mode=0,
        line_id=0,
        stops=[0, 1],
        trips=[Trip(1, [480, 490], [481, 490], delay_profile_id=bad_profile_id)],
    )
    with pytest.raises(ValueError, match="trip_delay_profile_id"):
        serialize_timetable(["A", "B"], [route], [])


def test_build_assigns_delay_profile_ids_with_window_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Match (line, window_mask), then (line, 0), else NO_DELAY_PROFILE."""
    captured: list[Any] = []

    def fake_serialize(names: Any, routes: Any, transfers: Any) -> bytes:
        captured.extend((names, routes, transfers))
        return b""

    monkeypatch.setattr(timetable, "serialize_timetable", fake_serialize)
    stop_times = pl.concat(
        [
            _trip("T1", "Victoria", [("S1", 480), ("S3", 490)]),
            _trip("T2", "Victoria", [("S1", 1020), ("S3", 1030)]),
            _trip("T3", "Central", [("S1", 480), ("S3", 490)]),
        ]
    )
    build_timetable(
        stop_times,
        delay_profiles={
            ("Victoria", 1): 7,
            ("Victoria", 0): 2,
        },
    )
    _, routes, _ = captured
    by_route = {
        route.name: [t.delay_profile_id for t in route.trips] for route in routes
    }
    assert by_route["Victoria line to C"] == [7, 2]
    assert by_route["Central line to C"] == [NO_DELAY_PROFILE]


def test_build_accepts_line_string_delay_profile_mapping_and_rejects_bad_ids() -> None:
    """Accept Mapping[str, int] and reject out-of-range profile IDs."""
    stop_times = _trip("T1", "Victoria", [("S1", 480), ("S3", 490)])
    payload, _ = build_timetable(stop_times, delay_profiles={"Victoria": 4})
    assert payload[:4] == b"LCMT"

    with pytest.raises(ValueError, match="Invalid delay profile_id"):
        build_timetable(stop_times, delay_profiles={"Victoria": NO_DELAY_PROFILE})
    with pytest.raises(ValueError, match="Invalid delay profile_id"):
        build_timetable(stop_times, delay_profiles={"Victoria": -1})


def test_main_timetable_build_validates_delays_bounds(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Reject --delay-profiles IDs exceeding num_profiles in --delays."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    stop_times = tmp_path / "stop_times.parquet"
    _trip("T1", "Victoria", [("S1", 480), ("S3", 490)]).write_parquet(stop_times)

    delays_bin = tmp_path / "delays.bin"
    delays_bin.write_bytes(
        serialize_delays(
            [
                DelayProfile(
                    key="Victoria:all",
                    line="Victoria",
                    window_mask=0,
                    p_cancel_bps=100,
                    delay_quantiles_s=(0, 30, 60, 90, 120, 180, 240, 360, 600),
                    source="ejt",
                )
            ]
        )
    )
    bad_profiles = tmp_path / "profiles.json"
    bad_profiles.write_text(
        '[{"profile_id": 1, "line": "Victoria", "window_mask": 0}]\n',
        encoding="utf-8",
    )

    out = tmp_path / "timetable.bin"
    stations_out = tmp_path / "stations.parquet"
    exit_code = cli.main(
        [
            "timetable",
            "build",
            "--stop-times",
            str(stop_times),
            "--delay-profiles",
            str(bad_profiles),
            "--delays",
            str(delays_bin),
            "--out",
            str(out),
            "--stations-out",
            str(stations_out),
        ]
    )
    assert exit_code == 2
    assert "profile_id=1 >= 1" in capsys.readouterr().err
    assert not out.exists() and not stations_out.exists()


def _unpack_timetable_delay_ids(payload: bytes) -> tuple[int, ...]:
    """Extract `trip_delay_profile_id` from canonical LCMT v1 bytes."""
    (
        magic,
        version,
        _flags,
        num_stops,
        num_routes,
        num_trips,
        num_route_stops,
        _num_stop_times,
        _num_transfers,
        num_stop_routes,
    ) = struct.unpack_from("<4s2H7I", payload, 0)
    assert magic == b"LCMT"
    assert version == 1

    offset = 36
    offset += 4 * (num_stops + 1)  # stop_route_offsets
    offset += 2 * num_stop_routes  # stop_routes
    offset += 4 * (num_routes + 1)  # route_stop_offsets
    offset += 4 * (num_routes + 1)  # route_trip_offsets
    offset += num_routes  # route_mode
    offset += 2 * num_routes  # route_line_id
    offset += 2 * num_route_stops  # route_stops
    offset += 4 * (num_trips + 1)  # trip_stop_time_offsets
    offset += num_trips  # trip_window_mask
    return struct.unpack_from(f"<{num_trips}H", payload, offset)


def test_end_to_end_delays_build_wired_into_timetable_build(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Build delays.bin + profiles.parquet and verify timetable.bin IDs."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    ejt_csv = tmp_path / "ejt.csv"
    ejt_csv.write_text(
        "line,ejt_mins,operated_pct\nVictoria,2.5,98.5\nDLR,3.5,97.0\n",
        encoding="utf-8",
    )
    statuses_pq = tmp_path / "statuses.parquet"
    am_start = datetime(2026, 1, 12, 7, 30, tzinfo=UTC)
    pl.DataFrame(
        [
            {
                "polled_at_utc": am_start + timedelta(minutes=i),
                "line_id": "victoria",
                "line_name": "Victoria",
                "mode_name": "tube",
                "severity_code": 10 if i < 40 else 6,
                "severity_desc": "Good Service" if i < 40 else "Severe Delays",
                "reason": None if i < 40 else "Signal failure",
            }
            for i in range(50)
        ],
        schema=STATUS_SCHEMA,
    ).write_parquet(statuses_pq)

    delays_bin = tmp_path / "delays.bin"
    profiles_pq = tmp_path / "profiles.parquet"
    assert (
        cli.main(
            [
                "delays",
                "build",
                "--ejt",
                str(ejt_csv),
                "--tfl-statuses",
                str(statuses_pq),
                "--min-live-samples",
                "50",
                "--out",
                str(delays_bin),
                "--profiles-out",
                str(profiles_pq),
            ]
        )
        == 0
    )

    stop_times = pl.concat(
        [
            _trip("D1", "DLR", [("S1", 480), ("S3", 492)], mode="dlr"),
            _trip("N1", "Northern", [("S1", 485), ("S3", 490)]),
            _trip("V1", "Victoria", [("S2", 480), ("S4", 485)]),
            _trip("V2", "Victoria", [("S2", 1020), ("S4", 1025)]),
        ]
    )
    stop_times_pq = tmp_path / "stop_times.parquet"
    stop_times.write_parquet(stop_times_pq)

    timetable_bin = tmp_path / "timetable.bin"
    stations_pq = tmp_path / "stations.parquet"
    assert (
        cli.main(
            [
                "timetable",
                "build",
                "--stop-times",
                str(stop_times_pq),
                "--delay-profiles",
                str(profiles_pq),
                "--delays",
                str(delays_bin),
                "--out",
                str(timetable_bin),
                "--stations-out",
                str(stations_pq),
            ]
        )
        == 0
    )

    parsed_delays = parse_delays_binary(delays_bin.read_bytes())
    profile_map = load_delay_profiles(profiles_pq)
    trip_delay_ids = _unpack_timetable_delay_ids(timetable_bin.read_bytes())

    # Trips sort by (line, service_day, trip_id): D1, N1, V1 (AM), V2 (PM).
    assert trip_delay_ids == (
        profile_map["DLR", WINDOW_ALL],
        NO_DELAY_PROFILE,
        profile_map["Victoria", WINDOW_WEEKDAY_AM],
        profile_map["Victoria", WINDOW_ALL],
    )
    for pid in trip_delay_ids:
        if pid != NO_DELAY_PROFILE:
            assert 0 <= pid < parsed_delays.num_profiles
            assert parsed_delays.delay_quantiles_s[pid][6] > 0


def test_build_supports_bus_mode_and_extra_entrance_slots() -> None:
    """Expose TransitMode::Bus (mode 5) and shifted rail platform slots."""
    assert timetable.MODES["bus"] == 5
    assert timetable.MODES["Bus"] == 5

    rail_net = timetable._build_rail_network(
        _trip("V1", "Victoria", [("S1", 480), ("S3", 490)]),
        extra_entrance_slots=5,
    )
    assert len(rail_net.entrance_names) == 2
    # Platform IDs begin after 2 rail entrances + 5 reserved slots = 7.
    assert [plat_id for group in rail_net.platforms for plat_id, _ in group] == [7, 8]
    assert rail_net.routes[0].stops == (7, 8)
    with pytest.raises(ValueError, match="extra_entrance_slots must be non-negative"):
        timetable._build_rail_network(
            _trip("V1", "Victoria", [("S1", 480), ("S3", 490)]),
            extra_entrance_slots=-1,
        )


def _with_change_mins(stop_times: pl.DataFrame, mins: int | None) -> pl.DataFrame:
    """Add one official change time to every call."""
    return stop_times.with_columns(change_mins=pl.lit(mins, dtype=pl.Int32))


def _rail_walks(
    *trips: pl.DataFrame,
) -> tuple[list[Route], dict[tuple[str, str], set[int]]]:
    """Build a network and list the walks between each pair of stop names."""
    net = timetable._build_rail_network(pl.concat(trips))
    names = [*net.entrance_names, *net.platform_names]
    walks: dict[tuple[str, str], set[int]] = {}
    for a, b, mins in net.transfers:
        walks.setdefault((names[a], names[b]), set()).add(mins)
    return net.routes, walks


@pytest.mark.parametrize(
    ("official", "access", "same_operator", "other_train", "to_tube"),
    [
        (2, 2, 4, 4, 4),
        (4, 2, 4, 4, 4),
        (7, 3, 7, 7, 5),
        (10, 4, 10, 10, 6),
        # Cap the slack included at the main termini.
        (15, 4, 10, 10, 6),
    ],
)
def test_trains_use_official_change_times(
    official: int, access: int, same_operator: int, other_train: int, to_tube: int
) -> None:
    """Base station times for trains on each station's official change time."""
    calls = [("S1", 480), ("S3", 490)]
    _, walks = _rail_walks(
        _with_change_mins(
            _trip("N", "Southern", calls, mode="National Rail"), official
        ),
        _with_change_mins(_trip("O", "Mildmay", calls, mode="Overground"), official),
        _with_change_mins(_trip("V", "Victoria", calls), None),
        _with_change_mins(_trip("C", "Central", calls), None),
    )
    assert walks["A", "A (Southern)"] == walks["A (Southern)", "A"] == {access}
    assert walks["A", "A (Mildmay)"] == {access}
    assert walks["A (Southern)", "A (Southern)"] == {same_operator}
    assert walks["A (Southern)", "A (Mildmay)"] == {other_train}
    assert walks["A (Southern)", "A (Victoria)"] == {to_tube}
    # Leave the Tube's own times alone.
    assert walks["A", "A (Victoria)"] == {2}
    assert walks["A (Victoria)", "A (Central)"] == {timetable.CHANGE_MINS}
    assert ("A (Mildmay)", "A (Mildmay)") not in walks


def test_changes_between_nearby_stations_include_the_street_walk(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Add both platform walks, but not the change time inside one station."""
    # E is a 1-minute walk from A.
    monkeypatch.setitem(_STATIONS, "S5", ("E", 51.5005))
    _, walks = _rail_walks(
        *(
            _with_change_mins(_trip(line, line, calls, mode="National Rail"), 9)
            for line, calls in (
                ("Southern", [("S1", 480), ("S3", 490)]),
                ("Thameslink", [("S5", 480), ("S3", 490)]),
            )
        ),
        _with_change_mins(_trip("V", "Victoria", [("S5", 480), ("S3", 490)]), None),
    )
    assert walks["A (Southern)", "E (Thameslink)"] == {3 + 1 + 3}
    assert walks["A (Southern)", "E (Victoria)"] == {3 + 1 + 2}
    assert walks["A (Southern)", "A (Southern)"] == {9}


def test_deep_elizabeth_line_platforms_keep_their_longer_walk(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Keep the usual platform time where it beats a third of the change time."""
    monkeypatch.setitem(_STATIONS, "S5", ("Tottenham Court Road", 51.560))
    calls = [("S5", 480), ("S3", 490)]
    _, walks = _rail_walks(
        _with_change_mins(_trip("E", "Elizabeth", calls, mode="elizabeth"), 5)
    )
    assert walks["Tottenham Court Road", "Tottenham Court Road (Elizabeth)"] == {4}
    assert walks["C", "C (Elizabeth)"] == {2}


def test_national_rail_trains_arrive_and_depart_at_separate_stops() -> None:
    """Make changes within an operator a walk, but keep through trains as fast."""
    train = _trip(
        "N", "Southern", [("S1", 480), ("S3", 490), ("S4", 500)], mode="National Rail"
    )
    routes, _ = _rail_walks(_with_change_mins(train, 5))
    assert len(set(routes[0].stops)) == 6
    gap = NOT_SERVED
    assert routes[0].trips[0].arrivals == [480, gap, 490, gap, 500, gap]
    assert routes[0].trips[0].departures == [gap, 480, gap, 490, gap, 500]


def test_snapshots_without_trains_ignore_change_times() -> None:
    """Write the same bytes when no call has an official change time."""
    trip = _trip("V", "Victoria", [("S1", 480), ("S3", 490)])
    plain, _ = build_timetable(trip)
    assert build_timetable(_with_change_mins(trip, None))[0] == plain


def _unpack_route_modes(payload: bytes) -> tuple[int, ...]:
    """Extract `route_mode` bytes from canonical LCMT v1 binary bytes."""
    (
        magic,
        version,
        _flags,
        num_stops,
        num_routes,
        _num_trips,
        _num_route_stops,
        _num_stop_times,
        _num_transfers,
        num_stop_routes,
    ) = struct.unpack_from("<4s2H7I", payload, 0)
    assert magic == b"LCMT"
    assert version == 1

    offset = 36
    offset += 4 * (num_stops + 1)  # stop_route_offsets
    offset += 2 * num_stop_routes  # stop_routes
    offset += 4 * (num_routes + 1)  # route_stop_offsets
    offset += 4 * (num_routes + 1)  # route_trip_offsets
    return struct.unpack_from(f"<{num_routes}B", payload, offset)


def test_build_supports_tram_and_river_bus_modes_access_and_delays(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Encode Tram (6) and River Bus (7), 1-min access, and delay IDs."""
    assert timetable.MODES["tram"] == 6
    assert timetable.MODES["Tram"] == 6
    assert timetable.MODES["river_bus"] == 7
    assert timetable.MODES["river-bus"] == 7
    assert timetable.MODES["River Bus"] == 7

    # Tram and River Bus use 1-min surface access even at deep-hub names.
    for station in ("Canary Wharf", "Westminster", "Waterloo", "London Bridge"):
        for line in ("Tram", "TRM", "River Bus", "RB1", "RB6"):
            assert timetable._platform_access_mins(station, line) == 1

    monkeypatch.setitem(_STATIONS, "S1", ("Canary Wharf", 51.5035))
    monkeypatch.setitem(_STATIONS, "S2", ("Westminster Pier", 51.5010))
    monkeypatch.setitem(_STATIONS, "S3", ("Wimbledon Tram", 51.4210))
    monkeypatch.setitem(_STATIONS, "S4", ("East Croydon", 51.3750))

    stop_times = pl.concat(
        [
            _trip("T1", "Tram", [("S3", 480), ("S4", 500)], mode="tram"),
            _trip("R1", "RB1", [("S2", 485), ("S1", 510)], mode="river_bus"),
        ]
    )

    # Verify LCMT v1 binary route_mode bytes (6 and 7) and delay profile wiring
    # before _capture monkeypatches serialize_timetable.
    payload, _ = build_timetable(
        stop_times,
        delay_profiles={"Tram": 2, "River Bus": 3},
    )
    assert _unpack_route_modes(payload) == (7, 6)
    assert _unpack_timetable_delay_ids(payload) == (3, 2)

    # Verify byte layout parity with Rust router-core for mode bytes 6 and 7.
    golden_bytes = _GOLDEN.read_bytes()
    for mode_code in (6, 7):
        trips = [
            Trip(mask, [t, t + 8, t + 20], [t + 1, t + 10, t + 20])
            for mask, t in ((1, 480), (4, 1000))
        ]
        route = Route(name="R", mode=mode_code, line_id=1, stops=[0, 1, 2], trips=trips)
        encoded = serialize_timetable(
            ["A", "B", "C"], [route], [(2, 0, 7), (0, 2, 9), (0, 1, 5)]
        )
        assert len(encoded) == len(golden_bytes)
        # Only the single route_mode byte differs from the shared DLR (3)
        # golden file.
        diffs = [
            (idx, a, b)
            for idx, (a, b) in enumerate(zip(golden_bytes, encoded, strict=True))
            if a != b
        ]
        assert diffs == [(74, 3, mode_code)]

    _, routes, walks, _ = _capture(monkeypatch, stop_times)
    assert [(r.name, r.mode) for r in routes] == [
        ("RB1 to Canary Wharf", 7),
        ("Tram to East Croydon", 6),
    ]
    assert walks["Canary Wharf", "Canary Wharf (RB1)"] == 1
    assert walks["Westminster Pier", "Westminster Pier (RB1)"] == 1
    assert walks["Wimbledon Tram", "Wimbledon Tram (Tram)"] == 1
    assert walks["East Croydon", "East Croydon (Tram)"] == 1


def _high_speed_trips() -> list[pl.DataFrame]:
    """Build a high-speed train, its version within Kent, and a normal train."""
    calls = [("S1", 480), ("S3", 487), ("S4", 500)]
    return [
        _trip(trip_id, line, stops, mode="National Rail")
        for trip_id, line, stops in (
            ("FAST", timetable.HIGH_SPEED_LINE, calls),
            ("FAST", "Southeastern", calls[1:]),
            ("SLOW", "Southeastern", [("S3", 490), ("S4", 505)]),
        )
    ]


def _unpack_window_masks(payload: bytes) -> list[int]:
    """Read each trip's window mask from a timetable."""
    stops, routes, trips, route_stops, _, _, stop_routes = struct.unpack_from(
        "<7I", payload, 8
    )
    start = 36 + 4 * (stops + 1) + 2 * stop_routes
    start += 8 * (routes + 1) + 3 * routes + 2 * route_stops + 4 * (trips + 1)
    return list(payload[start : start + trips])


def test_searches_can_allow_or_avoid_high_speed_trains() -> None:
    """Put trains that not every search uses last, so that delays match."""
    payload, _ = build_timetable(pl.concat(_high_speed_trips()))
    allow = 1 << timetable._HIGH_SPEED_SHIFT
    assert _unpack_window_masks(payload) == [1 | allow, 1, allow]


def test_timetables_without_high_speed_trains_keep_plain_masks() -> None:
    """Write what older websites and snapshots have."""
    payload, _ = build_timetable(_high_speed_trips()[-1])
    assert _unpack_window_masks(payload) == [1]


def test_high_speed_trains_use_the_delays_of_southeastern() -> None:
    """Show the only published figures, which cover all of the operator."""
    net = timetable._build_rail_network(
        pl.concat(_high_speed_trips()), delay_profiles={("Southeastern", 0): 3}
    )
    assert {t.delay_profile_id for r in net.routes for t in r.trips} == {3}


def test_high_speed_platforms_are_a_longer_walk_at_st_pancras(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Allow for the walk to the far end of the station, but only there."""
    monkeypatch.setitem(_STATIONS, "S1", ("King's Cross St. Pancras", 51.530))
    _, walks = _rail_walks(
        *(_with_change_mins(trip, 5) for trip in _high_speed_trips()),
        _with_change_mins(
            _trip("T", "Thameslink", [("S1", 480), ("S3", 487)], mode="National Rail"),
            5,
        ),
    )
    station = "King's Cross St. Pancras"
    assert walks[station, f"{station} (Southeastern High Speed)"] == {8}
    assert walks[station, f"{station} (Thameslink)"] == {2}
    assert walks["C", "C (Southeastern High Speed)"] == {2}


def _synthetic_walk_graph(
    nodes: dict[int, tuple[float, float]],
    undirected_links: list[tuple[int, int, float]],
) -> WalkGraph:
    """Build a symmetric pedestrian WalkGraph from node coords and seconds."""
    return pack_walk_graph(
        pl.DataFrame(
            [(node_id, lat, lon, True) for node_id, (lat, lon) in nodes.items()],
            schema=["id", "lat", "lon", "street"],
            orient="row",
        ),
        pl.DataFrame(
            [
                (a, b, secs)
                for start, end, secs in undirected_links
                for a, b in ((start, end), (end, start))
            ],
            schema=["start", "end", "secs"],
            orient="row",
        ),
        ways_parsed=max(1, len(undirected_links)),
    )


def test_build_transfers_uses_walk_graph_and_blocks_river_barriers() -> None:
    """Route transfers along OSM footpaths instead of straight lines across rivers."""
    # Canary Wharf Pier and Rotherhithe Pier are ~346 m apart across the Thames,
    # well inside the 500 m straight-line radius, with only a 25-minute bridge
    # detour in the footpath graph. Canary Wharf station is ~208 m west of the
    # pier, linked by a real 5.5-minute (330 s -> 6 min) footpath. Rural Stop
    # lies outside the graph (unsnapped) and must keep same-station transfers.
    cw_pier = (51.5050, -0.0290)
    rotherhithe_pier = (51.5050, -0.0240)
    cw_tube = (51.5050, -0.0320)
    rural = (51.7000, -0.5000)

    cross_river_m = haversine_m(*cw_pier, *rotherhithe_pier)
    assert 300.0 < cross_river_m < 400.0

    graph = _synthetic_walk_graph(
        {
            1: cw_pier,
            2: rotherhithe_pier,
            3: cw_tube,
            4: (51.5090, -0.0265),  # Far bridge waypoint.
        },
        [
            (1, 3, 330.0),  # 5.5 min real footpath -> 6 min (vs 4 min haversine).
            (1, 4, 750.0),  # 12.5 min north to distant bridge.
            (4, 2, 750.0),  # 12.5 min south across river (25 min total detour).
        ],
    )
    stations = pl.DataFrame(
        [
            ("Canary Wharf Pier", *cw_pier),
            ("Rotherhithe Pier", *rotherhithe_pier),
            ("Canary Wharf", *cw_tube),
            ("Rural Stop", *rural),
        ],
        schema=["station_name", "lat", "lon"],
        orient="row",
    )
    # Entrance IDs are 0..3; platform IDs start at 4.
    platforms = [
        [(4, 1)],  # Canary Wharf Pier (RB1)
        [(5, 1)],  # Rotherhithe Pier (RB1)
        [(6, 4)],  # Canary Wharf (Jubilee, 4 min access)
        [(7, 2), (8, 2)],  # Rural Stop (two rail platforms)
    ]
    rail_changes = {7: 7, 8: 7}

    graph_edges = {
        (u, v): mins
        for u, v, mins in timetable._build_transfers(
            stations, platforms, rail_changes, walk_graph=graph
        )
    }

    # No bogus cross-river transfer between Canary Wharf Pier (0/4) and
    # Rotherhithe Pier (1/5).
    for pier_a in (0, 4):
        for pier_b in (1, 5):
            assert (pier_a, pier_b) not in graph_edges
            assert (pier_b, pier_a) not in graph_edges

    # Real footpath between Canary Wharf Pier (0/4) and Canary Wharf (2/6)
    # uses the exact 6-minute graph time symmetrically.
    assert graph_edges[0, 6] == graph_edges[6, 0] == 6 + 4
    assert graph_edges[2, 4] == graph_edges[4, 2] == 6 + 1
    assert graph_edges[4, 6] == graph_edges[6, 4] == 6 + timetable.CHANGE_MINS

    # Same-station transfers remain intact for both snapped and unsnapped stops.
    assert graph_edges[0, 4] == graph_edges[4, 0] == 1
    assert graph_edges[1, 5] == graph_edges[5, 1] == 1
    assert graph_edges[3, 7] == graph_edges[7, 3] == 2
    assert graph_edges[3, 8] == graph_edges[8, 3] == 2
    assert graph_edges[7, 8] == graph_edges[8, 7] == 7

    # Fallback with walk_graph=None preserves the 500 m straight-line haversine
    # behaviour for backward compatibility in tests without OSM fixtures.
    fallback_edges = {
        (u, v): mins
        for u, v, mins in timetable._build_transfers(
            stations, platforms, rail_changes, walk_graph=None
        )
    }
    assert (4, 5) in fallback_edges
    assert (5, 4) in fallback_edges
    assert fallback_edges[4, 6] == 4 + timetable.CHANGE_MINS


def test_build_timetable_and_late_timetable_pass_walk_graph(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Propagate walk_graph through build_timetable and build_late_timetable."""
    # Stations S1 and S2 are ~222 m apart (within 500 m haversine); S3 and S4
    # are >1 km away. Link S1 and S2 via a 20-minute detour so graph mode omits
    # the transfer, connect S1 to S3 at the exact 9-minute cutoff (540 s), and
    # connect S1 to S4 just past the cutoff (546 s).
    p1 = (51.500, -0.1)
    p2 = (51.502, -0.1)
    p3 = (51.520, -0.1)
    p4 = (51.540, -0.1)
    graph = _synthetic_walk_graph(
        {
            1: p1,
            2: p2,
            3: p3,
            4: p4,
            5: (51.510, -0.1),
        },
        [
            (1, 5, 600.0),
            (5, 2, 600.0),  # 20 min total: past 9 min cutoff.
            (1, 3, 540.0),  # Exactly 9.0 min: at inclusive cutoff.
            (1, 4, 546.0),  # 9.1 min: just past cutoff.
        ],
    )
    stop_times = pl.concat(
        [
            _trip("D1", "Victoria", [("S1", 480), ("S3", 490), ("S4", 500)]),
            _trip("D2", "Central", [("S2", 480), ("S3", 495)]),
            _trip("L1", "Victoria", [("S1", 1410), ("S3", 1420), ("S4", 1430)]),
            _trip("L2", "Central", [("S2", 1410), ("S3", 1425)]),
        ]
    )

    captured: list[tuple[list[str], list[tuple[int, int, int]]]] = []

    def fake_serialize(names: Any, _routes: Any, transfers: Any) -> bytes:
        captured.append((list(names), list(transfers)))
        return b""

    monkeypatch.setattr(timetable, "serialize_timetable", fake_serialize)

    build_timetable(stop_times, walk_graph=graph)
    build_late_timetable(stop_times, walk_graph=graph)

    assert len(captured) == 2
    for names, transfers in captured:
        walks = {(names[u], names[v]): mins for u, v, mins in transfers}
        assert ("A (Victoria)", "B (Central)") not in walks
        assert ("B (Central)", "A (Victoria)") not in walks
        assert ("A (Victoria)", "D (Victoria)") not in walks
        assert ("D (Victoria)", "A (Victoria)") not in walks
        assert walks["A (Victoria)", "C (Victoria)"] == 9 + timetable.CHANGE_MINS
        assert walks["C (Victoria)", "A (Victoria)"] == 9 + timetable.CHANGE_MINS
