"""Tests for TfL bus TransXChange parsing and H3-clustered bus snapshots."""

from __future__ import annotations

import io
import math
import struct
import zipfile
from dataclasses import replace
from datetime import date
from pathlib import Path
from typing import Any

import h3
import polars as pl
import pytest

from commute_etl import buses
from commute_etl.buses import (
    BUS_BUS_TRANSFER_MIN_MINS,
    BUS_MAX_WALK_MINS,
    BUS_MODE_CODE,
    BUS_RAIL_TRANSFER_MIN_MINS,
    BusCluster,
    ClusteredBusTrip,
    ParsedBusNetwork,
    build_buses_snapshot,
    build_buses_timetable,
    merge_bus_walks_table,
    parse_tfl_bus_network,
)
from commute_etl.delays import (
    WINDOW_SATURDAY_AFTERNOON,
    WINDOW_SATURDAY_LATE,
    WINDOW_WEEKDAY_AM,
    WINDOW_WEEKDAY_PM,
    bus_delay_profiles,
)
from commute_etl.snapshot import parse_timetable_binary
from commute_etl.timetable import NO_DELAY_PROFILE, NOT_SERVED, build_timetable
from commute_etl.transxchange import STOP_TIMES_SCHEMA
from commute_etl.walks import (
    WalkGraph,
    WalksTable,
    deserialize_walks_bin,
    pack_walk_graph,
    serialize_walks_bin,
)

WEEKDAY = date(2027, 1, 19)
SATURDAY = date(2027, 1, 23)

_ALL_WEEK = (
    "<RegularDayType><DaysOfWeek><MondayToSunday/></DaysOfWeek></RegularDayType>"
)
_WEEKDAYS = (
    "<RegularDayType><DaysOfWeek><MondayToFriday/></DaysOfWeek></RegularDayType>"
)
_MON_TO_SAT = (
    "<RegularDayType><DaysOfWeek><MondayToSaturday/></DaysOfWeek></RegularDayType>"
)
_SUNDAY_ONLY = "<RegularDayType><DaysOfWeek><Sunday/></DaysOfWeek></RegularDayType>"
_SATURDAY_ONLY = "<RegularDayType><DaysOfWeek><Saturday/></DaysOfWeek></RegularDayType>"

# Three well-separated London bus stops (OSGB36 Easting/Northing):
# - 490000100A: near King's Cross (~51.5308, -0.1238)
# - 490000100B: 40 m from 490000100A (same H3 Res-9 hex!)
# - 490000200A: Angel (~51.5322, -0.1058)
# - 490000300A: Dalston (~51.5462, -0.0754)
_BUS_38_STOPS: tuple[tuple[str, str, int, int], ...] = (
    ("490000100A", "King's Cross Road", 530280, 182980),
    ("490000100B", "King's Cross Road", 530300, 182990),
    ("490000200A", "Angel Islington", 531520, 183160),
    ("490000300A", "Dalston Junction", 533600, 184770),
)


def _bus_xml(
    *,
    line: str = "38",
    code: str = "40-38-_-y05-1",
    stops: tuple[tuple[str, str, int, int], ...] = _BUS_38_STOPS,
    journeys: str | None = None,
    profile: str = _ALL_WEEK,
    start: str = "2027-01-01",
    end: str = "2027-12-31",
    mode: str = "bus",
    root_attrs: str = "",
    run_times: tuple[str, ...] | None = None,
    from_waits: tuple[str, ...] | None = None,
    to_waits: tuple[str, ...] | None = None,
    serviced_orgs: str = "",
) -> str:
    """Build a minimal valid TransXChange bus XML document."""
    if journeys is None:
        journeys = (
            "<VehicleJourney>"
            "<VehicleJourneyCode>VJ_AM</VehicleJourneyCode>"
            "<JourneyPatternRef>JP1</JourneyPatternRef>"
            "<DepartureTime>08:00:00</DepartureTime>"
            "</VehicleJourney>"
        )

    points_parts: list[str] = []
    for atco, name, x, y in stops:
        safe_name = name.replace("&", "&amp;")
        loc = f"<Easting>{x}</Easting><Northing>{y}</Northing>"
        points_parts.append(
            f"<StopPoint><AtcoCode>{atco}</AtcoCode>"
            f"<Descriptor><CommonName>{safe_name}</CommonName></Descriptor>"
            f"<Place><Location>{loc}</Location></Place></StopPoint>"
        )

    links_parts: list[str] = []
    for idx in range(len(stops) - 1):
        rt = run_times[idx] if run_times is not None else "PT3M"
        fw = (
            f"<WaitTime>{from_waits[idx]}</WaitTime>"
            if from_waits is not None and from_waits[idx]
            else ""
        )
        tw = (
            f"<WaitTime>{to_waits[idx]}</WaitTime>"
            if to_waits is not None and to_waits[idx]
            else ""
        )
        links_parts.append(
            f'<JourneyPatternTimingLink id="TL{idx}">'
            f"<From><StopPointRef>{stops[idx][0]}</StopPointRef>{fw}</From>"
            f"<To><StopPointRef>{stops[idx + 1][0]}</StopPointRef>{tw}</To>"
            f"<RunTime>{rt}</RunTime>"
            "</JourneyPatternTimingLink>"
        )

    mode_xml = f"<Mode>{mode}</Mode>" if mode else ""
    end_xml = f"<EndDate>{end}</EndDate>" if end else ""
    so_xml = (
        f"<ServicedOrganisations>{serviced_orgs}</ServicedOrganisations>"
        if serviced_orgs
        else ""
    )
    return (
        '<?xml version="1.0" encoding="utf-8"?>'
        f'<TransXChange xmlns="http://www.transxchange.org.uk/" {root_attrs}>'
        f"{so_xml}"
        f"<StopPoints>{''.join(points_parts)}</StopPoints>"
        "<JourneyPatternSections>"
        f'<JourneyPatternSection id="S1">{"".join(links_parts)}'
        "</JourneyPatternSection>"
        "</JourneyPatternSections>"
        "<Services><Service>"
        f"<ServiceCode>{code}</ServiceCode>"
        f'<Lines><Line id="L1"><LineName>{line}</LineName></Line></Lines>'
        f"<OperatingPeriod><StartDate>{start}</StartDate>{end_xml}</OperatingPeriod>"
        f"<OperatingProfile>{profile}</OperatingProfile>"
        f"{mode_xml}"
        "<StandardService>"
        '<JourneyPattern id="JP1">'
        "<JourneyPatternSectionRefs>S1</JourneyPatternSectionRefs>"
        "</JourneyPattern>"
        "</StandardService>"
        "</Service></Services>"
        f"<VehicleJourneys>{journeys}</VehicleJourneys>"
        "</TransXChange>"
    )


def _write_nested_tfl_archive(
    path: Path,
    bus_docs: dict[str, str],
    *,
    replacement_docs: dict[str, str] | None = None,
) -> Path:
    """Write a nested TfL journey-planner-timetables.zip with bus zip(s)."""
    bus_buf = io.BytesIO()
    with zipfile.ZipFile(bus_buf, "w") as inner:
        for name, xml_text in bus_docs.items():
            inner.writestr(name, xml_text)

    with zipfile.ZipFile(path, "w") as outer:
        outer.writestr("LULDLRTRAMRIVERCABLE FULL 2027.zip", b"not-bus")
        outer.writestr("BUS FULL 2027.zip", bus_buf.getvalue())
        if replacement_docs:
            repl_buf = io.BytesIO()
            with zipfile.ZipFile(repl_buf, "w") as repl_zip:
                for name, xml_text in replacement_docs.items():
                    repl_zip.writestr(name, xml_text)
            outer.writestr("Rail Replacement Bus 2027.zip", repl_buf.getvalue())
    return path


