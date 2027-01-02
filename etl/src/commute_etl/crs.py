"""Cached coordinate reference system transformers for Great Britain."""

from functools import cache

from pyproj import Transformer

OSGB36_EPSG = 27700
WGS84_EPSG = 4326


@cache
def get_transformer(from_epsg: int, to_epsg: int) -> Transformer:
    """Return a cached xy-ordered pyproj Transformer between two EPSG codes.

    Args:
        from_epsg: Source EPSG code.
        to_epsg: Destination EPSG code.

    Returns:
        Cached `pyproj.Transformer` with `always_xy=True`.
    """
    return Transformer.from_crs(from_epsg, to_epsg, always_xy=True)


def osgb_to_wgs84() -> Transformer:
    """Return a cached OSGB36 (EPSG:27700) to WGS84 transformer."""
    return get_transformer(OSGB36_EPSG, WGS84_EPSG)


def wgs84_to_osgb() -> Transformer:
    """Return a cached WGS84 to OSGB36 (EPSG:27700) transformer."""
    return get_transformer(WGS84_EPSG, OSGB36_EPSG)
