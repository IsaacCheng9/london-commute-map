"""Tests for the National Rail GTFS converter, using small made-up feeds."""

import zipfile
from collections.abc import Sequence
from datetime import date, timedelta
from pathlib import Path

import polars as pl
import pytest

from commute_etl import cli
from commute_etl.delays import WINDOW_SATURDAY_AFTERNOON, WINDOW_SATURDAY_LATE
from commute_etl.gtfs_rail import (
    build_gtfs_stop_times,
    count_trains,
    count_trains_batch,
    read_change_mins,
)
from commute_etl.timetable import NOT_SERVED, build_timetable
from commute_etl.transxchange import STOP_TIMES_SCHEMA

WEEKDAY = date(2027, 1, 19)
SATURDAY = date(2027, 2, 13)
_EVERY_DAY = "1111111"

# Station code -> (name, latitude, longitude).
_STATIONS = {
    "VICTRIC": ("London Victoria", 51.4952, -0.1441),
    "ECROYDN": ("East Croydon", 51.3754, -0.0927),
    "PURLEY": ("Purley", 51.3376, -0.1140),
    "GTWK": ("Gatwick Airport", 51.1565, -0.1610),
    "BRGHTN": ("Brighton", 50.8290, -0.1413),
    "HOVE": ("Hove", 50.8352, -0.1707),
    "KNGX": ("London Kings Cross", 51.5309, -0.1229),
    "STPX": ("London St Pancras International", 51.5322, -0.1262),
    "CANWHRF": ("Canary Wharf (Elizabeth line)", 51.5061, -0.0158),
    "BTHNLGR": ("Bethnal Green", 51.5239, -0.0595),
    "STFODOM": ("Stratford International", 51.5448, -0.0088),
    "EBSFDOM": ("Ebbsfleet International", 51.4430, 0.3210),
    "GRVSEND": ("Gravesend", 51.4413, 0.3666),
    "RCHT": ("Rochester", 51.3855, 0.5103),
}

_CHANGE_SECONDS = {
    "VICTRIC": 900,
    "KNGX": 900,
    "STPX": 840,
    "PURLEY": 240,
    "CANWHRF": 660,
}

type Call = tuple[str, str] | tuple[str, str, str]


def _feed(
    path: Path,
    trips: dict[str, Sequence[Call]],
    *,
    services: dict[str, str] | None = None,
    dates: dict[str, str] | None = None,
    changes: Sequence[tuple[str, str, str]] = (),
    links: Sequence[tuple[str, str, str]] = (),
    operators: dict[str, str] | None = None,
    period: tuple[str, str] = ("20270101", "20270330"),
) -> Path:
    """Write a made-up feed.

    Args:
        path: Zip file to write.
        trips: Calls for each trip as (station, time) or (station, time,
            rule), where the rule is "up" or "down" for a call that only picks
            up or only sets down, or "pass" for neither.
        services: Days each trip runs, from Monday, as seven 0s or 1s.
        dates: First and last YYYYMMDD dates each trip runs, comma-separated.
        changes: Tuples of (trip, YYYYMMDD date, exception type).
        links: Tuples of (station, from trip, to trip) that split or join.
        operators: Route of each trip (default "SN").
        period: First and last YYYYMMDD dates on which the feed is complete.

    Returns:
        Path of the zip file.
    """
    services = services or {}
    dates = dates or {}
    operators = operators or {}
    tables = {
        "agency": [
            "agency_id,agency_name",
            "=SN,Southern",
            "=XR,Elizabeth line",
            "=LO,London Overground",
            "=LE,Greater Anglia",
            "=SE,Southeastern",
            "=BUS,Replacement Bus",
        ],
        "routes": [
            "route_id,agency_id,route_short_name,route_type",
            "SN,=SN,,2",
            "XR,=XR,Elizabeth line,2",
            "LO,=LO,Mildmay,2",
            "LE,=LE,,2",
            "SE,=SE,,2",
            "BUS,=BUS,,714",
        ],
        "stops": [
            "stop_id,stop_name,stop_lat,stop_lon,location_type,parent_station",
        ],
        "calendar": [
            "service_id,monday,tuesday,wednesday,thursday,friday,saturday,"
            "sunday,start_date,end_date"
        ],
        "calendar_dates": ["service_id,date,exception_type"],
        "feed_info": ["feed_start_date,feed_end_date", ",".join(period)],
        "trips": ["route_id,service_id,trip_id"],
        "stop_times": [
            "trip_id,arrival_time,departure_time,stop_id,stop_sequence,"
            "pickup_type,drop_off_type"
        ],
        "transfers": [
            "from_stop_id,to_stop_id,from_trip_id,to_trip_id,transfer_type,"
            "min_transfer_time",
        ],
    }
    for code, (name, lat, lon) in _STATIONS.items():
        tables["stops"] += [
            f"910G{code},{name},{lat},{lon},1,",
            f"9100{code}1,{name} Platform 1,{lat},{lon},0,910G{code}",
        ]
        seconds = _CHANGE_SECONDS.get(code, 300)
        tables["transfers"].append(f"910G{code},910G{code},,,2,{seconds}")
    for trip, calls in trips.items():
        days = ",".join(services.get(trip, _EVERY_DAY))
        first_and_last = dates.get(trip, "20270101,20270330")
        tables["calendar"].append(f"{trip},{days},{first_and_last}")
        tables["trips"].append(f"{operators.get(trip, 'SN')},{trip},{trip}")
        for sequence, (code, time, *rule) in enumerate(calls):
            no_pickup = int(rule in (["down"], ["pass"]))
            no_drop = int(rule in (["up"], ["pass"]))
            tables["stop_times"].append(
                f"{trip},{time}:00,{time}:00,9100{code}1,{sequence},"
                f"{no_pickup},{no_drop}"
            )
    tables["calendar_dates"] += [",".join(change) for change in changes]
    # List a walk between two stations, which is not a change time.
    tables["transfers"].append("910GPURLEY,910GECROYDN,,,2,3600")
    tables["transfers"] += [
        f"9100{station}1,9100{station}1,{first},{second},4,"
        for station, first, second in links
    ]
    with zipfile.ZipFile(path, "w") as feed:
        for name, lines in tables.items():
            feed.writestr(f"{name}.txt", "\n".join(lines) + "\n")
    return path