def _decode_timetable_full(data: bytes) -> dict[str, Any]:
    """Decode LCMT v1 stop names, route metadata, trip profiles, and transfers."""
    (
        _magic,
        _ver,
        _flags,
        num_stops,
        num_routes,
        num_trips,
        num_route_stops,
        num_stop_times,
        num_transfers,
        num_stop_routes,
    ) = struct.unpack_from("<4s2H7I", data, 0)
    pos = 36

    def read_arr(count: int, code: str, size: int) -> tuple[int, ...]:
        nonlocal pos
        vals = struct.unpack_from(f"<{count}{code}", data, pos) if count else ()
        pos += count * size
        return vals

    stop_route_offsets = read_arr(num_stops + 1, "I", 4)
    stop_routes = read_arr(num_stop_routes, "H", 2)
    route_stop_offsets = read_arr(num_routes + 1, "I", 4)
    route_trip_offsets = read_arr(num_routes + 1, "I", 4)
    route_modes = read_arr(num_routes, "B", 1)
    route_line_ids = read_arr(num_routes, "H", 2)
    route_stops = read_arr(num_route_stops, "H", 2)
    trip_stop_time_offsets = read_arr(num_trips + 1, "I", 4)
    trip_window_masks = read_arr(num_trips, "B", 1)
    trip_delay_profiles = read_arr(num_trips, "H", 2)
    arrivals = read_arr(num_stop_times, "H", 2)
    departures = read_arr(num_stop_times, "H", 2)
    transfer_offsets = read_arr(num_stops + 1, "I", 4)
    transfer_to_stop = read_arr(num_transfers, "H", 2)
    transfer_walk_mins = read_arr(num_transfers, "B", 1)

    stop_name_offsets = read_arr(num_stops + 1, "I", 4)
    stop_names_raw = data[pos : pos + stop_name_offsets[-1]]
    pos += stop_name_offsets[-1]
    stop_names = [
        stop_names_raw[stop_name_offsets[i] : stop_name_offsets[i + 1]].decode("utf-8")
        for i in range(num_stops)
    ]

    route_name_offsets = read_arr(num_routes + 1, "I", 4)
    route_names_raw = data[pos : pos + route_name_offsets[-1]]
    pos += route_name_offsets[-1]
    route_names = [
        route_names_raw[route_name_offsets[i] : route_name_offsets[i + 1]].decode(
            "utf-8"
        )
        for i in range(num_routes)
    ]
    assert pos == len(data)

    transfers: dict[tuple[int, int], int] = {}
    for from_stop in range(num_stops):
        for idx in range(transfer_offsets[from_stop], transfer_offsets[from_stop + 1]):
            transfers[from_stop, transfer_to_stop[idx]] = transfer_walk_mins[idx]

    return {
        "stop_names": stop_names,
        "route_names": route_names,
        "route_modes": route_modes,
        "route_line_ids": route_line_ids,
        "route_stop_offsets": route_stop_offsets,
        "route_stops": route_stops,
        "route_trip_offsets": route_trip_offsets,
        "stop_route_offsets": stop_route_offsets,
        "stop_routes": stop_routes,
        "trip_stop_time_offsets": trip_stop_time_offsets,
        "trip_window_masks": trip_window_masks,
        "trip_delay_profiles": trip_delay_profiles,
        "arrivals": arrivals,
        "departures": departures,
        "transfers": transfers,
    }


# King's Cross in `_sample_rail_stop_times`, where `_street` starts.
_KX_LAT, _KX_LON = 51.5308, -0.1238


def _north(metres: float) -> tuple[float, float]:
    """Find the point this far north of King's Cross."""
    return _KX_LAT + math.degrees(metres / 6_371_008.8), _KX_LON


def _street(*links: tuple[float, float, float]) -> WalkGraph:
    """Build streets from (start, end, minutes), in metres north of the station."""
    ends = sorted({metres for start, end, _ in links for metres in (start, end)})
    ids = {metres: idx for idx, metres in enumerate(ends)}
    return pack_walk_graph(
        pl.DataFrame(
            [(ids[metres], *_north(metres), True) for metres in ends],
            schema=["id", "lat", "lon", "street"],
            orient="row",
        ),
        pl.DataFrame(
            [
                (ids[a], ids[b], mins * 60.0)
                for start, end, mins in links
                for a, b in ((start, end), (end, start))
            ],
            schema=["start", "end", "secs"],
            orient="row",
        ),
        ways_parsed=1,
    )


def _bus_net(
    stops_at: list[float], routes: dict[str, tuple[int, ...]]
) -> ParsedBusNetwork:
    """Build bus stops north of King's Cross, and one trip for each route."""
    return ParsedBusNetwork(
        clusters=tuple(
            BusCluster(1000 + i, f"Stop {i} (Bus)", *_north(metres))
            for i, metres in enumerate(stops_at)
        ),
        trips=tuple(
            ClusteredBusTrip(
                line=line,
                window_mask=WINDOW_WEEKDAY_AM,
                cluster_indices=stops,
                arrivals=tuple(480 + 5 * i for i in range(len(stops))),
                departures=tuple(480 + 5 * i for i in range(len(stops))),
            )
            for line, stops in routes.items()
        ),
        lines=tuple(routes),
    )


def _bus_walks(net: ParsedBusNetwork, graph: WalkGraph) -> dict[tuple[int, int], int]:
    """Return the minutes between bus stops, numbered as in `net`."""
    payload, n_rail, _, _ = build_buses_timetable(_sample_rail_stop_times(), net, graph)
    bus_stops = range(n_rail, n_rail + len(net.clusters))
    return {
        (a - n_rail, b - n_rail): mins
        for (a, b), mins in _decode_timetable_full(payload)["transfers"].items()
        if a in bus_stops and b in bus_stops
    }


def _sample_rail_stop_times() -> pl.DataFrame:
    """Build a minimal 2-station rail timetable (King's Cross & Euston)."""
    rows = [
        {
            "service_day": "weekday",
            "trip_id": "vic-1",
            "line": "Victoria",
            "mode": "tube",
            "stop_sequence": 0,
            "station_id": "940GZZLUKSX",
            "station_name": "King's Cross St. Pancras",
            "lat": 51.5308,
            "lon": -0.1238,
            "arrival_mins": 480,
            "departure_mins": 480,
        },
        {
            "service_day": "weekday",
            "trip_id": "vic-1",
            "line": "Victoria",
            "mode": "tube",
            "stop_sequence": 1,
            "station_id": "940GZZLUEUS",
            "station_name": "Euston",
            "lat": 51.5282,
            "lon": -0.1337,
            "arrival_mins": 483,
            "departure_mins": 483,
        },
    ]
    return pl.DataFrame(rows, schema=STOP_TIMES_SCHEMA)


