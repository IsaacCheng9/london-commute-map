#!/usr/bin/env python3
"""Compare the map's typical and bad days with recordings of real trains.

The map plans a journey around one train, and counts from the minute that train
is due until the last train arrives, on a typical day (P50) and a bad one (P90).
So put someone on the platform at that minute on each recorded day, let them
take whichever train really gets them there first, and count the same minutes.
Both sides then include the wait if a train is late or cancelled, and neither
includes the walk to the first platform or from the last.

Run this from etl/. The 'Live TfL Data' section of its README explains more:
    uv run python ../scripts/check_bad_days.py <map data> <recordings>
"""

import argparse
import json
import math
import re
import tempfile
from collections import defaultdict
from collections.abc import Collection, Mapping, Sequence
from datetime import UTC, date, datetime, time, timedelta
from itertools import pairwise
from pathlib import Path
from statistics import fmean, stdev
from typing import Any, NamedTuple
from zoneinfo import ZoneInfo

import polars as pl
from check_times import _ENGINE, _ENGINE_FILES, _collect, _run_engine

from commute_etl.env import load_dotenv
from commute_etl.r2 import R2Config, R2Store

# Trips to work: the map's names for each end, then TfL's ids for the mode and
# lines of each train and the stops to get on and off at. Pick trips where any
# train that calls at both stops will do, few people would go another way, and no
# train starts from where people get on, in either direction. TfL gives DLR trains
# no ids to follow, so none are there.
_TRIPS = Path(__file__).with_name("bad_day_trips.json")
_DATA_FILES = ("delays.bin", "rents.bin", "timetable.bin", "h3_walks.bin")
# Ask the map to reach work by these minutes, or to leave it at them.
_TIMES = {"morning": range(450, 571, 15), "evening": range(960, 1156, 15)}
# The first and last minutes that the recorder saves.
_RECORDED = {"morning": (420, 599), "evening": (960, 1199)}
# Trains on one day are late together, so a day counts once however many
# journeys it has. Out of 20 days, only two should be worse than a bad day.
_MIN_DAYS = 20
# The map gives whole minutes, so a perfect one would score from 90% to 96%.
_ABOUT_RIGHT = (0.85, 0.97)
# Trust predictions across a gap in the recordings that is no longer than this.
_MAX_GAP = timedelta(minutes=5)
# The map counts from when a train leaves, but TfL says when it arrives. So a
# train can still be caught for this long after that. In the first recording,
# trains stood for about 50 to 75 seconds at most of these Tube stops.
_STANDS = timedelta(minutes=1)
# Some trains have no id, and others share this one, so neither can be followed.
_NO_IDS = ("", "000")
# Follow each journey for this long after the map's bad day, then give up.
_EXTRA_MINS = 30
_COLUMNS = ("Line", "Trip", "Days", "Journeys", "Left out", "Map's typical day")
_COLUMNS += ("Real typical day", "Map's bad day", "Real bad day")
_COLUMNS += ("Within the map's bad day", "Without the boarding minute", "Verdict")


class Ride(NamedTuple):
    """One train of a trip, with TfL's ids for its mode, lines and stops."""

    mode: str
    lines: list[str]
    start: str
    end: str


class Plan(NamedTuple):
    """A journey on the map, from the minute its first train is due."""

    leave: int
    typical: int
    bad: int
    walks: list[int]  # Minutes to reach each train from the one before.


class Result(NamedTuple):
    """How long a planned journey really took on one day, or None if unknown."""

    day: date
    plan: Plan
    mins: int | None
    strict_mins: int  # If trains could only be caught up to when they arrive.


