"""Tests for building rents and sold prices in the weekly refresh."""

import json
from collections.abc import Callable
from datetime import date
from pathlib import Path
from typing import Any

import h3
import httpx
import polars as pl
import pytest
import test_newest  # pyrefly: ignore[missing-import]
from test_newest import (  # pyrefly: ignore[missing-import]
    _NEW_OFSTED,
    _NEW_ONSPD,
    _OFSTED_CSV,
    _ONSPD_CSV,
    refresh,  # noqa: F401
    rs,
)

from commute_etl import newest_rents
from commute_etl.newest_rents import build_newest_rents, download_sales
from commute_etl.rents import (
    PPD_HEADERLESS_COLUMNS,
    RENTS_SCHEMA,
    read_rents_bin,
    write_rents_bin,
)

TODAY = date(2027, 3, 14)
IN_AREA = (51.5308, -0.1238)
NOT_ON_MAP = (51.75, -0.33)


def _sale(day: str, postcode: str = "N1C 4AG", price: int = 500_000) -> str:
    cells = dict.fromkeys(PPD_HEADERLESS_COLUMNS, "")
    cells |= {"transaction_id": "{1}", "price": str(price), "postcode": postcode}
    cells |= {"date_of_transfer": f"{day} 00:00", "ppd_cat": "A", "record_status": "A"}
    return ",".join(f'"{cell}"' for cell in cells.values()) + "\n"


def _serving(files: dict[int, str | int], asked: list[int]) -> httpx.Client:
    """Serve each year's sales, or a status for a year given as a number."""

    def reply(request: httpx.Request) -> httpx.Response:
        year = int(request.url.path.removeprefix("/pp-").removesuffix(".csv"))
        asked.append(year)
        body = files.get(year, 403)
        if isinstance(body, int):
            return httpx.Response(body)
        return httpx.Response(200, text=body)

    return httpx.Client(transport=httpx.MockTransport(reply))


@pytest.mark.parametrize(
    ("today", "files", "years", "latest", "start"),
    [
        # The window behind the first map built this way.
        (
            date(2026, 12, 29),
            {2026: _sale("2026-10-30"), 2025: _sale("2025-01-01")},
            [2026, 2025],
            date(2026, 10, 30),
            date(2025, 1, 1),
        ),
        # In January, this year's file is missing or empty.
        *(
            (
                date(2027, 1, 3),
                {2026: _sale("2026-11-30"), 2025: _sale("2025-01-01")} | this_year,
                [2027, 2026, 2025],
                date(2026, 11, 30),
                date(2025, 2, 1),
            )
            for this_year in ({}, {2027: ""})
        ),
        # Later in the year the window reaches back to a third file. Ignore a
        # sale dated in the future.
        (
            date(2027, 9, 5),
            {
                2027: _sale("2027-07-30") + _sale("2027-12-01"),
                2026: _sale("2026-01-01"),
                2025: _sale("2025-01-01"),
            },
            [2027, 2026, 2025],
            date(2027, 7, 30),
            date(2025, 10, 1),
        ),
    ],
)
def test_download_sales_keeps_the_window_the_same_length(
    tmp_path: Path,
    today: date,
    files: dict[int, str | int],
    years: list[int],
    latest: date,
    start: date,
) -> None:
    """Fetch only the years that 22 months up to the latest sale need."""
    asked: list[int] = []
    with _serving(files, asked) as client:
        paths, latest_sale = download_sales(tmp_path, today, client)
    assert asked == years
    assert {path.name for path in paths} == {f"pp-{year}.csv" for year in files}
    assert latest_sale == latest
    assert newest_rents._window_start(latest_sale) == start


@pytest.mark.parametrize(
    ("files", "error"),
    [
        # Only this year's file may be missing.
        ({2027: _sale("2027-01-29")}, httpx.HTTPStatusError),
        ({2027: 401, 2026: _sale("2026-12-01")}, httpx.HTTPStatusError),
        # Do not look back for ever if every reply is empty.
        ({2027: "", 2026: "", 2025: _sale("2025-12-01")}, ValueError),
        ({2027: "<html>Maintenance</html>\n"}, IndexError),
    ],
)
def test_download_sales_rejects_missing_or_damaged_years(
    tmp_path: Path, files: dict[int, str | int], error: type[Exception]
) -> None:
    """Stop, rather than price areas from part of the window."""
    with _serving(files, []) as client, pytest.raises(error):
        download_sales(tmp_path, TODAY, client)


def _cell(point: tuple[float, float]) -> int:
    return h3.str_to_int(h3.latlng_to_cell(*point, 9))


