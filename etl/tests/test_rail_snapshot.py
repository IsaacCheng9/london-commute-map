"""Tests for adding the gb-transit rail feed to a snapshot refresh."""

import hashlib
import json
import time
from collections.abc import Callable, Sequence
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

import httpx
import polars as pl
import pytest
from test_gtfs_rail import Call, _corrupt, _damage, _feed
from test_refresh_snapshot import (
    _WEEKDAYS_ONLY,
    _txc_document,
    _write_sample_osm,
    _write_tfl_archive,
    rs,
)

from commute_etl import gtfs_rail, snapshot
from commute_etl.delays import parse_delays_binary
from commute_etl.snapshot import build_snapshot
from commute_etl.timetable import Route, Trip, serialize_timetable

TODAY = date(2026, 12, 27)
TUESDAY, SATURDAY = date(2027, 1, 5), date(2027, 1, 2)
_NAME = "gtfs-national-rail-only.zip"


def _rail(path: Path, **kwargs: Any) -> Path:
    """Write a feed with morning, afternoon and late trains for each rail mode."""
    trips: dict[str, Sequence[Call]] = {}
    for operator in ("SN", "XR", "LO"):
        trips[f"{operator}-AM"] = [("VICTRIC", "08:00"), ("ECROYDN", "08:20")]
        trips[f"{operator}-PM"] = [("VICTRIC", "13:00"), ("ECROYDN", "13:20")]
        trips[f"{operator}-LATE"] = [("VICTRIC", "23:00"), ("ECROYDN", "23:20")]
    return _feed(
        path, trips, operators={trip: trip.split("-")[0] for trip in trips}, **kwargs
    )


def _tfl(path: Path, end: str = "2027-03-31") -> Path:
    """Write a TfL archive with one Victoria line train on every day."""
    return _write_tfl_archive(path, [("tfl_1-VIC-_-y05-1.xml", _txc_document(end=end))])


def _removed(trip: str, *days: str) -> list[tuple[str, str, str]]:
    """List a trip's cancelled dates in the form `_feed` expects."""
    return [(trip, day, "2") for day in days]


def test_dates_avoid_rail_holidays_and_engineering_work(tmp_path: Path) -> None:
    """Skip a quiet Tuesday and Saturday, but only when rail is included."""
    archive = _tfl(tmp_path / "tfl.zip")
    # The feed starts on 1 January, so 29 December has no trains at all.
    feed = _rail(
        tmp_path / "rail.zip",
        changes=[
            *_removed("SN-AM", "20270105"),
            *_removed("SN-LATE", "20270102", "20270109"),
            *_removed("SN-PM", "20270116"),
            # The map uses no Saturday morning trains.
            *_removed("SN-AM", "20270123"),
        ],
    )
    without = rs.select_target_dates(archive, today=TODAY)
    assert without[:2] == (date(2026, 12, 29), date(2027, 1, 2))
    with_rail = rs.select_target_dates(archive, today=TODAY, rail_feed=feed)
    assert with_rail[:2] == (date(2027, 1, 12), date(2027, 1, 23))


def test_dates_need_ordinary_service_in_london_and_the_towns(tmp_path: Path) -> None:
    """Skip dates when either loses its trains but the other keeps them."""
    trips: dict[str, Sequence[Call]] = {
        "LONDON-AM": [("VICTRIC", "08:00"), ("ECROYDN", "08:20")],
        "LONDON-PM": [("VICTRIC", "13:00"), ("ECROYDN", "13:20")],
        "LONDON-LATE": [("VICTRIC", "23:00"), ("ECROYDN", "23:20")],
    }
    # Make up 98% of the trains, so that the total hardly changes.
    for i in range(49):
        trips[f"TOWN-AM{i}"] = [("GRVSEND", "08:00"), ("RCHT", "08:20")]
        trips[f"TOWN-PM{i}"] = [("GRVSEND", "13:00"), ("RCHT", "13:20")]
        trips[f"TOWN-LATE{i}"] = [("GRVSEND", "23:00"), ("RCHT", "23:20")]
    feed = _feed(
        tmp_path / "rail.zip",
        trips,
        changes=[
            *_removed("LONDON-AM", "20270105"),
            *_removed("LONDON-LATE", "20270102"),
            *_removed("LONDON-PM", "20270116"),
            *(cut for i in range(49) for cut in _removed(f"TOWN-AM{i}", "20270112")),
            *(cut for i in range(49) for cut in _removed(f"TOWN-LATE{i}", "20270109")),
        ],
    )
    chosen = rs.select_target_dates(
        _tfl(tmp_path / "tfl.zip"), today=TODAY, rail_feed=feed
    )
    assert chosen[:2] == (date(2027, 1, 19), date(2027, 1, 23))


