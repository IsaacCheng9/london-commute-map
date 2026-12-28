"""Unit tests for commute_etl.cli."""

import os
from pathlib import Path

import pytest

from commute_etl import __version__, cli


def test_build_parser_prog_name() -> None:
    """Configure the parser with the expected executable name."""
    parser = cli.build_parser()
    assert parser.prog == "commute-etl"


def test_main_version_flag(
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Print package version and exit with status 0 for --version."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    with pytest.raises(SystemExit) as exc_info:
        cli.main(["--version"])

    assert exc_info.value.code == 0
    captured = capsys.readouterr()
    assert f"commute-etl {__version__}" in captured.out


def test_main_without_arguments_prints_help_and_loads_dotenv(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Load local .env and print help cleanly when invoked without args."""
    (tmp_path / ".env").write_text("CLI_ENV_TEST=loaded\n", encoding="utf-8")
    monkeypatch.setattr(os, "environ", os.environ.copy())
    os.environ.pop("CLI_ENV_TEST", None)
    monkeypatch.chdir(tmp_path)

    exit_code = cli.main([])

    assert exit_code == 0
    assert os.environ["CLI_ENV_TEST"] == "loaded"
    captured = capsys.readouterr()
    assert "usage: commute-etl" in captured.out
    assert "--version" in captured.out


def test_main_unknown_argument_exits_with_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Exit with argparse error code 2 on unknown options."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    with pytest.raises(SystemExit) as exc_info:
        cli.main(["--unknown-flag"])

    assert exc_info.value.code == 2
