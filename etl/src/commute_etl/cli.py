"""Command-line interface for commute-etl."""

import argparse
import re
import sys
import zipfile
from collections.abc import Callable, Sequence
from datetime import UTC, date, datetime
from pathlib import Path

import polars as pl

from commute_etl import __version__
from commute_etl.cif import register_rail_commands
from commute_etl.crime import register_crime_commands
from commute_etl.delays import register_delays_commands
from commute_etl.env import load_dotenv
from commute_etl.hsp import register_hsp_commands
from commute_etl.neighbourhood import register_neighbourhood_commands
from commute_etl.r2 import R2Store
from commute_etl.rents import register_rents_commands
from commute_etl.snapshot import register_snapshot_commands
from commute_etl.tfl import (
    _write_parquet_atomic,
    compact_finished_days,
    delete_old_recordings,
)
from commute_etl.timetable import register_timetable_commands
from commute_etl.transxchange import build_tfl_stop_times
from commute_etl.walks import register_walks_commands


def _make_help_handler(
    parser: argparse.ArgumentParser,
) -> Callable[[argparse.Namespace], int]:
    """Build a CLI handler that prints subparser help and returns 0.

    Args:
        parser: Subcommand parser whose help text should be printed.

    Returns:
        Handler callable compatible with argparse dispatch.
    """

    def _print_help(_args: argparse.Namespace) -> int:
        parser.print_help()
        return 0

    return _print_help


def _parse_iso_date(value: str) -> date:
    """Parse a strict YYYY-MM-DD date string for CLI arguments.

    Args:
        value: Raw CLI date string.

    Returns:
        Parsed date instance.

    Raises:
        argparse.ArgumentTypeError: If value is not a valid YYYY-MM-DD date.
    """
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        raise argparse.ArgumentTypeError(f"Invalid date {value!r}: expected YYYY-MM-DD")
    try:
        return date.fromisoformat(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(
            f"Invalid date {value!r}: expected YYYY-MM-DD"
        ) from exc


def _handle_tfl_compact(_args: argparse.Namespace) -> int:
    """Execute the `tfl compact` CLI subcommand.

    Returns:
        1 if a day has a problem, so that GitHub emails the owner, else 0.
    """
    exit_code = 0
    store = R2Store.from_env()
    today = datetime.now(UTC).date()
    for day, problems in compact_finished_days(store, today):
        print(f"TfL {day}: compacted")
        for problem in problems:
            print(f"::error::TfL {day}: {problem}")
            exit_code = 1
    for key in delete_old_recordings(store, today):
        print(f"Deleted {key}, which is over six months old")
    return exit_code


def _handle_tfl_timetable(args: argparse.Namespace) -> int:
    """Execute the `tfl timetable` CLI subcommand.

    Args:
        args: Parsed argparse namespace for `tfl timetable`.

    Returns:
        Exit status code (0 on success, 2 on invalid inputs).
    """
    try:
        stop_times = build_tfl_stop_times(
            args.archive,
            weekday=args.weekday,
            saturday=args.saturday,
        )
        _write_parquet_atomic(stop_times, args.out)
    except (ValueError, OSError, zipfile.BadZipFile) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    trips = stop_times.group_by("service_day", "line").agg(pl.col("trip_id").n_unique())
    for (day,), lines in trips.sort("service_day", "line").group_by(
        "service_day", maintain_order=True
    ):
        counts = ", ".join(f"{line} {count}" for _, line, count in lines.rows())
        print(f"TfL {day} trips: {counts}")
    print(f"Wrote {stop_times.height} stop times -> {args.out}")
    return 0


def _register_tfl_commands(
    subparsers: argparse._SubParsersAction[argparse.ArgumentParser],
) -> None:
    """Register the `tfl` subcommand group on the root CLI parser.

    Args:
        subparsers: Root parser subcommand registry.
    """
    tfl_parser = subparsers.add_parser(
        "tfl",
        help="Collect live TfL data and convert published timetables.",
        description="Collect live TfL data and convert published timetables.",
    )
    tfl_parser.set_defaults(handler=_make_help_handler(tfl_parser))
    tfl_subparsers = tfl_parser.add_subparsers(dest="tfl_command")

    compact_parser = tfl_subparsers.add_parser(
        "compact",
        help="Turn each finished day of live TfL recordings in R2 into one file.",
    )
    compact_parser.set_defaults(handler=_handle_tfl_compact)

    timetable_parser = tfl_subparsers.add_parser(
        "timetable",
        help="Convert TfL's Tube and DLR timetable archive to stop times.",
    )
    timetable_parser.add_argument(
        "--archive",
        type=Path,
        required=True,
        help="Path to TfL's journey-planner-timetables.zip.",
    )
    timetable_parser.add_argument(
        "--weekday",
        type=_parse_iso_date,
        required=True,
        help="Ordinary Monday to Friday date to read (YYYY-MM-DD).",
    )
    timetable_parser.add_argument(
        "--saturday",
        type=_parse_iso_date,
        required=True,
        help="Ordinary Saturday date to read (YYYY-MM-DD).",
    )
    timetable_parser.add_argument(
        "--out",
        type=Path,
        required=True,
        help="Output Parquet file of stop times.",
    )
    timetable_parser.set_defaults(handler=_handle_tfl_timetable)


def build_parser() -> argparse.ArgumentParser:
    """Build the top-level argument parser for commute-etl.

    Returns:
        Configured ArgumentParser instance.
    """
    parser = argparse.ArgumentParser(
        prog="commute-etl",
        description="ETL pipeline for london-commute-map.",
    )
    parser.add_argument(
        "--version",
        action="version",
        version=f"%(prog)s {__version__}",
    )
    subparsers = parser.add_subparsers(dest="command")
    register_crime_commands(subparsers)
    register_delays_commands(subparsers)
    register_hsp_commands(subparsers)
    register_neighbourhood_commands(subparsers)
    register_rail_commands(subparsers)
    register_rents_commands(subparsers)
    register_snapshot_commands(subparsers)
    _register_tfl_commands(subparsers)
    register_timetable_commands(subparsers)
    register_walks_commands(subparsers)
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    """Run the commute-etl CLI.

    Loads local .env defaults, parses CLI arguments, and dispatches to the
    selected subcommand handler or prints help when invoked without one.

    Args:
        argv: Optional sequence of CLI arguments. Uses sys.argv when None.

    Returns:
        Exit status code (0 on success).
    """
    load_dotenv()
    parser = build_parser()
    args = parser.parse_args(argv)
    handler: Callable[[argparse.Namespace], int] | None = getattr(
        args,
        "handler",
        None,
    )
    if handler is None:
        parser.print_help()
        return 0
    return handler(args)


if __name__ == "__main__":
    raise SystemExit(main())