def test_parse_tfl_bus_network_windows_sunday_shift_and_exclusions(
    tmp_path: Path,
) -> None:
    """Parse AM, PM, Saturday late, and Sunday 00:00-03:00 (+1440); skip replacement."""
    journeys = (
        # Weekday AM (included, mask=1).
        f"<VehicleJourney><OperatingProfile>{_WEEKDAYS}</OperatingProfile>"
        "<VehicleJourneyCode>VJ_AM</VehicleJourneyCode>"
        "<JourneyPatternRef>JP1</JourneyPatternRef>"
        "<DepartureTime>08:00:00</DepartureTime></VehicleJourney>"
        # Weekday midday (excluded).
        f"<VehicleJourney><OperatingProfile>{_WEEKDAYS}</OperatingProfile>"
        "<VehicleJourneyCode>VJ_MID</VehicleJourneyCode>"
        "<JourneyPatternRef>JP1</JourneyPatternRef>"
        "<DepartureTime>12:30:00</DepartureTime></VehicleJourney>"
        # Weekday PM (included, mask=4).
        f"<VehicleJourney><OperatingProfile>{_WEEKDAYS}</OperatingProfile>"
        "<VehicleJourneyCode>VJ_PM</VehicleJourneyCode>"
        "<JourneyPatternRef>JP1</JourneyPatternRef>"
        "<DepartureTime>17:30:00</DepartureTime></VehicleJourney>"
        # Saturday 23:45 (included, mask=2).
        f"<VehicleJourney><OperatingProfile>{_SATURDAY_ONLY}</OperatingProfile>"
        "<VehicleJourneyCode>VJ_SAT</VehicleJourneyCode>"
        "<JourneyPatternRef>JP1</JourneyPatternRef>"
        "<DepartureTime>23:45:00</DepartureTime></VehicleJourney>"
        # Saturday 01:00 without DepartureDayShift = Friday night (excluded).
        f"<VehicleJourney><OperatingProfile>{_SATURDAY_ONLY}</OperatingProfile>"
        "<VehicleJourneyCode>VJ_FRI_NIGHT</VehicleJourneyCode>"
        "<JourneyPatternRef>JP1</JourneyPatternRef>"
        "<DepartureTime>01:00:00</DepartureTime></VehicleJourney>"
        # Sunday 00:45 without DepartureDayShift -> shifted +1440 (mask=2).
        f"<VehicleJourney><OperatingProfile>{_SUNDAY_ONLY}</OperatingProfile>"
        "<VehicleJourneyCode>VJ_SUN_LATE</VehicleJourneyCode>"
        "<JourneyPatternRef>JP1</JourneyPatternRef>"
        "<DepartureTime>00:45:00</DepartureTime></VehicleJourney>"
        # All-week 01:30 with DepartureDayShift=1 -> runs on Saturday night once,
        # must NOT be double-counted on Sunday.
        f"<VehicleJourney><OperatingProfile>{_ALL_WEEK}</OperatingProfile>"
        "<VehicleJourneyCode>VJ_SHIFTED</VehicleJourneyCode>"
        "<JourneyPatternRef>JP1</JourneyPatternRef>"
        "<DepartureTime>01:30:00</DepartureTime>"
        "<DepartureDayShift>1</DepartureDayShift></VehicleJourney>"
        # MondayToSaturday journeys: run on target weekday (09:00) and
        # Saturday (23:35), and do NOT run on Sunday (00:30).
        f"<VehicleJourney><OperatingProfile>{_MON_TO_SAT}</OperatingProfile>"
        "<VehicleJourneyCode>VJ_M2S_AM</VehicleJourneyCode>"
        "<JourneyPatternRef>JP1</JourneyPatternRef>"
        "<DepartureTime>09:00:00</DepartureTime></VehicleJourney>"
        f"<VehicleJourney><OperatingProfile>{_MON_TO_SAT}</OperatingProfile>"
        "<VehicleJourneyCode>VJ_M2S_SAT</VehicleJourneyCode>"
        "<JourneyPatternRef>JP1</JourneyPatternRef>"
        "<DepartureTime>23:35:00</DepartureTime></VehicleJourney>"
        f"<VehicleJourney><OperatingProfile>{_MON_TO_SAT}</OperatingProfile>"
        "<VehicleJourneyCode>VJ_M2S_SUN_EXCL</VehicleJourneyCode>"
        "<JourneyPatternRef>JP1</JourneyPatternRef>"
        "<DepartureTime>00:30:00</DepartureTime></VehicleJourney>"
    )
    archive = _write_nested_tfl_archive(
        tmp_path / "journey-planner-timetables.zip",
        {
            "tfl_40-38-_-y05-100.xml": _bus_xml(line="38", journeys=journeys),
            "tfl_40-38-replacement.xml": _bus_xml(line="R38"),
            "tfl_63-TRM-_-y05-1.xml": _bus_xml(line="Tram1", mode="tram"),
        },
        replacement_docs={"tfl_99-UL1-_-y05-1.xml": _bus_xml(line="UL1")},
    )

    net = parse_tfl_bus_network(archive, weekday=WEEKDAY, saturday=SATURDAY)

    # Replacement zip, replacement XML, and non-bus tram XML must be ignored.
    assert net.lines == ("38",)
    # 490000100A and 490000100B share one H3 Res-9 cell -> 3 unique clusters.
    assert len(net.clusters) == 3
    assert [c.h3_index for c in net.clusters] == sorted(
        c.h3_index for c in net.clusters
    )
    assert all(c.name.endswith(" (Bus)") for c in net.clusters)

    # 7 surviving trips: AM (480), MondayToSaturday AM (540), PM (1050),
    # MondayToSaturday Sat 23:35 (1415), Sat 23:45 (1425), Sun 00:45 shifted
    # (1485), Sat shifted 01:30 (1530).
    trip_summaries = sorted(
        (t.window_mask, t.arrivals[0], t.departures[0]) for t in net.trips
    )
    assert trip_summaries == [
        (WINDOW_WEEKDAY_AM, 480, 483),
        (WINDOW_WEEKDAY_AM, 540, 543),
        (WINDOW_SATURDAY_LATE, 1415, 1418),
        (WINDOW_SATURDAY_LATE, 1425, 1428),
        (WINDOW_SATURDAY_LATE, 1485, 1488),
        (WINDOW_SATURDAY_LATE, 1530, 1533),
        (WINDOW_WEEKDAY_PM, 1050, 1053),
    ]
    # Consecutive calls in the same H3 hex kept first arrival (480) and last
    # departure (480 + 3 = 483)!
    am_trip = next(
        t
        for t in net.trips
        if t.window_mask == WINDOW_WEEKDAY_AM and t.arrivals[0] == 480
    )
    assert am_trip.arrivals == (480, 486, 489)
    assert am_trip.departures == (483, 486, 489)


def test_saturday_buses_keep_only_times_the_map_can_use(tmp_path: Path) -> None:
    """Blank times before 12:00, after 14:00 and before 23:30, but on no weekday."""

    def journeys(profile: str, *departures: str) -> str:
        return "".join(
            f"<VehicleJourney><OperatingProfile>{profile}</OperatingProfile>"
            f"<VehicleJourneyCode>VJ{time}</VehicleJourneyCode>"
            "<JourneyPatternRef>JP1</JourneyPatternRef>"
            f"<DepartureTime>{time}:00</DepartureTime></VehicleJourney>"
            for time in departures
        )

    # Trips call at minutes 0 to 3, 6 and 9.
    saturday = ("11:50", "11:52", "11:55", "13:51", "13:53", "13:56")
    late = ("23:22", "23:25")
    archive = _write_nested_tfl_archive(
        tmp_path / "journey-planner-timetables.zip",
        {
            "tfl_40-38-_-y05-100.xml": _bus_xml(
                line="38",
                journeys=journeys(_WEEKDAYS, "06:55")
                + journeys(_SATURDAY_ONLY, *saturday, *late),
            )
        },
    )
    net = parse_tfl_bus_network(archive, weekday=WEEKDAY, saturday=SATURDAY)
    blank = NOT_SERVED
    assert [(t.window_mask, t.arrivals, t.departures) for t in net.trips] == [
        (WINDOW_WEEKDAY_AM, (415, 421, 424), (418, 421, 424)),
        # Nobody can board the 11:50 after 12:00, as it ends at 11:59, and the
        # 11:52 only reaches its last stop after then.
        (WINDOW_SATURDAY_AFTERNOON, (blank, 721, 724), (blank, 721, 724)),
        (WINDOW_SATURDAY_AFTERNOON, (831, 837, 840), (834, 837, 840)),
        (WINDOW_SATURDAY_AFTERNOON, (833, 839, blank), (836, 839, blank)),
        # The 13:56 has no second stop by 14:00.
        (WINDOW_SATURDAY_LATE, (blank, 1411, 1414), (blank, 1411, 1414)),
    ]


def test_each_saturday_window_uses_its_own_newest_file(tmp_path: Path) -> None:
    """Keep the late buses when a newer file only has daytime ones."""
    for name, start, departures in (
        ("100", "2026-12-19", ("13:00", "23:45")),
        ("200", "2027-01-10", ("13:10",)),
    ):
        journeys = "".join(
            f"<VehicleJourney><OperatingProfile>{_SATURDAY_ONLY}</OperatingProfile>"
            f"<VehicleJourneyCode>VJ{time}</VehicleJourneyCode>"
            "<JourneyPatternRef>JP1</JourneyPatternRef>"
            f"<DepartureTime>{time}:00</DepartureTime></VehicleJourney>"
            for time in departures
        )
        (tmp_path / f"tfl_40-38-_-y05-{name}.xml").write_text(
            _bus_xml(line="38", start=start, journeys=journeys), encoding="utf-8"
        )

    net = parse_tfl_bus_network(tmp_path, weekday=WEEKDAY, saturday=SATURDAY)
    assert sorted((t.window_mask, t.arrivals[0]) for t in net.trips) == [
        (WINDOW_SATURDAY_LATE, 1425),
        (WINDOW_SATURDAY_AFTERNOON, 790),
    ]


