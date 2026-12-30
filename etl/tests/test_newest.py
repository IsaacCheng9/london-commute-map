"""Tests for finding the newest Ofsted and ONS postcode files, without a network."""

import json
from collections.abc import Callable
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

import httpx
import pytest
from test_refresh_snapshot import (
    _VICTORIA_STOPS,
    _make_sample_neighbourhood_bytes,
    _make_store,
    _txc_document,
    _write_sample_nb_csvs,
    _write_sample_osm,
    _write_tfl_archive,
    rs,
)

from commute_etl import newest
from commute_etl.neighbourhood import NeighbourhoodSourceError
from commute_etl.newest import (
    KNOWN_OFSTED,
    KNOWN_ONSPD,
    DataFile,
    find_newest,
    published_files,
    resolve_newest,
)

TODAY = date(2027, 3, 14)
ASSETS = "https://assets.example.test"


def _attachment(as_at: str, **changes: str) -> dict[str, str]:
    title = (
        "Management information - state-funded schools - latest inspections "
        f"as at {as_at}"
    )
    url = f"{ASSETS}/{as_at.replace(' ', '_')}.csv"
    return {"title": title, "url": url, "content_type": "text/csv"} | changes


def _gov_uk(*attachments: dict[str, str]) -> dict[str, Any]:
    return {"details": {"attachments": list(attachments)}}


def _item(month: str, **changes: str) -> dict[str, str]:
    return {
        "id": month.replace(" ", ""),
        "title": f"ONS Postcode Directory ({month})",
        "owner": "ONSGeography_data",
        "type": "CSV Collection",
    } | changes


def _client(reply: Callable[[httpx.Request], httpx.Response]) -> httpx.Client:
    return httpx.Client(transport=httpx.MockTransport(reply))


def _serving(listing: Any) -> httpx.Client:
    return _client(lambda _request: httpx.Response(200, json=listing))


def test_finds_the_newest_ofsted_file_in_an_unsorted_list() -> None:
    """Go by the date in the title, whichever way Ofsted writes it."""
    title = "Management information - state-funded_schools – latest inspections at "
    listing = _gov_uk(
        _attachment("28 Feb 2027"),
        _attachment("31 January 2027"),
        _attachment("30 Sep 2026", title=f"{title}30 Sep 2026"),
        # Skip other tables, formats, and a mistyped year.
        _attachment("1 March 2027", title="Inspection outcomes at 1 March 2027"),
        _attachment("2 March 2027", content_type="application/zip"),
        _attachment("28 February 2028"),
    )
    with _serving(listing) as client:
        assert find_newest("ofsted", TODAY, client) == DataFile(
            f"{ASSETS}/28_Feb_2027.csv", date(2027, 2, 28)
        )
        assert find_newest("ofsted", date(2026, 12, 1), client).as_at == date(
            2026, 9, 30
        )


def test_finds_the_newest_onspd_file_from_ons_only() -> None:
    """Leave out user guides and files that other people publish."""
    listing = {
        "results": [
            _item("March 2027", owner="someone_else"),
            _item("February 2027", title="ONS Postcode Directory (February 2027) "),
            _item("March 2027", title="ONS Postcode Directory (March 2027) User Guide"),
            _item("March 2027", type="PDF"),
            _item(
                "November 2026",
                title="ONS Postcode Directory (November 2026) for the UK",
            ),
        ]
    }
    with _serving(listing) as client:
        assert find_newest("onspd", TODAY, client) == DataFile(
            "https://www.arcgis.com/sharing/rest/content/items/February2027/data",
            date(2027, 2, 1),
        )


def _accept(spec: str) -> str:
    return spec


@pytest.mark.parametrize(
    "response",
    [
        httpx.Response(404),
        httpx.Response(200, content=b"<html>Down for maintenance</html>"),
        httpx.Response(200, json=[]),
        # ArcGIS reports its errors with a 200 status.
        httpx.Response(200, json={"error": {"code": 500}}),
        httpx.Response(200, json={"results": [], **_gov_uk()}),
        httpx.Response(200, json=_gov_uk(_attachment("31 Smarch 2027"))),
    ],
)
def test_an_unusable_list_falls_back_to_the_last_good_file(
    response: httpx.Response, caplog: pytest.LogCaptureFixture
) -> None:
    """Warn and carry on, whatever is wrong with the list."""
    published = DataFile(f"{ASSETS}/published.csv", date(2027, 1, 31))
    with _client(lambda _request: response) as client:
        for name, known in (("ofsted", KNOWN_OFSTED), ("onspd", KNOWN_ONSPD)):
            with pytest.raises(NeighbourhoodSourceError):
                find_newest(name, TODAY, client)
            for last, good in ((None, known), (published, published)):
                assert resolve_newest(
                    name, _accept, published=last, today=TODAY, client=client
                ) == (good, good.url)
    assert "Using the last good file" in caplog.text