def test_dates_put_ordinary_rail_service_before_extra_tfl_lines(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """Never trade full rail service for one more TfL line, but name the line."""
    holidays = ("20261226", "20261228", "20261229")
    trips = [
        f"{mode}-{part}" for mode in ("SN", "XR", "LO") for part in ("AM", "PM", "LATE")
    ]
    feed = _rail(
        tmp_path / "rail.zip",
        period=("20261217", "20270330"),
        dates=dict.fromkeys(trips, "20261217,20270515"),
        changes=[change for trip in trips[:6] for change in _removed(trip, *holidays)],
    )
    victoria = ("tfl_1-VIC-_-y05-1.xml", _txc_document(end="2027-06-30"))
    # Run a second Tube line only on dates with hardly any trains.
    tube = _txc_document(
        code="1-CEN", line="Central", start="2026-12-26", end="2026-12-29"
    )
    # Never blame rail for a line that has no Saturday trains anyway.
    weekday_only = _txc_document(
        code="1-WNC", line="Waterloo &amp; City", profile=_WEEKDAYS_ONLY
    )
    usual = [victoria, ("tfl_1-WNC-_-y05-1.xml", weekday_only)]
    archive = _write_tfl_archive(
        tmp_path / "tube.zip", [*usual, ("tfl_1-CEN-_-y05-1.xml", tube)]
    )
    without = rs.select_target_dates(archive, today=TODAY)
    assert without[:2] == (date(2026, 12, 29), date(2026, 12, 26))
    expected = (TUESDAY, SATURDAY, frozenset())

    def lost_lines() -> list[str]:
        return [text for text in caplog.messages if "ordinary rail" in text]

    archive_without_loss = _write_tfl_archive(tmp_path / "usual.zip", usual)
    assert (
        rs.select_target_dates(archive_without_loss, today=TODAY, rail_feed=feed)
        == expected
    )
    assert lost_lines() == []
    assert rs.select_target_dates(archive, today=TODAY, rail_feed=feed) == expected
    assert lost_lines() == [
        f"Choosing {label} {chosen} for its ordinary rail service leaves out "
        f"Central, which would run on {ideal}."
        for label, chosen, ideal in (
            ("weekday", TUESDAY, without[0]),
            ("Saturday", SATURDAY, without[1]),
        )
    ]

    # Start a second River Bus route after the rail feed ends.
    boats = [
        (
            f"tfl_21-{route}-_-y05-1.xml",
            _txc_document(
                code=f"21-{route}", line=route, start=start, end="2027-06-30"
            ).replace("</OperatingProfile>", "</OperatingProfile><Mode>ferry</Mode>"),
        )
        for route, start in (("RB1", "2026-12-01"), ("RB2", "2027-04-01"))
    ]
    archive = _write_tfl_archive(tmp_path / "boats.zip", [victoria, *boats])
    assert rs.select_target_dates(archive, today=TODAY, rail_feed=feed) == expected


def test_chosen_dates_need_ordinary_rail_service(tmp_path: Path) -> None:
    """Refuse a requested date that is a rail holiday or outside the feed."""
    archive = _tfl(tmp_path / "tfl.zip")
    feed = _rail(
        tmp_path / "rail.zip",
        changes=[*_removed("SN-AM", "20270105"), *_removed("SN-LATE", "20270102")],
    )
    for name, day in (
        ("weekday_override", date(2027, 1, 5)),
        ("weekday_override", date(2026, 12, 29)),
        ("saturday_override", date(2027, 1, 2)),
    ):
        overrides: dict[str, Any] = {name: day}
        assert day in rs.select_target_dates(archive, today=TODAY, **overrides)
        with pytest.raises(ValueError, match=f"does not cover {day} or has far fewer"):
            rs.select_target_dates(archive, today=TODAY, rail_feed=feed, **overrides)
    good = {
        "weekday_override": date(2027, 1, 12),
        "saturday_override": date(2027, 1, 9),
    }
    chosen = rs.select_target_dates(archive, today=TODAY, rail_feed=feed, **good)
    assert chosen[:2] == tuple(good.values())


def test_dates_fail_clearly_when_the_two_timetables_do_not_overlap(
    tmp_path: Path,
) -> None:
    """Name the problem when no TfL date falls inside the rail feed."""
    archive = _tfl(tmp_path / "tfl.zip", end="2026-12-31")
    feed = _rail(tmp_path / "rail.zip")
    with pytest.raises(ValueError, match="weekday found.*with ordinary rail"):
        rs.select_target_dates(archive, today=TODAY, rail_feed=feed)


def _releases(
    feeds: dict[str, tuple[bytes | None, str | None]],
) -> Callable[[httpx.Request], httpx.Response]:
    """Fake GitHub, with (content, checksum) for each release tag."""

    def respond(request: httpx.Request) -> httpx.Response:
        if request.url.host == "api.github.com":
            return httpx.Response(
                200,
                json=[
                    {
                        "tag_name": tag,
                        "assets": [
                            {"name": "notes.json", "browser_download_url": "x"},
                            {
                                "name": _NAME,
                                "browser_download_url": f"https://feeds.test/{tag}",
                                "digest": digest,
                            },
                        ],
                    }
                    for tag, (_, digest) in feeds.items()
                ],
            )
        content, _ = feeds[request.url.path.strip("/")]
        return httpx.Response(404 if content is None else 200, content=content)

    return respond


def _checksum(content: bytes) -> str:
    return f"sha256:{hashlib.sha256(content).hexdigest()}"


@pytest.fixture(scope="module")
def _release_feeds(tmp_path_factory: pytest.TempPathFactory) -> dict[str, bytes]:
    """Build synthetic GTFS release ZIP payloads once for this module."""
    folder = tmp_path_factory.mktemp("rail_releases")
    good_path = _rail(folder / "good.zip")
    good = good_path.read_bytes()
    corrupt = _corrupt(good_path, folder / "corrupt.zip").read_bytes()
    blank = _damage(
        good_path, folder / "blank.zip", "stops", "51.4952", ""
    ).read_bytes()
    padded: dict[str, bytes] = {}
    for name, method in (("large", ZIP_STORED), ("unpacked", ZIP_DEFLATED)):
        path = _rail(folder / f"{name}.zip")
        with ZipFile(path, "a", method) as feed:
            feed.writestr("shapes.txt", bytes(150_000 if name == "large" else 250_000))
        padded[name] = path.read_bytes()
    few = _feed(
        folder / "few.zip", {"ONE": [("VICTRIC", "08:00"), ("ECROYDN", "08:20")]}
    ).read_bytes()
    return {
        "good": good,
        "corrupt": corrupt,
        "blank": blank,
        "large": padded["large"],
        "unpacked": padded["unpacked"],
        "few": few,
    }


@pytest.mark.parametrize(
    "problem",
    [
        "missing",
        "truncated",
        "corrupt",
        "blank position",
        "wrong checksum",
        "no checksum",
        "too few trains",
        "too large",
        "too large unpacked",
        "too slow",
    ],
)
def test_feed_download_moves_on_to_an_older_release(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    _release_feeds: dict[str, bytes],
    problem: str,
) -> None:
    """Skip an unusable release without damaging the cached copy."""
    monkeypatch.setattr(rs, "_MIN_TRAINS", 6)
    monkeypatch.setattr(rs, "_MAX_RAIL_DOWNLOAD_BYTES", 100_000)
    monkeypatch.setattr(gtfs_rail, "_MAX_UNPACKED_BYTES", 200_000)
    good = _release_feeds["good"]
    corrupt = _release_feeds["corrupt"]
    blank = _release_feeds["blank"]
    few = _release_feeds["few"]
    newest: tuple[bytes | None, str | None] = {
        "missing": (None, None),
        "truncated": (good[:-200], _checksum(good[:-200])),
        "corrupt": (corrupt, _checksum(corrupt)),
        "blank position": (blank, _checksum(blank)),
        "wrong checksum": (good, _checksum(b"something else")),
        "no checksum": (good, None),
        "too few trains": (few, _checksum(few)),
        "too large": (_release_feeds["large"], _checksum(_release_feeds["large"])),
        "too large unpacked": (
            _release_feeds["unpacked"],
            _checksum(_release_feeds["unpacked"]),
        ),
        "too slow": (good, _checksum(good)),
    }[problem]
    cache = tmp_path / "cache" / _NAME
    respond = _releases({"newest": newest, "older": (good, _checksum(good))})
    clock, waited = time.monotonic, 0.0
    monkeypatch.setattr(time, "monotonic", lambda: clock() + waited)

    def respond_late(request: httpx.Request) -> httpx.Response:
        nonlocal waited
        if problem == "too slow" and request.url.path == "/newest":
            waited += rs._RAIL_DOWNLOAD_DEADLINE_S + 1
        return respond(request)

    with httpx.Client(transport=httpx.MockTransport(respond_late)) as client:
        path, source = rs.resolve_rail_feed(
            "latest", cache_path=cache, staging_dir=tmp_path, today=TODAY, client=client
        )
    assert (path, source) == (cache, "gb-transit older")
    assert cache.read_bytes() == good


def test_feed_without_a_large_operator_is_rejected(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Tell a gap from a normal week, using counts from the real feed."""
    feed = _rail(tmp_path / "rail.zip")

    def resolve(trains: int) -> tuple[Path, str]:
        monkeypatch.setattr(
            rs, "count_trains", lambda _path, days: dict.fromkeys(days, trains)
        )
        return rs.resolve_rail_feed(
            str(feed), cache_path=None, staging_dir=tmp_path, today=TODAY
        )

    # The quietest Tuesday outside the Christmas holidays.
    assert resolve(10_872) == (feed, "local:rail.zip")
    # Without Southern, then without Southeastern and South Western Railway too.
    for trains in (9_647, 6_543):
        with pytest.raises(ValueError, match="expected 9700 or more"):
            resolve(trains)


def test_feed_download_falls_back_to_the_last_good_copy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Use the cache when GitHub fails, and stop if that is unusable too."""
    monkeypatch.setattr(rs, "_MIN_TRAINS", 6)
    cache = _rail(tmp_path / _NAME)
    before = cache.read_bytes()
    corrupt = _corrupt(cache, tmp_path / "corrupt.zip").read_bytes()
    blank = _damage(cache, tmp_path / "blank.zip", "stops", "51.4952", "").read_bytes()
    arguments: dict[str, Any] = {
        "cache_path": cache,
        "staging_dir": tmp_path,
        "today": TODAY,
    }
    for handler in (
        _releases({"newest": (b"<html>", _checksum(b"<html>"))}),
        _releases({"newest": (corrupt, _checksum(corrupt))}),
        _releases({"newest": (blank, _checksum(blank))}),
        lambda _request: httpx.Response(404),
    ):
        with httpx.Client(transport=httpx.MockTransport(handler)) as client:
            path, source = rs.resolve_rail_feed("latest", client=client, **arguments)
            assert (path, source) == (cache, f"cached:{_NAME}")
            assert cache.read_bytes() == before
            # The cached feed ends in March, so it is no use by May.
            with pytest.raises(
                RuntimeError, match="(?s)No usable rail feed.*cached copy"
            ):
                rs.resolve_rail_feed(
                    "latest", client=client, **{**arguments, "today": date(2027, 5, 1)}
                )


@pytest.mark.parametrize("token", [None, "example", "example\n"])
def test_github_token_only_goes_to_the_release_list(
    token: str | None, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Avoid GitHub's anonymous limit without sending the token elsewhere."""
    monkeypatch.setattr(rs, "_MIN_TRAINS", 6)
    monkeypatch.delenv("GITHUB_TOKEN", raising=False)
    if token:
        monkeypatch.setenv("GITHUB_TOKEN", token)
    good = _rail(tmp_path / "good.zip").read_bytes()
    respond = _releases({"newest": (good, _checksum(good))})
    sent: list[str | None] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(request.headers.get("Authorization"))
        return respond(request)

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        rs.resolve_rail_feed(
            "latest", cache_path=None, staging_dir=tmp_path, today=TODAY, client=client
        )
    assert sent == ["Bearer example" if token else None, None]


@pytest.mark.parametrize(
    "token", ["first\nsecond", "first\rsecond", "first\u00e9second"]
)
def test_malformed_github_token_is_never_sent_or_shown(
    token: str,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Ignore a token that the HTTP library would quote in its error."""
    monkeypatch.setenv("GITHUB_TOKEN", token)
    sent: list[str | None] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(request.headers.get("Authorization"))
        return httpx.Response(404)

    with (
        httpx.Client(transport=httpx.MockTransport(handler)) as client,
        pytest.raises(RuntimeError, match="No usable rail feed") as error,
    ):
        rs.resolve_rail_feed(
            "latest", cache_path=None, staging_dir=tmp_path, today=TODAY, client=client
        )
    assert sent
    assert set(sent) == {None}
    assert "GITHUB_TOKEN" in caplog.text
    for part in ("first", "second"):
        assert part not in caplog.text + str(error.value)


def test_refresh_adds_rail_only_when_asked(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Add rail routes, delays and provenance, and touch nothing otherwise."""
    monkeypatch.setattr(rs, "_MIN_TRAINS", 6)
    feed = _rail(tmp_path / "rail.zip")
    options: dict[str, Any] = {
        "tfl_archive_path": _tfl(tmp_path / "tfl.zip"),
        "osm_path": _write_sample_osm(tmp_path / "london.osm"),
        "weekday": TUESDAY,
        "saturday": SATURDAY,
        "lookback_days": 0,
        "dry_run": True,
        "today": TODAY,
        "built_at_utc": datetime(2026, 12, 27, tzinfo=UTC),
    }
    rs.refresh_snapshot(out_dir=tmp_path / "with", rail_gtfs=str(feed), **options)
    manifest = json.loads((tmp_path / "with/manifest.json").read_text())
    assert manifest["modes"] == ["Tube", "Elizabeth", "Overground", "National Rail"]
    assert manifest["sources"]["rail_timetable"] == "local:rail.zip"
    # Victoria is shared, so rail adds only East Croydon.
    assert manifest["stations"] == 4
    delays = parse_delays_binary((tmp_path / "with/delays.bin").read_bytes())
    assert sorted(delays.p_cancel_bps) == [390, 550, 560]

    def fail(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("rail code ran without being asked for")

    for module, name in (
        (snapshot, "build_gtfs_stop_times"),
        (rs, "count_trains"),
        (rs, "count_trains_batch"),
        (rs, "resolve_rail_feed"),
    ):
        monkeypatch.setattr(module, name, fail)
    rs.refresh_snapshot(out_dir=tmp_path / "without", **options)
    manifest = json.loads((tmp_path / "without/manifest.json").read_text())
    assert manifest["modes"] == ["Tube"]
    assert "rail_timetable" not in manifest["sources"]
    assert manifest["delayProfiles"] == 0


def test_late_trains_get_a_file_that_the_manifest_lists(tmp_path: Path) -> None:
    """Add a weeknight and a Saturday, unless the weekday is a Friday."""
    out = tmp_path / "out"
    options: dict[str, Any] = {
        "out_dir": out,
        "tfl_archive_path": _tfl(tmp_path / "tfl.zip"),
        "rail_gtfs_path": _rail(tmp_path / "rail.zip"),
        "saturday": SATURDAY,
        "osm_path": _write_sample_osm(tmp_path / "london.osm"),
        "snapshot_id": "test",
    }
    built = build_snapshot(weekday=TUESDAY, **options)
    assert built.manifest.has_late_trains
    # Allow only this file's own delays: none, as nobody knows them this late.
    late = (out / "timetable_late.bin").read_bytes()
    assert snapshot.parse_timetable_binary(late, num_delay_profiles=0).num_trips == 6

    plan = snapshot.publish_snapshot(snapshot_dir=out, dry_run=True).uploads
    names = [upload.filename for upload in plan]
    assert names.index("timetable_late.bin") < names.index("manifest.json")
    assert names.index("manifest.json") < names.index("timetable_late.compact.bin")

    # Refuse a file or a manifest without the other.
    (out / "timetable_late.bin").unlink()
    with pytest.raises(ValueError, match="hasLateTrains is True"):
        snapshot.validate_snapshot_dir(out)

    # Refuse other station numbers, which would send people to wrong stations.
    names_by_number = snapshot.parse_timetable_binary(late).stop_names
    trips = [Trip(4, [1400, 1410], [1400, 1410])]
    for stops, mode, message in (
        (names_by_number[1:], 0, "lists other stations"),
        (names_by_number, 5, "mode"),
    ):
        route = Route("Route", mode, 0, [0, 1], trips)
        (out / "timetable_late.bin").write_bytes(
            serialize_timetable(stops, [route], [])
        )
        with pytest.raises(ValueError, match=message):
            snapshot.validate_snapshot_dir(out)
    (out / "timetable_late.bin").write_bytes(late)

    # The Night Tube makes Friday unlike other weeknights.
    friday = build_snapshot(weekday=date(2027, 1, 8), **options)
    assert not friday.manifest.has_late_trains
    assert "hasLateTrains" not in json.loads((out / "manifest.json").read_text())
    assert not (out / "timetable_late.bin").exists()
    (out / "timetable_late.bin").write_bytes(late)
    with pytest.raises(ValueError, match="hasLateTrains is False"):
        snapshot.validate_snapshot_dir(out)


def test_command_line_options_reach_the_refresh(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Leave rail out by default, and pass the options on when given."""
    seen: list[dict[str, Any]] = []

    def fake_refresh(**kwargs: Any) -> None:
        seen.append(kwargs)
        raise ValueError("stop early")

    monkeypatch.setattr(rs, "load_dotenv", lambda: None)
    monkeypatch.setattr(rs, "refresh_snapshot", fake_refresh)
    cache = tmp_path / _NAME
    rs.main(["--dry-run"])
    rs.main(["--dry-run", "--rail-gtfs=latest", f"--rail-gtfs-cache={cache}"])
    assert [(k["rail_gtfs"], k["rail_gtfs_cache"]) for k in seen] == [
        (None, None),
        ("latest", cache),
    ]


def test_snapshot_rejects_partial_rail_and_conflicting_options(tmp_path: Path) -> None:
    """Fail rather than publish a map that has lost a whole rail mode."""
    southern_only = _feed(
        tmp_path / "rail.zip",
        {"ONE": [("VICTRIC", "08:00"), ("ECROYDN", "08:20")]},
    )
    options: dict[str, Any] = {
        "out_dir": tmp_path / "out",
        "rail_gtfs_path": southern_only,
        "weekday": TUESDAY,
        "saturday": SATURDAY,
        "osm_path": _write_sample_osm(tmp_path / "london.osm"),
    }
    tfl = _tfl(tmp_path / "tfl.zip")
    with pytest.raises(ValueError, match="no Elizabeth or Overground trains"):
        build_snapshot(tfl_archive_path=tfl, **options)
    assert not (tmp_path / "out/timetable.bin").exists()
    conflicts: list[dict[str, Any]] = [
        {"cif_archive_path": tfl},
        {"cif_archive_path": tfl, "tfl_archive_path": tfl},
    ]
    for archives in conflicts:
        with pytest.raises(ValueError, match="--rail-gtfs requires --tfl-archive"):
            build_snapshot(**archives, **options)


def test_snapshot_gives_only_trains_official_change_times(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Pass each station's time to the timetable, leaving the Tube without."""
    built: list[pl.DataFrame] = []

    def stop_after_stop_times(stop_times: pl.DataFrame, **_kwargs: object) -> None:
        built.append(stop_times)
        raise ValueError("stop here")

    monkeypatch.setattr(snapshot, "build_timetable", stop_after_stop_times)
    with pytest.raises(ValueError, match="stop here"):
        build_snapshot(
            out_dir=tmp_path / "out",
            tfl_archive_path=_tfl(tmp_path / "tfl.zip"),
            rail_gtfs_path=_rail(tmp_path / "rail.zip"),
            weekday=TUESDAY,
            saturday=SATURDAY,
            osm_path=_write_sample_osm(tmp_path / "london.osm"),
        )
    times = built[0].select("mode", "station_name", "change_mins").unique()
    trains = times.filter(pl.col("mode") != "tube")
    assert set(trains["mode"]) == {"Elizabeth", "National Rail", "Overground"}
    assert set(trains.select("station_name", "change_mins").rows()) == {
        ("Victoria", 15),
        ("East Croydon", 5),
    }
    assert set(times.filter(pl.col("mode") == "tube")["change_mins"]) == {None}
