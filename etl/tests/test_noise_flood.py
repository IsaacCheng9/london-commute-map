"""Unit tests for the prepared road and rail noise and flood risk summary."""

from pathlib import Path

import httpx
import pytest
from h3.api import basic_int as h3_int

from commute_etl import noise_flood
from commute_etl.noise_flood import (
    NO_DATA,
    load_noise_flood,
    summarise_cell,
)

_POINTS = [(float(i), 0.0) for i in range(100)]


def _summary(**layers: noise_flood.Layer) -> tuple[int, int]:
    """Summarise 100 points in a row, with quiet dry land by default."""
    quiet = dict.fromkeys(
        ("road", "rail", "rivers", "surface", "deep"), lambda _x, _y: 0
    )
    return summarise_cell(_POINTS, **{**quiet, **layers})


def test_summary_uses_the_level_half_the_land_reaches() -> None:
    """Ignore one loud road, and add road and rail energy together."""
    assert _summary() == (0, 0)
    assert _summary(road=lambda x, _y: 80 if x < 20 else 50)[0] == 50
    assert _summary(road=lambda x, _y: 80 if x < 60 else 50)[0] == 80
    # Two equal sources are 3 dB louder than one.
    assert _summary(road=lambda _x, _y: 60, rail=lambda _x, _y: 60)[0] == 63


def test_unmapped_land_is_unknown_rather_than_quiet_or_dry() -> None:
    """Tell Defra's -96 for unmapped apart from its 0 for below 40 dB."""
    assert _summary(road=lambda _x, _y: -96) == (NO_DATA, 0)
    assert _summary(rail=lambda x, _y: -96 if x < 60 else 0) == (NO_DATA, 0)
    assert _summary(rail=lambda x, _y: -96 if x < 40 else 0) == (0, 0)
    assert _summary(rivers=lambda _x, _y: 255) == (0, NO_DATA)
    assert _summary(surface=lambda x, _y: 255 if x < 60 else 0) == (0, NO_DATA)


def test_flood_share_counts_medium_or_high_land_but_not_the_river() -> None:
    """Combine both flood maps and leave out permanently deep water."""
    assert _summary(rivers=lambda _x, _y: 1)[1] == 0
    assert (
        _summary(
            rivers=lambda x, _y: 3 if x < 10 else 0,
            surface=lambda x, _y: 2 if 5 <= x < 25 else 0,
        )[1]
        == 25
    )
    half = _summary(
        rivers=lambda x, _y: 3 if x < 50 else 0, deep=lambda x, _y: 3 if x < 50 else 0
    )
    assert half[1] == 0
    # A cell that is nearly all river has too little land to describe.
    assert _summary(deep=lambda x, _y: 3 if x < 80 else 0) == (NO_DATA, NO_DATA)


def test_flood_tiles_read_north_up_and_reject_unknown_colours(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Place the top left pixel in the north west, and never guess a band."""
    pixels = bytearray(b"\xff" * (1000 * 1000 * 3))
    pixels[:3] = b"\xff\x00\x00"

    class FakeImage:
        def convert(self, _mode: str) -> FakeImage:
            return self

        def tobytes(self) -> bytes:
            return bytes(pixels)

    monkeypatch.setattr(noise_flood, "_X_MAX_KM", 505)
    monkeypatch.setattr(noise_flood, "_Y_MAX_KM", 156)
    monkeypatch.setattr(noise_flood, "_fetch_image", lambda *_args: FakeImage())
    with httpx.Client() as client:
        layer = noise_flood._flood_layer(client, "service", "layer")
        assert layer(495_005, 155_995) == 3
        assert layer(495_005, 146_005) == 0
        assert layer(504_995, 155_995) == 0
        pixels[:3] = b"\x6e\x6e\x6e"
        with pytest.raises(KeyError):
            noise_flood._flood_layer(client, "service", "layer")


def test_stored_summary_matches_known_places(tmp_path: Path) -> None:
    """Check the stored file against places with a well-known answer."""
    assert load_noise_flood(tmp_path / "missing.csv.gz") == {}
    summary = load_noise_flood()
    assert len(summary) > 40_000
    for noise, flood in summary.values():
        assert noise == NO_DATA or 0 <= noise <= 90
        assert flood == NO_DATA or 0 <= flood <= 100

    def at(lat: float, lon: float) -> tuple[int, int]:
        return summary[h3_int.latlng_to_cell(lat, lon, 9)]

    # Hanger Lane gyratory, the M4 at Heston and the A406 at Brent Cross.
    for place in ((51.5300, -0.2925), (51.4880, -0.3910), (51.5745, -0.2240)):
        assert at(*place)[0] >= 65
    # Suburban streets in Petts Wood, Dulwich and Highgate.
    for place in ((51.3900, 0.0850), (51.4490, -0.0850), (51.5710, -0.1470)):
        assert at(*place)[0] < 55
    # Hilltop Hampstead, defended Bermondsey, and Greenwich beside the river.
    for place in ((51.5566, -0.1780), (51.4980, -0.0640), (51.4860, -0.0080)):
        assert at(*place)[1] < 10
    # Undefended Thames bank at Teddington and Twickenham.
    for place in ((51.4310, -0.3210), (51.4455, -0.3240)):
        assert at(*place)[1] >= 30
