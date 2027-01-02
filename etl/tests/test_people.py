"""Unit tests for the summary of who lives near each area."""

import gzip
import io
import struct
import zipfile
from itertools import accumulate
from pathlib import Path
from types import SimpleNamespace

import httpx
import polars as pl
import pytest
from h3.api import basic_int as h3_int

from commute_etl import people
from commute_etl.people import (
    PEOPLE_BIN_MAGIC,
    PEOPLE_KEYS,
    PEOPLE_PATH,
    count_by_cell,
    decode_people_bin,
    encode_people_bin,
    gather,
    main,
    median_age,
    read_people_bin,
    summarise,
    write_people_bin,
)

_TOWN = h3_int.latlng_to_cell(51.5, -0.1, 9)
_NEXT, _TWO_AWAY, _THREE_AWAY = (
    h3_int.grid_ring(_TOWN, distance)[0] for distance in (1, 2, 3)
)
# Keep these too far apart to borrow from each other.
_FAR, _FEW_PEOPLE, _FEW_HOMES = (
    h3_int.latlng_to_cell(lat, -0.1, 9) for lat in (51.6, 51.4, 51.3)
)


def test_a_busy_area_counts_only_its_own_people() -> None:
    counts = {_TOWN: [300, 200], _NEXT: [0, 9000]}
    assert gather(_TOWN, counts, people._MIN_PEOPLE) == [300, 200]


def test_a_quiet_area_borrows_only_the_people_it_lacks() -> None:
    counts = {_TOWN: [100, 0], _NEXT: [0, 9000]}
    assert gather(_TOWN, counts, people._MIN_PEOPLE) == pytest.approx([100, 400])


def test_an_area_without_homes_describes_those_around_it() -> None:
    counts = {_TWO_AWAY: [100, 700]}
    assert gather(_TOWN, counts, people._MIN_PEOPLE) == pytest.approx([62.5, 437.5])


def test_too_few_people_give_no_figure() -> None:
    counts = {_TOWN: [10, 5], _NEXT: [400, 80], _THREE_AWAY: [9000, 0]}
    assert gather(_TOWN, counts, people._MIN_PEOPLE) is None


