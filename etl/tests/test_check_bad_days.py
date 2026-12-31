"""Tests for the check of the map's bad days against recorded trains."""

import json
import shutil
from collections.abc import Collection, Mapping
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import check_bad_days
import polars as pl
import pytest
from check_bad_days import Plan, Result, Ride

from commute_etl.tfl import ARRIVAL_SCHEMA
from commute_etl.walks import WalksTable, write_walks_bin

_DAY = date(2027, 1, 4)
_START = datetime(2027, 1, 4, 8, tzinfo=UTC)
_RIDE = Ride("tube", ["victoria"], "HOME", "WORK")
_TIMETABLE = (
    Path(__file__).resolve().parents[2]
    / "engine/router-core/tests/golden/timetable.bin"
)
# Take two trains to arrive by 09:00, none by 09:15 and another line otherwise.
# The recorder has not started for those by 07:30, and stops too soon for 09:30.
_FAKE_ENGINE = """
export default async () => {};
const ride = (route_name, departure_mins, arrival_mins) =>
    ({ kind: 'Transit', route_name, departure_mins, arrival_mins });
const walk = duration_mins => ({ kind: 'Transfer', duration_mins });
export class WasmRouter {
    static from_snapshots() { return new WasmRouter(); }
    num_hexes() { return 2; }
    num_stops() { return 3; }
    stop_name(i) { return ['Oval', 'Bank (Central)', 'Brixton'][i]; }
    explain_hex_with_access(hex, stop, direction, time, ...rest) {
        console.error('asked', hex, stop, direction, time, rest.join(' '));
        const both = (start) => [
            ride('Victoria line to Brixton', start, start + 10), walk(4),
            ride('Hammersmith & City line to Barking', start + 15, start + 19)];
        const legs = {
            450: both(419),
            570: both(555),
            540: [walk(2), ...both(520)],
            555: [walk(9)],
            960: [ride('Hammersmith & City line to Hammersmith', 962, 966), walk(4),
                  ride('Victoria line to Walthamstow Central', 970, 980), walk(5)],
        }[time] ?? [walk(2), ride('Mildmay to Stratford', time - 20, time)];
        // Leave out 3 minutes to the station and 2 to the platform.
        const rides = legs.filter(({ kind }) => kind === 'Transit');
        const mins = 5 + rides.at(-1)?.arrival_mins - rides[0]?.departure_mins;
        return { legs, scheduled_mins: mins, p50_mins: mins + 1, p90_mins: mins + 7 };
    }
}
"""


def _at(minute: float) -> datetime:
    return _START + timedelta(minutes=minute)


def _record(
    trains: Mapping[str, Mapping[str, float]],
    *,
    line: str = "victoria",
    mode: str = "tube",
    gone: dict[str, float] | None = None,
    missed: Collection[int] = (),
    minutes: int = 100,
) -> pl.DataFrame:
    """Record trains each minute from 08:00, for up to half an hour ahead.

    Args:
        trains: The minute that each train reaches each stop.
        line: Line that the trains run on.
        mode: TfL's name for that kind of train.
        gone: The minute when TfL stops listing a train, if it is cancelled.
        missed: Minutes that were not recorded.
        minutes: Length of the recording.
    """
    rows = [
        {
            "polled_at_utc": _at(minute),
            "stop_point_id": stop,
            "line_id": line,
            "mode_name": mode,
            "platform_name": "1",
            "vehicle_id": train,
            "expected_arrival_utc": _at(arrival),
            "time_to_station_s": round((arrival - minute) * 60),
        }
        for minute in range(minutes)
        if minute not in missed
        for train, stops in {"far": {"ELSEWHERE": minute + 9}, **trains}.items()
        for stop, arrival in stops.items()
        if minute <= arrival <= minute + 30
        and minute < (gone or {}).get(train, minutes)
    ]
    return pl.DataFrame(rows, schema=ARRIVAL_SCHEMA)


def _time(
    rows: pl.DataFrame, *leave: int, rides: tuple[Ride, ...] = (_RIDE,)
) -> list[int | None]:
    """Return the real minutes for people due to leave at minutes past 08:00."""
    plans = [Plan(480 + minute, 15, 20, [2, 4]) for minute in leave]
    ways = {"Trip": (list(rides), plans)}
    results = check_bad_days.time_journeys(_DAY, rows, ways)["Trip"]
    return [result.mins for result in results]