def _published(path: Path, **changes: int) -> Path:
    """Write the figures that the sources below give, with any changes."""
    row = {"hex_h3": _cell(IN_AREA), "median_rent_gbp": 2000} | dict.fromkeys(
        ("median_rent_1bed_gbp", "median_rent_2bed_gbp", "median_rent_3bed_gbp"), 0
    )
    row |= {"median_price_k_gbp": 500, "price_sales_count": 3, "last_sold_days": 20_847}
    write_rents_bin(pl.DataFrame([row | changes], schema=RENTS_SCHEMA), path)
    return path


@pytest.fixture
def sources(tmp_path: Path) -> dict[str, Any]:
    """Write ONS rents and postcodes, and give the options that use them."""
    workbook = tmp_path / "rents.csv"
    workbook.write_text(
        "Time period,Area code,Rental price\n"
        "Dec-2026,E09000007,1900\nJan-2027,E09000007,2000\n"
    )
    onspd = tmp_path / "onspd.csv"
    onspd.write_text(
        "pcds,lat,lon,lsoa21cd,lad25cd,doterm\n"
        + "".join(
            f"{postcode},{lat},{lon},{lsoa},E09000007,\n"
            for postcode, lsoa, (lat, lon) in (
                ("N1C 4AG", "E01000001", IN_AREA),
                ("AL1 1AG", "E01000002", NOT_ON_MAP),
            )
        )
    )
    return {
        "workbook": workbook,
        "onspd": onspd,
        "published": _published(tmp_path / "published.bin"),
        "published_month": "2026-12",
        "today": TODAY,
    }


def test_builds_from_the_newest_sources_in_another_process(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, sources: dict[str, Any]
) -> None:
    """Join the years, leave out sales before the window, and tidy up."""
    # Another process does not see this, and this one would fail.
    monkeypatch.setattr(newest_rents, "_CHANGE_LIMITS", (9, 9))
    sales: dict[int, str | int] = {
        2027: _sale("2027-01-29") + _sale("2027-12-01", price=9_000_000),
        2026: _sale("2026-05-05") * newest_rents._MIN_SALES,
        2025: _sale("2025-03-31", price=1) * 9 + _sale("2025-04-01"),
    }
    out = tmp_path / "work" / "new.bin"
    out.parent.mkdir()
    with _serving(sales, []) as client:
        label = build_newest_rents(out, client=client, **sources)
    assert label == (
        "ONS rents for 2027-01 + 250,002 HM Land Registry sales "
        "from 2025-04-01 to 2027-01-29"
    )
    assert list(out.parent.iterdir()) == [out]
    rows = {row["hex_h3"]: row for row in read_rents_bin(out).iter_rows(named=True)}
    assert rows.keys() == {_cell(IN_AREA), _cell(NOT_ON_MAP)}
    assert rows[_cell(IN_AREA)]["median_rent_gbp"] == 2000
    assert rows[_cell(IN_AREA)]["median_price_k_gbp"] == 500
    assert rows[_cell(IN_AREA)]["last_sold_days"] == 20_847

    # Report a problem found in the other process, such as too few sales.
    sales[2026] = _sale("2026-05-05")
    with (
        _serving(sales, []) as client,
        pytest.raises(ValueError, match="only 3 sales since 2025-04-01"),
    ):
        build_newest_rents(out, client=client, **sources)


@pytest.mark.parametrize(
    ("published", "month", "message"),
    [
        ({}, "2027-02", "ONS rents end in 2027-01, before the published 2027-02"),
        ({"last_sold_days": 20_850}, "", "sales end on 2027-01-31, before"),
        ({"median_rent_1bed_gbp": 1500}, "", "only 0 of 1 areas still have"),
        ({"median_rent_gbp": 500}, "", "median_rent_gbp is typically 4.00 times"),
        ({"median_price_k_gbp": 5000}, "", "is typically 0.10 times"),
        ({"hex_h3": _cell((51.0, 0.0))}, "", "only 0 of 1 areas still have"),
        ({}, "2027-01", None),
    ],
)
def test_rejects_figures_older_or_far_from_the_published_ones(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    sources: dict[str, Any],
    published: dict[str, int],
    month: str,
    message: str | None,
) -> None:
    """Compare with the live map before anything replaces it."""
    monkeypatch.setattr(newest_rents, "_MIN_SALES", 1)
    sales = tmp_path / "pp-2027.csv"
    sales.write_text(_sale("2027-01-31") * 3)

    def build() -> str:
        return newest_rents._build(
            tmp_path / "new.bin",
            sources["workbook"],
            sources["onspd"],
            [sales],
            date(2027, 1, 31),
            _published(tmp_path / "live.bin", **published),
            month,
        )

    if message is None:
        assert build().startswith("ONS rents for 2027-01 + 3 ")
    else:
        with pytest.raises(ValueError, match=message):
            build()


