#!/usr/bin/env python3
"""List the figures and timetables due a check, and fail if any are.

Fares and some data links have no feed that says when they change. A comment
beside each group gives the last day it can be trusted without another look:

    Check again by <YYYY-MM-DD>: <what to check>

Once you have checked the sources named there, move the date on.

Given TfL's timetable zip, or just the end of it, also check how old it is.
"""

import argparse
import re
import zipfile
from collections.abc import Sequence
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
_SOURCES = ("web/src/**/*.ts", "etl/src/**/*.py")
# Match any wording, so that a mistyped date fails instead of being skipped.
_MARK_RE = re.compile(r"Check again by ([^:]*):? ?(.*)")
# TfL replaces its timetables about once a week, and lists temporary changes
# about three weeks ahead. After four weeks, a copy has missed several updates
# and knows of no current ones. Its end dates cannot show this, because TfL
# writes them a year ahead.
_MAX_TIMETABLE_AGE = timedelta(days=28)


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


def find_old_timetables(archive: Path, today: date) -> list[str]:
    """Return a GitHub error if TfL made the archive over four weeks ago.

    A date in the future is an error too, because it would hide the real age.

    Read the dates TfL gave the files inside, because uploading an old archive
    again would make the upload date look new. They are listed at the end of a
    zip, so the rest of it can be missing.

    Raises:
        OSError: If the file cannot be read.
        zipfile.BadZipFile: If it does not hold the end of a zip.
        ValueError: If the zip is empty.
    """
    with zipfile.ZipFile(archive) as contents:
        made = date(*max(info.date_time for info in contents.infolist())[:3])
    # Allow a day, because zip dates have no time zone.
    if made > today + timedelta(days=1):
        return [
            f"::error::The stored copy of TfL's timetables is dated {made}, in "
            "the future, so its age is unknown. See docs/hosting.md"
        ]
    if today - made <= _MAX_TIMETABLE_AGE:
        return []
    return [
        f"::error::The stored copy of TfL's timetables is from {made}. Publish "
        "a newer one, as docs/hosting.md describes"
    ]


def main(argv: Sequence[str] | None = None) -> int:
    """Print what is overdue on the given date, or today."""
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("today", nargs="?", type=date.fromisoformat)
    parser.add_argument("--timetables", type=Path, help="TfL's zip, or its end")
    args = parser.parse_args(argv)
    today = args.today or datetime.now(UTC).date()
    overdue, total = find_overdue(ROOT, today)
    if args.timetables is not None:
        try:
            overdue += find_old_timetables(args.timetables, today)
        except (OSError, ValueError, zipfile.BadZipFile) as exc:
            overdue.append(
                f"::error::Cannot date the stored timetables: {exc}. Check the "
                "download step above, then see docs/hosting.md"
            )
    print("\n".join(overdue) or f"Nothing is due a check ({total} groups).")
    # Finding no comments at all means that this script looked in the wrong place.
    return 1 if overdue or not total else 0


if __name__ == "__main__":
    raise SystemExit(main())