def test_times_people_from_the_minute_their_train_is_due() -> None:
    """Include the wait for a late train, and let them catch one that is there."""
    rows = _record({"1": {"HOME": 9.5, "WORK": 24.5}, "2": {"HOME": 20, "WORK": 35}})
    # Someone at minute 10 can still catch the first train, but not at 11.
    assert _time(rows, 5, 10, 11, 20) == [20, 14, 24, 15]


def test_waits_for_the_next_train_if_one_is_cancelled() -> None:
    """Ignore a train that TfL stops listing long before it is due."""
    trains = {"1": {"HOME": 10, "WORK": 25}, "2": {"HOME": 18, "WORK": 33}}
    assert _time(_record(trains), 10) == [15]
    assert _time(_record(trains, gone={"1": 5}), 10) == [23]


@pytest.mark.parametrize("gone", [{}, {"1": 14}])
def test_follows_a_train_as_it_slips(gone: dict[str, float]) -> None:
    """Use TfL's last prediction, even if a train vanishes as it arrives."""
    first = _record({"1": {"HOME": 10}}, missed=range(8, 100))
    later = _record({"1": {"HOME": 14}}, missed=range(8), gone=gone)
    arrivals = check_bad_days.find_arrivals(pl.concat([first, later]))
    assert arrivals.filter(stop_point_id="HOME")["at"].to_list() == [_at(14)]


def test_follows_a_train_beside_other_kinds_of_train() -> None:
    """Look for a missing train in the next recording of its own kind."""
    due = [10.5, 20.5, 30.5, 40.5, 50.5]
    # Each arrives between recordings, after TfL last lists it 90 seconds away.
    trains = {str(n): {"HOME": at} for n, at in enumerate(due)}
    gone = {str(n): at - 0.5 for n, at in enumerate(due)}
    other = _record({}, line="mildmay", mode="overground")
    arrivals = check_bad_days.find_arrivals(
        pl.concat([_record(trains, gone=gone), other])
    )
    at_home = arrivals.filter(stop_point_id="HOME")["at"].to_list()
    assert at_home == [_at(at) for at in due]


def test_skips_a_train_that_turns_short() -> None:
    """Take the next train if the first never gets there, or only much later."""
    trains = {"1": {"HOME": 10, "WORK": 25}, "2": {"HOME": 18, "WORK": 33}}
    assert _time(_record(trains, gone={"1": 15}), 10) == [23]
    # It turned round, passed home again, and then went all the way.
    turned = {"1": {"HOME": 10, "WORK": 70}, "2": {"HOME": 18, "WORK": 33}}
    assert _time(_record(turned), 10) == [23]


def test_takes_the_train_that_arrives_first() -> None:
    """Let a fast train overtake a slow one, as the map does."""
    rows = _record({"1": {"HOME": 10, "WORK": 40}, "2": {"HOME": 14, "WORK": 30}})
    assert _time(rows, 10) == [20]


def test_takes_only_the_lines_of_the_trip() -> None:
    """Tell trains apart where two lines share a stop and TfL's train ids."""
    ours = _record({"1": {"HOME": 10, "WORK": 30}})
    other = _record({"1": {"HOME": 11, "WORK": 18}}, line="central")
    assert _time(pl.concat([ours, other]), 10) == [20]


def test_leaves_out_every_journey_near_a_gap() -> None:
    """Leave out quick journeys too, but allow for a few missed minutes."""
    trains = {str(n): {"HOME": n, "WORK": n + 15} for n in range(5, 80, 5)}
    assert _time(_record(trains), 10, 25, 45) == [15, 15, 15]
    # Trains that came while nothing was recorded count from their predictions.
    assert _time(_record(trains, missed=range(9, 13)), 10) == [15]
    missed = range(30, 40)
    assert _time(_record(trains, missed=missed), 10, 25, 40) == [None, None, 15]
    # The recording ends before the 50 minutes that each journey is followed for.
    assert _time(_record(trains), 55) == [None]
    # That kind of train was not recorded at all.
    rides = (Ride("overground", ["mildmay"], "HOME", "WORK"),)
    assert _time(_record(trains), 10, rides=rides) == [None]