def _damage(source: Path, target: Path, name: str, old: str, new: str) -> Path:
    """Copy a feed, replacing the first match of some text in one file."""
    with zipfile.ZipFile(source) as before, zipfile.ZipFile(target, "w") as after:
        for entry in before.namelist():
            text = before.read(entry).decode()
            if entry == f"{name}.txt":
                assert old in text
                text = text.replace(old, new, 1)
            after.writestr(entry, text)
    return target


def _corrupt(source: Path, target: Path) -> Path:
    """Copy a feed, breaking the compressed data of its first file."""
    with (
        zipfile.ZipFile(source) as before,
        zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as after,
    ):
        for entry in before.namelist():
            after.writestr(entry, before.read(entry))
    content = bytearray(target.read_bytes())
    start = 30 + len(before.namelist()[0])  # Skip the entry's header.
    content[start : start + 4] = b"\xff" * 4
    target.write_bytes(content)
    return target


# Keep both dates populated in tests about something else.
_FILLER: dict[str, Sequence[Call]] = {
    "FILL": [("VICTRIC", "12:00"), ("ECROYDN", "12:20")]
}


def _build(
    path: Path, tfl: pl.DataFrame | None = None
) -> dict[tuple[str, str], list[tuple[str, int, int]]]:
    """Convert a feed and index (name, arrival, departure) by day and trip."""
    table = build_gtfs_stop_times(
        path, weekday=WEEKDAY, saturday=SATURDAY, tfl_stop_times=tfl
    )
    assert dict(table.schema) == STOP_TIMES_SCHEMA
    calls: dict[tuple[str, str], list[tuple[str, int, int]]] = {}
    for day, trip, name, arrive, depart in table.select(
        "service_day", "trip_id", "station_name", "arrival_mins", "departure_mins"
    ).iter_rows():
        if trip != "nr:FILL":
            calls.setdefault((day, trip), []).append((name, arrive, depart))
    return calls


def _tfl_stations(*stations: tuple[str, str, float, float]) -> pl.DataFrame:
    """Build TfL stop times that call at the given stations."""
    return pl.DataFrame(
        [
            ("weekday", "tfl:1", "Victoria", "tube", i, *station, 480 + i, 480 + i)
            for i, station in enumerate(stations)
        ],
        schema=STOP_TIMES_SCHEMA,
        orient="row",
    )