def read_plans(answers: Sequence[Any], rides: Sequence[Ride]) -> list[Plan]:
    """Return the map's journeys that take the trains of a trip, once each."""
    plans = {}
    for answer in filter(None, answers):
        # Routes have names like 'Circle line to Hammersmith' or 'Mildmay to
        # Stratford', and lines have ids like 'hammersmith-city'.
        names = [route.split(" to ")[0] for route, _ in answer["rides"]]
        lines = [n.removesuffix(" line").lower().replace(" & ", "-") for n in names]
        if len(lines) == len(rides) and all(
            line in ride.lines for line, ride in zip(lines, rides, strict=True)
        ):
            walks = [walk for _, walk in answer["rides"]]
            plan = Plan(answer["leave"], answer["typical"], answer["bad"], walks)
            plans[plan.leave] = plan
    return list(plans.values())


def ask_map(
    data: str, engine: str, trips: Sequence[Any]
) -> dict[str, tuple[list[Ride], list[Plan]]]:
    """Return the trains and planned journeys of each trip by name, both ways."""
    ways = [(trip, part) for trip in trips for part in _TIMES]
    journeys = [
        # Simulate as many days as the map does for rail.
        {"from": trip["home"], "work": trip["work"], "buses": False, "draws": 100}
        | {"time": f"{mins // 60:02}:{mins % 60:02}"}
        for trip, part in ways
        for mins in _TIMES[part]
    ]
    with tempfile.TemporaryDirectory() as folder:
        _collect(data, _DATA_FILES, Path(folder))
        _collect(engine, _ENGINE_FILES, Path(folder))
        answers = iter(_run_engine(folder, journeys)["minutes"])
    found = {}
    for trip, part in ways:
        # Drop the line that a platform's name ends with.
        ends = [trip["home"], re.sub(r" \([^()]*\)$", "", trip["work"])]
        rides = [Ride(*ride) for ride in trip["rides"]]
        if part == "evening":
            ends.reverse()
            rides = [ride._replace(start=ride.end, end=ride.start) for ride in rides]
            rides.reverse()
        plans = read_plans([next(answers) for _ in _TIMES[part]], rides)
        # Leave out journeys that the recorder never follows to the end.
        first, last = _RECORDED[part]
        found[f"{' to '.join(ends)}, {part}"] = (
            rides,
            [p for p in plans if first <= p.leave <= last - p.bad - _EXTRA_MINS],
        )
    return found


def find_arrivals(rows: pl.DataFrame) -> pl.DataFrame:
    """Return when each train reached each stop.

    Count a train as there from the first minute that TfL says it is. If it was
    gone before that was recorded, trust its last prediction, unless it should
    still have been on its way at the next recording. Then it was cancelled or
    turned short.
    """
    polled = pl.col("polled_at_utc")
    # One answer holds every line of a mode, so if other lines have trains then,
    # it was recorded and this line had stopped.
    minutes = rows.select("mode_name", polled).unique().sort(polled)
    minutes = minutes.with_columns(next=polled.shift(-1).over("mode_name"))
    train = ["line_id", "vehicle_id", "stop_point_id", "platform_name"]
    due, left = pl.col("expected_arrival_utc"), pl.col("time_to_station_s")
    return (
        # Once a late Overground or Elizabeth line train arrives, TfL goes back
        # to its time in the timetable, which is then well in the past.
        rows.filter(~pl.col("vehicle_id").is_in(_NO_IDS), left >= -30)
        .join(minutes, on=["mode_name", "polled_at_utc"])
        .sort(*train, polled, due)
        # A train that turns round comes back later under the same id.
        .with_columns(new=(due.diff() > timedelta(minutes=10)).over(train))
        .with_columns(visit=pl.col("new").fill_null(False).cum_sum().over(train))
        .group_by(*train, "visit", maintain_order=True)
        .agg(
            there=due.filter(left <= 30).first(), last=due.last(), next=pl.last("next")
        )
        .filter(
            pl.col("there").is_not_null()
            | (pl.col("last") <= pl.col("next") + timedelta(minutes=1))
        )
        .select(*train[:3], at=pl.coalesce("there", "last"))
        .sort("at")
    )


