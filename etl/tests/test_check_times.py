"""Tests for the monthly check of the map's times against TfL's."""

import gzip
import http.client
import importlib.util
import io
import json
import shutil
from datetime import date
from pathlib import Path
from typing import Any
from urllib.error import HTTPError

import brotli
import pytest

_ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location(
    "check_times", _ROOT / "scripts" / "check_times.py"
)
assert _spec is not None and _spec.loader is not None
check_times = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(check_times)

_TIMETABLE = _ROOT / "engine/router-core/tests/golden/timetable.bin"
# Log each question, and give minutes that depend on its time.
_FAKE_ENGINE = """
export default async () => {};
export class WasmRouter {
    static from_snapshots(timetable) {
        return Object.assign(new WasmRouter(), { buses: timetable.length > 1000 });
    }
    num_hexes() { return 2; }
    num_stops() { return 3; }
    stop_name(i) { return ['A (Southeastern)', 'B', 'C'][i]; }
    explain_hex_with_access(...query) {
        console.error('asked', this.buses, query.join(' '));
        return { scheduled_mins: { 540: 52, 600: 65535 }[query[3]] ?? 40 };
    }
}
"""


def _journey(time: str, **changes: Any) -> dict[str, Any]:
    ends = {"home": "Home", "home_at": [51.5, -0.1], "work": "B", "work_at": [51, 0]}
    more = {"area": "b", "time": time, "buses": False, "accepted": [40, 50]}
    return ends | more | changes


def _answer(*trains: str, durations: tuple[int, ...] = (50,)) -> dict[str, Any]:
    legs = [
        {
            "mode": {"id": "national-rail"},
            "departurePoint": {"commonName": f"{train[:-6]} Rail Station"},
            "departureTime": f"2027-01-19T{train[-5:]}:00",
        }
        for train in trains
    ]
    return {"journeys": [{"duration": mins, "legs": legs} for mins in durations]}