def test_counts_a_stopped_line_as_long() -> None:
    """Tell a line with no trains from a gap, as others of its mode have some."""
    trains = {str(n): {"HOME": n, "WORK": n + 15} for n in range(5, 80, 5)}
    stopped = _record(trains, missed=range(20, 70))
    assert _time(stopped, 15) == [None]
    # The last recorded train was due home at 45, so it never came.
    rows = pl.concat([stopped, _record({}, line="central")])
    assert _time(rows, 15) == [50]
    other = _record({}, line="mildmay", mode="overground")
    assert _time(pl.concat([stopped, other]), 15) == [None]


def test_stops_waiting_when_no_train_comes() -> None:
    """Count a journey that never ends as long, not as missing."""
    assert _time(_record({"1": {"HOME": 5, "WORK": 20}}), 10) == [50]


def test_changes_trains_with_the_walk_from_the_map() -> None:
    """Miss a train that leaves before people can walk to it."""
    first = _record({"1": {"HOME": 10, "CHANGE": 20}})
    second = _record(
        {"8": {"CHANGE": 22, "WORK": 27}, "9": {"CHANGE": 26, "WORK": 31}},
        line="central",
    )
    rides = (
        Ride("tube", ["victoria"], "HOME", "CHANGE"),
        Ride("tube", ["central"], "CHANGE", "WORK"),
    )
    assert _time(pl.concat([first, second]), 10, rides=rides) == [21]


@pytest.mark.parametrize("gap", ["tube", "overground", None])
def test_leaves_out_journeys_near_a_gap_for_either_train(gap: str | None) -> None:
    """Check both kinds of train when a trip changes between them."""
    missed = {gap: range(40, 50)}
    first = _record({"1": {"HOME": 10, "CHANGE": 20}}, missed=missed.get("tube", ()))
    second = _record(
        {"9": {"CHANGE": 26, "WORK": 31}},
        line="mildmay",
        mode="overground",
        missed=missed.get("overground", ()),
    )
    rides = (
        Ride("tube", ["victoria"], "HOME", "CHANGE"),
        Ride("overground", ["mildmay"], "CHANGE", "WORK"),
    )
    expected = [None if gap else 21]
    assert _time(pl.concat([first, second]), 10, rides=rides) == expected


def test_reads_what_tfl_lists() -> None:
    """Know a late train's real time, and tell a train's visits apart."""
    rows = _record(
        {"1": {"HOME": 12.9}, "2": {"HOME": 5}, "": {"HOME": 7}, "000": {"HOME": 8}},
        line="elizabeth",
    )
    # After it arrives, TfL lists it at its time in the timetable for a while.
    utc = pl.Datetime("us", "UTC")
    after = rows.filter(vehicle_id="1").head(1)
    after = after.with_columns(
        polled_at_utc=pl.lit(_at(13), utc),
        expected_arrival_utc=pl.lit(_at(8), utc),
        time_to_station_s=pl.lit(-300, pl.Int64),
    )
    again = _record({"2": {"HOME": 60}}, line="elizabeth")
    rows = pl.concat([rows, after, again]).unique()
    arrivals = check_bad_days.find_arrivals(rows).filter(stop_point_id="HOME")
    # The DLR's trains have no id, and some Metropolitan ones share 000.
    assert arrivals.select("vehicle_id", "at").rows() == [
        ("2", _at(5)),
        ("1", _at(12.9)),
        ("2", _at(60)),
    ]


def test_counts_from_london_time() -> None:
    """Allow for summer time, as recordings are in UTC."""
    rows = _record({"1": {"HOME": 10, "WORK": 25}})
    plans = [Plan(9 * 60 + 10, 15, 20, [2])]
    day = timedelta(days=180)
    times = pl.col("polled_at_utc", "expected_arrival_utc")
    results = check_bad_days.time_journeys(
        _DAY + day, rows.with_columns(times + day), {"Trip": ([_RIDE], plans)}
    )
    assert [result.mins for result in results["Trip"]] == [15]