def test_saturday_afternoon_never_moves_other_stops(tmp_path: Path) -> None:
    """Keep the usual stops as they were, and skip any used only then."""
    usual = tmp_path / "tfl_40-38-_-y05-1.xml"
    usual.write_text(_bus_xml(line="38"), encoding="utf-8")
    before = parse_tfl_bus_network(tmp_path, weekday=WEEKDAY, saturday=SATURDAY)

    # Share a cluster with King's Cross Road, then call somewhere new.
    stops = (
        ("490000100C", "Diverted Stop", 530310, 183000),
        ("490000900A", "Saturday Market", 527000, 180000),
        *_BUS_38_STOPS[-2:],
    )
    diverted = _bus_xml(line="99", stops=stops, profile=_SATURDAY_ONLY)
    (tmp_path / "tfl_40-99-_-y05-1.xml").write_text(
        diverted.replace("08:00:00", "13:00:00"), encoding="utf-8"
    )
    after = parse_tfl_bus_network(tmp_path, weekday=WEEKDAY, saturday=SATURDAY)
    assert after.clusters == before.clusters
    assert after.trips[:-1] == before.trips
    assert after.trips[-1].window_mask == WINDOW_SATURDAY_AFTERNOON
    assert after.trips[-1].arrivals == (780, 786, 789)
    assert {after.clusters[i].name for i in after.trips[-1].cluster_indices} == {
        cluster.name for cluster in before.clusters
    }


def test_parse_tfl_bus_network_deduplicates_line_to_latest_xml(tmp_path: Path) -> None:
    """Keep only the single latest active XML file per bus line."""
    xml_dir = tmp_path / "bus_xmls"
    xml_dir.mkdir()

    # Line 38: newer StartDate wins over older StartDate.
    (xml_dir / "tfl_40-38-_-y05-100.xml").write_text(
        _bus_xml(
            line="38",
            start="2026-01-01",
            end="2027-12-31",
            journeys=(
                "<VehicleJourney><VehicleJourneyCode>OLD</VehicleJourneyCode>"
                "<JourneyPatternRef>JP1</JourneyPatternRef>"
                "<DepartureTime>07:00:00</DepartureTime></VehicleJourney>"
            ),
        ),
        encoding="utf-8",
    )
    (xml_dir / "tfl_40-38-_-y05-200.xml").write_text(
        _bus_xml(
            line="38",
            start="2027-01-10",
            end="2027-12-31",
            journeys=(
                "<VehicleJourney><VehicleJourneyCode>NEW</VehicleJourneyCode>"
                "<JourneyPatternRef>JP1</JourneyPatternRef>"
                "<DepartureTime>08:15:00</DepartureTime></VehicleJourney>"
            ),
        ),
        encoding="utf-8",
    )

    # Line 149: same StartDate, higher RevisionNumber / filename rev wins.
    (xml_dir / "tfl_40-149-_-y05-500.xml").write_text(
        _bus_xml(
            line="149",
            start="2027-01-01",
            end="2027-12-31",
            root_attrs='RevisionNumber="1"',
            journeys=(
                "<VehicleJourney><VehicleJourneyCode>OLD149</VehicleJourneyCode>"
                "<JourneyPatternRef>JP1</JourneyPatternRef>"
                "<DepartureTime>07:10:00</DepartureTime></VehicleJourney>"
            ),
        ),
        encoding="utf-8",
    )
    (xml_dir / "tfl_40-149-_-y05-600.xml").write_text(
        _bus_xml(
            line="149",
            start="2027-01-01",
            end="2027-12-31",
            root_attrs='RevisionNumber="2"',
            journeys=(
                "<VehicleJourney><VehicleJourneyCode>NEW149</VehicleJourneyCode>"
                "<JourneyPatternRef>JP1</JourneyPatternRef>"
                "<DepartureTime>08:45:00</DepartureTime></VehicleJourney>"
            ),
        ),
        encoding="utf-8",
    )

    # Future schedule (StartDate after both target dates) must be ignored.
    (xml_dir / "tfl_40-38-_-y05-999.xml").write_text(
        _bus_xml(
            line="38",
            start="2027-06-01",
            end="2027-12-31",
            journeys=(
                "<VehicleJourney><VehicleJourneyCode>FUTURE</VehicleJourneyCode>"
                "<JourneyPatternRef>JP1</JourneyPatternRef>"
                "<DepartureTime>09:30:00</DepartureTime></VehicleJourney>"
            ),
        ),
        encoding="utf-8",
    )

    net = parse_tfl_bus_network(xml_dir, weekday=WEEKDAY, saturday=SATURDAY)

    assert net.lines == ("149", "38")
    by_line = {t.line: t.arrivals[0] for t in net.trips}
    assert by_line == {"38": 8 * 60 + 15, "149": 8 * 60 + 45}


def test_parse_tfl_bus_network_drops_degenerate_single_hex_trips(
    tmp_path: Path,
) -> None:
    """Drop trips whose stops all collapse into one H3 Res-9 cell."""
    same_hex_stops = (
        ("490000100A", "Stop A", 530280, 182980),
        ("490000100B", "Stop B", 530295, 182985),
    )
    flat_zip = tmp_path / "buses.zip"
    with zipfile.ZipFile(flat_zip, "w") as zf:
        zf.writestr("bus_short.xml", _bus_xml(line="999", stops=same_hex_stops))

    with pytest.raises(ValueError, match="No TfL bus trips run"):
        parse_tfl_bus_network(flat_zip, weekday=WEEKDAY, saturday=SATURDAY)


def test_parse_tfl_bus_network_per_window_dedup_and_bank_holiday_skip(
    tmp_path: Path,
) -> None:
    """Keep weekday and Saturday-late trips across handovers and ignore HolidaysOnly."""
    xml_dir = tmp_path / "handover_xmls"
    xml_dir.mkdir()

    # 1. Newer bank-holiday-only XML must NOT wipe out an active regular line.
    (xml_dir / "tfl_40-38-_-y05-100.xml").write_text(
        _bus_xml(
            line="38",
            start="2026-12-19",
            end="2027-12-31",
            journeys=(
                f"<VehicleJourney><OperatingProfile>{_WEEKDAYS}</OperatingProfile>"
                "<VehicleJourneyCode>VJ38_WD</VehicleJourneyCode>"
                "<JourneyPatternRef>JP1</JourneyPatternRef>"
                "<DepartureTime>08:00:00</DepartureTime></VehicleJourney>"
            ),
        ),
        encoding="utf-8",
    )
    holidays_only = "<RegularDayType><HolidaysOnly/></RegularDayType>"
    (xml_dir / "tfl_40-38-_-y05-200.xml").write_text(
        _bus_xml(
            line="38",
            start="2027-01-10",
            end="2027-12-31",
            profile=holidays_only,
            journeys=(
                f"<VehicleJourney><OperatingProfile>{holidays_only}</OperatingProfile>"
                "<VehicleJourneyCode>VJ38_BH</VehicleJourneyCode>"
                "<JourneyPatternRef>JP1</JourneyPatternRef>"
                "<DepartureTime>08:30:00</DepartureTime></VehicleJourney>"
            ),
        ),
        encoding="utf-8",
    )

    # 2. Schedule handover: File 1 ends Friday 2027-01-22 (weekday trips),
    # File 2 starts Saturday 2027-01-23 (Saturday-late trips, distinct stops).
    file1_stops = (
        ("490000100A", "King's Cross Road", 530280, 182980),
        ("490000200A", "Angel Islington", 531520, 183160),
    )
    file2_stops = (
        ("490000200A", "Angel Islington", 531520, 183160),
        ("490000300A", "Dalston Junction", 533600, 184770),
    )
    (xml_dir / "tfl_8-279-_-y05-62022.xml").write_text(
        _bus_xml(
            line="279",
            stops=file1_stops,
            start="2026-12-19",
            end="2027-01-22",
            journeys=(
                f"<VehicleJourney><OperatingProfile>{_WEEKDAYS}</OperatingProfile>"
                "<VehicleJourneyCode>VJ279_WD</VehicleJourneyCode>"
                "<JourneyPatternRef>JP1</JourneyPatternRef>"
                "<DepartureTime>08:10:00</DepartureTime></VehicleJourney>"
            ),
        ),
        encoding="utf-8",
    )
    (xml_dir / "tfl_8-279-_-y05-62023.xml").write_text(
        _bus_xml(
            line="279",
            stops=file2_stops,
            start="2027-01-23",
            end="2027-12-23",
            journeys=(
                f"<VehicleJourney><OperatingProfile>{_SATURDAY_ONLY}</OperatingProfile>"
                "<VehicleJourneyCode>VJ279_SAT</VehicleJourneyCode>"
                "<JourneyPatternRef>JP1</JourneyPatternRef>"
                "<DepartureTime>23:40:00</DepartureTime></VehicleJourney>"
            ),
        ),
        encoding="utf-8",
    )

    net = parse_tfl_bus_network(xml_dir, weekday=WEEKDAY, saturday=SATURDAY)

    assert net.lines == ("279", "38")
    trips_38 = [t for t in net.trips if t.line == "38"]
    assert [(t.window_mask, t.arrivals[0]) for t in trips_38] == [
        (WINDOW_WEEKDAY_AM, 8 * 60),
    ]
    trips_279 = sorted(
        (t.window_mask, t.arrivals[0]) for t in net.trips if t.line == "279"
    )
    assert trips_279 == [
        (WINDOW_WEEKDAY_AM, 8 * 60 + 10),
        (WINDOW_SATURDAY_LATE, 23 * 60 + 40),
    ]
    # Both File 1's and File 2's stops must be present in clusters.
    cluster_names = {c.name for c in net.clusters}
    assert {
        "King's Cross Road (Bus)",
        "Angel Islington (Bus)",
        "Dalston Junction (Bus)",
    } <= cluster_names


