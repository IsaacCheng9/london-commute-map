"""Tests for borough rent changes and their place in a snapshot refresh."""

import json
from collections.abc import Iterator
from datetime import date
from pathlib import Path
from typing import Any

import httpx
import pytest
from test_housing_prep import (  # pyrefly: ignore[missing-import]
    _write_minimal_xlsx,
)
from test_refresh_snapshot import (  # pyrefly: ignore[missing-import]
    _corrupt_deflate_member,
    _make_store,
    _txc_document,
    _write_sample_osm,
    _write_tfl_archive,
    rs,
)

from commute_etl import rent_trends
from commute_etl.neighbourhood import LONDON_LAD_CODE_TO_NAME
from commute_etl.rent_trends import (
    PIPR_DATASET_URI,
    RentTrendsSourceError,
    compute_rent_trends,
    fetch_rent_trends,
    parse_rent_trends,
)

HEADER = ["Time period", "Area code", "Area name", "Region or country name", "Index"]
# Excel serials for November 2021, November 2025 and November 2026.
MONTHS = {"44501": "80", "45962": "100", "46327": "104"}
BOROUGHS = {
    code: name
    for code, name in LONDON_LAD_CODE_TO_NAME.items()
    if name != "City of London"
}
PUBLISHED = {
    "month": "2026-10",
    "boroughs": {"Camden": {"oneYearPct": 1.7, "fiveYearPct": 38.2}},
}


def _rows(boroughs: dict[str, str]) -> list[list[Any]]:
    """Build a PIPR table where every area rises 4% and then 30% in total."""
    areas = {"K02000001": "United Kingdom", "E07000241": "Welwyn Hatfield"}
    return [
        ["Price Index of Private Rents, UK: monthly price statistics"],
        HEADER,
        *(
            [serial, code, name, "London", index]
            for code, name in {**areas, **boroughs}.items()
            for serial, index in MONTHS.items()
        ),
    ]


def test_compute_rent_trends_covers_councils_in_and_out_of_london() -> None:
    """Compare the newest month with earlier years, leaving out whole regions."""
    trends = compute_rent_trends(_rows(BOROUGHS))

    assert trends["month"] == "2026-11"
    assert set(trends["boroughs"]) == {*BOROUGHS.values(), "Welwyn Hatfield"}
    assert trends["boroughs"]["Camden"] == {"oneYearPct": 4.0, "fiveYearPct": 30.0}
    assert parse_rent_trends(trends) == trends


def test_compute_rent_trends_leaves_whole_number_rounding_to_the_website() -> None:
    """Keep 2.468% below 2.5, or the website would show 3% instead of 2%."""
    rows = _rows(BOROUGHS)
    for row in rows:
        if row[2:3] == ["Lewisham"] and row[0] == "46327":
            row[4] = "102.468"

    assert compute_rent_trends(rows)["boroughs"]["Lewisham"] == {
        "oneYearPct": 2.468,
        "fiveYearPct": 28.085,
    }


def test_compute_rent_trends_survives_new_names_codes_and_gaps() -> None:
    """Match by code or name, and leave out a borough with no newest figure."""
    changed = dict(BOROUGHS)
    changed["E09000007"] = "Camden Town Borough"
    del changed["E09000012"]
    changed["E09000099"] = "London Borough of Hackney"
    rows = _rows(changed)
    for row in rows:
        if row[2:3] == ["Barnet"] and row[0] == "46327":
            row[4] = "[x]"

    boroughs = compute_rent_trends(rows)["boroughs"]

    assert {"Camden", "Hackney"} <= boroughs.keys()
    assert "Barnet" not in boroughs


def test_compute_rent_trends_rejects_an_unrecognised_table() -> None:
    """Fail rather than publish a table that lost most boroughs or columns."""
    with pytest.raises(RentTrendsSourceError, match="covers 1 London boroughs"):
        compute_rent_trends(_rows({"E09000007": "Camden"}))
    # Other councils can't make up for missing boroughs.
    councils = {f"E0700{number:04}": f"Council {number}" for number in range(25)}
    with pytest.raises(RentTrendsSourceError, match="covers 1 London boroughs"):
        compute_rent_trends(_rows({"E09000007": "Camden", **councils}))
    with pytest.raises(RentTrendsSourceError, match="covers 0 London boroughs"):
        compute_rent_trends([["Month", "Area", "Value"], ["2026-11", "Camden", "4"]])


def test_compute_rent_trends_rejects_a_repeated_borough_and_month() -> None:
    """Fail rather than guess which of several rows covers all homes."""
    rows = [*_rows(BOROUGHS), ["46327", "E09000007", "Camden", "London", "140"]]
    with pytest.raises(RentTrendsSourceError, match="repeats Camden in 2026-11"):
        compute_rent_trends(rows)