def test_calendar_and_its_changes_decide_which_trains_run(tmp_path: Path) -> None:
    """Follow the weekly pattern, then dates that remove or add a train."""
    calls: list[Call] = [("VICTRIC", "08:00"), ("ECROYDN", "08:20")]
    feed = _feed(
        tmp_path / "feed.zip",
        {
            name: calls
            for name in (
                *("MONFRI", "SAT", "REMOVED", "ADDED", "OTHER"),
                *("STARTS_LATER", "ENDED"),
            )
        },
        services={
            "MONFRI": "1111100",
            "SAT": "0000010",
            "REMOVED": "1111100",
            "ADDED": "0000000",
            "OTHER": "1000000",
            "STARTS_LATER": "1111100",
            "ENDED": "1111100",
        },
        dates={
            "STARTS_LATER": "20270120,20270330",
            "ENDED": "20270101,20270118",
        },
        changes=[("REMOVED", "20270119", "2"), ("ADDED", "20270119", "1")],
    )
    assert set(_build(feed)) == {
        ("weekday", "nr:MONFRI"),
        ("weekday", "nr:ADDED"),
        ("saturday", "nr:SAT"),
    }


def test_a_weekday_needs_the_day_after_in_the_feed(tmp_path: Path) -> None:
    """Refuse the feed's last day, as its last trains home are missing."""
    last = date(2027, 3, 30)
    feed = _feed(
        tmp_path / "feed.zip", {"DAY": [("VICTRIC", "08:00"), ("ECROYDN", "08:20")]}
    )
    build_gtfs_stop_times(feed, weekday=last - timedelta(days=1), saturday=SATURDAY)
    with pytest.raises(ValueError, match="the day after must be in it too"):
        build_gtfs_stop_times(feed, weekday=last, saturday=SATURDAY)


def test_each_night_includes_the_next_days_trains_before_four(tmp_path: Path) -> None:
    """Keep times past 24:00 and move early trains onto the night before."""
    feed = _feed(
        tmp_path / "feed.zip",
        {
            **_FILLER,
            "NIGHT": [("VICTRIC", "23:50"), ("ECROYDN", "24:15")],
            "EARLY": [("VICTRIC", "03:10"), ("ECROYDN", "03:30")],
            "MORNING": [("VICTRIC", "04:00"), ("ECROYDN", "04:20")],
            "TOOLATE": [("VICTRIC", "27:50"), ("PURLEY", "28:01")],
            "TUESDAY": [("VICTRIC", "02:10"), ("ECROYDN", "02:30")],
            "WEDNESDAY": [("VICTRIC", "02:20"), ("ECROYDN", "02:40")],
        },
        services={
            "NIGHT": "0000010",
            "EARLY": "0000001",
            "MORNING": "0000001",
            "TOOLATE": "0000010",
            "TUESDAY": "0100000",
            "WEDNESDAY": "0010000",
        },
    )
    assert _build(feed) == {
        # This one belongs to Monday night, so the late trains leave it out.
        ("weekday", "nr:TUESDAY"): [
            ("London Victoria", 130, 130),
            ("East Croydon", 150, 150),
        ],
        ("weekday", "nr:WEDNESDAY:next"): [
            ("London Victoria", 1580, 1580),
            ("East Croydon", 1600, 1600),
        ],
        ("saturday", "nr:NIGHT"): [
            ("London Victoria", 1430, 1430),
            ("East Croydon", 1455, 1455),
        ],
        ("saturday", "nr:EARLY:next"): [
            ("London Victoria", 1630, 1630),
            ("East Croydon", 1650, 1650),
        ],
    }


def test_pick_up_and_set_down_rules(tmp_path: Path) -> None:
    """Mark one-way calls, and drop calls and trains nobody can use."""
    feed = _feed(
        tmp_path / "feed.zip",
        {
            **_FILLER,
            "RULES": [
                ("VICTRIC", "08:00", "up"),
                ("ECROYDN", "08:15", "pass"),
                ("PURLEY", "08:20", "down"),
            ],
            "USELESS": [("VICTRIC", "08:00", "down"), ("PURLEY", "08:20", "up")],
        },
        services={"RULES": "0100000", "USELESS": "0100000"},
    )
    assert _build(feed) == {
        ("weekday", "nr:RULES"): [
            ("London Victoria", NOT_SERVED, 480),
            ("Purley", 500, NOT_SERVED),
        ]
    }


def test_split_train_carries_passengers_without_a_second_chance(
    tmp_path: Path,
) -> None:
    """Join the portions, even where they split outside the map's area."""
    feed = _feed(
        tmp_path / "feed.zip",
        {
            **_FILLER,
            "MAIN": [
                ("VICTRIC", "08:00"),
                ("ECROYDN", "08:17"),
                ("BRGHTN", "08:30"),
                ("HOVE", "08:40"),
            ],
            "PORTION": [("BRGHTN", "08:34", "up"), ("GTWK", "08:45")],
        },
        services={"MAIN": "0100000", "PORTION": "0100000"},
        links=[("BRGHTN", "MAIN", "PORTION")],
    )
    assert _build(feed) == {
        ("weekday", "nr:MAIN"): [
            ("London Victoria", 480, 480),
            ("East Croydon", 497, 497),
        ],
        # Nobody can use the copy to get off before the split.
        ("weekday", "nr:PORTION"): [
            ("London Victoria", NOT_SERVED, 480),
            ("East Croydon", NOT_SERVED, 497),
            ("Gatwick Airport", 525, 525),
        ],
    }