def test_parse_tfl_bus_network_deduplicates_saturday_and_sunday_late_separately(
    tmp_path: Path,
) -> None:
    """Deduplicate Saturday pre-midnight and Sunday post-midnight trips separately."""
    xml_dir = tmp_path / "sat_sun_dedup_xmls"
    xml_dir.mkdir()

    sat_only_stops = (
        ("490000100A", "King's Cross Road", 530280, 182980),
        ("490000200A", "Angel Islington", 531520, 183160),
    )
    sun_only_stops = (
        ("490000200A", "Angel Islington", 531520, 183160),
        ("490000300A", "Dalston Junction", 533600, 184770),
    )

    # Direction 1: Base file (2026-12-01..2027-12-31) has Saturday 23:15 +
    # Sunday 00:45; newer one-day Saturday diversion (2027-01-23..2027-01-23)
    # has Saturday 23:20. Must keep 23:20 (1400) AND 00:45 (1485), dropping 23:15.
    (xml_dir / "tfl_40-23-_-y05-100.xml").write_text(
        _bus_xml(
            line="23",
            stops=sun_only_stops,
            start="2026-12-01",
            end="2027-12-31",
            journeys=(
                f"<VehicleJourney><OperatingProfile>{_SATURDAY_ONLY}</OperatingProfile>"
                "<VehicleJourneyCode>VJ23_BASE_SAT</VehicleJourneyCode>"
                "<JourneyPatternRef>JP1</JourneyPatternRef>"
                "<DepartureTime>23:35:00</DepartureTime></VehicleJourney>"
                f"<VehicleJourney><OperatingProfile>{_SUNDAY_ONLY}</OperatingProfile>"
                "<VehicleJourneyCode>VJ23_BASE_SUN</VehicleJourneyCode>"
                "<JourneyPatternRef>JP1</JourneyPatternRef>"
                "<DepartureTime>00:45:00</DepartureTime></VehicleJourney>"
            ),
        ),
        encoding="utf-8",
    )
    (xml_dir / "tfl_40-23-_-y05-200.xml").write_text(
        _bus_xml(
            line="23",
            stops=sat_only_stops,
            start="2027-01-23",
            end="2027-01-23",
            journeys=(
                f"<VehicleJourney><OperatingProfile>{_SATURDAY_ONLY}</OperatingProfile>"
                "<VehicleJourneyCode>VJ23_DIV_SAT</VehicleJourneyCode>"
                "<JourneyPatternRef>JP1</JourneyPatternRef>"
                "<DepartureTime>23:45:00</DepartureTime></VehicleJourney>"
            ),
        ),
        encoding="utf-8",
    )

    # Direction 2: Old file ending Saturday (..2027-01-23, Saturday 23:15) AND
    # new file starting Sunday (2027-01-24.., Sunday 00:45) -> keeps BOTH
    # 1395 (23:15) AND 1485 (00:45).
    (xml_dir / "tfl_40-55-_-y05-100.xml").write_text(
        _bus_xml(
            line="55",
            stops=sat_only_stops,
            start="2026-12-01",
            end="2027-01-23",
            journeys=(
                f"<VehicleJourney><OperatingProfile>{_SATURDAY_ONLY}</OperatingProfile>"
                "<VehicleJourneyCode>VJ55_OLD_SAT</VehicleJourneyCode>"
                "<JourneyPatternRef>JP1</JourneyPatternRef>"
                "<DepartureTime>23:35:00</DepartureTime></VehicleJourney>"
            ),
        ),
        encoding="utf-8",
    )
    (xml_dir / "tfl_40-55-_-y05-200.xml").write_text(
        _bus_xml(
            line="55",
            stops=sun_only_stops,
            start="2027-01-24",
            end="2027-12-31",
            journeys=(
                f"<VehicleJourney><OperatingProfile>{_SUNDAY_ONLY}</OperatingProfile>"
                "<VehicleJourneyCode>VJ55_NEW_SUN</VehicleJourneyCode>"
                "<JourneyPatternRef>JP1</JourneyPatternRef>"
                "<DepartureTime>00:45:00</DepartureTime></VehicleJourney>"
            ),
        ),
        encoding="utf-8",
    )

    net = parse_tfl_bus_network(xml_dir, weekday=WEEKDAY, saturday=SATURDAY)

    assert net.lines == ("23", "55")
    trips_23 = sorted(
        (t.window_mask, t.arrivals[0]) for t in net.trips if t.line == "23"
    )
    assert trips_23 == [
        (WINDOW_SATURDAY_LATE, 23 * 60 + 45),
        (WINDOW_SATURDAY_LATE, 24 * 60 + 45),
    ]
    trips_55 = sorted(
        (t.window_mask, t.arrivals[0]) for t in net.trips if t.line == "55"
    )
    assert trips_55 == [
        (WINDOW_SATURDAY_LATE, 23 * 60 + 35),
        (WINDOW_SATURDAY_LATE, 24 * 60 + 45),
    ]
    cluster_names = {c.name for c in net.clusters}
    assert {
        "King's Cross Road (Bus)",
        "Angel Islington (Bus)",
        "Dalston Junction (Bus)",
    } <= cluster_names


def test_parse_tfl_bus_network_respects_serviced_organisation_day_type(
    tmp_path: Path,
) -> None:
    """Filter school-day vs school-holiday journeys via ServicedOrganisationDayType."""
    serviced_orgs = (
        "<ServicedOrganisation>"
        "<OrganisationCode>SOId_XX-school</OrganisationCode>"
        "<Holidays>"
        "<DateRange>"
        "<StartDate>2027-02-15</StartDate>"
        "<EndDate>2027-02-19</EndDate>"
        "</DateRange>"
        "</Holidays>"
        "</ServicedOrganisation>"
    )
    school_day_profile = (
        f"{_WEEKDAYS}"
        "<ServicedOrganisationDayType>"
        "<DaysOfNonOperation><Holidays>"
        "<ServicedOrganisationRef>SOId_XX-school</ServicedOrganisationRef>"
        "</Holidays></DaysOfNonOperation>"
        "</ServicedOrganisationDayType>"
    )
    school_hol_profile = (
        f"{_WEEKDAYS}"
        "<ServicedOrganisationDayType>"
        "<DaysOfOperation><Holidays>"
        "<ServicedOrganisationRef>SOId_XX-school</ServicedOrganisationRef>"
        "</Holidays></DaysOfOperation>"
        "</ServicedOrganisationDayType>"
    )
    journeys = (
        f"<VehicleJourney><OperatingProfile>{school_day_profile}</OperatingProfile>"
        "<VehicleJourneyCode>VJ_TERM</VehicleJourneyCode>"
        "<JourneyPatternRef>JP1</JourneyPatternRef>"
        "<DepartureTime>08:00:00</DepartureTime></VehicleJourney>"
        f"<VehicleJourney><OperatingProfile>{school_hol_profile}</OperatingProfile>"
        "<VehicleJourneyCode>VJ_HOL</VehicleJourneyCode>"
        "<JourneyPatternRef>JP1</JourneyPatternRef>"
        "<DepartureTime>08:15:00</DepartureTime></VehicleJourney>"
        f"<VehicleJourney><OperatingProfile>{_WEEKDAYS}</OperatingProfile>"
        "<VehicleJourneyCode>VJ_ALL</VehicleJourneyCode>"
        "<JourneyPatternRef>JP1</JourneyPatternRef>"
        "<DepartureTime>08:30:00</DepartureTime></VehicleJourney>"
    )
    xml_dir = tmp_path / "school_xmls"
    xml_dir.mkdir()
    (xml_dir / "tfl_16-EL1-_-y05-60065.xml").write_text(
        _bus_xml(line="EL1", journeys=journeys, serviced_orgs=serviced_orgs),
        encoding="utf-8",
    )

    # Term-time weekday (2027-01-19): school-day + regular only.
    term_net = parse_tfl_bus_network(
        xml_dir, weekday=date(2027, 1, 19), saturday=date(2027, 1, 23)
    )
    assert sorted(t.arrivals[0] for t in term_net.trips) == [
        8 * 60,
        8 * 60 + 30,
    ]

    # School-holiday weekday (2027-02-16): school-holiday + regular only.
    hol_net = parse_tfl_bus_network(
        xml_dir, weekday=date(2027, 2, 16), saturday=date(2027, 2, 20)
    )
    assert sorted(t.arrivals[0] for t in hol_net.trips) == [
        8 * 60 + 15,
        8 * 60 + 30,
    ]


