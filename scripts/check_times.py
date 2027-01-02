#!/usr/bin/env python3
"""Compare the map's commute times with TfL's Journey Planner.

The map is usually quicker than TfL for known reasons, so compare each journey
with the minutes last accepted, in tfl_journeys.json, and not with zero. Fail
if the map moved and TfL did not follow, or if the map's timetable lacks the
trains that TfL lists. When only TfL moves, such as for engineering work, pass.

Set TFL_APP_KEY to ask TfL faster. docs/hosting.md says what to do on failure.
"""

import argparse
import gzip
import json
import os
import re
import subprocess
import tempfile
import time
import urllib.parse
import urllib.request
import zlib
from collections.abc import Collection, Mapping, Sequence
from datetime import UTC, date, datetime, timedelta
from http.client import HTTPException
from pathlib import Path
from typing import Any
from urllib.error import HTTPError

_JOURNEYS = Path(__file__).with_name("tfl_journeys.json")
_ENGINE = "https://london-commute-map.pages.dev/wasm"
_ENGINE_FILES = ("router_wasm.js", "router_wasm_bg.wasm")
_DATA_FILES = (
    *("manifest.json", "delays.bin", "rents.bin", "timetable.bin", "h3_walks.bin"),
    *("timetable_buses.bin", "h3_walks_buses.bin"),
)
# Fail for one journey this many minutes out, or for two at the lower figure.
# Losing almost any line moves a journey here by 10 minutes or more.
_ONE_MOVED = 10
_TWO_MOVED = 5
_NO_ROUTE = 999
# In December 2026, the map had 98% of the trains in 351 answers from TfL, and
# only 59% once every time was moved by 5 minutes. TfL lists 86 trains for these
# journeys, and a pass means little with far fewer.
_MAX_TRAINS_MISSING = 0.15
_MIN_TRAINS_LISTED = 40
# Keep every wait within the workflow's 5-minute limit.
_MAX_RETRIES = 4

Journey = dict[str, Any]


class CannotCheckError(Exception):
    """Say that a check was not possible, which is not a wrong time."""

    def __init__(self, reason: str, advice: str = "Run this again later") -> None:
        super().__init__(reason)
        self.advice = advice


def _decompress_brotli(data: bytes) -> bytes:
    """Decompress brotli bytes using Node's built-in zlib module.

    The monthly check workflow runs on system python3 without the brotli
    package installed, while Node.js is already required to run map_times.mjs.
    """
    result = subprocess.run(
        [
            "node",
            "-e",
            (
                "const fs=require('node:fs'),zlib=require('node:zlib');"
                "process.stdout.write(zlib.brotliDecompressSync(fs.readFileSync(0)));"
            ),
        ],
        input=data,
        capture_output=True,
    )
    if result.returncode:
        detail = result.stderr.decode("utf-8", errors="replace").strip()
        raise OSError(f"brotli decompression failed: {detail or 'node error'}")
    return result.stdout


def _get(url: str) -> bytes:
    # Some hosts refuse Python's own name.
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            data = response.read()
            headers = getattr(response, "headers", None)
            encoding = (
                (headers.get("Content-Encoding") or "").strip().lower()
                if headers is not None
                else ""
            )
    except HTTPException as exc:
        raise OSError("the answer was cut off") from exc
    if encoding == "br":
        return _decompress_brotli(data)
    if encoding == "gzip":
        try:
            return gzip.decompress(data)
        except (OSError, zlib.error) as exc:
            raise OSError(f"gzip decompression failed: {exc}") from exc
    return data


def _collect(source: str, names: Sequence[str], into: Path) -> None:
    """Copy files from a folder or URL."""
    base = source if "://" in source else Path(source).resolve().as_uri()
    for name in names:
        try:
            (into / name).write_bytes(_get(f"{base.rstrip('/')}/{name}"))
        except OSError as exc:
            raise CannotCheckError(f"{name} could not be read: {exc}") from exc