def test_joining_train_carries_passengers_without_a_second_chance(
    tmp_path: Path,
) -> None:
    """Let a portion's passengers stay aboard after it joins another train."""
    feed = _feed(
        tmp_path / "feed.zip",
        {
            **_FILLER,
            "MAIN": [
                ("GTWK", "08:00"),
                ("ECROYDN", "08:20"),
                ("VICTRIC", "08:40"),
            ],
            "PORTION": [("PURLEY", "08:10"), ("ECROYDN", "08:16", "down")],
        },
        services={"MAIN": "0100000", "PORTION": "0100000"},
        links=[("ECROYDN", "PORTION", "MAIN")],
    )
    assert _build(feed)["weekday", "nr:PORTION"] == [
        ("Purley", 490, 490),
        ("East Croydon", 496, NOT_SERVED),
        ("London Victoria", 520, NOT_SERVED),
    ]


def test_a_train_that_splits_twice_passes_on_every_call(tmp_path: Path) -> None:
    """Carry calls through a chain, whatever order the feed lists it in."""
    feed = _feed(
        tmp_path / "feed.zip",
        {
            **_FILLER,
            "C1": [("VICTRIC", "08:00"), ("ECROYDN", "08:20")],
            "B2": [("ECROYDN", "08:22"), ("PURLEY", "08:30")],
            "A3": [("PURLEY", "08:32"), ("GTWK", "08:50")],
        },
        services={"C1": "0100000", "B2": "0100000", "A3": "0100000"},
        links=[("PURLEY", "B2", "A3"), ("ECROYDN", "C1", "B2")],
    )
    assert _build(feed)["weekday", "nr:A3"] == [
        ("London Victoria", NOT_SERVED, 480),
        ("East Croydon", NOT_SERVED, 502),
        ("Purley", NOT_SERVED, 512),
        ("Gatwick Airport", 530, 530),
    ]


def test_a_train_that_joins_twice_passes_on_every_call(tmp_path: Path) -> None:
    """Carry calls back through a chain, whatever order the feed lists it in."""
    feed = _feed(
        tmp_path / "feed.zip",
        {
            **_FILLER,
            "A1": [("GTWK", "08:00"), ("PURLEY", "08:18")],
            "B2": [("BRGHTN", "08:05"), ("PURLEY", "08:20"), ("ECROYDN", "08:28")],
            "C3": [("HOVE", "08:05"), ("ECROYDN", "08:30"), ("VICTRIC", "08:50")],
        },
        services={"A1": "0100000", "B2": "0100000", "C3": "0100000"},
        links=[("PURLEY", "A1", "B2"), ("ECROYDN", "B2", "C3")],
    )
    assert _build(feed)["weekday", "nr:A1"] == [
        ("Gatwick Airport", 480, 480),
        ("Purley", 498, NOT_SERVED),
        ("East Croydon", 508, NOT_SERVED),
        ("London Victoria", 530, NOT_SERVED),
    ]


def test_trains_that_call_twice_split_and_join_at_the_right_time(
    tmp_path: Path,
) -> None:
    """Use the call before a split, or after a join, at a repeated station."""
    feed = _feed(
        tmp_path / "feed.zip",
        {
            **_FILLER,
            "MAIN": [
                ("VICTRIC", "08:00"),
                ("ECROYDN", "08:20"),
                ("PURLEY", "08:30"),
                ("ECROYDN", "08:40"),
                ("KNGX", "09:00"),
            ],
            "LEAVES": [("ECROYDN", "08:25"), ("GTWK", "08:45")],
            "ARRIVES": [("GTWK", "08:10"), ("ECROYDN", "08:35")],
        },
        services={"MAIN": "0100000", "LEAVES": "0100000", "ARRIVES": "0100000"},
        links=[("ECROYDN", "MAIN", "LEAVES"), ("ECROYDN", "ARRIVES", "MAIN")],
    )
    trains = _build(feed)
    assert trains["weekday", "nr:LEAVES"] == [
        ("London Victoria", NOT_SERVED, 480),
        ("East Croydon", NOT_SERVED, 505),
        ("Gatwick Airport", 525, 525),
    ]
    assert trains["weekday", "nr:ARRIVES"] == [
        ("Gatwick Airport", 490, 490),
        ("East Croydon", 515, NOT_SERVED),
        ("London Kings Cross", 540, NOT_SERVED),
    ]