def test_parse_tfl_bus_network_special_days_without_end_date(
    tmp_path: Path,
) -> None:
    """Treat SpecialDaysOperation DateRange without EndDate as a single day."""
    non_op_single_day = (
        f"{_WEEKDAYS}"
        "<SpecialDaysOperation><DaysOfNonOperation>"
        "<DateRange><StartDate>2027-01-19</StartDate></DateRange>"
        "</DaysOfNonOperation></SpecialDaysOperation>"
    )
    op_single_day = (
        f"{_SUNDAY_ONLY}"
        "<SpecialDaysOperation><DaysOfOperation>"
        "<DateRange><StartDate>2027-01-19</StartDate></DateRange>"
        "</DaysOfOperation></SpecialDaysOperation>"
    )
    journeys = (
        f"<VehicleJourney><OperatingProfile>{non_op_single_day}</OperatingProfile>"
        "<VehicleJourneyCode>VJ_NON_OP</VehicleJourneyCode>"
        "<JourneyPatternRef>JP1</JourneyPatternRef>"
        "<DepartureTime>08:00:00</DepartureTime></VehicleJourney>"
        f"<VehicleJourney><OperatingProfile>{op_single_day}</OperatingProfile>"
        "<VehicleJourneyCode>VJ_OP</VehicleJourneyCode>"
        "<JourneyPatternRef>JP1</JourneyPatternRef>"
        "<DepartureTime>08:30:00</DepartureTime></VehicleJourney>"
    )
    xml_dir = tmp_path / "single_day_special_xmls"
    xml_dir.mkdir()
    (xml_dir / "tfl_40-38-_-y05-1.xml").write_text(
        _bus_xml(line="38", journeys=journeys),
        encoding="utf-8",
    )

    # On 2027-01-19: DaysOfNonOperation drops 08:00; DaysOfOperation adds 08:30.
    on_day = parse_tfl_bus_network(
        xml_dir, weekday=date(2027, 1, 19), saturday=SATURDAY
    )
    assert [t.arrivals[0] for t in on_day.trips] == [8 * 60 + 30]

    # On 2027-01-20: single-day ranges no longer match, so 08:00 runs alone.
    next_day = parse_tfl_bus_network(
        xml_dir, weekday=date(2027, 1, 20), saturday=SATURDAY
    )
    assert [t.arrivals[0] for t in next_day.trips] == [8 * 60]


def test_parse_tfl_bus_network_vj_timing_overrides_and_mid_route_waits(
    tmp_path: Path,
) -> None:
    """Apply VehicleJourneyTimingLink overrides and mid-route From/To WaitTime."""
    three_stops = (
        ("490000100A", "King's Cross Road", 530280, 182980),
        ("490000200A", "Angel Islington", 531520, 183160),
        ("490000300A", "Dalston Junction", 533600, 184770),
    )
    journeys = (
        # Base journey: TL0=4m + 2m To/WaitTime, TL1=1m From/WaitTime + 5m run.
        f"<VehicleJourney><OperatingProfile>{_WEEKDAYS}</OperatingProfile>"
        "<VehicleJourneyCode>VJ_BASE</VehicleJourneyCode>"
        "<JourneyPatternRef>JP1</JourneyPatternRef>"
        "<DepartureTime>08:00:00</DepartureTime></VehicleJourney>"
        # Overridden journey: TL1 run overridden to 8m and From/WaitTime to 2m.
        f"<VehicleJourney><OperatingProfile>{_WEEKDAYS}</OperatingProfile>"
        "<VehicleJourneyCode>VJ_OV</VehicleJourneyCode>"
        "<JourneyPatternRef>JP1</JourneyPatternRef>"
        "<DepartureTime>08:20:00</DepartureTime>"
        "<VehicleJourneyTimingLink>"
        "<JourneyPatternTimingLinkRef>TL1</JourneyPatternTimingLinkRef>"
        "<From><WaitTime>PT2M</WaitTime></From>"
        "<RunTime>PT8M</RunTime>"
        "</VehicleJourneyTimingLink>"
        "</VehicleJourney>"
    )
    xml_dir = tmp_path / "timing_xmls"
    xml_dir.mkdir()
    (xml_dir / "tfl_40-145-_-y05-1.xml").write_text(
        _bus_xml(
            line="145",
            stops=three_stops,
            run_times=("PT4M", "PT5M"),
            from_waits=("", "PT1M"),
            to_waits=("PT2M", ""),
            journeys=journeys,
        ),
        encoding="utf-8",
    )

    net = parse_tfl_bus_network(xml_dir, weekday=WEEKDAY, saturday=SATURDAY)
    trips = sorted(net.trips, key=lambda t: t.arrivals[0])
    assert len(trips) == 2

    # Base: 08:00 -> 08:04 arr / 08:07 dep (2m + 1m wait) -> 08:12 arr.
    assert trips[0].arrivals == (480, 484, 492)
    assert trips[0].departures == (480, 487, 492)

    # Overridden: 08:20 -> 08:24 arr / 08:28 dep (2m + 2m wait) -> 08:36 arr.
    assert trips[1].arrivals == (500, 504, 516)
    assert trips[1].departures == (500, 508, 516)


def test_parse_tfl_bus_network_rejects_wrong_day_of_week(tmp_path: Path) -> None:
    """Reject wrong weekday or Saturday dates in parse_tfl_bus_network."""
    with pytest.raises(ValueError, match="is not a Monday to Friday"):
        parse_tfl_bus_network(tmp_path, weekday=SATURDAY, saturday=SATURDAY)
    with pytest.raises(ValueError, match="is not a Saturday"):
        parse_tfl_bus_network(tmp_path, weekday=WEEKDAY, saturday=WEEKDAY)


def test_parse_tfl_bus_network_raises_on_malformed_xml(tmp_path: Path) -> None:
    """Fail fast with ValueError naming the file when a bus XML is corrupt."""
    xml_dir = tmp_path / "corrupt_xmls"
    xml_dir.mkdir()
    (xml_dir / "tfl_40-38-_-y05-bad.xml").write_text(
        "<TransXChange><Broken>", encoding="utf-8"
    )

    with pytest.raises(
        ValueError, match=r"Invalid TransXChange XML in tfl_40-38-_-y05-bad\.xml"
    ):
        parse_tfl_bus_network(xml_dir, weekday=WEEKDAY, saturday=SATURDAY)


