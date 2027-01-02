"""Road and rail noise and flood risk for H3 Res-9 cells around London.

The official maps rarely change, so the weekly build reads the small
summary stored beside this module. Recreate it from the `etl` directory with:

    uv run python -m commute_etl.noise_flood
"""

import csv
import functools
import gzip
import io
import math
import statistics
from array import array
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

import httpx
from h3.api import basic_int as h3_int

from commute_etl.crs import osgb_to_wgs84, wgs84_to_osgb
from commute_etl.http import request_with_retry

NOISE_FLOOD_PATH = Path(__file__).with_name("noise_flood.csv.gz")
NO_DATA = 255

# Cover commuter towns up to 62 km from Charing Cross, in British National Grid
# kilometres. Areas outside the circle read as unknown.
_X_MIN_KM, _X_MAX_KM, _Y_MIN_KM, _Y_MAX_KM = 465, 595, 115, 245
_CENTRE_KM, _RADIUS_KM = (530, 180.4), 62
_RINGS = 9
_MIN_POINTS = 25

# Check again by 2027-12-31: noise and flood maps in noise_flood.csv.gz
_BASE_URL = "https://environment.data.gov.uk/spatialdata"
_NOISE_LAYERS = (
    (
        "road-noise-all-metrics-england-round-4",
        "562c9d56-7c2d-4d42-83bb-578d6e97a517__Road_Noise_Lden_England_Round_4_All",
    ),
    (
        "noise-data",
        "3fb3c2d7-292c-4e0a-bd5b-d8e4e1fe2947__Rail_Noise_Lden_England_Round_4_All",
    ),
)
_NOISE_TILE_KM, _NOISE_PIXEL_M = 20, 20
_RIVERS = "nafra2-risk-of-flooding-from-rivers-and-sea"
_FLOOD_LAYERS = (
    (_RIVERS, "rofrs_4band", 10),
    # Draw heavy rain at 2 m, because the server drops its many small patches
    # at 10 m.
    ("nafra2-risk-of-flooding-from-surface-water", "rofsw", 2),
    (_RIVERS, "rofrs_4band_1_2m_depth", 10),
)
_FLOOD_TILE_KM = 10
# Draw flat colours of our own, because the default style outlines each shape
# in a grey that hides its band. White is land at very low risk, whether the
# map says so or leaves it blank.
_FLOOD_BANDS = {
    "High": (255, 0, 0),
    "Medium": (0, 255, 0),
    "Low": (0, 0, 255),
    "Unavailable": (0, 0, 0),
    "Very low": (255, 255, 255),
}
_HIGH, _MEDIUM, _UNAVAILABLE = 3, 2, NO_DATA
_BAND_BY_COLOUR = {
    (255, 0, 0): _HIGH,
    (0, 255, 0): _MEDIUM,
    (0, 0, 255): 1,
    (0, 0, 0): _UNAVAILABLE,
    (255, 255, 255): 0,
}

type Point = tuple[float, float]
type Layer = Callable[[float, float], float]


@functools.lru_cache(maxsize=8)
def _load_noise_flood_cached(
    resolved: Path, ino: int, mtime_ns: int, ctime_ns: int, size: int
) -> dict[int, tuple[int, int]]:
    """Read and parse a noise/flood gzipped CSV keyed on file stat metadata."""
    del ino, mtime_ns, ctime_ns, size
    with gzip.open(resolved, "rt", encoding="ascii", newline="") as handle:
        return {
            int(row["hex_h3"], 16): (int(row["noise_db"]), int(row["flood_pct"]))
            for row in csv.DictReader(handle)
        }


def load_noise_flood(path: Path = NOISE_FLOOD_PATH) -> dict[int, tuple[int, int]]:
    """Read the prepared summary, or nothing if the file is missing.

    Args:
        path: Gzipped CSV of `hex_h3`, `noise_db` and `flood_pct`.

    Returns:
        Typical noise in decibels (0 means below 40) and the percentage of land
        at risk of flooding, by cell. Either is `NO_DATA` where unknown.
    """
    if not path.is_file():
        return {}
    st = path.stat()
    return _load_noise_flood_cached(
        path.resolve(), st.st_ino, st.st_mtime_ns, st.st_ctime_ns, st.st_size
    ).copy()


def _sample_points(centre: Point, corners: Sequence[Point]) -> list[Point]:
    """Spread points evenly over a hexagon, in rings around its centre."""
    cx, cy = centre
    points = [centre]
    for ring in range(1, _RINGS + 1):
        scale = ring / (_RINGS + 0.5)
        for (ax, ay), (bx, by) in zip(corners, (*corners[1:], corners[0]), strict=True):
            for step in range(ring):
                along = step / ring
                points.append(
                    (
                        cx + scale * (ax + (bx - ax) * along - cx),
                        cy + scale * (ay + (by - ay) * along - cy),
                    )
                )
    return points