@pytest.mark.parametrize(
    "bad",
    [
        None,
        {},
        {**PUBLISHED, "month": "2026-13"},
        {**PUBLISHED, "boroughs": {}},
        {**PUBLISHED, "boroughs": {"Camden": 4}},
        {**PUBLISHED, "boroughs": {"Camden": {"oneYearPct": 4}}},
        {
            **PUBLISHED,
            "boroughs": {"Camden": {"oneYearPct": True, "fiveYearPct": 1}},
        },
        {
            **PUBLISHED,
            "boroughs": {"Camden": {"oneYearPct": float("nan"), "fiveYearPct": 1}},
        },
    ],
)
def test_parse_rent_trends_rejects_malformed_values(bad: Any) -> None:
    """Reject anything the website could not show."""
    with pytest.raises(ValueError, match="rentTrends"):
        parse_rent_trends(bad)


def test_fetch_rent_trends_follows_the_newest_release(tmp_path: Path) -> None:
    """Find the workbook through the listing and skip its cover sheet."""
    workbook = tmp_path / "pipr.xlsx"
    _write_minimal_xlsx(
        workbook, [("Cover sheet", [["PIPR"]]), ("Table 1", _rows(BOROUGHS))]
    )
    release = f"{PIPR_DATASET_URI}/16december2026"

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == f"{PIPR_DATASET_URI}/data":
            older = {"uri": f"{PIPR_DATASET_URI}/18november2026"}
            return httpx.Response(200, json={"datasets": [{"uri": release}, older]})
        if request.url.path == f"{release}/data":
            return httpx.Response(200, json={"downloads": [{"file": "rents 10.xlsx"}]})
        assert request.url.path == "/file"
        assert request.url.params["uri"] == f"{release}/rents 10.xlsx"
        return httpx.Response(200, content=workbook.read_bytes())

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        assert len(fetch_rent_trends(client)["boroughs"]) == 33


def _serve_workbook(workbook: bytes) -> httpx.MockTransport:
    """Serve one listing that works for both lookups, then the workbook."""
    listing = {
        "datasets": [{"uri": f"{PIPR_DATASET_URI}/16december2026"}],
        "downloads": [{"file": "rents.xlsx"}],
    }
    return httpx.MockTransport(
        lambda request: (
            httpx.Response(200, content=workbook)
            if request.url.path == "/file"
            else httpx.Response(200, json=listing)
        )
    )


def test_fetch_rent_trends_reports_a_damaged_workbook(tmp_path: Path) -> None:
    """Let the refresh fall back when the workbook cannot be decompressed.

    Keep the workbook, as its rents may still be readable.
    """
    path = tmp_path / "pipr.xlsx"
    kept = tmp_path / "kept.xlsx"
    _write_minimal_xlsx(path, [("Table 1", _rows(BOROUGHS))])
    damaged = _corrupt_deflate_member(path.read_bytes(), "xl/worksheets/sheet1.xml")

    with (
        httpx.Client(transport=_serve_workbook(damaged)) as client,
        pytest.raises(RentTrendsSourceError, match="while decompressing"),
    ):
        fetch_rent_trends(client, workbook_path=kept)
    assert kept.read_bytes() == damaged


@pytest.mark.parametrize("newest", ["10400", "0.0104"])
def test_refresh_reuses_published_trends_when_ons_misplaces_a_decimal_point(
    tmp_path: Path, newest: str
) -> None:
    """Fall back at once, instead of failing when the manifest is checked."""
    rows = _rows(BOROUGHS)
    for row in rows:
        if row[2:3] == ["Camden"] and row[0] == "46327":
            row[4] = newest
    path = tmp_path / "pipr.xlsx"
    _write_minimal_xlsx(path, [("Table 1", rows)])
    manifest = json.dumps({"rentTrends": PUBLISHED}).encode()
    store, _ = _make_store({"snapshots/latest/manifest.json": manifest})

    with httpx.Client(transport=_serve_workbook(path.read_bytes())) as client:
        trends = rs.resolve_rent_trends(
            prefix="snapshots", staging_dir=tmp_path, store=store, client=client
        )
    assert trends == PUBLISHED