def test_parse_tfl_bus_network_parallel_matches_sequential(
    tmp_path: Path,
) -> None:
    """Match parallel streaming output to sequential across dir and nested zip."""
    xml_dir = tmp_path / "many_bus_xmls"
    xml_dir.mkdir()
    bus_docs: dict[str, str] = {}
    # Write 16 distinct lines to trigger ProcessPoolExecutor path (>= 16 files).
    for idx in range(16):
        name = f"tfl_40-B{idx:02d}-_-y05-1.xml"
        xml_text = _bus_xml(line=f"B{idx:02d}", end="")
        (xml_dir / name).write_text(xml_text, encoding="utf-8")
        bus_docs[name] = xml_text

    seq_dir = parse_tfl_bus_network(
        xml_dir, weekday=WEEKDAY, saturday=SATURDAY, max_workers=1
    )
    par_dir = parse_tfl_bus_network(
        xml_dir, weekday=WEEKDAY, saturday=SATURDAY, max_workers=2
    )
    assert seq_dir == par_dir
    assert len(seq_dir.lines) == 16
    assert len(seq_dir.trips) == 16

    nested_zip = _write_nested_tfl_archive(tmp_path / "nested.zip", bus_docs)
    seq_zip = parse_tfl_bus_network(
        nested_zip, weekday=WEEKDAY, saturday=SATURDAY, max_workers=1
    )
    par_zip = parse_tfl_bus_network(
        nested_zip, weekday=WEEKDAY, saturday=SATURDAY, max_workers=2
    )
    assert seq_zip == par_zip == seq_dir


def test_build_buses_timetable_layout_transfers_and_delay_profiles() -> None:
    """Verify stop ID layout, direct bus<->rail platform transfers, and bus profiles."""
    rail_stop_times = _sample_rail_stop_times()
    rail_bytes, _ = build_timetable(rail_stop_times)
    rail_decoded = _decode_timetable_full(rail_bytes)

    # Put two stops up the street from King's Cross, and one far from it.
    kx1, kx2, far = _north(50), _north(420), (51.5450, -0.0750)
    c_kx_1_hex, c_kx_2_hex, c_far_hex = (
        h3.str_to_int(h3.latlng_to_cell(*place, 9)) for place in (kx1, kx2, far)
    )
    graph = _street((0, 50, 0.7), (50, 420, 5.2))
    raw_clusters = sorted(
        [
            BusCluster(c_kx_1_hex, "King's Cross Road (Bus)", *kx1),
            BusCluster(c_kx_2_hex, "Pentonville Road (Bus)", *kx2),
            BusCluster(c_far_hex, "Dalston (Bus)", *far),
        ],
        key=lambda c: c.h3_index,
    )
    idx_by_name = {c.name: idx for idx, c in enumerate(raw_clusters)}
    kx1_idx = idx_by_name["King's Cross Road (Bus)"]
    kx2_idx = idx_by_name["Pentonville Road (Bus)"]
    far_idx = idx_by_name["Dalston (Bus)"]

    bus_net = ParsedBusNetwork(
        clusters=tuple(raw_clusters),
        trips=(
            ClusteredBusTrip(
                line="38",
                window_mask=WINDOW_WEEKDAY_AM,
                cluster_indices=(kx1_idx, kx2_idx, far_idx),
                arrivals=(480, 483, 495),
                departures=(480, 483, 495),
            ),
            ClusteredBusTrip(
                line="38",
                window_mask=WINDOW_WEEKDAY_PM,
                cluster_indices=(kx1_idx, kx2_idx, far_idx),
                arrivals=(1020, 1023, 1035),
                departures=(1020, 1023, 1035),
            ),
            ClusteredBusTrip(
                line="N38",
                window_mask=WINDOW_SATURDAY_LATE,
                cluster_indices=(far_idx, kx1_idx),
                arrivals=(1440, 1455),
                departures=(1440, 1455),
            ),
        ),
        lines=("38", "N38"),
    )

    bus_profiles = bus_delay_profiles()
    profile_map = {(p.line, p.window_mask): idx for idx, p in enumerate(bus_profiles)}

    payload, n_rail, num_bus_routes, num_bus_trips = build_buses_timetable(
        rail_stop_times,
        bus_net,
        graph,
        delay_profiles=profile_map,
    )
    assert n_rail == 2
    assert num_bus_routes == 2
    assert num_bus_trips == 3

    header = parse_timetable_binary(payload, num_delay_profiles=len(bus_profiles))
    assert header.route_modes == (0, BUS_MODE_CODE)

    dec = _decode_timetable_full(payload)
    # 0..1: exact same rail entrances as timetable.bin.
    assert dec["stop_names"][:2] == rail_decoded["stop_names"][:2]
    # 2..4: bus clusters sorted by h3_index.
    assert dec["stop_names"][2:5] == [c.name for c in raw_clusters]
    # 5..6: exact same rail platforms as timetable.bin.
    assert dec["stop_names"][5:] == rail_decoded["stop_names"][2:]

    # Bus route names and mode 5.
    bus_route_indices = [
        i for i, m in enumerate(dec["route_modes"]) if m == BUS_MODE_CODE
    ]
    assert [dec["route_names"][i] for i in bus_route_indices] == ["Bus 38", "Bus N38"]

    # Verify bus trips received calibrated Bus delay profile IDs (not 0xFFFF).
    r_38 = dec["route_names"].index("Bus 38")
    r_n38 = dec["route_names"].index("Bus N38")
    t_38_start, t_38_end = (
        dec["route_trip_offsets"][r_38],
        dec["route_trip_offsets"][r_38 + 1],
    )
    assert list(dec["trip_delay_profiles"][t_38_start:t_38_end]) == [
        profile_map["Bus", WINDOW_WEEKDAY_AM],
        profile_map["Bus", WINDOW_WEEKDAY_PM],
    ]
    t_n38 = dec["route_trip_offsets"][r_n38]
    assert dec["trip_delay_profiles"][t_n38] == profile_map["Bus", WINDOW_SATURDAY_LATE]

    # Verify direct bus <-> rail entrance AND bus <-> rail platform transfers.
    kx_ent = dec["stop_names"].index("King's Cross St. Pancras")
    kx_plat = dec["stop_names"].index("King's Cross St. Pancras (Victoria)")
    bus_kx1 = 2 + kx1_idx
    bus_kx2 = 2 + kx2_idx
    bus_far = 2 + far_idx
    transfers = dec["transfers"]

    # Allow at least 2 minutes to the entrance, and 4 more to the Victoria line.
    assert transfers[bus_kx1, kx_ent] == BUS_RAIL_TRANSFER_MIN_MINS
    assert transfers[kx_ent, bus_kx1] == BUS_RAIL_TRANSFER_MIN_MINS
    assert transfers[bus_kx1, kx_plat] == BUS_RAIL_TRANSFER_MIN_MINS + 4
    assert transfers[kx_plat, bus_kx1] == BUS_RAIL_TRANSFER_MIN_MINS + 4
    assert transfers[bus_kx2, kx_ent] == 6
    assert transfers[bus_kx2, kx_plat] == 6 + 4
    # Nobody walks on up the street to board a bus that stops nearer.
    assert (kx_plat, bus_kx2) not in transfers

    # No street links Dalston to the rest.
    bus_transfers = {pair for pair in transfers if bus_far in pair}
    assert bus_transfers == set()

    # Without delay profiles, bus trips fall back to NO_DELAY_PROFILE.
    payload_no_delays, _, _, _ = build_buses_timetable(rail_stop_times, bus_net, graph)
    dec_no_delays = _decode_timetable_full(payload_no_delays)
    assert all(p == NO_DELAY_PROFILE for p in dec_no_delays["trip_delay_profiles"])


def test_bus_changes_follow_real_streets() -> None:
    """Time walks along streets, with a minimum of 4 minutes and a limit of 15."""
    # Only a long way round links the first two stops, which are 50 m apart.
    graph = _street((0, 50, 12), (0, 100, 1), (50, 150, 2), (150, 200, 14.5))
    net = _bus_net(
        [0, 50, 100, 200], {"1": (0, 1), "2": (1, 2), "3": (2, 3), "4": (3, 0)}
    )

    walks = _bus_walks(net, graph)

    assert walks[0, 1] == walks[1, 0] == 12
    assert walks[0, 2] == BUS_BUS_TRANSFER_MIN_MINS
    assert walks[1, 2] == 13
    assert not any(3 in pair for pair in walks)
    assert max(walks.values()) <= BUS_MAX_WALK_MINS


def test_bus_changes_skip_farther_stops_of_the_same_route() -> None:
    """Keep the nearest stop of each route and direction, however many there are."""
    graph = _street(*((100 * i, 100 * (i + 1), 1) for i in range(10)))
    # Route A ends at stop 0. Route B calls at 1, 2 and 9, and 3 to 8 each have
    # a route of their own.
    own = {f"C{i}": (i, 9) for i in range(3, 9)}
    net = _bus_net([100 * i for i in range(10)], {"A": (9, 0), "B": (1, 2, 9), **own})

    walks = _bus_walks(net, graph)

    # Board route B at stop 1, not 2. Only stop 9 has route A.
    assert [stop for stop in range(1, 10) if (0, stop) in walks] == [1, *range(3, 10)]
    assert walks[0, 8] == 8
    # Nobody can leave a bus where its route starts.
    assert (3, 4) not in walks