def summarise_cell(
    points: Sequence[Point],
    *,
    road: Layer,
    rail: Layer,
    rivers: Layer,
    surface: Layer,
    deep: Layer,
) -> tuple[int, int]:
    """Summarise the noise and flood risk on the land in one cell.

    Take the level that half the land reaches for noise, and the share of land
    with at least a 1 in 100 chance of flooding each year. One loud road or
    flooded underpass then can't speak for the whole area.

    Args:
        points: Evenly spread British National Grid coordinates.
        road: Road noise in dB Lden, 0 below 40 dB or negative if unmapped.
        rail: Rail noise, on the same scale.
        rivers: Flood band from rivers and the sea.
        surface: Flood band from heavy rain.
        deep: Flood band for water at least 1.2 m deep.

    Returns:
        Typical noise in decibels and percentage of land at risk of flooding,
        with `NO_DATA` for either one if too little of the land is mapped.
    """
    # The flood map counts rivers as flooded. Only a river or a washland is
    # likely to be 1.2 m deep, so leave those out rather than mark the dry
    # streets beside the Thames as high risk.
    land = [point for point in points if deep(*point) != _HIGH]
    needed = max(_MIN_POINTS, len(land) / 2)

    levels: list[float] = []
    for point in land:
        sources = (road(*point), rail(*point))
        if min(sources) < 0:
            continue
        # Decibels are logarithmic, so add the sound energy from each source.
        energy = sum(10 ** (level / 10) for level in sources if level > 0)
        levels.append(10 * math.log10(energy) if energy else 0.0)
    noise = round(statistics.median(levels)) if len(levels) >= needed else NO_DATA

    bands = [
        max(pair)
        for point in land
        if _UNAVAILABLE not in (pair := (rivers(*point), surface(*point)))
    ]
    at_risk = sum(band >= _MEDIUM for band in bands)
    flood = round(100 * at_risk / len(bands)) if len(bands) >= needed else NO_DATA
    return noise, flood


def _fetch_image(
    client: httpx.Client, url: str, width: int, params: dict[str, str] | None = None
) -> Any:
    """Fetch one square image, rejecting error pages sent as 200 and bad sizes."""
    # Import lazily because only preparing the file needs Pillow.
    from PIL import Image

    response = request_with_retry(client, "GET", url, params=params)
    if not response.headers.get("content-type", "").startswith("image/"):
        raise ValueError(f"Expected an image from {url}: {response.text[:300]}")
    image = Image.open(io.BytesIO(response.content))
    if image.size != (width, width):
        raise ValueError(f"Unexpected tile size from {url}: {image.size}")
    return image


def _tile_params(x_km: int, y_km: int, layer: str, width: int) -> dict[str, str]:
    """Return the map request for one flood tile without blurred edges."""
    rules = "".join(
        "<Rule><ogc:Filter><ogc:PropertyIsEqualTo><ogc:PropertyName>risk_band"
        f"</ogc:PropertyName><ogc:Literal>{band}</ogc:Literal>"
        "</ogc:PropertyIsEqualTo></ogc:Filter><PolygonSymbolizer><Fill>"
        f'<CssParameter name="fill">#{bytes(colour).hex()}</CssParameter>'
        "</Fill></PolygonSymbolizer></Rule>"
        for band, colour in _FLOOD_BANDS.items()
    )
    # Draw any other band in a colour that the lookup rejects.
    rules += (
        "<Rule><ElseFilter/><PolygonSymbolizer><Fill>"
        '<CssParameter name="fill">#ff00ff</CssParameter>'
        "</Fill></PolygonSymbolizer></Rule>"
    )
    return {
        "service": "WMS",
        "version": "1.3.0",
        "request": "GetMap",
        "crs": "EPSG:27700",
        "bbox": f"{x_km}000,{y_km}000,"
        f"{x_km + _FLOOD_TILE_KM}000,{y_km + _FLOOD_TILE_KM}000",
        "width": str(width),
        "height": str(width),
        "format": "image/png8",
        "format_options": "antialias:none",
        "layers": layer,
        "sld_body": '<StyledLayerDescriptor version="1.0.0" '
        'xmlns="http://www.opengis.net/sld" xmlns:ogc="http://www.opengis.net/ogc">'
        f"<NamedLayer><Name>{layer}</Name><UserStyle><FeatureTypeStyle>{rules}"
        "</FeatureTypeStyle></UserStyle></NamedLayer></StyledLayerDescriptor>",
    }