def _run(
    refresh: Callable[..., Any],  # noqa: F811
    monkeypatch: pytest.MonkeyPatch,
    build: Callable[..., str],
    *,
    has_workbook: bool = True,
    **options: Any,
) -> Any:
    """Refresh a small map, with `build` in place of the downloads."""

    def trends(*, workbook_path: Path, **_: Any) -> None:
        if has_workbook:
            workbook_path.write_bytes(b"workbook")

    monkeypatch.setattr(rs, "resolve_rent_trends", trends)
    monkeypatch.setattr(rs, "build_newest_rents", build)
    result, _asked = refresh(
        {_NEW_ONSPD: _ONSPD_CSV, _NEW_OFSTED: _OFSTED_CSV},
        build_rents=True,
        build_rent_trends=True,
        **options,
    )
    return result, rs.format_markdown_summary(result)


def _store_rents(monkeypatch: pytest.MonkeyPatch, live: bytes) -> None:
    """Add a published `rents.bin` and rent month to the made-up bucket."""
    make_store = test_newest._make_store

    def with_rents(stored: dict[str, bytes]) -> Any:
        manifest = json.loads(stored["snapshots/latest/manifest.json"])
        change = {"oneYearPct": 1.0, "fiveYearPct": 2.0}
        manifest["rentTrends"] = {"month": "2026-12", "boroughs": {"Camden": change}}
        return make_store(
            stored
            | {
                "snapshots/latest/manifest.json": json.dumps(manifest).encode(),
                "snapshots/latest/rents.bin": live,
            }
        )

    monkeypatch.setattr(test_newest, "_make_store", with_rents)


def test_refresh_publishes_new_rents_for_the_areas_on_the_map(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    refresh: Callable[..., Any],  # noqa: F811
) -> None:
    """Check against the live rents, then leave out areas not on the map."""
    live = _published(tmp_path / "live.bin").read_bytes()
    _store_rents(monkeypatch, live)

    def build(out: Path, **options: Any) -> str:
        assert options["published"].read_bytes() == live
        assert options["published_month"] == "2026-12"
        assert options["today"] == TODAY
        wide = [_cell(IN_AREA), _cell(NOT_ON_MAP)]
        rows = [dict.fromkeys(RENTS_SCHEMA, 9) | {"hex_h3": area} for area in wide]
        table = pl.DataFrame(rows, schema=RENTS_SCHEMA).sort("hex_h3")
        write_rents_bin(table, out)
        return "new rents"

    result, summary = _run(refresh, monkeypatch, build)
    rents = read_rents_bin(tmp_path / "out" / "rents.bin")
    assert rents["hex_h3"].to_list() == [_cell(IN_AREA)]
    assert rents["median_rent_gbp"].to_list() == [9]
    assert result.publish_result.snapshot.manifest.sources["rents"] == "new rents"
    assert "| Rents and sold prices | new rents |" in summary


@pytest.mark.parametrize("missing", ["", "workbook", "postcodes"])
@pytest.mark.parametrize("has_published", [True, False])
def test_refresh_keeps_the_published_rents_when_new_ones_fail(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    refresh: Callable[..., Any],  # noqa: F811
    missing: str,
    has_published: bool,
) -> None:
    """Update everything else, whatever goes wrong with the rents."""
    # Areas that the live file lacks must not stop the refresh.
    live = _published(tmp_path / "live.bin", hex_h3=_cell(NOT_ON_MAP)).read_bytes()
    if has_published:
        _store_rents(monkeypatch, live)

    def build(out: Path, **_: Any) -> str:
        assert not missing, "do not download sales without the other sources"
        out.write_bytes(b"half built")
        raise MemoryError("out of memory")

    # Switching off the neighbourhood step leaves no postcodes.
    sources = (
        "onspd",
        "ofsted_csv",
        "council_tax_source",
        "no2_source",
        "pm25_source",
        "broadband_coverage_source",
    )
    options: dict[str, Any] = {f"neighbourhood_{name}": None for name in sources}
    options["build_neighbourhood"] = False
    result, summary = _run(
        refresh,
        monkeypatch,
        build,
        has_workbook=missing != "workbook",
        **(options if missing == "postcodes" else {}),
    )
    if missing != "postcodes":
        assert result.neighbourhood_source == "built"
    reason = "no ONS postcodes or no ONS rents" if missing else "out of memory"
    assert reason in caplog.text
    if has_published:
        assert (tmp_path / "out" / "rents.bin").read_bytes() == live
        assert "| Rents and sold prices | kept from the last published map |" in summary
    else:
        assert "the map has no rents" in caplog.text
        assert "| Rents and sold prices | omitted |" in summary


def test_refresh_rejects_building_rents_and_passing_them() -> None:
    """Say so at once, instead of ignoring one of the two."""
    with pytest.raises(ValueError, match="cannot be combined with --rents-bin"):
        rs.refresh_snapshot(build_rents=True, rents_bin="r2", store=object())