def _run_engine(
    folder: str | Path, journeys: Sequence[Journey], engine: str | Path | None = None
) -> dict[str, Any]:
    script = Path(__file__).with_name("map_times.mjs")
    result = subprocess.run(
        ["node", script, folder, engine or folder],
        input=json.dumps(journeys).encode(),
        stdout=subprocess.PIPE,
    )
    if result.returncode:
        # The site answers with a web page if it has no such file.
        raise CannotCheckError(
            "the routing engine did not run",
            "See the log, and whether scripts/map_times.mjs still suits the engine",
        )
    return json.loads(result.stdout)


def choose_day(manifest: str, today: date) -> date:
    """Return the weekday that the map's timetable is for.

    TfL only plans ahead, so move a past date on by whole weeks.
    """
    match = re.search(r"weekday=(\d{4}-\d\d-\d\d)", manifest)
    if match is None:
        raise CannotCheckError("manifest.json does not give the timetable's date")
    day = date.fromisoformat(match[1])
    while day <= today:
        day += timedelta(weeks=1)
    return day


def _tfl_url(journey: Journey, day: date, key: str) -> str:
    morning = journey["time"] < "12"
    ends = [",".join(map(str, journey[end])) for end in ("home_at", "work_at")]
    query = {
        "nationalSearch": "true",
        "date": f"{day:%Y%m%d}",
        "time": journey["time"].replace(":", ""),
        "timeIs": "Arriving" if morning else "Departing",
        "journeyPreference": "LeastTime",
        "walkingSpeed": "Average",
        "maxWalkingMinutes": "30",
        "mode": "tube,dlr,overground,elizabeth-line,national-rail,tram,walking"
        + (",bus" if journey["buses"] else ""),
        **({"app_key": key} if key else {}),
    }
    path = "/to/".join(ends if morning else reversed(ends))
    host = "https://api.tfl.gov.uk/Journey/JourneyResults"
    return f"{host}/{path}?{urllib.parse.urlencode(query)}"


def ask_tfl(journeys: Sequence[Journey], day: date) -> list[dict[str, Any]]:
    """Return TfL's answer for each journey.

    Raises:
        CannotCheckError: If TfL gives no usable answer.
    """
    key = os.environ.get("TFL_APP_KEY", "").strip()
    answers = []
    retries = 0
    while len(answers) < len(journeys):
        # Without a key, TfL allows 50 requests a minute.
        time.sleep(0.3 if key else 2.5)
        try:
            answers.append(json.loads(_get(_tfl_url(journeys[len(answers)], day, key))))
        except (OSError, ValueError) as exc:
            if isinstance(exc, HTTPError) and exc.code == 404:
                answers.append({})  # TfL found no journey.
                continue
            retries += 1
            if retries > _MAX_RETRIES:
                # The error has no address in it, so it cannot show the key.
                raise CannotCheckError(
                    f"TfL stopped after {len(answers)} answers: {exc}"
                ) from exc
            time.sleep(15)
    return answers


def find_missing_trains(
    answers: Sequence[Mapping[str, Any]], trains: Collection[str]
) -> list[str]:
    """Return a problem if the map lacks too many of the trains TfL lists.

    Leave out Tube, DLR and tram, which run too often for a time to mean much.
    """
    listed = set()
    options = [o for answer in answers for o in answer.get("journeys", [])]
    for leg in (leg for option in options for leg in option["legs"]):
        if leg["mode"]["id"] in ("national-rail", "overground", "elizabeth-line"):
            name = leg["departurePoint"].get("commonName", "")
            name = re.sub(r"^London (?!Bridge)| Rail Station$", "", name)
            listed.add(f"{name} {leg['departureTime'][11:16]}")
    if len(listed) < _MIN_TRAINS_LISTED:
        raise CannotCheckError(f"TfL only listed {len(listed)} trains")
    # Some stations have another name at TfL, so skip any not on the map.
    stations = {train[:-6] for train in trains}
    known = {train for train in listed if train[:-6] in stations}
    if len(known) < _MIN_TRAINS_LISTED:
        return [
            f"The map knows the stations of only {len(known)} of the "
            f"{len(listed)} trains that TfL lists"
        ]
    missing = sorted(known.difference(trains))
    if len(missing) <= _MAX_TRAINS_MISSING * len(known):
        return []
    return [
        f"The map lacks {len(missing)} of {len(known)} trains that TfL lists, "
        f"such as {', '.join(missing[:5])}"
    ]


