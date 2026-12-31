"""Test which GP surgeries and hospitals count, and where they are."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path

import h3.api.basic_int as h3_int
import httpx
import pytest
from conftest import (
    NhsFiles,
    branch_row,
    hospital_row,
    nearest_place,
    practice_row,
)

from commute_etl import nhs
from commute_etl.neighbourhood import (
    NeighbourhoodSourceError,
    build_neighbourhood_table,
    load_nhs_lists,
)
from commute_etl.places import Place

_AREA = h3_int.latlng_to_cell(51.4618, -0.1384, 9)
_NEAR, _FAR = "SW4 7AB", "SW4 9ZZ"
_ACUTE, _COMMUNITY = "General acute hospital", "Community hospital / clinic"


def _nearest(tmp_path: Path, osm_nodes: str = "") -> dict[str, Place | None]:
    """Build one area with two postcodes, 0 m and about 1.1 km away."""
    onspd = tmp_path / "onspd.csv"
    onspd.write_text(
        "pcds,lat,long,lad25cd,doterm\n"
        f"{_NEAR},51.4618,-0.1384,E09000032,\n"
        f"{_FAR},51.4718,-0.1384,E09000032,\n",
        encoding="utf-8",
    )
    osm = tmp_path / "area.osm"
    osm.write_text(f'<osm version="0.6">{osm_nodes}</osm>', encoding="utf-8")
    table, _, places = build_neighbourhood_table(
        target_hexes=[_AREA],
        onspd_path=onspd,
        osm_path=osm,
        council_tax_source=None,
        no2_source=None,
        pm25_source=None,
        broadband_coverage_source=None,
        broadband_performance_source=None,
    )
    return {
        "gp": nearest_place(table, places, "gp_walk_mins"),
        "hospital": nearest_place(table, places, "hospital_walk_mins"),
    }


@pytest.mark.parametrize(
    ("name", "status", "role"),
    [
        ("CLOSED SURGERY", "INACTIVE", "RO76"),
        ("DORMANT SURGERY", "DORMANT", "RO76"),
        ("OUT OF HOURS SERVICE", "ACTIVE", "RO80"),
        ("CROYDON SAS", "ACTIVE", "RO76"),
        ("THE DR HICKEY SURGERY FOR THE HOMELESS", "ACTIVE", "RO76"),
    ],
)
def test_only_open_gp_practices_anyone_can_join_count(
    tmp_path: Path, nhs_files: NhsFiles, name: str, status: str, role: str
) -> None:
    """Pass over a closer entry that nearby people cannot register with."""
    nhs_files.write(
        practice_row("A1", name, _NEAR, status=status, role=role)
        + practice_row("A2", "OPEN SURGERY", _FAR, role="RO76|RO268"),
        branch_row("X", _FAR, "A2"),
        hospital_row("R1", "A Hospital", _FAR, _ACUTE),
    )
    assert _nearest(tmp_path)["gp"] == Place(51.4718, -0.1384, "Open Surgery")


def test_a_practice_known_to_take_only_some_people_does_not_count(
    tmp_path: Path, nhs_files: NhsFiles
) -> None:
    """Pass over a closer practice that only its code shows to be restricted."""
    nhs_files.write(
        practice_row("E87772", "GREAT CHAPEL STREET MEDICAL CENTRE", _NEAR)
        + practice_row("A2", "OPEN SURGERY", _FAR),
        branch_row("X", _FAR, "A2"),
        hospital_row("R1", "A Hospital", _FAR, _ACUTE),
    )
    assert _nearest(tmp_path)["gp"] == Place(51.4718, -0.1384, "Open Surgery")


_CLINIC = '<node id="1" lat="51.4620" lon="-0.1384"><tag k="{}" v="{}"/></node>'


@pytest.mark.parametrize(
    ("parent", "closed", "osm_node", "expected"),
    [
        ("A2", "", _CLINIC.format("amenity", "doctors"), "Branch"),
        ("A2", "", "", "Open Surgery"),
        ("A2", "", _CLINIC.format("shop", "bakery"), "Open Surgery"),
        # A clinic about 220 m away is probably a different one.
        (
            "A2",
            "",
            _CLINIC.format("amenity", "doctors").replace("51.4620", "51.4638"),
            "Open Surgery",
        ),
        ("A2", "20200101", _CLINIC.format("amenity", "doctors"), "Open Surgery"),
        ("A1", "", _CLINIC.format("amenity", "doctors"), "Open Surgery"),
    ],
    ids=["confirmed", "unmapped", "not-a-clinic", "too-far", "closed", "parent-closed"],
)
def test_branch_surgeries_need_an_open_parent_and_a_mapped_clinic(
    tmp_path: Path,
    nhs_files: NhsFiles,
    parent: str,
    closed: str,
    osm_node: str,
    expected: str,
) -> None:
    """Count a closer branch only when nothing suggests that it has shut."""
    nhs_files.write(
        practice_row("A1", "CLOSED SURGERY", _FAR, status="INACTIVE")
        + practice_row("A2", "OPEN SURGERY", _FAR),
        branch_row("BRANCH", _NEAR, parent, closed=closed)
        + branch_row("OTHER BRANCH", _FAR, "A2"),
        hospital_row("R1", "A Hospital", _FAR, _ACUTE),
    )
    gp = _nearest(tmp_path, osm_node)["gp"]
    assert gp is not None and gp.name == expected


def test_osm_alone_never_adds_a_gp_or_hospital(tmp_path: Path) -> None:
    """Ignore mapped clinics and hospitals that the NHS lists lack."""
    nodes = _CLINIC.format("amenity", "doctors") + _CLINIC.replace(
        'id="1"', 'id="2"'
    ).format("amenity", "hospital")
    # The shared lists hold only a postcode that this build does not have.
    assert _nearest(tmp_path, nodes) == {"gp": None, "hospital": None}


@pytest.mark.parametrize(
    ("name", "kinds", "counts"),
    [
        ("St Elsewhere", [_ACUTE], True),
        ("Eye Centre", ["Specialist hospital (acute only)"], True),
        ("Cottage Hospital", ["Mixed service hospital"], True),
        (
            "Cottage Hospital",
            ["Non inpatient", f"{_COMMUNITY} (no inpatient beds)"],
            True,
        ),
        ("Cottage Hospital", ["Other inpatient"], True),
        ("Cottage Hospice", ["Other inpatient"], False),
        ("Cottage Clinic", ["Community hospital (with inpatient beds)"], False),
        ("Park Hospital", ["Mental Health (including Specialist services)"], False),
        ("Hospital Laundry", ["Support facility"], False),
        ("Hospital Offices", ["Non inpatient", "Other"], False),
    ],
)
def test_hospitals_count_by_nhs_site_type(
    tmp_path: Path, nhs_files: NhsFiles, name: str, kinds: list[str], counts: bool
) -> None:
    """Count acute sites, and community sites that are called a hospital."""
    nhs_files.hospitals.write_text(
        nhs_files.hospitals.read_text(encoding="cp1252")
        + hospital_row("R2", name, _NEAR, *kinds),
        encoding="cp1252",
    )
    hospital = _nearest(tmp_path)["hospital"]
    assert hospital == (Place(51.4618, -0.1384, name) if counts else None)


def test_a_shared_postcode_takes_the_main_hospital_name(nhs_files: NhsFiles) -> None:
    """Prefer an acute site's name, then correct names known to be unclear."""
    header = nhs_files.hospitals.read_text(encoding="cp1252")
    nhs_files.hospitals.write_text(
        header
        + hospital_row("R3", "A Unit", _NEAR, _ACUTE)
        + hospital_row("R4", "Main Hospital", _NEAR, _ACUTE)
        + hospital_row("R5", "Aged Hospital", _NEAR, "Mixed service hospital")
        + hospital_row("RRV03", "UCH", _FAR, _ACUTE),
        encoding="cp1252",
    )
    hospitals = nhs.parse_hospitals(nhs_files.hospitals)
    assert hospitals["SW47AB"] == "Main Hospital"
    assert hospitals["SW49ZZ"] == "University College Hospital"


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("DENSHAM SURGERY", "Densham Surgery"),
        ("THE SURGERY AT THE GREEN", "Surgery at the Green"),
        ("KING'S CROSS MED.CTR.", "King's Cross Medical Centre"),
        ("ABBEY HEALTH CTRE", "Abbey Health Centre"),
        ("DR AJ SKINNER", "Dr AJ Skinner"),
        ("ST JOHN'S GP PRACTICE", "St John's GP Practice"),
        ("O'BRIEN & MCDONALD", "O'Brien & McDonald"),
        ("1ST FLOOR E12 HEALTH", "1st Floor E12 Health"),
    ],
)
def test_nhs_names_use_normal_capitals(raw: str, expected: str) -> None:
    """Rewrite names that the NHS lists give in capitals."""
    assert nhs.nhs_name(raw) == expected