def take_ride(ready: pl.Series, ride: Ride, arrivals: pl.DataFrame) -> pl.Series:
    """Return when people get off, or null if no train takes them there.

    As on the map, they take the train that gets there first, not the next one.
    """
    here = arrivals.filter(pl.col("line_id").is_in(ride.lines))
    start = here.filter(stop_point_id=ride.start).select("vehicle_id", "at")
    end = here.filter(stop_point_id=ride.end).select("vehicle_id", off="at")
    trains = (
        start.join_asof(
            end,
            left_on="at",
            right_on="off",
            by="vehicle_id",
            strategy="forward",
            check_sortedness=False,  # Polars cannot check within each train.
        )
        .drop_nulls()
        .select("at", pl.col("off").cum_min(reverse=True))
    )
    people = ready.to_frame("at").with_row_index()
    caught = (
        people.drop_nulls().sort("at").join_asof(trains, on="at", strategy="forward")
    )
    return people.join(caught, on="index", how="left", maintain_order="left")["off"]


def find_gaps(minutes: Collection[datetime]) -> list[tuple[datetime, datetime]]:
    """Return the long gaps around and between the minutes with a recording."""
    ends = [datetime.min.replace(tzinfo=UTC), datetime.max.replace(tzinfo=UTC)]
    times = sorted([*ends, *minutes])
    return [(last, new) for last, new in pairwise(times) if new > last + _MAX_GAP]


def time_journeys(
    day: date, rows: pl.DataFrame, ways: Mapping[str, tuple[list[Ride], list[Plan]]]
) -> dict[str, list[Result]]:
    """Return how long the planned journeys of each trip really took on a day.

    Give None for any that a gap in the recordings could have touched, whether or
    not it did. Leaving out only those cut short would lose the slowest. A line
    with no trains while others of its mode have some is not a gap.
    """
    arrivals = find_arrivals(rows)
    minutes = rows.group_by("mode_name").agg(pl.col("polled_at_utc").unique())
    gaps = {mode: find_gaps(times) for mode, times in minutes.iter_rows()}
    midnight = datetime.combine(day, time(), ZoneInfo("Europe/London"))
    results = {}
    for name, (rides, plans) in ways.items():
        leave = [midnight + timedelta(minutes=plan.leave) for plan in plans]
        missed = [gap for r in rides for gap in gaps.get(r.mode, find_gaps([]))]
        ends = []
        for stands in (_STANDS, timedelta()):
            at = pl.Series(leave, dtype=pl.Datetime("us", "UTC"))
            for i, ride in enumerate(rides):
                walks = [timedelta(minutes=p.walks[i] if i else 0) for p in plans]
                ready = at + pl.Series(walks, dtype=pl.Duration) - stands
                at = take_ride(ready, ride, arrivals)
            ends.append(at)
        results[name] = []
        for plan, start, *off in zip(plans, leave, *ends, strict=True):
            most = plan.bad + _EXTRA_MINS
            stop = start + timedelta(minutes=most)
            mins, strict = (
                min(round((end - start) / timedelta(minutes=1)), most) if end else most
                for end in off
            )
            if any(last < stop and new > start for last, new in missed):
                mins = None
            results[name].append(Result(day, plan, mins, strict))
    return results


def judge(shares: Sequence[float]) -> str:
    """Judge a bad day by each day's share of journeys that were within it."""
    if len(shares) < _MIN_DAYS:
        return "Too few days"
    low, high = _ABOUT_RIGHT
    mean, error = fmean(shares), 2 * stdev(shares) / math.sqrt(len(shares))
    if mean + error < low:
        return "Too hopeful"
    if mean - error > high:
        return "Too gloomy"
    return "About right" if low <= mean <= high else "Not clear yet"


