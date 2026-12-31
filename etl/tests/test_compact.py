"""Tests for the compact copies of the largest snapshot files."""

import json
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


def test_rejects_other_files() -> None:
    """Refuse a file whose layout is unknown, rather than guess."""
    with pytest.raises(ValueError, match="No compact form"):
        compact_steps(b"LCMR" + bytes(20))