class _Check:
    """Run the check in a folder with a small engine, and TfL's given answers."""

    def __init__(self, folder: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        self.folder = folder
        self.answers: list[Any] = []
        self.asked: list[str] = []
        self.slept: list[float] = []
        self.journeys = folder / "tfl_journeys.json"
        self.summary = folder / "summary.md"
        for name in check_times._DATA_FILES:
            (folder / name).write_bytes(b"")
        manifest = '{"sources": {"tfl_timetable": "weekday=2099-01-20"}}'
        (folder / "manifest.json").write_text(manifest)
        shutil.copy(_TIMETABLE, folder / "timetable.bin")
        padded = _TIMETABLE.read_bytes() + bytes(1000)
        (folder / "timetable_buses.bin").write_bytes(padded)
        for name in ("h3_walks.bin", "h3_walks_buses.bin"):
            areas = b"".join(area.to_bytes(8, "little") for area in (10, 11))
            (folder / name).write_bytes(bytes(20) + areas)
        (folder / "router_wasm.js").write_text(_FAKE_ENGINE)
        (folder / "router_wasm_bg.wasm").write_bytes(b"")
        read = check_times._get

        def get(url: str) -> bytes:
            if url.startswith("file:"):
                return read(url)
            self.asked.append(url)
            answer = self.answers[min(len(self.asked), len(self.answers)) - 1]
            if isinstance(answer, int):
                raise HTTPError(url, answer, "No", None, io.BytesIO())  # type: ignore
            return json.dumps(answer).encode()

        monkeypatch.setattr(check_times, "_get", get)
        monkeypatch.setattr(check_times, "_JOURNEYS", self.journeys)
        monkeypatch.setattr(check_times, "_MIN_TRAINS_LISTED", 1)
        monkeypatch.setattr(check_times.time, "sleep", self.slept.append)
        monkeypatch.setenv("TFL_APP_KEY", "secret-key")
        monkeypatch.setenv("GITHUB_STEP_SUMMARY", str(self.summary))

    def run(self, journeys: list[dict[str, Any]], *answers: Any, accept=False) -> int:
        self.journeys.write_text(json.dumps(journeys))
        self.answers = list(answers)
        folder = str(self.folder)
        flags = ["--accept"] if accept else []
        return check_times.main([folder, "--engine", folder, *flags])


@pytest.fixture
def check(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> _Check:
    return _Check(tmp_path, monkeypatch)


def test_reports_a_journey_that_moved(
    check: _Check, capfd: pytest.CaptureFixture[str]
) -> None:
    """Ask both sides the same questions, and say what moved and what to do."""
    journeys = [_journey("09:00"), _journey("17:30", buses=True), _journey("08:00")]
    answers = [_answer("A 08:01", durations=(70, 50, 60)), _answer("B 16:50"), 404]

    assert check.run(journeys, *answers) == 1
    captured = capfd.readouterr()
    row = "| Home to B by 09:00 | 40 | 52 | 50 | 50 | +12 |"
    assert row in captured.out and "::error::Journeys that moved" in captured.out
    summary = check.summary.read_text()
    assert row in summary and "accept the new times" in summary
    assert "from 17:30" not in summary and "Could not check" not in summary

    # Arrive in the morning and leave in the evening, on a weekday, on foot.
    assert captured.err.splitlines() == [
        "asked false 1 1 0 540 1 0 42 0 30",
        "asked true 1 1 1 1050 4 0 42 0 30",
        "asked false 1 1 0 480 1 0 42 0 30",
    ]
    morning, evening, _ = check.asked
    assert "/51.5,-0.1/to/51,0?" in morning and "/51,0/to/51.5,-0.1?" in evening
    assert "date=20990120&time=0900&timeIs=Arriving" in morning
    assert "time=1730&timeIs=Departing" in evening
    assert "bus" in evening and "bus" not in morning


def test_fails_for_missing_trains_but_not_unknown_stations(check: _Check) -> None:
    """Leave the summary empty when all is well."""
    assert check.run([_journey("08:00")], _answer("A 08:01", "C 16:59")) == 1
    assert "lacks 1 of 2 trains" in check.summary.read_text()
    check.summary.unlink()
    assert check.run([_journey("08:00")], _answer("A 08:01", "Elsewhere 07:00")) == 0
    assert not check.summary.exists()

    # A train that only runs late on a Saturday doesn't stand in for one.
    timetable = bytearray(_TIMETABLE.read_bytes())
    assert timetable[95] == 1
    timetable[95] = 2
    (check.folder / "timetable.bin").write_bytes(timetable)
    assert check.run([_journey("08:00")], _answer("A 08:01")) == 1
    assert "lacks 1 of 1 trains" in check.summary.read_text()


def test_accept_saves_what_both_sides_say_now(
    check: _Check, capsys: pytest.CaptureFixture[str]
) -> None:
    """Show what moved, and keep everything else about a journey."""
    answer = _answer("A 08:01", durations=(70, 55, 60))
    assert check.run([_journey("09:00")], answer, accept=True) == 0
    saved = [_journey("09:00", accepted=[52, 55])]
    assert json.loads(check.journeys.read_text()) == saved
    assert "| 40 | 52 | 50 | 55 | +7 |" in capsys.readouterr().out


@pytest.mark.parametrize(
    ("time", "answer", "reason"),
    [
        ("10:00", _answer("A 08:01"), "| 40 | No route |"),
        ("08:00", _answer("A 08:02"), "The map lacks 1 of 1 trains"),
        ("08:00", 403, "Could not check"),
    ],
)
def test_accept_refuses_what_looks_wrong(
    check: _Check,
    capsys: pytest.CaptureFixture[str],
    time: str,
    answer: Any,
    reason: str,
) -> None:
    """Say why, and leave the file alone."""
    assert check.run([_journey(time)], answer, accept=True) == 1
    printed = capsys.readouterr().out
    assert reason in printed and "Not saved" in printed
    assert json.loads(check.journeys.read_text()) == [_journey(time)]


def test_a_missing_answer_is_not_a_wrong_time(
    check: _Check, capsys: pytest.CaptureFixture[str]
) -> None:
    """Give up within the job's time limit, without showing the key."""
    first = _answer("A 08:01")
    assert check.run([_journey("08:00")] * 30, first, 500, first, 403) == 1
    printed = capsys.readouterr().out + check.summary.read_text()
    assert "Could not check" in printed and "after 2 answers" in printed
    assert "Run this again later" in printed and "moved" not in printed
    assert "secret-key" in check.asked[0] and "secret-key" not in printed
    # Four retries in all, over every journey.
    assert len(check.asked) == 2 + 5 and sum(check.slept) < 90


def test_an_engine_that_fails_is_not_a_wrong_time(check: _Check) -> None:
    """The live site answers with a web page if it has no such file."""
    for engine in ("<!doctype html>", _FAKE_ENGINE.replace("scheduled_mins", "mins")):
        (check.folder / "router_wasm.js").write_text(engine)
        assert check.run([_journey("08:00")], _answer("A 08:01")) == 1
        summary = check.summary.read_text()
        assert "Could not check" in summary and "map_times.mjs" in summary
        assert "again later" not in summary and not check.asked


def test_a_cut_off_answer_counts_as_missing(monkeypatch: pytest.MonkeyPatch) -> None:
    """Turn it into the error that both kinds of download expect."""

    def cut_off(*_: Any, **__: Any) -> None:
        raise http.client.IncompleteRead(b"")

    monkeypatch.setattr(check_times.urllib.request, "urlopen", cut_off)
    with pytest.raises(OSError, match="cut off"):
        check_times._get("https://example.com")


class _FakeHttpResponse:
    """Minimal context-managed urlopen response with Content-Encoding."""

    def __init__(self, body: bytes, content_encoding: str | None = None) -> None:
        self._body = body
        self.headers = (
            {"Content-Encoding": content_encoding}
            if content_encoding is not None
            else {}
        )

    def read(self) -> bytes:
        return self._body

    def __enter__(self) -> _FakeHttpResponse:
        return self

    def __exit__(self, *_: Any) -> None:
        return None


@pytest.mark.parametrize("header", ["br", " BR "])
def test_get_and_collect_decompress_brotli_responses(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, header: str
) -> None:
    """Unpack Brotli-encoded R2 responses (such as rents.bin) via Node zlib."""
    payload = b"LCMR\x03\x00\x00\x00" + bytes(range(64))
    compressed = brotli.compress(payload, quality=11)

    def fake_urlopen(*_: Any, **__: Any) -> _FakeHttpResponse:
        return _FakeHttpResponse(compressed, content_encoding=header)

    monkeypatch.setattr(check_times.urllib.request, "urlopen", fake_urlopen)
    assert check_times._get("https://r2.example.test/latest/rents.bin") == payload

    out_dir = tmp_path / "collected"
    out_dir.mkdir()
    check_times._collect("https://r2.example.test/latest", ("rents.bin",), out_dir)
    assert (out_dir / "rents.bin").read_bytes() == payload


def test_get_decompresses_gzip_and_rejects_corrupt_brotli(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Handle gzip Content-Encoding and turn corrupt brotli into CannotCheckError."""
    payload = b"LCMT\x01\x00\x00\x00sample"
    gz_body = gzip.compress(payload, mtime=0)

    monkeypatch.setattr(
        check_times.urllib.request,
        "urlopen",
        lambda *_, **__: _FakeHttpResponse(gz_body, content_encoding="gzip"),
    )
    assert check_times._get("https://r2.example.test/latest/timetable.bin") == payload

    monkeypatch.setattr(
        check_times.urllib.request,
        "urlopen",
        lambda *_, **__: _FakeHttpResponse(b"not-valid-brotli", content_encoding="br"),
    )
    with pytest.raises(check_times.CannotCheckError, match="brotli decompression"):
        check_times._collect("https://r2.example.test/latest", ("rents.bin",), tmp_path)


@pytest.mark.parametrize(
    ("now", "minutes"),
    [
        ([52, 50], 12),  # Only the map moved.
        ([30, 50], -10),
        ([40, 80], 0),  # Only TfL moved, such as for engineering work.
        ([52, 62], 0),  # Both moved, as when a timetable changes.
        ([52, 57], 5),
        ([45, 62], 0),  # Both moved the same way, but TfL by more.
        ([52, 40], 12),  # Don't blame the map for TfL's part.
        ([None, 50], check_times._NO_ROUTE),
        ([None, None], 0),
    ],
)
def test_counts_only_what_the_map_changed_alone(now: list[Any], minutes: int) -> None:
    """Ignore whatever TfL also changed, or changed on its own."""
    assert check_times.unexplained([40, 50], now) == minutes


@pytest.mark.parametrize(
    ("moves", "fails"),
    [([9], False), ([10], True), ([5, 4], False), ([5, -5], True)],
)
def test_fails_for_one_large_move_or_two_smaller(moves: list[int], fails: bool) -> None:
    """One small move is often a real change."""
    now = [[40 + by, 50] for by in moves]
    problems, _ = check_times.report([_journey("09:00")] * len(moves), now)
    assert bool(problems) == fails


def test_allows_a_few_missing_trains(monkeypatch: pytest.MonkeyPatch) -> None:
    """Engineering work moves some of TfL's trains, and too few prove nothing."""
    trains = [f"A 07:{minute}" for minute in range(10, 50)]
    answers = [_answer(*trains)]
    assert check_times.find_missing_trains(answers, trains[6:]) == []
    assert "lacks 7 of 40" in check_times.find_missing_trains(answers, trains[7:])[0]
    with pytest.raises(check_times.CannotCheckError):
        check_times.find_missing_trains([_answer(*trains[1:])], trains)
    # The map may have changed how it writes the names of stations.
    renamed = [f"A (x) 07:{minute}" for minute in range(60)]
    assert "only 0 of the 40" in check_times.find_missing_trains(answers, renamed)[0]


def test_asks_for_the_timetables_own_weekday() -> None:
    """Move a date that has passed on to the same day of a later week."""
    manifest = '"tfl_timetable": "x (weekday=2027-01-19, saturday=2027-02-13)"'
    assert check_times.choose_day(manifest, date(2027, 1, 2)) == date(2027, 1, 19)
    assert check_times.choose_day(manifest, date(2027, 1, 19)) == date(2027, 1, 26)