def test_an_outage_falls_back_to_the_last_good_file(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Treat a failed connection like any other unusable list."""
    monkeypatch.setattr("commute_etl.housing_prep.time.sleep", lambda _s: None)

    def refuse(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("no route", request=request)

    with (
        _client(refuse) as client,
        pytest.raises(NeighbourhoodSourceError, match="no route"),
    ):
        find_newest("ofsted", TODAY, client)


def test_an_older_list_never_replaces_a_newer_file(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Keep the published file when a list has lost its latest entries."""
    published = DataFile(f"{ASSETS}/feb.csv", date(2027, 2, 28))

    def choose(listed: str, last: DataFile, bad: str = "") -> DataFile:
        def check(spec: str) -> None:
            if spec == bad:
                raise NeighbourhoodSourceError("incomplete")

        with _serving(_gov_uk(_attachment(listed))) as client:
            return resolve_newest(
                "ofsted", check, published=last, today=TODAY, client=client
            )[0]

    assert choose("31 January 2027", published) == published
    assert "The newest file listed is" in caplog.text
    # Try a corrected copy with the same date, but go back if it is unusable.
    corrected = DataFile(f"{ASSETS}/28_February_2027.csv", date(2027, 2, 28))
    assert choose("28 February 2027", published) == corrected
    assert choose("28 February 2027", published, bad=corrected.url) == published
    # Never go back to a published file older than the one in the code.
    older = DataFile(f"{ASSETS}/old.csv", date(2026, 1, 31))
    assert choose("31 October 2026", older) == KNOWN_OFSTED
    with pytest.raises(NeighbourhoodSourceError, match="incomplete"):
        choose("28 February 2027", corrected, bad=corrected.url)


def test_published_files_reads_back_what_the_manifest_stores() -> None:
    """Ignore labels in any other form, such as those of older snapshots."""
    file = DataFile(f"{ASSETS}/a.csv", date(2027, 2, 28))
    assert published_files({"sources": {"ofsted": str(file)}}) == {"ofsted": file}
    for manifest in (
        None,
        [],
        {},
        {"sources": []},
        {"sources": {"ofsted": 5}},
        {"sources": {"ofsted": "url:schools.csv"}},
        {"sources": {"ofsted": f"{ASSETS}/a.csv (as at 2027-02-31)"}},
    ):
        assert published_files(manifest) == {}


_ONSPD_CSV = b"pcds,lat,lon,lad25cd\nN1C 4AG,51.5308,-0.1238,E09000007\n"
_OFSTED_HEADER = (
    b"URN,Postcode,Latest OEIF overall effectiveness,Ofsted phase,Statutory lowest age"
)
_OFSTED_CSV = (
    _OFSTED_HEADER + b",Curriculum and teaching\n"
    b"1,N1C 4AG,1,Primary,4,NULL\n2,N1C 4AG,1,Secondary,11,NULL\n"
)
_NEW_OFSTED = f"{ASSETS}/28_February_2027.csv"
_NEW_ONSPD = f"{newest._ARCGIS_URL}/content/items/February2027/data"


@pytest.fixture
def refresh(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Callable[..., Any]:
    """Return a function that runs a small refresh against made-up websites."""
    # The sample files have one borough and two schools.
    monkeypatch.setattr(rs, "_MIN_NEWEST_POSTCODES", 1)
    monkeypatch.setattr(rs, "_MIN_NEWEST_BOROUGHS", 1)
    monkeypatch.setattr(rs, "_MIN_NEWEST_SCHOOLS", 2)
    monkeypatch.setattr(rs, "_MIN_NEWEST_SCHOOLS_PER_KIND", 1)
    archive = _write_tfl_archive(
        tmp_path / "timetables.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(
                    code="1-VIC",
                    line="Victoria",
                    stops=_VICTORIA_STOPS,
                    start="2027-01-01",
                    end="2027-06-30",
                    departure="08:00:00",
                    journey_code="VJ_VIC",
                ),
            )
        ],
    )
    csvs = _write_sample_nb_csvs(tmp_path)
    osm = _write_sample_osm(tmp_path / "london.osm")

    def run(
        pages: dict[str, bytes], published: dict[str, str] | None = None, **options: Any
    ) -> tuple[Any, list[str]]:
        asked: list[str] = []
        lists = {
            newest.OFSTED_LIST_URL: _gov_uk(_attachment("28 February 2027")),
            newest.ONSPD_LIST_URL: {"results": [_item("February 2027")]},
        }
        pages = {url: json.dumps(body).encode() for url, body in lists.items()} | pages

        def reply(request: httpx.Request) -> httpx.Response:
            asked.append(str(request.url))
            body = pages.get(str(request.url))
            return httpx.Response(404 if body is None else 200, content=body or b"")

        store, _ = _make_store(
            {
                "snapshots/latest/neighbourhood.bin": (
                    _make_sample_neighbourhood_bytes()
                ),
                "snapshots/latest/manifest.json": json.dumps(
                    {"sources": published or {}}
                ).encode(),
            }
        )
        with _client(reply) as client:
            result = rs.refresh_snapshot(
                **{
                    "out_dir": tmp_path / "out",
                    "tfl_archive_path": archive,
                    "osm_path": osm,
                    "build_neighbourhood": True,
                    "neighbourhood_onspd": "latest",
                    "neighbourhood_ofsted_csv": "latest",
                    "neighbourhood_council_tax_source": str(csvs["ct"]),
                    "neighbourhood_no2_source": str(csvs["no2"]),
                    "neighbourhood_pm25_source": str(csvs["pm25"]),
                    "neighbourhood_broadband_coverage_source": str(csvs["bb_cov"]),
                    "build_rent_trends": False,
                    "lookback_days": 0,
                    "dry_run": True,
                    "today": TODAY,
                    "built_at_utc": datetime(2027, 3, 14, 3, 30, tzinfo=UTC),
                    "store": store,
                    "client": client,
                    **options,
                }
            )
        return result, asked

    return run