def test_links_are_ignored_when_the_other_train_does_not_run(tmp_path: Path) -> None:
    """Leave a portion alone on days without the train it splits from."""
    feed = _feed(
        tmp_path / "feed.zip",
        {
            **_FILLER,
            "MAIN": [("VICTRIC", "08:00"), ("ECROYDN", "08:17")],
            "PORTION": [("ECROYDN", "08:20"), ("PURLEY", "08:27")],
        },
        services={"MAIN": "1000000", "PORTION": "0100000"},
        links=[("ECROYDN", "MAIN", "PORTION")],
    )
    assert _build(feed) == {
        ("weekday", "nr:PORTION"): [("East Croydon", 500, 500), ("Purley", 507, 507)]
    }


def test_stations_match_tfl_by_name_and_distance(tmp_path: Path) -> None:
    """Share TfL's stations, but not same-named or separate ones."""
    feed = _feed(
        tmp_path / "feed.zip",
        {
            "TRAIN": [
                ("VICTRIC", "08:00"),
                ("KNGX", "08:05"),
                ("CANWHRF", "08:20"),
                ("BTHNLGR", "08:30"),
                ("BRGHTN", "09:00"),
                ("GTWK", "09:10"),
            ],
            "THAMES": [("STPX", "08:00"), ("ECROYDN", "08:30")],
        },
    )
    tfl = _tfl_stations(
        ("T-VIC", "Victoria", 51.4965, -0.1447),
        # Others of the same name are within range but further away.
        ("T-FAR", "Victoria", 51.4985, -0.1447),
        ("T-ZFAR", "Victoria", 51.4980, -0.1447),
        ("T-KX", "King's Cross St. Pancras", 51.5303, -0.1238),
        ("T-CW", "Canary Wharf", 51.5035, -0.0187),
        # The Tube station is about 550 m from the Overground one.
        ("T-BG", "Bethnal Green", 51.5275, -0.0540),
    )
    table = build_gtfs_stop_times(
        feed, weekday=WEEKDAY, saturday=SATURDAY, tfl_stop_times=tfl
    )
    assert set(table.select("station_id", "station_name", "lat").rows()) == {
        ("T-VIC", "Victoria", 51.4965),
        ("T-KX", "King's Cross St. Pancras", 51.5303),
        ("910GCANWHRF", "Canary Wharf (Elizabeth line)", 51.5061),
        ("910GBTHNLGR", "Bethnal Green Rail", 51.5239),
        ("910GGTWK", "Gatwick Airport", 51.1565),
        ("910GECROYDN", "East Croydon", 51.3754),
    }


def _high_speed_feed(path: Path) -> Path:
    """Write a feed with one high-speed train beside other trains."""
    return _feed(
        path,
        {
            **_FILLER,
            "FAST": [
                ("STPX", "08:00", "up"),
                ("STFODOM", "08:07"),
                ("EBSFDOM", "08:18"),
                ("GRVSEND", "08:24"),
                ("RCHT", "08:36"),
            ],
            "SLOW": [("GRVSEND", "08:30"), ("RCHT", "08:45")],
            "THAMES": [("STPX", "08:00"), ("ECROYDN", "08:30")],
        },
        services=dict.fromkeys(("FAST", "SLOW", "THAMES"), "0100000"),
        operators={"FAST": "SE", "SLOW": "SE"},
    )


def test_high_speed_trains_also_run_within_kent_at_the_normal_fare(
    tmp_path: Path,
) -> None:
    """Split a high-speed train by whether people allow the dearer part."""
    table = build_gtfs_stop_times(
        _high_speed_feed(tmp_path / "feed.zip"), weekday=WEEKDAY, saturday=SATURDAY
    )
    trains = {
        line: trip["station_name"].to_list()
        for (line, trip_id), trip in table.group_by("line", "trip_id")
        if trip_id == "nr:FAST"
    }
    assert trains == {
        "Southeastern High Speed": [
            "London St Pancras International",
            "Stratford International",
            "Ebbsfleet International",
            "Gravesend",
            "Rochester",
        ],
        "Southeastern": ["Gravesend", "Rochester"],
    }
    # Trains that other operators run from St Pancras cost the normal fare.
    thames = table.filter(pl.col("trip_id") == "nr:THAMES")
    assert set(thames["line"]) == {"Southern"}
    assert "London St Pancras International" in thames["station_name"]


