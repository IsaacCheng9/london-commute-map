"""Tests for the compact copies of the largest snapshot files."""

import json
import struct
from pathlib import Path
from typing import Any

import pytest

from commute_etl.compact import compact_bytes, compact_steps, restore_bytes

_GOLDEN = Path(__file__).parents[2] / "engine/router-core/tests/golden"
_CASES: list[dict[str, Any]] = json.loads((_GOLDEN / "compact.json").read_text())


@pytest.mark.parametrize("case", _CASES, ids=lambda case: case["name"])
def test_matches_golden_file_shared_with_the_website(case: dict[str, Any]) -> None:
    """Compact and restore each file exactly as the website expects."""
    original = bytes.fromhex(case["original"])
    steps = compact_steps(original)
    assert [list(step) for step in steps] == case["steps"]
    compact = compact_bytes(original, steps)
    assert compact.hex() == case["compact"]
    assert restore_bytes(compact, steps) == original


def test_golden_file_covers_the_engine_golden_files() -> None:
    """Notice if the engine's formats change without the compact ones."""
    originals = [case["original"] for case in _CASES]
    for name in ("timetable.bin", "delays_v1.bin", "walks_v1.bin"):
        assert (_GOLDEN / name).read_bytes().hex() in originals


def test_lcmt_delta_steps_cover_all_csr_offset_tables() -> None:
    """Delta-encode all seven monotonic u32 CSR offset tables in LCMT."""
    original = (_GOLDEN / "timetable.bin").read_bytes()
    steps = compact_steps(original)
    u32_steps = [step for step in steps if step[2] == 4]
    # stop_route_offsets, route_stop_offsets, route_trip_offsets,
    # trip_stop_time_offsets, transfer_offsets, stop_name_offsets,
    # route_name_offsets.
    assert len(u32_steps) == 7
    assert all(back == 4 for _, _, _, back in u32_steps)
    # Keep every step's written range within the file and disjoint.
    written = [(start, end) for start, end, _, _ in steps if start < end]
    for start, end in written:
        assert 0 < start < end <= len(original)
    ordered = sorted(written)
    for (_, prev_end), (next_start, _) in zip(ordered, ordered[1:], strict=False):
        assert prev_end <= next_start
    compact = compact_bytes(original, steps)
    assert restore_bytes(compact, steps) == original


def test_lcmw_delta_encodes_edge_walk_mins_including_falling_values() -> None:
    """Round-trip 1-byte edge_walk_mins deltas across unsigned wrap-around."""
    hexes = [0x89194AD1683FFFF, 0x89194AD229BFFFF, 0x89195DA4D8FFFFF]
    station_offsets = [0, 2, 5]
    edge_hex_ids = [0, 2, 0, 1, 2]
    # Include steep drops (45 -> 0 -> 30 -> 5 -> 45) to exercise mod-256 wrap.
    edge_walk_mins = [45, 0, 30, 5, 45]
    original = b"".join(
        [
            struct.pack("<4s2H3I", b"LCMW", 1, 0, len(hexes), 2, len(edge_hex_ids)),
            struct.pack(f"<{len(hexes)}Q", *hexes),
            struct.pack(f"<{len(station_offsets)}I", *station_offsets),
            struct.pack(f"<{len(edge_hex_ids)}H", *edge_hex_ids),
            bytes(edge_walk_mins),
        ]
    )
    steps = compact_steps(original)
    walk_step = steps[-1]
    assert walk_step == (len(original) - len(edge_walk_mins) + 1, len(original), 1, 1)
    compact = compact_bytes(original, steps)
    # Verify exact mod-256 deltas on edge_walk_mins.
    assert list(compact[-len(edge_walk_mins) :]) == [45, 211, 30, 231, 40]
    assert restore_bytes(compact, steps) == original


def test_lcmd_returns_no_steps_and_round_trips() -> None:
    """Leave small LCMD delay tables unchanged."""
    original = (_GOLDEN / "delays_v1.bin").read_bytes()
    steps = compact_steps(original)
    assert steps == []
    assert compact_bytes(original, steps) == original
    assert restore_bytes(original, steps) == original


def test_rejects_other_files() -> None:
    """Refuse a file whose layout is unknown, rather than guess."""
    with pytest.raises(ValueError, match="No compact form"):
        compact_steps(b"LCMR" + bytes(20))