@pytest.mark.parametrize("broken", ["", "<html>Sorry</html>"])
@pytest.mark.parametrize("which", ["practices", "branches", "hospitals"])
def test_a_missing_or_broken_list_stops_the_build(
    tmp_path: Path,
    nhs_files: NhsFiles,
    monkeypatch: pytest.MonkeyPatch,
    which: str,
    broken: str,
) -> None:
    """Raise the error that keeps the last good file, and cache nothing bad."""
    urls = {
        name: f"https://nhs.example.test/{name}.csv"
        for name in ("practices", "branches", "hospitals")
    }
    for name, constant in (
        ("practices", "GP_PRACTICES_URL"),
        ("branches", "GP_BRANCHES_URL"),
        ("hospitals", "HOSPITALS_URL"),
    ):
        monkeypatch.setattr(f"commute_etl.neighbourhood.{constant}", urls[name])

    def handler(request: httpx.Request) -> httpx.Response:
        name = Path(request.url.path).stem
        body = getattr(nhs_files, name).read_bytes()
        if name == which:
            body = broken.encode()
        return httpx.Response(200, request=request, content=body)

    cache = tmp_path / "cache"
    with (
        httpx.Client(transport=httpx.MockTransport(handler)) as client,
        pytest.raises(NeighbourhoodSourceError),
    ):
        load_nhs_lists(cache_dir=cache, client=client)
    assert not list(cache.glob(f"*{which}*"))


@pytest.mark.parametrize(
    ("which", "minimum", "count", "parse"),
    [
        ("practices", "MIN_GP_LINES", 1, nhs.parse_gp_practices),
        ("practices", "MIN_GP_PRACTICES", 1, nhs.parse_gp_practices),
        ("branches", "MIN_GP_BRANCHES", 1, nhs.parse_gp_branches),
        ("hospitals", "MIN_HOSPITALS", 1, nhs.parse_hospitals),
        # Two header lines come before the hospital.
        ("hospitals", "MIN_HOSPITAL_LINES", 3, nhs.parse_hospitals),
    ],
)
def test_a_list_shorter_than_usual_is_rejected(
    nhs_files: NhsFiles,
    monkeypatch: pytest.MonkeyPatch,
    which: str,
    minimum: str,
    count: int,
    parse: Callable[[Path], object],
) -> None:
    """Refuse a cut-off list, which would hide real places."""
    monkeypatch.setattr(nhs, minimum, count + 1)
    with pytest.raises(ValueError, match=f"{count} rows, not {count + 1} or more"):
        parse(getattr(nhs_files, which))