def test_a_high_speed_train_without_a_normal_part_has_one_version(
    tmp_path: Path,
) -> None:
    """Leave nothing behind for people who avoid high-speed trains."""
    feed = _feed(
        tmp_path / "feed.zip",
        {**_FILLER, "FAST": [("STFODOM", "08:00"), ("STPX", "08:07")]},
        services={"FAST": "0100000"},
        operators={"FAST": "SE"},
    )
    tfl = _tfl_stations(("T-SI", "Stratford International", 51.5453, -0.0096))
    table = build_gtfs_stop_times(
        feed, weekday=WEEKDAY, saturday=SATURDAY, tfl_stop_times=tfl
    ).filter(pl.col("trip_id") == "nr:FAST")
    assert table.select("line", "station_id").rows() == [
        ("Southeastern High Speed", "T-SI"),
        ("Southeastern High Speed", "910GSTPX"),
    ]


def test_change_times_use_the_station_ids_of_the_stop_times(tmp_path: Path) -> None:
    """Share the longer time where two termini share one Tube station."""
    feed = _feed(tmp_path / "feed.zip", _FILLER)
    tfl = _tfl_stations(("TFL-KX", "King's Cross St. Pancras", 51.5308, -0.1238))
    mins = read_change_mins(feed, tfl)
    assert mins["TFL-KX"] == 15
    assert mins["910GPURLEY"] == 4
    assert mins["910GECROYDN"] == 5
    # The 11 minutes in the feed probably include the walk to the Tube.
    assert mins["910GCANWHRF"] == 5
    # Leave out stations beyond the map.
    assert "910GBRGHTN" not in mins


def test_stations_without_a_change_time_use_the_usual_one(tmp_path: Path) -> None:
    """Use the 5 minutes most stations have where one is missing or blank."""
    feed = _feed(tmp_path / "feed.zip", _FILLER)
    purley = "910GPURLEY,910GPURLEY,,,2,240\n"
    for i, damaged in enumerate(("", purley.replace("240", ""))):
        bad = _damage(feed, tmp_path / f"{i}.zip", "transfers", purley, damaged)
        assert read_change_mins(bad)["910GPURLEY"] == 5


def test_lines_and_modes(tmp_path: Path) -> None:
    """Name each line as the website expects, and leave out buses."""
    trips: dict[str, Sequence[Call]] = {
        name: [("VICTRIC", "08:00"), ("ECROYDN", "08:20")]
        for name in ("SN", "XR", "LO", "LE", "BUS")
    }
    feed = _feed(tmp_path / "feed.zip", trips, operators={name: name for name in trips})
    table = build_gtfs_stop_times(feed, weekday=WEEKDAY, saturday=SATURDAY)
    assert set(table.select("line", "mode").rows()) == {
        ("Southern", "National Rail"),
        ("Elizabeth", "Elizabeth"),
        ("Mildmay", "Overground"),
        ("Greater Anglia", "National Rail"),
    }


def test_count_reveals_holidays_and_saturday_closures(tmp_path: Path) -> None:
    """Count all trains on weekdays but only one time window on Saturdays."""
    feed = _feed(
        tmp_path / "feed.zip",
        {
            "DAY1": [("VICTRIC", "08:00"), ("ECROYDN", "08:20")],
            "DAY2": [("VICTRIC", "09:00"), ("ECROYDN", "09:20")],
            "LATE": [("VICTRIC", "22:20"), ("ECROYDN", "22:40")],
            "TOWNS": [("GRVSEND", "22:30"), ("RCHT", "22:50")],
            "OUTSIDE": [("BRGHTN", "23:00"), ("HOVE", "23:10")],
        },
        changes=[("DAY1", "20270126", "2"), ("LATE", "20270220", "2")],
    )
    days = [WEEKDAY, date(2027, 1, 26), SATURDAY, date(2027, 2, 20)]
    all_counts = count_trains(feed, days)
    london_counts = count_trains(feed, days, london_only=True)
    assert list(all_counts.values()) == [4, 3, 2, 1]
    assert list(london_counts.values()) == [3, 2, 1, 0]
    assert count_trains_batch(
        feed,
        days,
        [(False, WINDOW_SATURDAY_LATE), (True, WINDOW_SATURDAY_LATE)],
    ) == [all_counts, london_counts]
    midday = _feed(
        tmp_path / "midday.zip",
        {
            "AM": [("VICTRIC", "11:30"), ("ECROYDN", "11:59")],
            "PM1": [("VICTRIC", "11:40"), ("ECROYDN", "12:00")],
            "PM2": [("VICTRIC", "14:00"), ("ECROYDN", "14:20")],
            "LATER": [("VICTRIC", "14:01"), ("ECROYDN", "14:21")],
        },
    )
    assert count_trains(
        midday, [SATURDAY], saturday_window=WINDOW_SATURDAY_AFTERNOON
    ) == {SATURDAY: 2}