def test_trains_connect_with_the_quickest_stop_of_each_route() -> None:
    """Walk to or from a farther stop if that beats staying on in traffic."""
    # Walk 1, 4 or 7 minutes to the station from stops 5 minutes apart by bus.
    graph = _street((0, 100, 1), (100, 500, 3), (500, 900, 3))
    net = _bus_net([100, 500, 900], {"In": (2, 1, 0), "Out": (0, 1, 2)})
    # Don't go by the times of a trip that skips the quickest stop.
    afternoon = [
        replace(
            trip,
            window_mask=WINDOW_SATURDAY_AFTERNOON,
            arrivals=(trip.arrivals[0], NOT_SERVED, trip.arrivals[2]),
            departures=(trip.departures[0], NOT_SERVED, trip.departures[2]),
        )
        for trip in net.trips
    ]
    net = replace(net, trips=(*net.trips, *afternoon))

    payload, n_rail, _, _ = build_buses_timetable(_sample_rail_stop_times(), net, graph)

    decoded = _decode_timetable_full(payload)
    station = decoded["stop_names"].index("King's Cross St. Pancras")
    quickest, bus_stops = n_rail + 1, range(n_rail, n_rail + 3)
    walks = {
        (start, end): mins
        for (start, end), mins in decoded["transfers"].items()
        if (start == station and end in bus_stops)
        or (start in bus_stops and end == station)
    }
    assert walks == {(quickest, station): 4, (station, quickest): 4}


def test_merge_bus_walks_table_lists_bus_stops_after_stations() -> None:
    """Keep the walks to stations the same, and add those to bus stops."""
    rail = WalksTable(
        hex_h3_indices=(10, 30),
        station_edge_offsets=(0, 1, 2),
        edge_hex_ids=(0, 1),
        edge_walk_mins=(0, 5),
    )
    bus = WalksTable(
        hex_h3_indices=(20, 30),
        station_edge_offsets=(0, 2, 3),
        edge_hex_ids=(0, 1, 1),
        edge_walk_mins=(3, 14, 6),
    )

    merged = merge_bus_walks_table(rail, bus)

    assert deserialize_walks_bin(serialize_walks_bin(merged)) == merged
    assert merged.hex_h3_indices == (10, 20, 30)
    assert [merged.station_edges(stop) for stop in range(merged.num_stations)] == [
        [(10, 0)],
        [(30, 5)],
        [(20, 3), (30, 14)],
        [(30, 6)],
    ]


def test_merge_bus_walks_table_rejects_exceeding_max_hexes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Reject merged bus walks whose hex union exceeds MAX_HEXES."""
    rail, bus = (
        WalksTable(
            hex_h3_indices=(cell,),
            station_edge_offsets=(0, 1),
            edge_hex_ids=(0,),
            edge_walk_mins=(0,),
        )
        for cell in (10, 20)
    )
    monkeypatch.setattr(buses, "MAX_HEXES", 1)

    with pytest.raises(ValueError, match="exceeds u16 limit"):
        merge_bus_walks_table(rail, bus)


def _write_osm(path: Path) -> Path:
    """Write one street past the King's Cross stops, ending 2 km north."""
    path.write_text(
        '<osm version="0.6"><node id="1" lat="51.5308" lon="-0.1238"/>'
        '<node id="2" lat="51.5322" lon="-0.1238"/>'
        '<node id="3" lat="51.5372" lon="-0.1238"/>'
        '<node id="4" lat="51.5488" lon="-0.1238"/>'
        '<way id="1"><nd ref="1"/><nd ref="2"/><nd ref="3"/><nd ref="4"/>'
        '<tag k="highway" v="residential"/></way></osm>',
        encoding="utf-8",
    )
    return path


def test_build_buses_snapshot_writes_validated_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Build timetable_buses.bin and h3_walks_buses.bin end-to-end."""
    # Outside London, areas are only mapped if they have homes or if the walks
    # to stations cover them.
    monkeypatch.setattr("commute_etl.walks.in_london", lambda *_: False)
    archive = _write_nested_tfl_archive(
        tmp_path / "tfl.zip",
        {"tfl_40-38-_-y05-1.xml": _bus_xml(line="38")},
    )
    rail_stop_times = _sample_rail_stop_times()
    rail_hex, north_hex, far_hex = (
        h3.str_to_int(h3.latlng_to_cell(lat, -0.1238, 9))
        for lat in (51.5308, 51.5372, 51.5488)
    )
    walk_mins = {rail_hex: 0, north_hex: 9, far_hex: 25}
    base_walks = WalksTable(
        hex_h3_indices=tuple(sorted(walk_mins)),
        station_edge_offsets=(0, 3, 3),
        edge_hex_ids=(0, 1, 2),
        edge_walk_mins=tuple(walk_mins[cell] for cell in sorted(walk_mins)),
    )
    tt_out = tmp_path / "out" / "timetable_buses.bin"
    walks_out = tmp_path / "out" / "h3_walks_buses.bin"

    result = build_buses_snapshot(
        bus_archive_path=archive,
        weekday=WEEKDAY,
        saturday=SATURDAY,
        rail_stop_times=rail_stop_times,
        base_walks=base_walks,
        osm_path=_write_osm(tmp_path / "map.osm"),
        timetable_out=tt_out,
        walks_out=walks_out,
    )

    assert tt_out.is_file()
    assert walks_out.is_file()
    assert result.num_bus_clusters == 3
    assert result.num_bus_lines == 1
    assert result.walks_table.num_stations == 2 + 3
    assert deserialize_walks_bin(walks_out.read_bytes()) == result.walks_table
    bus_walks = [dict(result.walks_table.station_edges(stop)) for stop in (2, 3, 4)]
    assert any(north_hex in walks for walks in bus_walks)
    assert not any(far_hex in walks for walks in bus_walks)
    header = parse_timetable_binary(tt_out.read_bytes())
    assert header.num_stops == 2 + 3 + 2
    assert header.route_modes == (0, BUS_MODE_CODE)


def test_build_buses_snapshot_rejects_base_walks_station_count_mismatch(
    tmp_path: Path,
) -> None:
    """Reject base_walks whose station count disagrees with rail entrances."""
    archive = _write_nested_tfl_archive(
        tmp_path / "tfl.zip",
        {"tfl_40-38-_-y05-1.xml": _bus_xml(line="38")},
    )
    rail_hex = h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9))
    # _sample_rail_stop_times has 2 rail entrances; supply only 1 station.
    wrong_walks = WalksTable(
        hex_h3_indices=(rail_hex,),
        station_edge_offsets=(0, 1),
        edge_hex_ids=(0,),
        edge_walk_mins=(0,),
    )

    with pytest.raises(ValueError, match="does not match rail entrance count"):
        build_buses_snapshot(
            bus_archive_path=archive,
            weekday=WEEKDAY,
            saturday=SATURDAY,
            rail_stop_times=_sample_rail_stop_times(),
            base_walks=wrong_walks,
            osm_path=_write_osm(tmp_path / "map.osm"),
        )


def test_build_buses_snapshot_requires_osm_path_or_walk_graph(
    tmp_path: Path,
) -> None:
    """Reject build_buses_snapshot when both osm_path and walk_graph are omitted."""
    archive = _write_nested_tfl_archive(
        tmp_path / "tfl.zip",
        {"tfl_40-38-_-y05-1.xml": _bus_xml(line="38")},
    )
    rail_hex = h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9))
    base_walks = WalksTable(
        hex_h3_indices=(rail_hex,),
        station_edge_offsets=(0, 1, 1),
        edge_hex_ids=(0,),
        edge_walk_mins=(0,),
    )

    with pytest.raises(ValueError, match="Provide either osm_path or walk_graph"):
        build_buses_snapshot(
            bus_archive_path=archive,
            weekday=WEEKDAY,
            saturday=SATURDAY,
            rail_stop_times=_sample_rail_stop_times(),
            base_walks=base_walks,
        )