def test_uses_only_the_trains_of_the_trip() -> None:
    """Leave out journeys another way, and count the same train once."""
    routes = {
        500: ["Hammersmith & City line to Barking"],
        510: ["Circle line to Hammersmith"],
        520: ["Mildmay to Stratford"],
        530: ["Circle line to Hammersmith", "Victoria line to Brixton"],
    }
    answers = [
        {
            "leave": leave,
            "typical": 9,
            "bad": 12,
            "rides": [[name, 2] for name in names],
        }
        for leave, names in routes.items()
    ]
    rides = [Ride("tube", ["circle", "hammersmith-city"], "HOME", "WORK")]
    plans = check_bad_days.read_plans([None, *answers, *answers], rides)
    assert [plan.leave for plan in plans] == [500, 510]


def test_describes_days_not_journeys() -> None:
    """Weigh each day the same, and count a journey as long as the bad day."""
    plan = Plan(500, 15, 20, [2])
    days = [
        [(16, 16)] * 7 + [(20, 21)],
        [(30, 30)],
        [(17, 17), (40, 40)],
        [(None, 50)],
    ]
    results = [
        Result(date(2027, 1, 4 + n), plan, *mins)
        for n, day in enumerate(days)
        for mins in day
    ]
    # Shares of 100%, 0% and 50%, or 88%, 0% and 50% without the minute. The
    # 9th shortest of the 11 journeys is over 80% of them, and the 10th 90%.
    assert check_bad_days.describe("Trip", [_RIDE], results) == (
        "| victoria | Trip | 3 | 11 | 1 | 15 | 16 | 20 | 30 | 50% | 46% "
        "| Too few days |"
    )


@pytest.mark.parametrize(
    ("strict_mins", "verdict"), [(20, "About right"), (21, "Depends on boarding")]
)
def test_doubts_a_verdict_that_depends_on_boarding(
    strict_mins: int, verdict: str
) -> None:
    """Judge a trip only if the minute for boarding makes no difference."""
    plan = Plan(500, 15, 20, [2])
    # 9 in 10 journeys are within the bad day, before leaving out the minute.
    results = [
        Result(_DAY + timedelta(days=day), plan, *mins)
        for day in range(20)
        for mins in [(15, 15)] * 4 + [(15, strict_mins)] * 5 + [(30, 30)]
    ]
    row = check_bad_days.describe("Trip", [_RIDE], results)
    assert row.endswith(f"| {verdict} |")


@pytest.mark.parametrize(
    ("shares", "verdict"),
    [
        ([1.0] * 19, "Too few days"),
        ([0.9, 0.8, 1.0, 0.9] * 5, "About right"),
        # A perfect map can score this much, as its times are whole minutes.
        ([0.96] * 20, "About right"),
        ([0.5, 0.6] * 10, "Too hopeful"),
        ([1.0] * 20, "Too gloomy"),
        ([1.0] * 16 + [0.0] * 4, "Not clear yet"),
    ],
)
def test_judges_only_with_enough_days(shares: list[float], verdict: str) -> None:
    """Allow for luck, which moves whole days at a time."""
    assert check_bad_days.judge(shares) == verdict