def describe(name: str, rides: Sequence[Ride], results: Sequence[Result]) -> str:
    """Return a trip's row of the table."""
    days, strict_days = defaultdict(list), defaultdict(list)
    real, typical, bad = [], [], []
    for day, plan, mins, strict_mins in results:
        if mins is not None:
            days[day].append(mins <= plan.bad)
            strict_days[day].append(strict_mins <= plan.bad)
            real.append(mins)
            typical.append(plan.typical)
            bad.append(plan.bad)

    def rank(mins: Sequence[int], share: float) -> int:
        # Pick a real value, as the engine does.
        return sorted(mins)[math.ceil(len(mins) * share) - 1]

    figures = [""] * 6
    shares = [fmean(within) for within in days.values()]
    strict_shares = [fmean(within) for within in strict_days.values()]
    verdict = judge(shares)
    if judge(strict_shares) != verdict:
        verdict = "Depends on boarding"
    if real:
        figures = [rank(typical, 0.5), rank(real, 0.5), rank(bad, 0.5), rank(real, 0.9)]
        figures.append(f"{fmean(shares):.0%}")
        figures.append(f"{fmean(strict_shares):.0%}")
    lines = ", ".join("/".join(ride.lines) for ride in rides)
    counts = [len(days), len(real), len(results) - len(real)]
    cells = [lines, name, *counts, *figures, verdict]
    return f"| {' | '.join(map(str, cells))} |"


def find_days(folder: Path, skipped: Collection[date]) -> dict[date, Path]:
    """Return the recordings of arrivals in a folder, or one file, by day."""
    paths = [folder] if folder.is_file() else sorted(folder.rglob("*.parquet"))
    days = {}
    for path in paths:
        # Either arrivals-2027-01-04.parquet or R2's arrivals/dt=2027-01-04/.
        if match := re.search(r"arrivals\W(?:dt=)?([\d-]{10})\W", str(path)):
            days[date.fromisoformat(match[1])] = path
    return {day: path for day, path in days.items() if day not in skipped}


def download(folder: Path) -> None:
    """Copy the daily recordings that a folder lacks from R2."""
    load_dotenv()
    store = R2Store(R2Config.from_env())
    prefix = "tfl/recordings/"
    for key in store.list_keys(prefix):
        if not (path := folder / key.removeprefix(prefix)).exists():
            store.download_file(key, path)


def main(argv: Sequence[str] | None = None) -> int:
    """Print how the map's days compare with the recorded ones."""
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("data", help="the map's data, as a folder or URL")
    parser.add_argument("recordings", type=Path, help="a day's arrivals, or a folder")
    parser.add_argument("--engine", default=_ENGINE, help="its engine, likewise")
    parser.add_argument(
        "--skip",
        type=date.fromisoformat,
        nargs="+",
        default=[],
        metavar="YYYY-MM-DD",
        help="days to leave out, such as bank holidays and strikes",
    )
    parser.add_argument(
        "--download", action="store_true", help="first copy new days from R2"
    )
    args = parser.parse_args(argv)
    if args.download:
        download(args.recordings)
    days = find_days(args.recordings, args.skip)
    if not days:
        parser.error(f"no recordings of arrivals in {args.recordings}")
    trips = json.loads(_TRIPS.read_text(encoding="utf-8"))
    ways = ask_map(args.data, args.engine, trips)
    results = {name: [] for name in ways}
    stuck = []
    for day, path in days.items():
        for name, found in time_journeys(day, pl.read_parquet(path), ways).items():
            results[name] += found
            if count := sum(r.mins == r.plan.bad + _EXTRA_MINS for r in found):
                stuck.append(f"- {day}: {name} ({count} of {len(found)})")
    print(f"| {' | '.join(_COLUMNS)} |")
    print("| --- | --- |" + " ---: |" * (len(_COLUMNS) - 3) + " --- |")
    for name, (rides, _) in ways.items():
        print(describe(name, rides, results[name]))
    if stuck:
        print(
            f"\nThese journeys were given up on, {_EXTRA_MINS} minutes after the map's "
            "bad day. Check each day's statuses for a closure:\n"
        )
        print(*stuck, sep="\n")
    if len(days) < _MIN_DAYS:
        print(
            f"\nDon't judge the map by this. It covers {len(days)} of the "
            f"{_MIN_DAYS} days needed, and a bad day is one in ten."
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
