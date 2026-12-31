"""Tests for the check of a new build against the live map."""

import math
import shutil
from dataclasses import replace
from pathlib import Path
from struct import pack

import check_times
import compare_builds
import polars as pl
import pytest

from commute_etl.crime import CrimeTable, serialize_crime_binary
from commute_etl.neighbourhood import (
    NeighbourhoodTable,
    parse_neighbourhood_binary,
    serialize_neighbourhood_binary,
)
from commute_etl.rents import write_rents_bin
from commute_etl.walks import WalksTable, write_walks_bin

_TIMETABLE = (
    Path(__file__).resolve().parents[2]
    / "engine/router-core/tests/golden/timetable.bin"
)
_AREAS = (0x89194AD3003FFFF, 0x89194AD3007FFFF)
# Give each area its own minutes, and say which questions were asked.
_FAKE_ENGINE = """
export default async () => {};
export class WasmRouter {
    static from_snapshots() { return new WasmRouter(); }
    num_hexes() { return 2; }
    num_stops() { return 4; }
    stop_name(i) { return ['Bank', 'Canary Wharf', 'Victoria', 'Oval (Northern)'][i]; }
    query_isochrone_with_access(...query) {
        console.error('asked', query.join(' '));
        return { scheduled_mins: [40, 65535], p90_mins: [55, 65535] };
    }
}
"""
_NEAR = pl.DataFrame({"key": [str(n) for n in range(1000)], "place": ["Oval"] * 1000})


def _measure(kind: str, figures: dict[str, float]) -> compare_builds.Build:
    table = compare_builds._figures(list(figures), list(figures.values()))
    return {(kind, "Some figure"): table}


@pytest.mark.parametrize("kind", compare_builds._LIMITS)
def test_stops_a_build_only_once_over_a_limit(kind: str) -> None:
    """Check each kind's limits on the size and number of changes."""
    amount, part, most_changed, most_gone = compare_builds._LIMITS[kind]
    before = 100.0
    size = max(amount, part * before)
    old = {str(n): before for n in range(1000)}

    def passes(count: float, figure: float | None) -> bool:
        # Allow for sums such as 0.02 * 1000 not being whole.
        first = {str(n) for n in range(round(count))}
        new = {k: figure if k in first else v for k, v in old.items()}
        kept = {k: v for k, v in new.items() if v is not None}
        build, live = _measure(kind, kept), _measure(kind, old)
        return compare_builds.compare(build, live, _NEAR)[0]

    assert passes(1000, before - size)
    assert passes(most_changed * 1000, before - size - 1)
    if most_changed < 1:
        assert not passes(most_changed * 1000 + 1, before - size - 1)
    if most_gone < 1:
        assert passes(most_gone * 1000, None)
        assert not passes(most_gone * 1000 + 1, None)


def test_only_some_changes_have_no_limit() -> None:
    """Notice a limit that was switched off, which the test above skips."""
    unlimited = {
        (kind, change)
        for kind, (_, _, *shares) in compare_builds._LIMITS.items()
        for change, share in zip(("changed", "gone"), shares, strict=True)
        if share >= 1
    }
    assert unlimited == {
        ("departures", "changed"),
        ("stations", "changed"),
        ("lines", "gone"),
        ("Saturday lines", "gone"),
    }


def test_a_line_may_gain_trains_or_lose_the_few_it_has() -> None:
    """Stop a build for losing a whole line, however few areas it serves."""
    live = _measure("lines", {"Victoria line": 300, "Gatwick Express": 24, "RB4": 5})

    def passes(**trains: float) -> bool:
        build = _measure("lines", {k.replace("_", " "): n for k, n in trains.items()})
        return compare_builds.compare(build, live, _NEAR)[0]

    assert passes(Victoria_line=300, Gatwick_Express=46)
    assert passes(Victoria_line=150, Gatwick_Express=24)
    assert not passes(Victoria_line=50, Gatwick_Express=24)
    assert not passes(Gatwick_Express=24, RB4=5)


def test_one_line_may_lose_its_saturday_trains_but_not_every_line() -> None:
    """Allow for planned work, which looks like one line's trains going missing."""
    live = _measure("Saturday lines", {f"Line {n}": 30 for n in range(40)})
    for running, passes in ((39, True), (36, True), (35, False), (0, False)):
        build = _measure("Saturday lines", {f"Line {n}": 30 for n in range(running)})
        assert compare_builds.compare(build, live, _NEAR)[0] == passes


def test_says_what_changed_with_places_people_know() -> None:
    """Name one station once, put what stopped the build first, and count it."""
    near = pl.DataFrame({"key": ["1", "2", "3"], "place": ["Oval", "Oval", "Brixton"]})
    live = {
        ("journeys", "To Bank"): compare_builds._figures(["1", "2", "3", "4"], 20),
        ("walks", "Walk"): compare_builds._figures(["1"], 5),
        ("rents", "Rent"): compare_builds._figures(["1"], 900),
    }
    new = {
        ("journeys", "To Bank"): compare_builds._figures(["1", "2", "4"], [30, 45, 90]),
        ("walks", "Walk"): compare_builds._figures(["1"], 5),
    }
    passed, text = compare_builds.compare(new, live, near)

    assert not passed
    assert "2 of 3 figures changed too much" in text
    rows = [line for line in text.splitlines() if line.startswith("|")][2:]
    assert sorted(rows) == [
        "| **Too much: Rent** | 900 | 0 | 0.0% | 100.0% | Oval: 900 to none |",
        # Area 4 has no station near, so it counts but isn't named.
        "| **Too much: To Bank** | 20 | 45 | 75.0% | 25.0% "
        "| Brixton: 20 to none; Oval: 20 to 45 |",
    ]