@pytest.mark.skipif(shutil.which("node") is None, reason="needs Node.js")
def test_prints_a_table_and_refuses_to_judge(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capfd: pytest.CaptureFixture[str]
) -> None:
    """Ask the map as the website does, and compare the days not skipped."""
    engine, data, days = (tmp_path / name for name in ("engine", "data", "days"))
    for folder in (engine, data, days / "arrivals" / "dt=2027-01-05"):
        folder.mkdir(parents=True)
    (engine / "router_wasm.js").write_text(_FAKE_ENGINE, encoding="utf-8")
    (engine / "router_wasm_bg.wasm").touch()
    shutil.copy(_TIMETABLE, data)
    for name in ("delays.bin", "rents.bin"):
        (data / name).touch()
    # The second area is nearer to Oval.
    areas = (0x89194AD3003FFFF, 0x89194AD3007FFFF)
    walks = WalksTable(areas, (0, 2, 2, 2), (0, 1), (7, 3))
    write_walks_bin(walks, data / "h3_walks.bin")
    rides = [
        ["tube", ["victoria"], "HOME", "X"],
        ["tube", ["hammersmith-city"], "X", "WORK"],
    ]
    trips = tmp_path / "trips.json"
    trips.write_text(
        json.dumps([{"home": "Oval", "work": "Bank (Central)", "rides": rides}])
    )
    monkeypatch.setattr(check_bad_days, "_TRIPS", trips)
    # 08:40 is when the only journey to compare leaves. The walk between trains
    # ends as the second one does, so it is only caught if that stands a while.
    # It then runs 2 minutes late.
    rows = pl.concat(
        [
            _record({"1": {"HOME": 41, "X": 52}}),
            _record({"2": {"X": 55, "WORK": 62}}, line="hammersmith-city"),
        ]
    )
    # The same trains run back from 16:02.
    evening = pl.concat(
        [
            _record({"1": {"X": 11, "HOME": 21}}),
            _record({"2": {"WORK": 2, "X": 6}}, line="hammersmith-city"),
        ]
    ).with_columns(pl.col("polled_at_utc", "expected_arrival_utc") + timedelta(hours=8))
    rows = pl.concat([rows, evening])
    rows.write_parquet(days / "arrivals-2027-01-04.parquet")
    # The Victoria line stops for the second day, but others still run.
    stopped = rows.filter(pl.col("line_id") != "victoria").with_columns(
        pl.col("polled_at_utc", "expected_arrival_utc") + timedelta(days=1)
    )
    stopped.write_parquet(days / "arrivals" / "dt=2027-01-05" / "data.parquet")
    # The statuses beside them hold no trains.
    pl.DataFrame({"line_id": ["victoria"]}).write_parquet(
        days / "statuses-2027-01-04.parquet"
    )

    def run(*extra: str) -> tuple[str, str]:
        check_bad_days.main([str(data), str(days), "--engine", str(engine), *extra])
        return capfd.readouterr()

    table, asked = run("--skip", "2027-01-05")
    assert "asked 1 1 0 540 1 100 42 0 3\n" in asked
    assert "asked 1 1 1 960 4 100 42 0 3\n" in asked
    assert table.splitlines()[2:] == [
        "| victoria, hammersmith-city | Oval to Bank, morning "
        "| 1 | 1 | 0 | 20 | 22 | 26 | 22 | 100% | 0% | Too few days |",
        "| hammersmith-city, victoria | Bank to Oval, evening "
        "| 1 | 1 | 0 | 19 | 19 | 25 | 19 | 100% | 100% | Too few days |",
        "",
        "Don't judge the map by this. It covers 1 of the 20 days needed, and a bad "
        "day is one in ten.",
    ]
    both = run()[0]
    assert "It covers 2 of the 20 days" in both
    assert both.split("closure:\n\n")[1].splitlines()[:3] == [
        "- 2027-01-05: Oval to Bank, morning (1 of 1)",
        "- 2027-01-05: Bank to Oval, evening (1 of 1)",
        "",
    ]
    with pytest.raises(SystemExit):
        run("--skip", "2027-01-04", "2027-01-05")


def test_downloads_only_new_days(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Copy days from R2 into folders that the script can read back."""
    keys = [
        f"tfl/recordings/{kind}/dt=2027-01-0{n}/data.parquet"
        for kind in ("arrivals", "statuses")
        for n in (4, 5)
    ]
    copied = []

    class Store:
        def __init__(self, config: object) -> None: ...

        def list_keys(self, prefix: str) -> list[str]:
            return [key for key in keys if key.startswith(prefix)]

        def download_file(self, key: str, path: Path) -> None:
            path.parent.mkdir(parents=True)
            path.touch()
            copied.append(key)

    monkeypatch.setattr(check_bad_days, "R2Store", Store)
    monkeypatch.setattr(check_bad_days.R2Config, "from_env", lambda: None)
    monkeypatch.setattr(check_bad_days, "load_dotenv", lambda: None)
    check_bad_days.download(tmp_path)
    check_bad_days.download(tmp_path)
    assert copied == keys
    assert list(check_bad_days.find_days(tmp_path, [date(2027, 1, 5)])) == [_DAY]