def unexplained(old: Sequence[int], new: Sequence[int | None]) -> int:
    """Return the minutes by which the map moved and TfL did not follow.

    Both hold the map's minutes, then TfL's.
    """
    if new[1] is None:
        return 0
    if new[0] is None:
        return _NO_ROUTE
    moved = new[0] - old[0]
    apart = moved - (new[1] - old[1])
    return min(moved, apart, key=abs) if moved * apart > 0 else 0


def describe(journey: Journey) -> str:
    """Name a journey in the direction it is made."""
    home, work, at = journey["home"], journey["work"], journey["time"]
    ends = f"{home} to {work} by" if at < "12" else f"{work} to {home} from"
    return f"{ends} {at}{' with buses' if journey['buses'] else ''}"


def report(
    journeys: Sequence[Journey], now: Sequence[Sequence[int | None]]
) -> tuple[list[str], str]:
    """Return a problem if journeys moved, and a table of those that did."""
    rows = [
        "| Journey | Map before | Map now | TfL before | TfL now | Unexplained |",
        "| --- | ---: | ---: | ---: | ---: | ---: |",
    ]
    largest = 0
    for journey, new in zip(journeys, now, strict=True):
        old = journey["accepted"]
        move = unexplained(old, new)
        largest = max(largest, abs(move))
        if abs(move) >= _TWO_MOVED:
            by = "" if new[0] is None else f"{move:+}"
            rows.append(
                f"| {describe(journey)} | {old[0]} | {new[0] or 'No route'} "
                f"| {old[1]} | {new[1]} | {by} |"
            )
    count = len(rows) - 2
    failed = count >= 2 or largest >= _ONE_MOVED
    problem = f"Journeys that moved on the map but not at TfL: {count}"
    return [problem] if failed else [], "\n".join(rows) if count else ""


def main(argv: Sequence[str] | None = None) -> int:
    """Check the map's times, or accept them as the new normal."""
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("data", help="the map's data, as a folder or URL")
    parser.add_argument("--engine", default=_ENGINE, help="its engine, likewise")
    parser.add_argument(
        "--accept", action="store_true", help="save today's minutes to compare with"
    )
    args = parser.parse_args(argv)
    journeys = json.loads(_JOURNEYS.read_text(encoding="utf-8"))
    advice = (
        "If the change was meant, accept the new times. If not, find what changed in "
        "the last Snapshot Refresh. Section 7 of docs/hosting.md says how"
    )
    try:
        with tempfile.TemporaryDirectory() as folder:
            _collect(args.data, _DATA_FILES, Path(folder))
            _collect(args.engine, _ENGINE_FILES, Path(folder))
            manifest = Path(folder, "manifest.json").read_text(encoding="utf-8")
            mapped = _run_engine(folder, journeys)
        answers = ask_tfl(journeys, choose_day(manifest, datetime.now(UTC).date()))
        durations = [[o["duration"] for o in a.get("journeys", [])] for a in answers]
        shortest = [min(minutes, default=None) for minutes in durations]
        now = list(zip(mapped["minutes"], shortest, strict=True))
        problems, table = report(journeys, now)
        missing = find_missing_trains(answers, mapped["trains"])
    except CannotCheckError as exc:
        now, problems, table = [], [], ""
        missing = [f"Could not check the times, so they may be right: {exc}"]
        advice = exc.advice
    problems += missing
    print("\n".join(f"::error::{problem}. {advice}" for problem in problems))
    print(table)
    if problems and (summary := os.environ.get("GITHUB_STEP_SUMMARY")):
        text = "\n\n".join([*problems, table, advice])
        Path(summary).write_text(f"{text}\n", encoding="utf-8")
    if not args.accept:
        if not problems:
            print("The map's times compare with TfL's as when last accepted.")
        return 1 if problems else 0
    if missing or any(None in minutes for minutes in now):
        print("Not saved, because a check failed or a journey has no route.")
        return 1
    for journey, minutes in zip(journeys, now, strict=True):
        journey["accepted"] = minutes
    lines = ",\n".join(f"  {json.dumps(journey)}" for journey in journeys)
    _JOURNEYS.write_text(f"[\n{lines}\n]\n", encoding="utf-8")
    print("Saved. Commit scripts/tfl_journeys.json.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