@pytest.mark.parametrize(
    "damage", ["truncated", "corrupt", "missing file", "missing column"]
)
def test_damaged_feed_is_reported(tmp_path: Path, damage: str) -> None:
    """Explain a damaged download rather than building from part of it."""
    good = _feed(tmp_path / "good.zip", _FILLER)
    bad = tmp_path / "bad.zip"
    if damage == "truncated":
        bad.write_bytes(good.read_bytes()[:-200])
    elif damage == "corrupt":
        _corrupt(good, bad)
    else:
        with zipfile.ZipFile(good) as source, zipfile.ZipFile(bad, "w") as target:
            for name in source.namelist():
                text = source.read(name)
                if name == "stop_times.txt":
                    if damage == "missing file":
                        continue
                    text = text.replace(b"pickup_type", b"renamed")
                target.writestr(name, text)
    with pytest.raises(ValueError, match="damaged or incomplete"):
        build_gtfs_stop_times(bad, weekday=WEEKDAY, saturday=SATURDAY)


@pytest.mark.parametrize(
    ("name", "old", "new", "message"),
    [
        ("trips", "SN,FILL,FILL", "XX,FILL,FILL", "route_id XX in trips"),
        ("trips", "SN,FILL,FILL", "SN,XX,FILL", "service_id XX in trips"),
        ("trips", "SN,FILL,FILL\n", "", "trip_id FILL in stop_times"),
        ("trips", "SN,FILL,FILL", "SN,FILL,FILL\nSN,FILL,XX", "trip_id XX in trips"),
        ("routes", "SN,=SN,", "SN,=XX,", "agency_id =XX in routes"),
        ("routes", "SN,=SN,,2", "SN,=SN,,", "blank route_type"),
        ("stops", "0,910GVICTRIC", "0,XX", "parent_station XX in stops"),
        ("stops", "0,910GVICTRIC", "0,", "parent_station 9100VICTRIC1 in stops"),
        ("stops", "0,910GVICTRIC", "0,9100PURLEY1", "9100PURLEY1 in stops"),
        ("calendar", "FILL,1", "FILL,", "blank monday"),
        ("calendar", "20270101", "", "blank start_date"),
        ("calendar", "20270330", "", "blank end_date"),
        ("transfers", "9100ECROYDN1,9", "XX,9", "from_stop_id XX in transfers"),
        ("transfers", "min_transfer_time", "other", "damaged or incomplete"),
        ("transfers", ",240", ",soon", "damaged or incomplete"),
        ("transfers", "FILL,NEXT", "XX,NEXT", "from_trip_id XX in transfers"),
        ("transfers", "FILL,NEXT", "FILL,XX", "to_trip_id XX in transfers"),
        ("stop_times", "ECROYDN1,1", "ECROYDN1,", "blank stop_sequence"),
        ("stop_times", "9100VICTRIC1", "XX", "stop_id XX in stop_times"),
        ("stop_times", "12:00:00", "", "blank arrival_time"),
        ("stop_times", "12:00:00", "noon", "calls that cannot be read"),
        ("stops", "51.4952", "", "blank stop_lat"),
        ("stops", "51.4952", "north", "could not convert"),
        ("feed_info", "20270101", "", "outside the rail feed's period"),
        ("feed_info", "20270101", "soon", "damaged or incomplete"),
        ("feed_info", "\n20270101,20270330", "", "outside the rail feed's period"),
    ],
)
def test_gaps_in_the_feed_are_reported(
    tmp_path: Path, name: str, old: str, new: str, message: str
) -> None:
    """Fail rather than quietly leave out the trains affected by a gap."""
    good = _feed(
        tmp_path / "good.zip",
        {**_FILLER, "NEXT": [("ECROYDN", "12:25"), ("PURLEY", "12:30")]},
        links=[("ECROYDN", "FILL", "NEXT")],
    )
    bad = _damage(good, tmp_path / "bad.zip", name, old, new)
    with pytest.raises(ValueError, match=message):
        build_gtfs_stop_times(bad, weekday=WEEKDAY, saturday=SATURDAY)