@pytest.fixture
def builds(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Path, Path]:
    """Write two equal builds, and an engine to read them with."""
    engine = tmp_path / "engine"
    live = tmp_path / "live"
    for folder in (engine, live):
        folder.mkdir()
    (engine / "router_wasm.js").write_text(_FAKE_ENGINE)
    (engine / "router_wasm_bg.wasm").write_bytes(b"")
    monkeypatch.setattr(compare_builds, "_ENGINE", str(engine))
    trains = _TIMETABLE.read_bytes()
    (live / "timetable.bin").write_bytes(trains)
    # Name its only route, which comes last, after a bus.
    bus = b"Bus 25 to Ilford"
    (live / "timetable_buses.bin").write_bytes(trains[:-5] + pack("<I", len(bus)) + bus)
    (live / "delays.bin").write_bytes(b"")
    # Both stations reach the first area, and the second is nearer.
    walks = WalksTable(_AREAS, (0, 2, 3), (0, 1, 0), (12, 9, 4))
    for name in ("h3_walks.bin", "h3_walks_buses.bin", "h3_cycles.bin"):
        write_walks_bin(walks, live / name)
    drives = WalksTable(_AREAS, (0, 0, 2), (0, 1), (14, 21))
    write_walks_bin(drives, live / "h3_drives.bin")
    # Only the first area has figures.
    crime = CrimeTable(
        months_covered=11,
        latest_year_month=2026 * 12,
        hex_h3_indices=_AREAS,
        residential_rate_x10=(305, 0),
        total_rate_x10=(1200, 0),
        violence_rate_x10=(210, 0),
        asb_order_rate_x10=(330, 0),
        burglary_robbery_rate_x10=(45, 0),
        vehicle_rate_x10=(60, 0),
        percentile_rank=(40, 0),
        hex_flags=(0, 0),
    )
    (live / "crime.bin").write_bytes(serialize_crime_binary(crime))
    nearby = NeighbourhoodTable(
        hex_h3_indices=_AREAS,
        borough_name_idx=(0, 0),
        outcode_idx=(0, 0),
        council_tax_band_d_gbp=(2100, 0),
        park_walk_mins=(7, 255),
        supermarket_walk_mins=(5, 255),
        gym_walk_mins=(12, 255),
        gigabit_pct=(0, 255),
        median_download_mbps=(90, 0),
        no2_ugm3_x10=(215, 0),
        pm25_ugm3_x10=(95, 0),
        convenience_walk_mins=(3, 255),
        pubs_within_15_mins=(255, 0),
        green_space_pct=(0, 255),
    )
    (live / "neighbourhood.bin").write_bytes(serialize_neighbourhood_binary(nearby))
    rents = pl.DataFrame({"hex_h3": _AREAS, "median_rent_gbp": [1500, 0]})
    zeros = ("1bed_gbp", "2bed_gbp", "3bed_gbp")
    rents = rents.with_columns(
        *(pl.lit(0).alias(f"median_rent_{column}") for column in zeros),
        median_price_k_gbp=500,
        price_sales_count=3,
        last_sold_days=20_000,
    )
    write_rents_bin(rents, live / "rents.bin")
    shutil.copytree(live, tmp_path / "new")
    return tmp_path / "new", live


def test_reads_what_people_see(
    builds: tuple[Path, Path], capfd: pytest.CaptureFixture[str]
) -> None:
    """Ask the engine for each trip, and leave blanks out."""
    _, live = builds
    build, near = compare_builds.read_build(live, live.parent / "engine")

    asked = capfd.readouterr().err.splitlines()
    # Arrive in the morning or leave in the evening, on foot, for Bank first.
    assert len(asked) == 18
    assert asked[0] == "asked 0 0 540 1 0 42 0 30"
    assert asked[5] == "asked 0 1 1080 4 100 42 0 30"
    figures = {name: dict(table.rows()) for (_, name), table in build.items()}
    first, second = map(str, _AREAS)
    assert figures["To Bank by 09:00"] == {first: 40}
    assert figures["From Victoria at 18:00 on a slow day"] == {first: 55}
    assert figures["Walk to a station"] == {first: 4, second: 9}
    assert dict(near.rows()) == {first: "Canary Wharf", second: "Bank"}
    assert figures["Median rent gbp"] == {first: 1500}
    assert "Last sold days" not in figures
    assert figures["Drive to a station"] == {first: 14, second: 21}
    assert figures["Residential rate"] == {first: 30.5}
    assert figures["Percentile rank"] == {first: 40}
    assert figures["Park walk mins"] == {first: 7}
    assert figures["Supermarket walk mins"] == {first: 5}
    assert figures["Convenience walk mins"] == {first: 3}
    assert figures["No2 ugm3"] == {first: 21.5}
    # Nobody there can get gigabit broadband, which isn't the same as a blank.
    assert figures["Gigabit pct"] == {first: 0}
    # Nor is having no pubs nearby, and 255 of them is a count.
    assert figures["Pubs within 15 mins"] == {first: 255, second: 0}
    # The file has no restaurants for any area, so there is nothing to compare.
    assert figures["Restaurants within 15 mins"] == {}
    assert figures["Green space pct"] == {first: 0}
    # The small timetable has two weekday trains on one line.
    assert figures["Weekday trains on each line"] == {"R, morning": 1, "R, evening": 1}
    assert figures["Buses on each route"] == {
        "Bus 25, morning": 1,
        "Bus 25, evening": 1,
    }
    assert figures["Weekday departures"]
    assert not any(math.isnan(n) for table in figures.values() for n in table.values())


