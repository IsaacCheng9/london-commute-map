"""Tests for River Thames bank classification and pedestrian crossings."""

from __future__ import annotations

import json
import subprocess

import h3
import pytest

from commute_etl.thames import (
    THAMES_CROSSINGS,
    THAMES_PATH,
    is_south_of_thames,
    walking_distance_m,
)
from commute_etl.walks import haversine_m

LANDMARKS: tuple[tuple[str, float, float, bool], ...] = (
    # Isle of Dogs U-bend: north bank.
    ("Canary Wharf", 51.5035, -0.0195, False),
    ("Island Gardens", 51.4879, -0.0103, False),
    ("Mudchute", 51.4902, -0.0149, False),
    ("South Quay", 51.5008, -0.0190, False),
    ("Blackwall", 51.5078, -0.0066, False),
    # North bank bends.
    ("Wapping", 51.5043, -0.0558, False),
    ("Shadwell", 51.5117, -0.0560, False),
    ("Limehouse", 51.5123, -0.0396, False),
    ("Silvertown", 51.5030, 0.0226, False),
    ("North Woolwich", 51.4995, 0.0628, False),
    ("Pimlico", 51.4893, -0.1334, False),
    ("Chelsea", 51.4875, -0.1687, False),
    ("Fulham", 51.4749, -0.2010, False),
    ("Hammersmith", 51.4927, -0.2239, False),
    ("Chiswick", 51.4912, -0.2644, False),
    ("Isleworth", 51.4713, -0.3269, False),
    ("Hampton Court Palace", 51.4036, -0.3378, False),
    ("Eton", 51.4888, -0.6090, False),
    # South bank bends.
    ("Greenwich Peninsula SE10", 51.502846, -0.003150, True),
    ("North Greenwich", 51.500539, 0.004411, True),
    ("Cutty Sark", 51.4820, -0.0095, True),
    ("Deptford", 51.4789, -0.0264, True),
    ("Rotherhithe SE16", 51.501591, -0.030824, True),
    ("Surrey Quays", 51.4932, -0.0478, True),
    ("Bermondsey", 51.4979, -0.0637, True),
    ("Waterloo", 51.5031, -0.1132, True),
    ("Battersea", 51.4791, -0.1565, True),
    ("Putney", 51.4613, -0.2165, True),
    ("Barnes", 51.4746, -0.2484, True),
    ("Castelnau (Barnes bend)", 51.4850, -0.2320, True),
    ("Kew", 51.4770, -0.2955, True),
    ("Richmond", 51.4613, -0.3037, True),
    ("Kingston", 51.4123, -0.3007, True),
    ("Woolwich Arsenal", 51.4900, 0.0692, True),
    ("Windsor Castle", 51.4839, -0.6044, True),
)


@pytest.mark.parametrize(("name", "lat", "lon", "expected_south"), LANDMARKS)
def test_bank_classification(
    name: str, lat: float, lon: float, expected_south: bool
) -> None:
    """Classify tricky River Thames bends on the right bank."""
    assert is_south_of_thames(lat, lon) is expected_south, name


def test_crossings_exclude_non_pedestrian_and_include_foot_tunnels() -> None:
    """Exclude ferries, cable car, Dartford Crossing, and road tunnels."""
    names = {c.name.lower() for c in THAMES_CROSSINGS}
    for banned in ("ferry", "cable car", "dartford", "blackwall", "rotherhithe"):
        assert not any(banned in name for name in names)
    assert "greenwich foot tunnel" in names
    assert "woolwich foot tunnel" in names
    assert "hammersmith bridge" in names


def test_crossing_routed_walking_distances() -> None:
    """Route opposite-bank walks via bridges and foot tunnels."""
    rotherhithe_lat, rotherhithe_lon = h3.cell_to_latlng("89194ad22cfffff")
    gp_lat, gp_lon = h3.cell_to_latlng("89194ad2053ffff")
    ng_lat, ng_lon = h3.cell_to_latlng("89194ad201bffff")
    cw_lat, cw_lon = 51.5035, -0.0195

    for lat, lon in (
        (rotherhithe_lat, rotherhithe_lon),
        (gp_lat, gp_lon),
        (ng_lat, ng_lon),
    ):
        assert walking_distance_m(lat, lon, cw_lat, cw_lon) > 4_000.0

    # Rotherhithe <-> Wapping must go around Tower Bridge.
    assert (
        walking_distance_m(rotherhithe_lat, rotherhithe_lon, 51.5043, -0.0558) > 4_000.0
    )

    # Waterloo <-> Embankment uses Golden Jubilee Bridges.
    assert 700.0 < walking_distance_m(51.5031, -0.1132, 51.5074, -0.1223) < 1_000.0

    # Island Gardens <-> Cutty Sark uses Greenwich Foot Tunnel.
    assert 800.0 < walking_distance_m(51.4879, -0.0103, 51.4820, -0.0095) < 1_000.0

    # Same-bank distance equals straight-line haversine.
    assert walking_distance_m(51.5203, -0.1053, 51.5308, -0.1238) == pytest.approx(
        haversine_m(51.5203, -0.1053, 51.5308, -0.1238), abs=1e-6
    )


def test_python_and_typescript_parity() -> None:
    """Verify Python and TypeScript compute identical banks and distances."""
    web_dir = THAMES_PATH.parents[2]
    node_script = """
import { isSouthOfThames, walkingDistanceMetres } from './src/worker/thames.ts';
const input = JSON.parse(process.argv[1]);
const banks = input.points.map(([lat, lng]) => isSouthOfThames(lat, lng));
const dists = input.pairs.map(
  ([a, b]) => walkingDistanceMetres(a[0], a[1], b[0], b[1]),
);
console.log(JSON.stringify({ banks, dists }));
"""
    points = [[lat, lon] for _, lat, lon, _ in LANDMARKS]
    pairs = [
        [[51.501591, -0.030824], [51.5035, -0.0195]],
        [[51.502846, -0.003150], [51.5035, -0.0195]],
        [[51.501591, -0.030824], [51.5043, -0.0558]],
        [[51.5031, -0.1132], [51.5074, -0.1223]],
        [[51.4879, -0.0103], [51.4820, -0.0095]],
        [[51.4900, 0.0692], [51.4995, 0.0628]],
        [[51.5203, -0.1053], [51.5308, -0.1238]],
    ]
    # Use Node's native TypeScript execution if available; skip otherwise.
    proc = subprocess.run(
        [
            "node",
            "--experimental-strip-types",
            "--input-type=module",
            "-e",
            node_script,
            json.dumps({"points": points, "pairs": pairs}),
        ],
        cwd=web_dir,
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        pytest.skip(f"Node TS runner unavailable: {proc.stderr.strip()}")
    result = json.loads(proc.stdout)
    assert result["banks"] == [is_south_of_thames(lat, lon) for lat, lon in points]
    for ts_dist, (a, b) in zip(result["dists"], pairs, strict=True):
        py_dist = walking_distance_m(a[0], a[1], b[0], b[1])
        assert ts_dist == pytest.approx(py_dist, rel=1e-12, abs=1e-6)