def test_stations_without_a_position_matter_only_if_trains_call(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Allow an unused station at 0,0, but not one that a train serves."""
    monkeypatch.setitem(_STATIONS, "NEW", ("Brand New", 0, 0))
    calls: list[Call] = [("VICTRIC", "08:00"), ("NEW", "08:20")]
    unused = _feed(
        tmp_path / "unused.zip",
        {**_FILLER, "BUS": calls},
        operators={"BUS": "BUS"},
    )
    assert _build(unused) == {}
    used = _feed(tmp_path / "used.zip", {**_FILLER, "TRAIN": calls})
    with pytest.raises(ValueError, match="no position for 910GNEW"):
        _build(used)
    with pytest.raises(ValueError, match="no position for 910GNEW"):
        count_trains(used, [WEEKDAY])


def test_dates_outside_the_feed_period_are_rejected(tmp_path: Path) -> None:
    """Refuse dates when only some trains are listed, however active they are."""
    # The made-up calendar runs from 1 January to 30 March, beyond this period.
    feed = _feed(tmp_path / "feed.zip", _FILLER, period=("20270119", "20270213"))
    too_early, too_late = date(2027, 1, 18), date(2027, 2, 15)
    for weekday in (too_early, too_late):
        with pytest.raises(ValueError, match=f"{weekday} is outside"):
            build_gtfs_stop_times(feed, weekday=weekday, saturday=date(2027, 2, 6))
    # The last Saturday is no use without the Sunday that follows it.
    with pytest.raises(ValueError, match=f"{SATURDAY} is outside"):
        build_gtfs_stop_times(feed, weekday=WEEKDAY, saturday=SATURDAY)
    late = _feed(
        tmp_path / "late.zip",
        {"LATE": [("VICTRIC", "23:00"), ("ECROYDN", "23:20")]},
        period=("20270119", "20270213"),
    )
    days = [too_early, WEEKDAY, date(2027, 2, 6), SATURDAY, too_late]
    assert list(count_trains(late, days).values()) == [0, 1, 1, 0, 0]


def test_blank_feed_period_dates_count_zero_trains(tmp_path: Path) -> None:
    """Return zero counts cleanly when feed_info dates are blank."""
    good = _feed(tmp_path / "good.zip", _FILLER)
    for old in ("20270101", "20270330"):
        blank = _damage(good, tmp_path / f"blank_{old}.zip", "feed_info", old, "")
        assert count_trains(blank, [WEEKDAY, SATURDAY]) == {WEEKDAY: 0, SATURDAY: 0}
        assert count_trains_batch(
            blank,
            [WEEKDAY, SATURDAY],
            [(False, WINDOW_SATURDAY_LATE), (True, WINDOW_SATURDAY_AFTERNOON)],
        ) == [{WEEKDAY: 0, SATURDAY: 0}, {WEEKDAY: 0, SATURDAY: 0}]


def test_dates_without_trains_are_rejected(tmp_path: Path) -> None:
    """Fail when no trains run or a date is the wrong kind of day."""
    feed = _feed(tmp_path / "feed.zip", _FILLER, services={"FILL": "1111100"})
    with pytest.raises(ValueError, match="no trains in the map's area on 2027-02-13"):
        build_gtfs_stop_times(feed, weekday=WEEKDAY, saturday=SATURDAY)
    with pytest.raises(ValueError, match="not a Monday to Friday"):
        build_gtfs_stop_times(feed, weekday=SATURDAY, saturday=SATURDAY)
    with pytest.raises(ValueError, match="not a Saturday"):
        build_gtfs_stop_times(feed, weekday=WEEKDAY, saturday=WEEKDAY)


def test_command_merges_rail_into_tfl_stop_times(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Produce one table that the timetable builder accepts."""
    feed = _feed(
        tmp_path / "feed.zip",
        {
            "TRAIN": [
                ("VICTRIC", "08:00", "up"),
                ("ECROYDN", "08:15", "down"),
                ("GTWK", "08:30", "down"),
            ]
        },
    )
    tfl_path, out = tmp_path / "tfl.parquet", tmp_path / "all.parquet"
    _tfl_stations(
        ("T-VIC", "Victoria", 51.4965, -0.1447),
        ("T-GP", "Green Park", 51.5067, -0.1428),
    ).write_parquet(tfl_path)
    command = [
        "rail",
        "timetable",
        "--gtfs",
        f"--archive={feed}",
        f"--weekday={WEEKDAY}",
        f"--saturday={SATURDAY}",
        f"--merge-with={tfl_path}",
        f"--out={out}",
    ]
    assert cli.main(command) == 0
    _, stations = build_timetable(pl.read_parquet(out))
    assert stations["name"].sort().to_list() == [
        "East Croydon",
        "Gatwick Airport",
        "Green Park",
        "Victoria",
    ]
    capsys.readouterr()
    assert cli.main([*command, "--no-bbox"]) == 2
    assert "cannot be used with --gtfs" in capsys.readouterr().err
