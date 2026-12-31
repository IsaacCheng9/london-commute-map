"""Unit tests for the summary of who lives near each area."""

import io
import json
import zipfile
from itertools import accumulate
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from h3.api import basic_int as h3_int

from commute_etl import people
from commute_etl.people import PEOPLE_PATH, gather, main, median_age

_TOWN = h3_int.latlng_to_cell(51.5, -0.1, 9)
_NEXT, _TWO_AWAY, _THREE_AWAY = (
    h3_int.grid_ring(_TOWN, distance)[0] for distance in (1, 2, 3)
)
_FAR = h3_int.latlng_to_cell(51.6, -0.1, 9)


def test_a_busy_area_counts_only_its_own_people() -> None:
    counts = {_TOWN: [300, 200], _NEXT: [0, 9000]}
    assert gather(_TOWN, counts, 500) == [300, 200]


def test_a_quiet_area_borrows_only_the_people_it_lacks() -> None:
    counts = {_TOWN: [100, 0], _NEXT: [0, 9000]}
    assert gather(_TOWN, counts, 500) == pytest.approx([100, 400])


def test_an_area_without_homes_describes_those_around_it() -> None:
    counts = {_TWO_AWAY: [100, 700]}
    assert gather(_TOWN, counts, 500) == pytest.approx([62.5, 437.5])


def test_too_few_people_give_no_figure() -> None:
    counts = {_TOWN: [10, 5], _NEXT: [400, 80], _THREE_AWAY: [9000, 0]}
    assert gather(_TOWN, counts, 500) is None


def test_middle_age_falls_part_way_through_its_band() -> None:
    bands = [0.0] * 18
    # A quarter of the way through those aged 30 to 34, half are younger.
    bands[4], bands[6], bands[13] = 40, 40, 20
    assert median_age(bands) == 31


def _zip(path: str, text: str) -> bytes:
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w") as archive:
        archive.writestr(path, text)
    return data.getvalue()


def _table(headings: list[str], rows: dict[str, list[int]]) -> str:
    lines = [",".join(["date", "geography", "geography code", *headings])]
    lines += [
        ",".join(["2021", area, area, *map(str, row)]) for area, row in rows.items()
    ]
    return "\n".join(lines)


def _build(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, postcodes: list[str]
) -> dict:
    """Run the command on two small Census areas and return the file it writes."""
    ages = {"E1": [0] * 18, "E2": [0] * 18}
    ages["E1"][0], ages["E1"][3], ages["E1"][5] = 150, 100, 350
    ages["E2"][17] = 800
    # Mix the two styles of heading that the real tables use.
    children = [f"{name}; measures: Value" for name in people._WITH_CHILDREN]
    tables = {
        "ts007a": _table([f"Age: {band}" for band in people._AGE_BANDS], ages),
        "ts003": _table(
            ["Household composition: Total; measures: Value", *children],
            {"E1": [200, 20, 10, 5, 5], "E2": [400, 0, 0, 0, 0]},
        ),
        "ts054": _table(
            [
                "Tenure of household: Total: All households",
                "Tenure of household: Private rented",
            ],
            {"E1": [200, 150], "E2": [400, 40]},
        ),
    }

    def get(url: str, timeout: float) -> httpx.Response:
        name = url.rsplit("-", 1)[1].removesuffix(".zip")
        content = _zip(f"census2021-{name}-oa.csv", tables[name])
        return httpx.Response(200, content=content, request=httpx.Request("GET", url))

    monkeypatch.setattr(people.httpx, "get", get)
    monkeypatch.setattr(
        people,
        "read_neighbourhood_bin",
        lambda _path: SimpleNamespace(hex_h3_indices=[_TOWN]),
    )
    onspd = tmp_path / "onspd.zip"
    heading = "oa21cd,usrtypind,dointr,doterm,lat,long"
    onspd.write_bytes(
        _zip("Data/ONSPD_NOV_2026_UK.csv", "\n".join([heading, *postcodes]))
    )
    out = tmp_path / "people.json"
    main([str(onspd), "live.bin", "--out", str(out)])
    return json.loads(out.read_text())


def _cells(summary: dict) -> list[int]:
    """Undo the gaps and the digits that every area shares."""
    return [0x89 << 52 | key << 16 | 0xFFFF for key in accumulate(summary["areas"])]


def _home(area: str, cell: int, rest: str = '"0","198001",""') -> str:
    lat, lon = h3_int.cell_to_latlng(cell)
    return f'"{area}",{rest},{lat},{lon}'


def test_the_command_describes_each_area(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    summary = _build(tmp_path, monkeypatch, [_home("E1", _TOWN), _home("E2", _FAR)])

    cells = _cells(summary)
    # Every area within two of either one describes the same people.
    near_both = {*h3_int.grid_disk(_TOWN, 2), *h3_int.grid_disk(_FAR, 2)}
    assert cells == sorted(near_both)
    figures = summary["figures"]
    town, far = cells.index(_TOWN), cells.index(_FAR)
    assert {
        key: (f["values"][town], f["values"][far]) for key, f in figures.items()
    } == {
        "under15": (25, 0),
        "twenties": (58, 0),
        "thirtiesForties": (0, 0),
        "over65": (0, 100),
        "medianAge": (25, 87),
        "children": (20, 0),
        "privateRent": (75, 10),
    }
    # Only the town is on the map, so the far area doesn't count here.
    assert figures["twenties"]["tenths"] == [58] * 9


@pytest.mark.parametrize(
    "unused",
    ['"0","198001","202102"', '"0","202104",""', '"1","198001",""'],
    ids=["closed before the Census", "opened after it", "a large organisation"],
)
def test_people_are_placed_at_homes_of_the_time(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, unused: str
) -> None:
    summary = _build(
        tmp_path,
        monkeypatch,
        [_home("E1", _TOWN), _home("E1", _FAR, unused), _home("E2", _FAR, unused)],
    )
    cells = _cells(summary)
    twenties = summary["figures"]["twenties"]["values"]
    assert twenties[cells.index(_TOWN)] == 58
    # An output area with no better postcode still counts somewhere.
    assert twenties[cells.index(_FAR)] == 0


def test_the_shipped_file_is_whole() -> None:
    summary = json.loads(PEOPLE_PATH.read_text())
    cells = _cells(summary)
    assert len(cells) > 55_000
    assert all(map(h3_int.is_valid_cell, cells))
    assert cells == sorted(set(cells))
    for key, figure in summary["figures"].items():
        assert len(figure["values"]) == len(cells), key
        assert all(value is None or 0 <= value <= 100 for value in figure["values"])
        assert figure["tenths"] == sorted(figure["tenths"])
        assert len(figure["tenths"]) == 9
