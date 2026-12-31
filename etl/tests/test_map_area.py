"""Tests for the map's area and the street maps trimmed to it."""

from pathlib import Path

import osmium
import pytest

from commute_etl.map_area import in_london, merge_osm_extracts


@pytest.mark.parametrize(
    ("lat", "lon", "expected"),
    [
        (51.5309, -0.1229, True),  # King's Cross.
        (51.3376, -0.1140, True),  # Purley.
        (51.2402, -0.1659, False),  # Redhill.
        (51.7639, -0.2155, False),  # Hatfield.
        (51.4710, -0.4543, True),  # Heathrow.
        (51.5111, -0.5919, False),  # Slough.
    ],
)
def test_outline_of_london(lat: float, lon: float, expected: bool) -> None:
    """Agree with the real boundary on both sides of each edge."""
    assert in_london(lat, lon) is expected


def _way(way_id: int, first: int, lat: float, lon: float, tag: str) -> str:
    """Write a short two-node way as OSM XML, keeping nodes before ways."""
    key, value = tag.split("=")
    return (
        f'<node id="{first}" version="1" lat="{lat}" lon="{lon}"/>'
        f'<node id="{first + 1}" version="1" lat="{lat + 0.001}" lon="{lon}"/>'
        f'|<way id="{way_id}" version="1"><nd ref="{first}"/><nd ref="{first + 1}"/>'
        f'<tag k="{key}" v="{value}"/></way>'
    )


def _area(relation_id: int, way: str, way_id: int, kind: str) -> str:
    """Add a park relation of one type around a way from `_way`."""
    return (
        f'{way}<relation id="{relation_id}" version="1">'
        f'<member type="way" ref="{way_id}" role="outer"/>'
        f'<tag k="type" v="{kind}"/><tag k="leisure" v="park"/></relation>'
    )


def _extract(path: Path, *ways: str) -> Path:
    """Write ways from `_way` as one county's extract."""
    nodes, bodies = zip(*(way.split("|") for way in ways), strict=True)
    # List every relation after the ways, as real extracts do.
    bodies, relations = zip(*(b.partition("</way>")[::2] for b in bodies), strict=True)
    body = "".join((*nodes, *(f"{b}</way>" for b in bodies), *relations))
    path.write_text(f'<osm version="0.6">{body}</osm>', encoding="utf-8")
    return path


def test_extracts_join_without_repeats_or_far_places(tmp_path: Path) -> None:
    """Keep one copy of a border street, and drop buildings and far places.

    Keep parks mapped as relations of either type, along with their outlines.
    """
    border = _way(5, 50, 51.70, -0.20, "highway=residential")
    london = _extract(
        tmp_path / "london.osm",
        _way(1, 10, 51.50, -0.12, "highway=footway"),
        border,
        _way(9, 90, 51.51, -0.12, "building=yes"),
    )
    outline = _way(8, 80, 51.77, -0.22, "note=outline")
    herts = _extract(
        tmp_path / "herts.osm",
        border,
        _way(6, 60, 51.76, -0.22, "leisure=park"),
        _way(7, 70, 52.60, -0.22, "highway=residential"),
        _way(2, 20, 51.75, -0.22, "natural=wood"),
        _area(1, outline, 8, "multipolygon"),
        _area(2, _way(4, 40, 51.78, -0.22, "note=outline"), 4, "boundary"),
        _area(3, _way(3, 30, 51.79, -0.22, "note=outline"), 3, "route"),
    )
    out = tmp_path / "cache" / "merged.osm.pbf"
    merge_osm_extracts([london, herts], out)

    nodes, ways, relations = [], [], []
    for item in osmium.FileProcessor(out):
        if isinstance(item, osmium.osm.Node):
            nodes.append(item.id)
        elif isinstance(item, osmium.osm.Way):
            ways.append((item.id, dict(item.tags)))
        else:
            relations.append(item.id)
    assert nodes == [10, 11, 20, 21, 40, 41, 50, 51, 60, 61, 80, 81]
    assert ways == [
        (1, {"highway": "footway"}),
        (2, {"natural": "wood"}),
        (4, {}),
        (5, {"highway": "residential"}),
        (6, {"leisure": "park"}),
        (8, {}),
    ]
    assert relations == [1, 2]
    # Leave nothing behind but the finished file, ready to be cached.
    assert list(out.parent.iterdir()) == [out]


def test_damaged_extract_leaves_no_file(tmp_path: Path) -> None:
    """Never cache part of a street map."""
    good = _extract(tmp_path / "good.osm", _way(1, 10, 51.50, -0.12, "highway=footway"))
    bad = tmp_path / "bad.osm.pbf"
    bad.write_bytes(b"not a street map")
    out = tmp_path / "cache" / "merged.osm.pbf"
    with pytest.raises(RuntimeError):
        merge_osm_extracts([good, bad], out)
    assert list(out.parent.iterdir()) == []