def _sources(result: Any) -> dict[str, str]:
    sources = result.publish_result.snapshot.manifest.sources
    return {name: sources[name] for name in ("onspd", "ofsted") if name in sources}


def test_refresh_uses_the_newest_files_and_records_their_dates(
    refresh: Callable[..., Any],
) -> None:
    """Build with both new files, and name them in the manifest."""
    result, _ = refresh({_NEW_ONSPD: _ONSPD_CSV, _NEW_OFSTED: _OFSTED_CSV})
    assert result.neighbourhood_source == "built"
    assert result.publish_result.snapshot.neighbourhood_school_hexes > 0
    assert _sources(result) == {
        "onspd": f"{_NEW_ONSPD} (as at 2027-02-01)",
        "ofsted": f"{_NEW_OFSTED} (as at 2027-02-28)",
    }


@pytest.mark.parametrize(
    "bad",
    [
        None,
        b"<html>Not found</html>",
        # One school instead of two, then no report cards.
        _OFSTED_CSV.rsplit(b"2,N1C", 1)[0],
        _OFSTED_HEADER + b"\n1,N1C 4AG,1,Primary,4\n2,N1C 4AG,1,Secondary,11\n",
    ],
)
def test_refresh_skips_a_bad_new_file_for_the_published_one(
    refresh: Callable[..., Any], bad: bytes | None, caplog: pytest.LogCaptureFixture
) -> None:
    """Use the last published file when the newest one is missing or broken."""
    published = f"{ASSETS}/january.csv"
    pages = {_NEW_ONSPD: _ONSPD_CSV, published: _OFSTED_CSV}
    if bad is not None:
        pages[_NEW_OFSTED] = bad
    result, _ = refresh(pages, {"ofsted": f"{published} (as at 2027-01-31)"})
    assert result.neighbourhood_source == "built"
    assert _sources(result)["ofsted"] == f"{published} (as at 2027-01-31)"
    assert "Using the last good file" in caplog.text


@pytest.mark.parametrize("limit", ["_MIN_NEWEST_POSTCODES", "_MIN_NEWEST_BOROUGHS"])
def test_refresh_keeps_published_data_when_no_postcode_file_is_complete(
    refresh: Callable[..., Any], limit: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Keep naming the published files, because their data is still in use."""
    monkeypatch.setattr(rs, limit, 2)
    published = {"onspd": f"{ASSETS}/onspd.zip (as at 2027-02-01)"}
    result, _ = refresh({_NEW_ONSPD: _ONSPD_CSV}, published)
    assert result.neighbourhood_source == "preserved"
    assert _sources(result) == published


def test_refresh_prefers_explicit_links(refresh: Callable[..., Any]) -> None:
    """Never look for newer files when someone chose one."""
    onspd, ofsted = f"{ASSETS}/chosen-onspd.csv", f"{ASSETS}/chosen-ofsted.csv"
    result, asked = refresh(
        {onspd: _ONSPD_CSV, ofsted: _OFSTED_CSV},
        neighbourhood_onspd=onspd,
        neighbourhood_ofsted_csv=ofsted,
    )
    assert result.neighbourhood_source == "built"
    assert set(asked) == {onspd, ofsted}
    assert _sources(result) == {}