def _load_layer(
    client: httpx.Client,
    tile_km: int,
    pixel_m: int,
    fetch_tile: Callable[[httpx.Client, int, int], Sequence[float]],
) -> Layer:
    """Download a layer in tiles and return a lookup by grid coordinates."""
    corners = [
        (x, y)
        for x in range(_X_MIN_KM, _X_MAX_KM, tile_km)
        for y in range(_Y_MIN_KM, _Y_MAX_KM, tile_km)
        # Skip tiles that no cell reaches, allowing 1 km for cells that
        # straddle the edge of the circle.
        if math.dist(
            _CENTRE_KM,
            [
                min(max(centre, low), low + tile_km)
                for centre, low in zip(_CENTRE_KM, (x, y), strict=True)
            ],
        )
        <= _RADIUS_KM + 1
    ]
    # Fetch one tile at a time, because the free service refuses several at once
    # when there are this many.
    tiles = {corner: fetch_tile(client, *corner) for corner in corners}
    tile_m, width = tile_km * 1000, tile_km * 1000 // pixel_m

    def lookup(x: float, y: float) -> float:
        column, dx = divmod(x - _X_MIN_KM * 1000, tile_m)
        row, dy = divmod(y - _Y_MIN_KM * 1000, tile_m)
        tile = tiles[_X_MIN_KM + int(column) * tile_km, _Y_MIN_KM + int(row) * tile_km]
        # Images start at the top, while grid northings start at the bottom.
        return tile[(width - 1 - int(dy // pixel_m)) * width + int(dx // pixel_m)]

    return lookup


def _noise_layer(client: httpx.Client, service: str, coverage: str) -> Layer:
    """Load one Defra noise layer as decibels."""

    def fetch_tile(client: httpx.Client, x_km: int, y_km: int) -> array:
        url = (
            f"{_BASE_URL}/{service}/wcs?service=WCS&version=2.0.1"
            f"&request=GetCoverage&coverageId={coverage}&format=image/tiff"
            f"&subset=E({x_km}000,{x_km + _NOISE_TILE_KM}000)"
            f"&subset=N({y_km}000,{y_km + _NOISE_TILE_KM}000)&scaleFactor=0.5"
        )
        image = _fetch_image(client, url, _NOISE_TILE_KM * 1000 // _NOISE_PIXEL_M)
        return array("f", image.convert("F").tobytes())

    return _load_layer(client, _NOISE_TILE_KM, _NOISE_PIXEL_M, fetch_tile)


def _flood_layer(client: httpx.Client, service: str, layer: str, pixel_m: int) -> Layer:
    """Load one Environment Agency flood layer as numbered bands."""
    width = _FLOOD_TILE_KM * 1000 // pixel_m

    def fetch_tile(client: httpx.Client, x_km: int, y_km: int) -> bytes:
        url = f"{_BASE_URL}/{service}/wms"
        params = _tile_params(x_km, y_km, layer, width)
        image = _fetch_image(client, url, width, params)
        rgb = image.convert("RGB").tobytes()
        # Fail on an unknown colour rather than guess that it means no risk.
        return bytes(
            _BAND_BY_COLOUR[pixel]
            for pixel in zip(rgb[::3], rgb[1::3], rgb[2::3], strict=True)
        )

    return _load_layer(client, _FLOOD_TILE_KM, pixel_m, fetch_tile)


def _cells() -> list[int]:
    """Return every cell well inside the downloaded rectangle and circle."""
    to_lonlat = osgb_to_wgs84()
    west, east = _X_MIN_KM * 1000 + 500, _X_MAX_KM * 1000 - 500
    south, north = _Y_MIN_KM * 1000 + 500, _Y_MAX_KM * 1000 - 500
    corners = [(west, south), (east, south), (east, north), (west, north)]
    outline = [to_lonlat.transform(x, y)[::-1] for x, y in corners]
    cells = sorted(h3_int.polygon_to_cells(h3_int.LatLngPoly(outline), 9))
    lats, lons = zip(*map(h3_int.cell_to_latlng, cells), strict=True)
    xs, ys = to_lonlat.transform(lons, lats, direction="INVERSE")
    centre = [km * 1000 for km in _CENTRE_KM]
    return [
        cell
        for cell, x, y in zip(cells, xs, ys, strict=True)
        if math.dist(centre, (x, y)) <= _RADIUS_KM * 1000
    ]


def prepare_noise_flood(path: Path = NOISE_FLOOD_PATH) -> int:
    """Download the official maps, summarise each cell and write the file.

    Args:
        path: Destination, replaced only once every cell is ready.

    Returns:
        Number of cells written.
    """
    # The services take up to 20 seconds to cut out a noise tile.
    with httpx.Client(timeout=120, headers={"User-Agent": "Mozilla/5.0"}) as client:
        road, rail = (_noise_layer(client, *layer) for layer in _NOISE_LAYERS)
        rivers, surface, deep = (
            _flood_layer(client, *layer) for layer in _FLOOD_LAYERS
        )
    to_grid = wgs84_to_osgb()
    out = io.StringIO()
    out.write("hex_h3,noise_db,flood_pct\n")
    cells = _cells()
    for cell in cells:
        lat, lon = h3_int.cell_to_latlng(cell)
        corners = [to_grid.transform(b, a) for a, b in h3_int.cell_to_boundary(cell)]
        noise, flood = summarise_cell(
            _sample_points(to_grid.transform(lon, lat), corners),
            road=road,
            rail=rail,
            rivers=rivers,
            surface=surface,
            deep=deep,
        )
        out.write(f"{cell:x},{noise},{flood}\n")
    # Leave out the time so an unchanged map gives an identical file.
    staged = path.with_name(f".{path.name}.tmp")
    staged.write_bytes(gzip.compress(out.getvalue().encode("ascii"), 9, mtime=0))
    staged.replace(path)
    return len(cells)


if __name__ == "__main__":
    print(f"Wrote {prepare_noise_flood()} cells to {NOISE_FLOOD_PATH}")
