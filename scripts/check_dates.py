#!/usr/bin/env python3
"""List the figures in the code that are due a check, and fail if any are.

Fares and some data links have no feed that says when they change. A comment
beside each group gives the last day it can be trusted without another look:

    Check again by <YYYY-MM-DD>: <what to check>

Once you have checked the sources named there, move the date on.
"""

import re
import sys
from collections.abc import Sequence
from datetime import UTC, date, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
_SOURCES = ("web/src/**/*.ts", "etl/src/**/*.py")
# Match any wording, so that a mistyped date fails instead of being skipped.
_MARK_RE = re.compile(r"Check again by ([^:]*):? ?(.*)")


def find_overdue(root: Path, today: date) -> tuple[list[str], int]:
    """Return a GitHub error for each overdue group, and how many groups exist.

    Raises:
        ValueError: If a date is not written as YYYY-MM-DD.
    """
    overdue: list[str] = []
    total = 0
    for path in sorted(path for glob in _SOURCES for path in root.glob(glob)):
        lines = path.read_text(encoding="utf-8").splitlines()
        for number, line in enumerate(lines, start=1):
            if match := _MARK_RE.search(line):
                total += 1
                if date.fromisoformat(match[1]) < today:
                    overdue.append(
                        f"::error file={path.relative_to(root)},line={number}::"
                        f"Due a check by {match[1]}: {match[2]}"
                    )
    return overdue, total


def main(argv: Sequence[str] | None = None) -> int:
    """Print what is overdue on the given date, or today."""
    args = sys.argv[1:] if argv is None else argv
    today = date.fromisoformat(args[0]) if args else datetime.now(UTC).date()
    overdue, total = find_overdue(ROOT, today)
    print("\n".join(overdue) or f"Nothing is due a check ({total} groups).")
    # Finding no comments at all means that this script looked in the wrong place.
    return 1 if overdue or not total else 0


if __name__ == "__main__":
    raise SystemExit(main())