def test_ignores_an_extra_file_but_not_a_lost_one(builds: tuple[Path, Path]) -> None:
    """Let a build add a file that the live map lacks."""
    new, live = builds
    (live / "h3_drives.bin").unlink()
    assert compare_builds.check(new, live)[0]

    (new / "rents.bin").write_bytes((live / "rents.bin").read_bytes())
    (new / "h3_cycles.bin").unlink()
    passed, text = compare_builds.check(new, live)
    assert not passed and "Too much: Cycle to a station" in text


def test_stops_a_build_with_blank_crime_figures(builds: tuple[Path, Path]) -> None:
    """Notice blanks in a file that is there and can be read."""
    new, live = builds
    blank = CrimeTable(11, 2026 * 12, _AREAS, *[(0, 0)] * 8)
    (new / "crime.bin").write_bytes(serialize_crime_binary(blank))
    passed, text = compare_builds.check(new, live)
    assert not passed and "**Too much: Residential rate** | 30.5 | 0 |" in text
    assert "8 of" not in text and "7 of" in text


def test_supermarkets_may_change_only_when_their_meaning_does(
    builds: tuple[Path, Path],
) -> None:
    """Let the first major supermarkets in, then check them like the rest."""
    new, live = builds
    path = live / "neighbourhood.bin"
    table = parse_neighbourhood_binary(path.read_bytes())
    further = replace(table, supermarket_walk_mins=(25, 255))
    (new / "neighbourhood.bin").write_bytes(serialize_neighbourhood_binary(further))
    passed, text = compare_builds.check(new, live)
    assert not passed and "Too much: Supermarket walk mins" in text

    # Until version 5, the figure was for a shop of any size.
    path.write_bytes(serialize_neighbourhood_binary(table, version=4))
    assert compare_builds.check(new, live)[0]
    # Still notice when another figure goes wrong in the same build.
    no_gyms = replace(further, gym_walk_mins=(255, 255))
    (new / "neighbourhood.bin").write_bytes(serialize_neighbourhood_binary(no_gyms))
    passed, text = compare_builds.check(new, live)
    assert not passed and "Too much: Gym walk mins" in text


def test_counts_a_station_that_is_no_areas_nearest(builds: tuple[Path, Path]) -> None:
    """Keep a station that people can walk to, though another is nearer."""
    new, live = builds
    walks = WalksTable(_AREAS, (0, 2, 4), (0, 1, 0, 1), (12, 9, 4, 8))
    write_walks_bin(walks, new / "h3_walks.bin")
    build, near = compare_builds.read_build(new, live.parent / "engine")
    assert set(near["place"]) == {"Canary Wharf"}
    assert set(build["stations", "Stations"]["key"]) == {"Bank", "Canary Wharf"}


def test_an_unreadable_build_is_not_a_match(builds: tuple[Path, Path]) -> None:
    """Raise when the engine fails, which says nothing about the build."""
    new, live = builds
    (new / "timetable.bin").write_bytes(b"")
    with pytest.raises(check_times.CannotCheckError):
        compare_builds.check(new, live)


@pytest.mark.parametrize(
    ("windows", "lines"),
    [
        (1, ["R, morning"]),
        (4 | 8, ["R, evening", "R, Saturday afternoon"]),
        # A high-speed train at night on a Saturday.
        (2 * 16, ["R, Saturday night"]),
    ],
)
def test_counts_trains_in_each_part_of_the_week(
    builds: tuple[Path, Path], windows: int, lines: list[str]
) -> None:
    """Read each train's line and times of the week from both timetables."""
    _, live = builds
    timetable = bytearray(_TIMETABLE.read_bytes())
    assert timetable[95:97] == bytes([1, 4])
    timetable[95:97] = bytes([windows, 0])
    for name in ("timetable.bin", "timetable_buses.bin"):
        (live / name).write_bytes(timetable)
    build, _ = compare_builds.read_build(live, live.parent / "engine")
    trains = dict(build["lines", "Weekday trains on each line"].rows())
    trains |= build["Saturday lines", "Saturday trains on each line"].rows()
    assert trains == dict.fromkeys(lines, 1)
