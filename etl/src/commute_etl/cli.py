"""Command-line interface for commute-etl."""

import argparse
from collections.abc import Sequence

from commute_etl import __version__
from commute_etl.env import load_dotenv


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
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    """Run the commute-etl CLI.

    Loads local .env defaults, parses CLI arguments, and prints help when
    invoked without a subcommand.

    Args:
        argv: Optional sequence of CLI arguments. Uses sys.argv when None.

    Returns:
        Exit status code (0 on success).
    """
    load_dotenv()
    parser = build_parser()
    parser.parse_args(argv)
    parser.print_help()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
