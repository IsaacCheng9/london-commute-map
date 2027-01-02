"""Unit tests for the prepared road and rail noise and flood risk summary."""

import gzip
import io
import os
import re
from collections.abc import Callable
from pathlib import Path
from typing import Any

import httpx
import pytest
from h3.api import basic_int as h3_int
from PIL import Image

from commute_etl import noise_flood
from commute_etl.crs import wgs84_to_osgb
from commute_etl.noise_flood import (
    NO_DATA,
    load_noise_flood,
    prepare_noise_flood,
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

    monkeypatch.setattr(noise_flood, "_X_MIN_KM", 495)
    monkeypatch.setattr(noise_flood, "_X_MAX_KM", 505)
    monkeypatch.setattr(noise_flood, "_Y_MIN_KM", 146)
    monkeypatch.setattr(noise_flood, "_Y_MAX_KM", 156)
    monkeypatch.setattr(noise_flood, "_fetch_image", lambda *_args: FakeImage())
    with httpx.Client() as client:
        layer = noise_flood._flood_layer(client, "service", "layer", 10)
        assert layer(495_005, 155_995) == 3
        assert layer(495_005, 146_005) == 0
        assert layer(504_995, 155_995) == 0
        pixels[:3] = b"\x6e\x6e\x6e"
        with pytest.raises(KeyError):
            noise_flood._flood_layer(client, "service", "layer", 10)


# Split a 4 km square into quarters so that each layer decides one of them.
_SPLIT_X, _SPLIT_Y = 531_500, 181_500
_ROAD, _RAIL = "road-noise", "Rail_Noise"
_NOISE_DB = {
    _ROAD: {"NW": 70, "NE": 60, "SW": 50, "SE": 60},
    _RAIL: {"SW": 50},
}
_SURFACE = "rofsw"
_FLOOD_BAND = {
    "rofrs_4band": {"NE": "High"},
    _SURFACE: {"SW": "Medium"},
    "rofrs_4band_1_2m_depth": {"SE": "High"},
}
_EXPECTED = {
    "NW": (70, 0),
    "NE": (60, 100),
    "SW": (53, 100),
    "SE": (NO_DATA, NO_DATA),
}


def _paint(
    mode: str, bbox: list[int], width: int, value: Callable[[str], Any]
) -> Image.Image:
    """Draw the quarters that fall inside one tile, with north at the top."""
    west, south, east, north = bbox
    column = (_SPLIT_X - west) * width // (east - west)
    row = (north - _SPLIT_Y) * width // (north - south)
    image = Image.new(mode, (width, width))
    for name in _EXPECTED:
        x0, x1 = (-width, column) if name[1] == "W" else (column, 2 * width)
        y0, y1 = (-width, row) if name[0] == "N" else (row, 2 * width)
        if x0 < x1 and y0 < y1:
            image.paste(value(name), (x0, y0, x1, y1))
    return image


def _map_server(request: httpx.Request) -> httpx.Response:
    """Draw the map a request describes, as the official services would."""
    params = request.url.params
    if "coverageId" in params:
        (west, east), (south, north) = (
            [int(edge) for edge in re.findall(r"\d+", subset)]
            for subset in params.get_list("subset")
        )
        # The noise maps have 10 m pixels unless the request scales them.
        width = int((east - west) / 10 * float(params.get("scaleFactor", 1)))
        levels = next(v for k, v in _NOISE_DB.items() if k in str(request.url))
        image = _paint(
            "F", [west, south, east, north], width, lambda name: levels.get(name, 0)
        )
        kind = "tiff"
    else:
        rules = params["sld_body"]
        colours = dict(
            re.findall(r"<ogc:Literal>([^<]+)</ogc:Literal>.*?>(#\w{6})<", rules)
        )
        other = re.search(r"<ElseFilter/>.*?>(#\w{6})<", rules)
        bands = _FLOOD_BAND[params["layers"]]
        image = _paint(
            "RGB",
            [int(edge) for edge in params["bbox"].split(",")],
            int(params["width"]),
            lambda name: colours.get(
                bands.get(name, "Very low"), other[1] if other else "#ffffff"
            ),
        )
        kind = "png"
    return _image_response(image, kind)


def _image_response(image: Image.Image, kind: str) -> httpx.Response:
    """Encode an image as the server would send it."""
    body = io.BytesIO()
    image.save(body, kind)
    return httpx.Response(
        200, content=body.getvalue(), headers={"content-type": f"image/{kind}"}
    )


@pytest.fixture
def serve(monkeypatch: pytest.MonkeyPatch) -> Callable[..., None]:
    """Shrink the map to a 4 km square of four tiles from a fake server."""
    for name, value in {
        "_X_MIN_KM": 530,
        "_X_MAX_KM": 534,
        "_Y_MIN_KM": 180,
        "_Y_MAX_KM": 184,
        "_NOISE_TILE_KM": 2,
        "_FLOOD_TILE_KM": 2,
    }.items():
        monkeypatch.setattr(noise_flood, name, value)
    real_client = httpx.Client

    def install(handler: Callable[[httpx.Request], httpx.Response]) -> None:
        monkeypatch.setattr(
            httpx,
            "Client",
            lambda **options: real_client(
                transport=httpx.MockTransport(handler), **options
            ),
        )

    return install


def test_prepare_writes_each_layer_in_the_right_place(
    serve: Callable[..., None], tmp_path: Path
) -> None:
    """Turn downloaded tiles into the noise and flood risk of each cell."""
    serve(_map_server)
    path = tmp_path / "summary.csv.gz"
    count = prepare_noise_flood(path)
    summary = load_noise_flood(path)
    assert len(summary) == count > 60
    assert list(tmp_path.iterdir()) == [path]
    # Mutating a returned mapping must not pollute the stat-keyed cache.
    first_cell = next(iter(summary))
    summary[first_cell] = (99, 99)
    fresh = load_noise_flood(path)
    assert fresh[first_cell] != (99, 99)
    summary = fresh

    to_grid = wgs84_to_osgb()
    checked = dict.fromkeys(_EXPECTED, 0)
    for cell, reading in summary.items():
        lat, lon = h3_int.cell_to_latlng(cell)
        x, y = to_grid.transform(lon, lat)
        # Skip the cells that straddle two quarters.
        if min(abs(x - _SPLIT_X), abs(y - _SPLIT_Y)) < 250:
            continue
        name = ("N" if y > _SPLIT_Y else "S") + ("W" if x < _SPLIT_X else "E")
        assert reading == _EXPECTED[name], (name, x, y)
        checked[name] += 1
    assert min(checked.values()) >= 3


@pytest.mark.parametrize("layer", [_ROAD, _SURFACE])
@pytest.mark.parametrize(
    ("defect", "error", "message"),
    [
        ("missing", httpx.HTTPStatusError, "404"),
        ("error page", ValueError, "Expected an image"),
        ("cut off", OSError, "truncated"),
        ("wrong size", ValueError, "Unexpected tile size"),
    ],
)
def test_bad_download_raises_and_keeps_the_old_file(
    serve: Callable[..., None],
    tmp_path: Path,
    layer: str,
    defect: str,
    error: type[Exception],
    message: str,
) -> None:
    """Never replace a good summary after an outage or a bad tile."""

    def handler(request: httpx.Request) -> httpx.Response:
        good = _map_server(request)
        if layer not in str(request.url):
            return good
        if defect == "missing":
            return httpx.Response(404)
        if defect == "error page":
            return httpx.Response(
                200, text="<ServiceException/>", headers={"content-type": "text/xml"}
            )
        if defect == "cut off":
            half = good.content[: len(good.content) // 2]
            return httpx.Response(200, content=half, headers=good.headers)
        image = Image.open(io.BytesIO(good.content))
        bigger = image.resize((image.width * 2, image.height * 2))
        return _image_response(bigger, good.headers["content-type"].split("/")[1])

    serve(handler)
    path = tmp_path / "summary.csv.gz"
    path.write_bytes(b"old")
    with pytest.raises(error, match=message):
        prepare_noise_flood(path)
    assert path.read_bytes() == b"old"
    assert list(tmp_path.iterdir()) == [path]


def test_unlisted_flood_band_raises_rather_than_reading_as_dry(
    serve: Callable[..., None], monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Stop if the Environment Agency renames a band or adds a new one."""
    serve(_map_server)
    monkeypatch.setitem(_FLOOD_BAND, _SURFACE, {"SW": "Very high"})
    with pytest.raises(KeyError):
        prepare_noise_flood(tmp_path / "summary.csv.gz")
    assert list(tmp_path.iterdir()) == []


def test_interrupted_write_keeps_the_old_file(
    serve: Callable[..., None], monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Replace the old summary only with a complete new one."""
    serve(_map_server)
    path = tmp_path / "summary.csv.gz"
    path.write_bytes(b"old")

    def fill_the_disk(self: Path, data: bytes) -> int:
        with self.open("wb") as handle:
            handle.write(data[:10])
        raise OSError("No space left on device")

    monkeypatch.setattr(Path, "write_bytes", fill_the_disk)
    with pytest.raises(OSError, match="No space left"):
        prepare_noise_flood(path)
    assert path.read_bytes() == b"old"


def test_stored_summary_matches_known_places(tmp_path: Path) -> None:
    """Check the stored file against places with a well-known answer."""
    assert load_noise_flood(tmp_path / "missing.csv.gz") == {}
    sample = tmp_path / "sample.csv.gz"
    sample.write_bytes(
        gzip.compress(b"hex_h3,noise_db,flood_pct\n89194ad3203ffff,55,10\n", mtime=0)
    )
    assert load_noise_flood(sample) == {0x89194AD3203FFFF: (55, 10)}
    # Atomic replacement changes the inode even when mtime is unchanged.
    old_stat = sample.stat()
    replacement = tmp_path / "replacement.csv.gz"
    replacement.write_bytes(
        gzip.compress(b"hex_h3,noise_db,flood_pct\n89194ad3203ffff,62,25\n", mtime=0)
    )
    os.utime(replacement, ns=(old_stat.st_atime_ns, old_stat.st_mtime_ns))
    replacement.replace(sample)
    assert load_noise_flood(sample) == {0x89194AD3203FFFF: (62, 25)}
    # In-place overwrite with an explicit mtime advance and larger payload.
    sample.write_bytes(
        gzip.compress(
            b"hex_h3,noise_db,flood_pct\n89194ad3203ffff,70,40\n89194ad3207ffff,45,0\n",
            mtime=0,
        )
    )
    new_mtime_ns = sample.stat().st_mtime_ns + 1_000_000_000
    os.utime(sample, ns=(old_stat.st_atime_ns, new_mtime_ns))
    assert load_noise_flood(sample) == {
        0x89194AD3203FFFF: (70, 40),
        0x89194AD3207FFFF: (45, 0),
    }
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
    # Hanger Lane has small patches of surface water that a 10 m map misses.
    assert 4 <= at(51.5300, -0.2925)[1] < 10
    # Undefended Thames bank at Teddington and Twickenham.
    for place in ((51.4310, -0.3210), (51.4455, -0.3240)):
        assert at(*place)[1] >= 30


def test_cells_reach_commuter_towns_but_not_the_corners() -> None:
    """Cover towns 60 km out without fetching corners of the rectangle."""
    cells = set(noise_flood._cells())
    for lat, lon in ((51.4551, -0.9787), (51.5378, 0.7143), (51.2362, -0.5704)):
        assert h3_int.latlng_to_cell(lat, lon, 9) in cells
    assert h3_int.latlng_to_cell(52.07, -1.02, 9) not in cells
