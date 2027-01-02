"""Share small NHS lists between tests, so that no test downloads them."""

from __future__ import annotations

import os
import time
from dataclasses import dataclass
from pathlib import Path

import pytest
from h3.api import basic_int as h3_int

# Cap Polars to one thread per pytest worker; tiny test DataFrames otherwise
# thrash an N-core Rayon pool in kernel futex wakeups.
os.environ.setdefault("POLARS_MAX_THREADS", "1")

from commute_etl import neighbourhood, nhs  # noqa: E402
from commute_etl.places import Place, PlaceTable  # noqa: E402


def _row(width: int, cells: dict[int, str]) -> str:
    """Write one line of a list that has no header."""
    return ",".join(cells.get(column, "") for column in range(width)) + "\n"


def practice_row(
    code: str,
    name: str,
    postcode: str,
    *,
    status: str = "ACTIVE",
    role: str = "RO76",
) -> str:
    """Write one line of the ODS `epraccur` report."""
    return _row(27, {0: code, 1: name, 9: postcode, 12: status, 25: role})


def branch_row(name: str, postcode: str, parent: str, *, closed: str = "") -> str:
    """Write one line of the ODS `ebranchs` report."""
    cells = {0: f"{parent}001", 1: name, 9: postcode, 11: closed, 14: parent}
    return _row(15, cells)


_HOSPITAL_HEADER = (
    "Site Profile" + "," * 12 + "\n"
    "Trust Code,Trust Name,Trust Type,Commissioning Region,ICB,Site Code,"
    "Site Name,Address 1,Address 2,Town,Post Code,Site Type,Non Inpatient Type\n"
)


def hospital_row(code: str, name: str, postcode: str, *kinds: str) -> str:
    """Write one line of the NHS Estates Returns site data."""
    site_type, clinic_type = (*kinds, "Not Applicable")[:2]
    cells = {5: code, 6: name, 10: postcode, 11: site_type, 12: clinic_type}
    return _row(13, cells)


@dataclass(frozen=True)
class NhsFiles:
    """Local stand-ins for the three NHS lists."""

    practices: Path
    branches: Path
    hospitals: Path

    def write(self, practices: str, branches: str, hospitals: str) -> None:
        """Replace all three lists."""
        self.practices.write_text(practices, encoding="utf-8")
        self.branches.write_text(branches, encoding="utf-8")
        self.hospitals.write_text(_HOSPITAL_HEADER + hospitals, encoding="cp1252")


@pytest.fixture(autouse=True)
def _no_sleep(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> None:
    """Skip retry sleeps unless a test opts into real wall-clock waits."""
    if request.node.get_closest_marker("real_sleep") is None:
        monkeypatch.setattr(time, "sleep", lambda _seconds: None)


@pytest.fixture(autouse=True)
def nhs_files(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> NhsFiles:
    """Point the build at local NHS lists with one place in each."""
    folder = tmp_path_factory.mktemp("nhs_lists")
    files = NhsFiles(*(folder / f"{name}.csv" for name in ("gp", "branch", "hosp")))
    files.write(
        practice_row("A1", "THE TEST SURGERY", "N1C 4AG"),
        branch_row("TEST BRANCH", "N1C 4AG", "A1"),
        hospital_row("R1", "Test Hospital", "N1C 4AG", "General acute hospital"),
    )
    monkeypatch.setattr(neighbourhood, "GP_PRACTICES_URL", files.practices)
    monkeypatch.setattr(neighbourhood, "GP_BRANCHES_URL", files.branches)
    monkeypatch.setattr(neighbourhood, "HOSPITALS_URL", files.hospitals)
    for minimum in (
        "MIN_GP_LINES",
        "MIN_GP_PRACTICES",
        "MIN_GP_BRANCHES",
        "MIN_HOSPITALS",
        "MIN_HOSPITAL_LINES",
    ):
        monkeypatch.setattr(nhs, minimum, 1)
    return files


def nearest_place(
    table: neighbourhood.NeighbourhoodTable,
    places: PlaceTable,
    name: str,
    row: int = 0,
) -> Place | None:
    """Return the place that one of an area's walking times leads to."""
    if name == "park_walk_mins":
        return places.parks[row][0][1] if places.parks[row] else None
    grid = neighbourhood._build_place_grid(places.kinds[name])
    nearest = grid.nearest(*h3_int.cell_to_latlng(table.hex_h3_indices[row]))
    return nearest[1] if nearest else None