@pytest.mark.parametrize(
    "response",
    [
        httpx.Response(404),
        httpx.Response(200, text="<html>Maintenance</html>"),
        httpx.Response(200, json={"datasets": []}),
        httpx.Response(200, json={"datasets": [{"uri": "/somewhere/else"}]}),
        # An address too long for httpx to accept.
        httpx.Response(
            200, json={"datasets": [{"uri": f"{PIPR_DATASET_URI}/{'x' * 70_000}"}]}
        ),
    ],
)
def test_refresh_reuses_published_trends_when_ons_fails(
    tmp_path: Path, response: httpx.Response
) -> None:
    """Keep the last published figures, and their month, when ONS is down."""
    manifest = json.dumps({"schemaVersion": 1, "rentTrends": PUBLISHED}).encode()
    store, _ = _make_store({"snapshots/latest/manifest.json": manifest})
    old_store, _ = _make_store({"snapshots/latest/manifest.json": b"{}"})
    transport = httpx.MockTransport(
        lambda _request: httpx.Response(response.status_code, content=response.content)
    )

    with httpx.Client(transport=transport) as client:

        def resolve(target: Any) -> Any:
            return rs.resolve_rent_trends(
                prefix="snapshots", staging_dir=tmp_path, store=target, client=client
            )

        assert resolve(store) == PUBLISHED
        # A first run, or one after an older snapshot, has nothing to reuse.
        assert resolve(old_store) is None
        assert resolve(_make_store()[0]) is None
        assert resolve(None) is None


@pytest.mark.parametrize(
    ("seconds_per_byte", "message"),
    [(3.0, "took longer than 120 s"), (0.0, "is larger than 100 bytes")],
)
def test_refresh_reuses_published_trends_when_ons_is_slow_or_too_large(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    seconds_per_byte: float,
    message: str,
) -> None:
    """Stop a download that never stalls long enough to hit the read timeout."""
    manifest = json.dumps({"rentTrends": PUBLISHED}).encode()
    store, _ = _make_store({"snapshots/latest/manifest.json": manifest})
    # Advance a fake clock so that the slow case does not really wait.
    clock = 0.0
    monkeypatch.setattr("time.monotonic", lambda: clock)
    monkeypatch.setattr(rent_trends, "_MAX_DOWNLOAD_BYTES", 100)

    class _ByteStream(httpx.SyncByteStream):
        def __iter__(self) -> Iterator[bytes]:
            nonlocal clock
            for _ in range(1000):
                clock += seconds_per_byte
                yield b"x"

    transport = httpx.MockTransport(lambda _: httpx.Response(200, stream=_ByteStream()))
    with httpx.Client(transport=transport) as client:
        trends = rs.resolve_rent_trends(
            prefix="snapshots", staging_dir=tmp_path, store=store, client=client
        )

    assert trends == PUBLISHED
    assert message in caplog.text


def test_whole_refresh_republishes_trends_when_ons_is_down(tmp_path: Path) -> None:
    """Carry the last published figures into the next live manifest."""
    key = "snapshots/latest/manifest.json"
    store, s3 = _make_store({key: json.dumps({"rentTrends": PUBLISHED}).encode()})
    archive = _write_tfl_archive(
        tmp_path / "timetables.zip", [("tfl_1-VIC-_-y05-1.xml", _txc_document())]
    )
    transport = httpx.MockTransport(lambda _request: httpx.Response(404))

    with httpx.Client(transport=transport) as client:
        result = rs.refresh_snapshot(
            out_dir=tmp_path / "out",
            tfl_archive_path=archive,
            osm_path=_write_sample_osm(tmp_path / "london.osm"),
            lookback_days=0,
            update_latest=True,
            today=date(2026, 12, 27),
            store=store,
            client=client,
            build_rent_trends=True,
        )

    live = json.loads(s3.objects[("test-bucket", key)])
    assert live["rentTrends"] == PUBLISHED
    assert "to 2026-10" in rs.format_markdown_summary(result)


def test_refresh_prefers_fresh_trends_and_cli_always_asks_for_them(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Need no new argument in the weekly workflow or a manual publish."""
    fresh = {**PUBLISHED, "month": "2026-11"}
    monkeypatch.setattr(rs, "fetch_rent_trends", lambda _client, **_: fresh)
    assert (
        rs.resolve_rent_trends(prefix="snapshots", staging_dir=tmp_path, store=None)
        == fresh
    )

    captured: dict[str, Any] = {}

    def fake_refresh(**kwargs: Any) -> Any:
        captured.update(kwargs)
        raise ValueError("stop early")

    monkeypatch.setattr(rs, "load_dotenv", lambda: None)
    monkeypatch.setattr(rs, "refresh_snapshot", fake_refresh)
    assert rs.main(["--dry-run"]) == 2
    assert captured["build_rent_trends"] is True
    assert captured.pop("build_rents") is False
    assert rs.main(["--build-rents", "--dry-run"]) == 2
    assert captured["build_rents"] is True


def test_workbook_without_the_table_is_reported(tmp_path: Path) -> None:
    """Name the missing columns when ONS changes its layout."""
    workbook = tmp_path / "pipr.xlsx"
    _write_minimal_xlsx(workbook, [("Table 1", [["Month", "Area"]])])
    with pytest.raises(ValueError, match="Time period"):
        rent_trends._read_pipr_rows(workbook)
