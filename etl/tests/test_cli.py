"""Unit tests for commute_etl.cli."""

import os
from datetime import date
from pathlib import Path
from typing import Any

import polars as pl
import pytest

from commute_etl import __version__, cli, hsp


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


def test_main_hsp_without_subcommand_prints_help(
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Print hsp subcommand help and return 0 when invoked without action."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    exit_code = cli.main(["hsp"])

    assert exit_code == 0
    captured = capsys.readouterr()
    assert "probe" in captured.out


def test_main_hsp_probe_dispatches_and_prints_summary(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Parse hsp probe flags, call probe_service_metrics, and print output."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    recorded: dict[str, Any] = {}

    def fake_probe(query: hsp.HspQuery, **kwargs: Any) -> hsp.HspProbeResult:
        recorded["query"] = query
        recorded["kwargs"] = kwargs
        return hsp.HspProbeResult(
            query=query,
            dataframe=pl.DataFrame(schema=hsp.HSP_METRICS_SCHEMA),
            fetched_chunks=2,
            resumed_chunks=0,
            checkpoint_paths=(),
        )

    monkeypatch.setattr(hsp, "probe_service_metrics", fake_probe)

    exit_code = cli.main(
        [
            "hsp",
            "probe",
            "--from-loc",
            "hat",
            "--to-loc",
            "kgx",
            "--from-date",
            "2026-01-05",
            "--to-date",
            "2026-01-18",
            "--from-time",
            "0700",
            "--to-time",
            "0900",
            "--days",
            "saturday",
            "--toc",
            "gn",
            "--toc",
            "tl",
            "gr",
            "--tolerance",
            "3",
            "5",
            "10",
            "--chunk-days",
            "5",
            "--delay-s",
            "0.25",
            "--out-dir",
            str(tmp_path),
            "--base-url",
            "https://custom.rdm.test/serviceMetrics",
            "--force",
        ]
    )

    assert exit_code == 0
    query = recorded["query"]
    assert query == hsp.HspQuery(
        from_loc="HAT",
        to_loc="KGX",
        from_date=date(2026, 1, 5),
        to_date=date(2026, 1, 18),
        from_time="0700",
        to_time="0900",
        days="SATURDAY",
        toc_filter=("GN", "TL", "GR"),
        tolerance=(3, 5, 10),
    )
    assert recorded["kwargs"] == {
        "out_dir": tmp_path,
        "chunk_days": 5,
        "delay_s": 0.25,
        "base_url": "https://custom.rdm.test/serviceMetrics",
        "force": True,
    }
    captured = capsys.readouterr()
    assert "HSP Service Metrics: HAT -> KGX" in captured.out
    assert "No matching services found." in captured.out


def test_main_hsp_probe_validation_error_returns_exit_code_2(
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Return exit code 2 and print a concise stderr message on bad inputs."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    exit_code = cli.main(
        [
            "hsp",
            "probe",
            "--from-loc",
            "INVALID",
            "--to-loc",
            "KGX",
            "--from-date",
            "2026-01-05",
            "--to-date",
            "2026-01-06",
        ]
    )

    assert exit_code == 2
    captured = capsys.readouterr()
    assert "from_loc" in captured.err


def test_main_hsp_probe_uses_expected_defaults(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Apply documented default flags when optional arguments are omitted."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    recorded: dict[str, Any] = {}

    def fake_probe(query: hsp.HspQuery, **kwargs: Any) -> hsp.HspProbeResult:
        recorded["query"] = query
        recorded["kwargs"] = kwargs
        return hsp.HspProbeResult(
            query=query,
            dataframe=pl.DataFrame(schema=hsp.HSP_METRICS_SCHEMA),
            fetched_chunks=1,
            resumed_chunks=0,
            checkpoint_paths=(),
        )

    monkeypatch.setattr(hsp, "probe_service_metrics", fake_probe)

    exit_code = cli.main(
        [
            "hsp",
            "probe",
            "--from-loc",
            "HAT",
            "--to-loc",
            "KGX",
            "--from-date",
            "2026-01-05",
            "--to-date",
            "2026-01-11",
        ]
    )

    assert exit_code == 0
    assert recorded["query"] == hsp.HspQuery(
        from_loc="HAT",
        to_loc="KGX",
        from_date=date(2026, 1, 5),
        to_date=date(2026, 1, 11),
        from_time="0730",
        to_time="0930",
        days="WEEKDAY",
        toc_filter=(),
        tolerance=(3, 5, 10),
    )
    assert recorded["kwargs"] == {
        "out_dir": Path("data/hsp/service_metrics"),
        "chunk_days": 7,
        "delay_s": 1.5,
        "base_url": None,
        "force": False,
    }