def test_an_output_area_is_shared_among_its_postcodes() -> None:
    table = pl.DataFrame(
        {"geography code": ["E1", "E2"], "young": [100, 7], "old": [60, 3]}
    )
    homes = pl.DataFrame(
        {"oa21cd": ["E1", "E1", "E2"], "cell": [_TOWN, _FAR, _FAR]},
        schema_overrides={"cell": pl.UInt64},
    )
    assert count_by_cell(table, homes) == {_TOWN: [50, 30], _FAR: [57, 33]}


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
    """Run the command on small Census areas and return the file it writes."""
    ages = {
        # Put people in every band, so that a group can't gain or lose one.
        "E1": [50, 40, 30, 20, 60, 90, 100, 80, 70, 50, 60, 50, 40, 90, 70, 50, 30, 20],
        "E2": [0] * 17 + [800],
        # Fall one person short, then one household short.
        "E3": [499] + [0] * 17,
        "E4": [500] + [0] * 17,
    }
    # Mix the two styles of heading that the real tables use.
    children = [f"{name}; measures: Value" for name in people._WITH_CHILDREN]
    tables = {
        "ts007a": _table([f"Age: {band}" for band in people._AGE_BANDS], ages),
        "ts003": _table(
            ["Household composition: Total; measures: Value", *children],
            {
                "E1": [200, 20, 10, 5, 5],
                "E2": [400, 0, 0, 0, 0],
                "E3": [200, 50, 0, 0, 0],
                "E4": [199, 50, 0, 0, 0],
            },
        ),
        "ts054": _table(
            [
                "Tenure of household: Total: All households",
                "Tenure of household: Private rented",
            ],
            {"E1": [200, 150], "E2": [400, 40], "E3": [200, 20], "E4": [199, 20]},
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
    out = tmp_path / "people.bin"
    main([str(onspd), "live.bin", "--out", str(out)])
    return read_people_bin(out)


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
        "under15": (12, 0),
        "twenties": (15, 0),
        "thirtiesForties": (30, 0),
        "over65": (26, 100),
        "medianAge": (42, 87),
        "children": (20, 0),
        "privateRent": (75, 10),
    }
    # Only the town is on the map, so the far area doesn't count here.
    assert figures["twenties"]["tenths"] == [15] * 9


def test_tenths_rank_the_map_areas_with_a_figure() -> None:
    shares = [44, 5, 90, 20, 2, 65, 14, 35, 77, 9, 54, 27]
    # Keep the areas too far apart to borrow from each other.
    cells = [h3_int.latlng_to_cell(51.2 + 0.05 * i, -0.1, 9) for i in range(13)]
    ages = {
        cell: [0] * 4 + [5 * share] + [0] * 12 + [500 - 5 * share]
        for cell, share in zip(cells, shares, strict=False)
    }
    # The last area has enough homes to be listed, but too few people.
    ages[cells[12]] = [0] * 4 + [499] + [0] * 13
    homes = {cell: [100, 100] for cell in cells}

    summary = summarise(ages, homes, homes, map_areas=cells)

    twenties = summary["figures"]["twenties"]
    assert twenties["values"][_cells(summary).index(cells[12])] is None
    # In order, the shares are 2, 5, 9, 14, 20, 27, 35, 44, 54, 65, 77 and 90.
    assert twenties["tenths"] == [5, 9, 14, 20, 35, 44, 54, 65, 77]


def test_figures_need_500_people_or_200_households(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    summary = _build(
        tmp_path,
        monkeypatch,
        [_home("E1", _TOWN), _home("E3", _FEW_PEOPLE), _home("E4", _FEW_HOMES)],
    )
    cells = _cells(summary)
    few_people, few_homes = cells.index(_FEW_PEOPLE), cells.index(_FEW_HOMES)
    assert {
        key: (f["values"][few_people], f["values"][few_homes])
        for key, f in summary["figures"].items()
    } == {
        "under15": (None, 100),
        "twenties": (None, 0),
        "thirtiesForties": (None, 0),
        "over65": (None, 0),
        "medianAge": (None, 2),
        "children": (25, None),
        "privateRent": (10, None),
    }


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
    assert twenties[cells.index(_TOWN)] == 15
    # An output area with no better postcode still counts somewhere.
    assert twenties[cells.index(_FAR)] == 0


def _make_summary(
    areas: list[int],
    values_by_key: dict[str, list[int | None]] | None = None,
) -> dict:
    """Build a valid summary mapping for binary codec tests."""
    values_by_key = values_by_key or {}
    return {
        "areas": areas,
        "figures": {
            key: {
                "tenths": [5, 10, 20, 30, 40, 50, 60, 70, 80],
                "values": values_by_key.get(key, [None] * len(areas)),
            }
            for key in PEOPLE_KEYS
        },
    }


def test_binary_round_trip_empty_and_missing_values(tmp_path: Path) -> None:
    empty = _make_summary([])
    empty_bytes = encode_people_bin(empty)
    assert len(empty_bytes) == 83
    assert decode_people_bin(empty_bytes) == empty

    single = _make_summary(
        [0x194AD14D3],
        {
            "under15": [0],
            "twenties": [100],
            "medianAge": [None],
            "privateRent": [42],
        },
    )
    out = tmp_path / "people.bin"
    written = write_people_bin(out, single)
    disk_bytes = out.read_bytes()
    assert disk_bytes.startswith(b"\x1f\x8b")
    assert written == len(disk_bytes) == out.stat().st_size
    assert disk_bytes == gzip.compress(
        encode_people_bin(single), compresslevel=9, mtime=0
    )
    assert read_people_bin(out) == single

    # Uncompressed LCMO v1 files on disk are also accepted transparently.
    raw_out = tmp_path / "people_raw.bin"
    raw_out.write_bytes(encode_people_bin(single))
    assert read_people_bin(raw_out) == single


def test_binary_round_trip_wide_span_keys() -> None:
    # Span exceeds u32 (0xFFFFFFFF) and reaches the maximum 36-bit key.
    keys = [0x000000001, 0x194AD14D3, 0xFFFFFFFFF]
    areas = [keys[0], keys[1] - keys[0], keys[2] - keys[1]]
    summary = _make_summary(
        areas,
        {
            "under15": [10, None, 0],
            "twenties": [20, 30, 100],
            "privateRent": [None, 55, None],
        },
    )
    encoded = encode_people_bin(summary)
    assert decode_people_bin(encoded) == summary


def test_decode_rejects_corrupt_or_invalid_buffers() -> None:
    valid = encode_people_bin(
        _make_summary(
            [0x194AD14D3, 4], {"twenties": [31, 5], "privateRent": [50, None]}
        )
    )

    def with_header(
        magic: bytes = PEOPLE_BIN_MAGIC,
        version: int = 1,
        flags: int = 0,
        num_areas: int = 2,
        base_key: int = 0x194AD14D3,
        tenths: bytes = valid[20:83],
    ) -> bytes:
        return (
            struct.pack(
                "<4sHHIQ63s", magic, version, flags, num_areas, base_key, tenths
            )
            + valid[83:]
        )

    bad_cases = [
        b"LCMO",
        b"<!doctype html>" + b" " * 100,
        with_header(magic=b"LCMP"),
        with_header(magic=b"XXXX"),
        with_header(version=2),
        with_header(flags=1),
        with_header(base_key=1 << 36),
        struct.pack("<4sHHIQ63s", PEOPLE_BIN_MAGIC, 1, 0, 0, 1, bytes(63)),
        valid[:-1],
        valid + b"\x00",
        # Zero gap between areas (non-ascending).
        valid[:83] + b"\x00" + valid[84:],
        # Short buffer rejected before varint decoding (84 < 98 min_bytes).
        valid[:83] + b"\x80",
        # Varint overflowing 36 bits on byte 6.
        valid[:83] + b"\x80\x80\x80\x80\x80\x02" + valid[84:],
        # Running key overflowing 36-bit range.
        struct.pack("<4sHHIQ63s", PEOPLE_BIN_MAGIC, 1, 0, 2, 0xFFFFFFFFF, bytes(63))
        + b"\x01"
        + bytes(2 * len(PEOPLE_KEYS)),
        # Out-of-range tenth value (> 100).
        with_header(tenths=bytes([101]) + valid[21:83]),
        # Out-of-range figure values (101 and 254 are invalid; 255 is None).
        valid[:-1] + bytes([101]),
        valid[:-1] + bytes([254]),
    ]
    for bad in bad_cases:
        with pytest.raises(ValueError):
            decode_people_bin(bad)

    # Multi-byte gap passes min_bytes (98) but leaves only 13 of 14 value bytes.
    multi_byte_gap = encode_people_bin(_make_summary([0x194AD14D3, 128]))
    assert len(multi_byte_gap) == 99
    with pytest.raises(ValueError, match="Truncated people.bin figure columns"):
        decode_people_bin(multi_byte_gap[:-1])


def test_read_rejects_corrupt_gzip(tmp_path: Path) -> None:
    valid = encode_people_bin(_make_summary([0x194AD14D3]))
    valid_gz = gzip.compress(valid, compresslevel=9, mtime=0)
    bad_files = [
        # Truncated gzip header and body.
        valid_gz[:8],
        # Corrupt deflate stream after valid gzip magic.
        b"\x1f\x8b\x08\x00\x00\x00\x00\x00\x02\xff\xff\xff",
        # Valid gzip stream followed by trailing garbage.
        valid_gz + b"\x00",
        # Valid gzip wrapping non-LCMO payload.
        gzip.compress(b"<!doctype html>", compresslevel=9, mtime=0),
    ]
    for index, payload in enumerate(bad_files):
        path = tmp_path / f"bad_{index}.bin"
        path.write_bytes(payload)
        with pytest.raises(ValueError):
            read_people_bin(path)


def test_encode_rejects_invalid_summary() -> None:
    bad_missing_key = _make_summary([0x194AD14D3])
    del bad_missing_key["figures"]["privateRent"]
    with pytest.raises(ValueError):
        encode_people_bin(bad_missing_key)

    with pytest.raises(ValueError):
        encode_people_bin(_make_summary([0x194AD14D3, 0]))

    with pytest.raises(ValueError):
        encode_people_bin(_make_summary([0x194AD14D3], {"twenties": [101]}))

    with pytest.raises(ValueError):
        encode_people_bin(_make_summary([0x194AD14D3], {"twenties": [True]}))

    with pytest.raises(ValueError):
        encode_people_bin(_make_summary([0xFFFFFFFFF, 1]))


def test_the_shipped_file_is_whole() -> None:
    assert PEOPLE_PATH.name == "people.bin"
    raw = PEOPLE_PATH.read_bytes()
    assert raw.startswith(b"\x1f\x8b")
    summary = read_people_bin(PEOPLE_PATH)
    assert gzip.compress(encode_people_bin(summary), compresslevel=9, mtime=0) == raw
    assert tuple(summary["figures"].keys()) == PEOPLE_KEYS
    cells = _cells(summary)
    assert len(cells) > 55_000
    assert all(map(h3_int.is_valid_cell, cells))
    assert cells == sorted(set(cells))
    for key, figure in summary["figures"].items():
        assert len(figure["values"]) == len(cells), key
        assert all(value is None or 0 <= value <= 100 for value in figure["values"])
        assert figure["tenths"] == sorted(figure["tenths"])
        assert len(figure["tenths"]) == 9
