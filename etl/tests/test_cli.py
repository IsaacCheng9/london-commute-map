"""Unit tests for commute_etl.cli."""

import os
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any, cast

import polars as pl
import pytest

from commute_etl import __version__, cif, cli, delays, hsp, rents, snapshot, walks
from commute_etl.r2 import R2Config, R2Store, S3Client
from commute_etl.tfl import DatasetCompactionResult, PollResult
from commute_etl.transxchange import STOP_TIMES_SCHEMA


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


def test_main_tfl_without_subcommand_prints_help(
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Print tfl subcommand help when invoked as `commute-etl tfl`."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    exit_code = cli.main(["tfl"])

    assert exit_code == 0
    captured = capsys.readouterr()
    assert "commute-etl tfl" in captured.out
    assert "poll" in captured.out
    assert "compact" in captured.out


def test_main_tfl_poll_dispatches_arguments(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Dispatch `tfl poll` options and TFL_APP_KEY to poll_tfl."""
    captured_kwargs: dict[str, Any] = {}
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    monkeypatch.setenv("TFL_APP_KEY", "test-tfl-key")

    def fake_poll_tfl(**kwargs: Any) -> PollResult:
        captured_kwargs.update(kwargs)
        return PollResult(
            polled_at_utc=datetime(2026, 4, 1, 9, 7, 0, tzinfo=UTC),
            statuses_path=tmp_path / "statuses.parquet",
            arrivals_path=tmp_path / "arrivals.parquet",
            status_rows=14,
            arrival_rows=42,
            uploaded_keys=(
                "tfl/raw/statuses/dt=2026-04-01/090700.parquet",
                "tfl/raw/arrivals/dt=2026-04-01/090700.parquet",
            ),
        )

    monkeypatch.setattr(cli, "poll_tfl", fake_poll_tfl)

    exit_code = cli.main(
        [
            "tfl",
            "poll",
            "--out-dir",
            str(tmp_path),
            "--upload-r2",
            "--hubs",
            "kings_cross",
            "victoria",
        ]
    )

    assert exit_code == 0
    assert captured_kwargs == {
        "out_dir": tmp_path,
        "upload_r2": True,
        "hubs": ["kings_cross", "victoria"],
        "app_key": "test-tfl-key",
    }
    output = capsys.readouterr().out
    assert "14 status rows" in output
    assert "42 arrival rows" in output
    assert "uploaded 2 files to R2" in output


def test_main_tfl_poll_rejects_invalid_hub(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Exit with code 2 when --hubs receives an unknown hub name."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    with pytest.raises(SystemExit) as exc_info:
        cli.main(["tfl", "poll", "--hubs", "unknown_hub"])

    assert exc_info.value.code == 2


def test_main_tfl_compact_dispatches_explicit_date_and_prune(
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Dispatch `tfl compact --date ... --prune-raw` to compact_day."""
    captured_kwargs: dict[str, Any] = {}
    fake_store = R2Store(
        R2Config("https://example.r2.test", "bucket", "id", "secret"),
        client=cast(S3Client, object()),
    )
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    monkeypatch.setattr(R2Store, "from_env", classmethod(lambda cls: fake_store))

    def fake_compact_day(**kwargs: Any) -> dict[str, DatasetCompactionResult]:
        captured_kwargs.update(kwargs)
        return {
            "statuses": DatasetCompactionResult(
                dataset="statuses",
                date=kwargs["target_date"],
                raw_files=4,
                existing_daily_merged=False,
                rows_written=56,
                daily_key="tfl/daily/statuses/dt=2026-04-01/data.parquet",
                pruned_keys=4,
            ),
            "arrivals": DatasetCompactionResult(
                dataset="arrivals",
                date=kwargs["target_date"],
                raw_files=0,
                existing_daily_merged=False,
                rows_written=0,
                daily_key=None,
                pruned_keys=0,
            ),
        }

    monkeypatch.setattr(cli, "compact_day", fake_compact_day)

    exit_code = cli.main(["tfl", "compact", "--date", "2026-04-01", "--prune-raw"])

    assert exit_code == 0
    assert captured_kwargs == {
        "target_date": date(2026, 4, 1),
        "store": fake_store,
        "prune_raw": True,
    }
    output = capsys.readouterr().out
    assert "compacted 4 raw files" in output
    assert "no raw files found; skipped." in output


def test_main_tfl_compact_defaults_date_to_yesterday_utc(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Default `tfl compact` date to yesterday UTC when --date is omitted."""
    captured_dates: list[date] = []
    fake_store = R2Store(
        R2Config("https://example.r2.test", "bucket", "id", "secret"),
        client=cast(S3Client, object()),
    )
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    monkeypatch.setattr(R2Store, "from_env", classmethod(lambda cls: fake_store))

    def fake_compact_day(**kwargs: Any) -> dict[str, DatasetCompactionResult]:
        captured_dates.append(kwargs["target_date"])
        return {}

    monkeypatch.setattr(cli, "compact_day", fake_compact_day)

    before_yesterday = datetime.now(UTC).date() - timedelta(days=1)
    exit_code = cli.main(["tfl", "compact"])
    after_yesterday = datetime.now(UTC).date() - timedelta(days=1)

    assert exit_code == 0
    assert len(captured_dates) == 1
    assert before_yesterday <= captured_dates[0] <= after_yesterday


@pytest.mark.parametrize(
    "bad_date",
    ["not-a-date", "20260401", "2026-13-01", "2026-W01-1", "2026-04- 1"],
)
def test_main_tfl_compact_rejects_invalid_date(
    bad_date: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Exit with code 2 when --date is not a strict YYYY-MM-DD date."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    with pytest.raises(SystemExit) as exc_info:
        cli.main(["tfl", "compact", "--date", bad_date])

    assert exc_info.value.code == 2


def test_main_rents_without_subcommand_prints_help(
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Print rents subcommand help and return 0 when invoked without action."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    exit_code = cli.main(["rents"])

    assert exit_code == 0
    captured = capsys.readouterr()
    assert "build" in captured.out


def test_main_rents_build_dispatches_and_prints_summary(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Dispatch `rents build` to build_rents_snapshot and print summary."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    recorded: dict[str, Any] = {}

    def fake_build(**kwargs: Any) -> rents.RentsBuildResult:
        recorded.update(kwargs)
        return rents.RentsBuildResult(
            out_path=kwargs["out_path"],
            parquet_path=kwargs["parquet_out_path"],
            total_hexes=10,
            hexes_with_rent=9,
            hexes_with_price=7,
            bytes_written=132,
        )

    monkeypatch.setattr(rents, "build_rents_snapshot", fake_build)

    postcodes = tmp_path / "postcodes.parquet"
    ons = tmp_path / "ons.csv"
    ppd = tmp_path / "ppd.csv"
    out_bin = tmp_path / "rents.bin"
    out_pq = tmp_path / "rents.parquet"
    hex_filter = tmp_path / "h3_walks.bin"

    exit_code = cli.main(
        [
            "rents",
            "build",
            "--postcodes",
            str(postcodes),
            "--ons-rents",
            str(ons),
            "--ppd",
            str(ppd),
            "--out",
            str(out_bin),
            "--parquet-out",
            str(out_pq),
            "--hex-filter",
            str(hex_filter),
            "--since-date",
            "2024-01-15",
            "--min-ppd-sales",
            "5",
        ]
    )

    assert exit_code == 0
    assert recorded == {
        "postcodes_path": postcodes,
        "out_path": out_bin,
        "ons_rents_path": ons,
        "ppd_path": ppd,
        "parquet_out_path": out_pq,
        "hex_filter_path": hex_filter,
        "since_date": date(2024, 1, 15),
        "min_ppd_sales": 5,
    }
    output = capsys.readouterr().out
    assert "10 hexes" in output
    assert "9 with rent" in output
    assert "7 with sale price" in output
    assert "132 bytes" in output
    assert str(out_pq) in output


def test_main_rents_build_requires_ons_or_ppd(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Return exit code 2 when neither --ons-rents nor --ppd is provided."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    postcodes = tmp_path / "postcodes.csv"
    postcodes.write_text("postcode,lat,lon,lsoa21cd\n", encoding="utf-8")

    exit_code = cli.main(
        [
            "rents",
            "build",
            "--postcodes",
            str(postcodes),
            "--out",
            str(tmp_path / "rents.bin"),
        ]
    )

    assert exit_code == 2
    assert "--ons-rents or --ppd" in capsys.readouterr().err


@pytest.mark.parametrize(
    "bad_date",
    ["not-a-date", "20240101", "2024-13-01", "2024-01- 1"],
)
def test_main_rents_build_rejects_invalid_since_date(
    bad_date: str,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Exit with code 2 when --since-date is not a strict YYYY-MM-DD date."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    with pytest.raises(SystemExit) as exc_info:
        cli.main(
            [
                "rents",
                "build",
                "--postcodes",
                str(tmp_path / "postcodes.csv"),
                "--ons-rents",
                str(tmp_path / "ons.csv"),
                "--out",
                str(tmp_path / "rents.bin"),
                "--since-date",
                bad_date,
            ]
        )

    assert exc_info.value.code == 2


def test_main_rents_build_rejects_non_positive_min_ppd_sales(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Return exit code 2 when --min-ppd-sales is less than 1."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    exit_code = cli.main(
        [
            "rents",
            "build",
            "--postcodes",
            str(tmp_path / "postcodes.csv"),
            "--ppd",
            str(tmp_path / "ppd.csv"),
            "--out",
            str(tmp_path / "rents.bin"),
            "--min-ppd-sales",
            "0",
        ]
    )

    assert exit_code == 2
    assert "min_ppd_sales" in capsys.readouterr().err


@pytest.mark.parametrize("option", ["--postcodes", "--ons-rents", "--ppd"])
@pytest.mark.parametrize(
    ("contents", "message"),
    [
        (None, "No such file"),
        (b"price,postcode\n1,2,3\n", "Could not read"),
        (b"price,postcode\n\xff,2\n", "Could not read"),
    ],
)
def test_main_rents_build_reports_unreadable_inputs(
    option: str,
    contents: bytes | None,
    message: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Return 2 with one stderr line for missing, ragged or binary inputs."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    paths = {
        "--postcodes": tmp_path / "postcodes.csv",
        "--ons-rents": tmp_path / "ons.csv",
        "--ppd": tmp_path / "ppd.csv",
    }
    paths["--postcodes"].write_text("postcode,lat,lon,lsoa\nSW1A 1AA,51.5,-0.1,L1\n")
    paths["--ons-rents"].write_text("area_code,median_rent_gbp\nL1,2000\n")
    paths["--ppd"].write_text("price,postcode\n500000,SW1A 1AA\n")
    bad = paths[option]
    if contents is None:
        bad.unlink()
    else:
        bad.write_bytes(contents)
    out = tmp_path / "rents.bin"

    argv = ["rents", "build", "--out", str(out)]
    for name, path in paths.items():
        argv += [name, str(path)]
    assert cli.main(argv) == 2

    error = capsys.readouterr().err
    assert error.startswith("error: ")
    assert error.count("\n") == 1
    assert message in error
    assert str(bad) in error
    assert not out.exists()


@pytest.mark.parametrize("option", ["--postcodes", "--ons-rents", "--hex-filter"])
def test_main_rents_build_reports_empty_csv(
    option: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Return 2 with one stderr line for an empty CSV input."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    postcodes = tmp_path / "postcodes.csv"
    postcodes.write_text("postcode,lat,lon,lsoa\nSW1A 1AA,51.5,-0.1,L1\n")
    ons = tmp_path / "ons.csv"
    ons.write_text("area_code,median_rent_gbp\nL1,2000\n")
    empty = tmp_path / "empty.csv"
    empty.touch()
    options = {"--postcodes": postcodes, "--ons-rents": ons, option: empty}

    argv = ["rents", "build", "--out", str(tmp_path / "rents.bin")]
    for name, path in options.items():
        argv += [name, str(path)]
    assert cli.main(argv) == 2
    assert capsys.readouterr().err == f"error: Could not read {empty}: empty CSV\n"


def test_main_walks_without_subcommand_prints_help(
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Print walks subcommand help when invoked as `commute-etl walks`."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    exit_code = cli.main(["walks"])

    assert exit_code == 0
    captured = capsys.readouterr()
    assert "commute-etl walks" in captured.out
    assert "build" in captured.out


def test_main_walks_build_forwards_optional_routing_flags(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Forward non-default routing and parquet flags to walks.build_walks."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    osm_path = tmp_path / "london.osm.pbf"
    stations_path = tmp_path / "stations.csv"
    out_bin = tmp_path / "h3_walks.bin"
    out_pq = tmp_path / "h3_walks.parquet"
    captured_kwargs: dict[str, Any] = {}

    def fake_build_walks(**kwargs: Any) -> walks.WalksBuildResult:
        captured_kwargs.update(kwargs)
        table = walks.WalksTable(
            hex_h3_indices=(100,),
            station_edge_offsets=(0, 1),
            edge_hex_ids=(0,),
            edge_walk_mins=(0,),
        )
        return walks.WalksBuildResult(
            table=table,
            out_path=kwargs["out_path"],
            bytes_written=39,
            parquet_path=kwargs["parquet_out"],
            graph_nodes=2,
            graph_ways=1,
            snapped_stations=1,
            unsnapped_stations=0,
        )

    monkeypatch.setattr(walks, "build_walks", fake_build_walks)

    exit_code = cli.main(
        [
            "walks",
            "build",
            "--osm",
            str(osm_path),
            "--stations",
            str(stations_path),
            "--out",
            str(out_bin),
            "--parquet-out",
            str(out_pq),
            "--max-walk-mins",
            "12",
            "--walk-speed-kmh",
            "5.4",
            "--max-snap-m",
            "175.5",
        ]
    )

    assert exit_code == 0
    assert captured_kwargs == {
        "osm_path": osm_path,
        "stations_path": stations_path,
        "out_path": out_bin,
        "parquet_out": out_pq,
        "max_walk_mins": 12,
        "walk_speed_kmh": 5.4,
        "max_snap_m": 175.5,
        "access_mode": "walk",
        "access_overhead_mins": None,
    }
    output = capsys.readouterr().out
    assert "39 bytes" in output
    assert "1 stations (1 snapped, 0 unsnapped)" in output
    assert str(out_pq) in output


def test_main_walks_build_dispatches_cycle_mode_flags(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Forward --mode cycle, --speed-kmh, and --access-overhead-mins to build_walks."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    osm_path = tmp_path / "london.osm.pbf"
    stations_path = tmp_path / "stations.csv"
    out_bin = tmp_path / "h3_cycles.bin"
    captured_kwargs: dict[str, Any] = {}

    def fake_build_walks(**kwargs: Any) -> walks.WalksBuildResult:
        captured_kwargs.update(kwargs)
        table = walks.WalksTable(
            hex_h3_indices=(100,),
            station_edge_offsets=(0, 1),
            edge_hex_ids=(0,),
            edge_walk_mins=(0,),
        )
        return walks.WalksBuildResult(
            table=table,
            out_path=kwargs["out_path"],
            bytes_written=39,
            parquet_path=kwargs["parquet_out"],
            graph_nodes=2,
            graph_ways=1,
            snapped_stations=1,
            unsnapped_stations=0,
        )

    monkeypatch.setattr(walks, "build_walks", fake_build_walks)

    exit_code = cli.main(
        [
            "walks",
            "build",
            "--osm",
            str(osm_path),
            "--stations",
            str(stations_path),
            "--out",
            str(out_bin),
            "--mode",
            "cycle",
            "--speed-kmh",
            "18.0",
            "--access-overhead-mins",
            "1.5",
        ]
    )

    assert exit_code == 0
    assert captured_kwargs == {
        "osm_path": osm_path,
        "stations_path": stations_path,
        "out_path": out_bin,
        "parquet_out": None,
        "max_walk_mins": None,
        "walk_speed_kmh": 18.0,
        "max_snap_m": walks.DEFAULT_MAX_SNAP_M,
        "access_mode": "cycle",
        "access_overhead_mins": 1.5,
    }
    output = capsys.readouterr().out
    assert "Built cycles snapshot" in output
    assert "39 bytes" in output


def test_main_walks_build_dispatches_csv_and_parquet_out(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Build h3_walks.bin and Parquet via `commute-etl walks build`."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    osm_path = tmp_path / "mini.osm"
    osm_path.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<osm version="0.6">\n'
        '  <node id="1" lat="51.5308" lon="-0.1238"/>\n'
        '  <node id="2" lat="51.5322" lon="-0.1238"/>\n'
        '  <way id="10">\n'
        '    <nd ref="1"/>\n'
        '    <nd ref="2"/>\n'
        '    <tag k="highway" v="footway"/>\n'
        "  </way>\n"
        "</osm>\n",
        encoding="utf-8",
    )
    stations_csv = tmp_path / "stations.csv"
    stations_csv.write_text(
        "station_id,lat,lon,name\n0,51.5308,-0.1238,Kings Cross\n",
        encoding="utf-8",
    )
    out_bin = tmp_path / "h3_walks.bin"
    out_pq = tmp_path / "h3_walks.parquet"

    exit_code = cli.main(
        [
            "walks",
            "build",
            "--osm",
            str(osm_path),
            "--stations",
            str(stations_csv),
            "--out",
            str(out_bin),
            "--parquet-out",
            str(out_pq),
            "--max-walk-mins",
            "15",
            "--walk-speed-kmh",
            "4.8",
            "--max-snap-m",
            "250",
        ]
    )

    assert exit_code == 0
    assert out_bin.is_file()
    assert out_pq.is_file()
    output = capsys.readouterr().out
    assert "1 stations" in output
    assert "unique H3 hexes" in output
    assert "edges" in output
    assert f"{out_bin.stat().st_size} bytes" in output
    assert str(out_pq) in output


def test_main_walks_build_accepts_parquet_stations(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Accept Parquet stations input in `commute-etl walks build`."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    osm_path = tmp_path / "mini.osm"
    osm_path.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<osm version="0.6">\n'
        '  <node id="1" lat="51.5308" lon="-0.1238"/>\n'
        '  <node id="2" lat="51.5322" lon="-0.1238"/>\n'
        '  <way id="10">\n'
        '    <nd ref="1"/>\n'
        '    <nd ref="2"/>\n'
        '    <tag k="highway" v="footway"/>\n'
        "  </way>\n"
        "</osm>\n",
        encoding="utf-8",
    )
    stations_pq = tmp_path / "stations.parquet"
    pl.DataFrame({"station_id": [0], "lat": [51.5308], "lon": [-0.1238]}).write_parquet(
        stations_pq
    )
    out_bin = tmp_path / "h3_walks.bin"

    exit_code = cli.main(
        [
            "walks",
            "build",
            "--osm",
            str(osm_path),
            "--stations",
            str(stations_pq),
            "--out",
            str(out_bin),
        ]
    )

    assert exit_code == 0
    assert out_bin.is_file()
    output = capsys.readouterr().out
    assert "1 stations" in output


def test_main_walks_build_validation_error_returns_exit_code_2(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Return exit code 2 with stderr message on invalid walks build args."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    exit_code = cli.main(
        [
            "walks",
            "build",
            "--osm",
            str(tmp_path / "missing.osm"),
            "--stations",
            str(tmp_path / "missing.csv"),
            "--out",
            str(tmp_path / "h3_walks.bin"),
            "--max-walk-mins",
            "46",
        ]
    )

    assert exit_code == 2
    captured = capsys.readouterr()
    assert "max_walk_mins" in captured.err


def test_main_snapshot_without_subcommand_prints_help(
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Print snapshot help when invoked as `commute-etl snapshot`."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    exit_code = cli.main(["snapshot"])

    assert exit_code == 0
    captured = capsys.readouterr()
    assert "build" in captured.out
    assert "publish" in captured.out


def test_main_snapshot_build_dispatches_and_prints_summary(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Dispatch `snapshot build` flags to build_snapshot and print summary."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    recorded: dict[str, Any] = {}
    out_dir = tmp_path / "snap"

    def fake_build_snapshot(**kwargs: Any) -> snapshot.ValidatedSnapshot:
        recorded.update(kwargs)
        files = {
            name: snapshot.SnapshotFileInfo(
                filename=name,
                path=out_dir / name,
                size_bytes=12,
                sha256="0" * 64,
            )
            for name in snapshot.SNAPSHOT_FILES
        }
        return snapshot.ValidatedSnapshot(
            snapshot_dir=out_dir,
            manifest=snapshot.SnapshotManifest(
                schema_version=1,
                snapshot_id="2026-12-28",
                built_at_utc="2026-12-28T23:00:00Z",
                modes=("Tube", "DLR"),
                coverage_note="Tube & DLR",
                stations=4,
                hexes=10,
                delay_profiles=2,
                sources={"tfl": "2026-12-28"},
            ),
            timetable=snapshot.TimetableHeader(8, 2, 2, 4, 4, 4, 4),
            walks_num_stations=4,
            walks_num_hexes=10,
            walks_num_edges=12,
            delays_num_profiles=2,
            rents_num_hexes=5,
            files=files,
        )

    monkeypatch.setattr(snapshot, "build_snapshot", fake_build_snapshot)

    st = tmp_path / "st.parquet"
    osm = tmp_path / "london.osm"
    ejt = tmp_path / "ejt.csv"
    pc = tmp_path / "pc.csv"
    ons = tmp_path / "ons.csv"

    exit_code = cli.main(
        [
            "snapshot",
            "build",
            "--stop-times",
            str(st),
            "--osm",
            str(osm),
            "--ejt",
            str(ejt),
            "--postcodes",
            str(pc),
            "--ons-rents",
            str(ons),
            "--out-dir",
            str(out_dir),
            "--snapshot-id",
            "2026-12-28",
            "--modes",
            "Tube",
            "DLR",
            "--coverage-note",
            "Custom note",
            "--source",
            "tfl=2026-12-28",
            "--source",
            "osm=2026-12",
        ]
    )

    assert exit_code == 0
    assert recorded == {
        "out_dir": out_dir,
        "stop_times_path": st,
        "tfl_archive_path": None,
        "include_trams": True,
        "include_river_bus": True,
        "cif_archive_path": None,
        "cif_msn_path": None,
        "cif_bbox": cif.DEFAULT_BBOX,
        "rail_gtfs_path": None,
        "weekday": None,
        "saturday": None,
        "ejt_path": ejt,
        "tfl_service_status_path": None,
        "tfl_operated_path": None,
        "tfl_statuses_path": None,
        "tfl_arrivals_path": None,
        "hsp_path": None,
        "min_hsp_services": delays.DEFAULT_MIN_HSP_SERVICES,
        "osm_path": [osm],
        "walks_bin_path": None,
        "cycles_bin_path": None,
        "build_cycles": False,
        "drives_bin_path": None,
        "build_drives": False,
        "build_buses": False,
        "buses_timetable_bin_path": None,
        "buses_walks_bin_path": None,
        "postcodes_path": pc,
        "ons_rents_path": ons,
        "ppd_path": None,
        "rents_bin_path": None,
        "crime_bin_path": None,
        "build_crime": False,
        "police_source": None,
        "population_source": None,
        "crime_cache_dir": None,
        "crime_months": 12,
        "neighbourhood_bin_path": None,
        "build_neighbourhood": False,
        "neighbourhood_onspd_path": None,
        "neighbourhood_osm_path": None,
        "neighbourhood_ofsted_source": None,
        "neighbourhood_council_tax_source": None,
        "neighbourhood_no2_source": None,
        "neighbourhood_pm25_source": None,
        "neighbourhood_broadband_coverage_source": None,
        "neighbourhood_broadband_performance_source": None,
        "neighbourhood_cache_dir": None,
        "rent_trends": None,
        "snapshot_id": "2026-12-28",
        "modes": ["Tube", "DLR"],
        "coverage_note": "Custom note",
        "sources": {"tfl": "2026-12-28", "osm": "2026-12"},
    }
    output = capsys.readouterr().out
    assert "Built snapshot 2026-12-28" in output
    assert "4 stations, 10 hexes, 2 delay profiles" in output
    assert "manifest.json: 12 bytes" in output


def test_main_snapshot_build_dispatches_cif_hsp_and_repeatable_osm(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Dispatch --cif-archive, --cif-msn, --no-cif-bbox, --hsp, and --osm."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    recorded: dict[str, Any] = {}
    out_dir = tmp_path / "snap_nr"

    def fake_build_snapshot(**kwargs: Any) -> snapshot.ValidatedSnapshot:
        recorded.update(kwargs)
        files = {
            name: snapshot.SnapshotFileInfo(
                filename=name,
                path=out_dir / name,
                size_bytes=12,
                sha256="0" * 64,
            )
            for name in snapshot.SNAPSHOT_FILES
        }
        return snapshot.ValidatedSnapshot(
            snapshot_dir=out_dir,
            manifest=snapshot.SnapshotManifest(
                schema_version=1,
                snapshot_id="2027-01-19",
                built_at_utc="2027-01-19T12:00:00Z",
                modes=("Tube", "National Rail"),
                coverage_note="Tube & National Rail",
                stations=6,
                hexes=20,
                delay_profiles=3,
            ),
            timetable=snapshot.TimetableHeader(10, 3, 4, 6, 8, 4, 6),
            walks_num_stations=6,
            walks_num_hexes=20,
            walks_num_edges=24,
            delays_num_profiles=3,
            rents_num_hexes=0,
            files=files,
        )

    monkeypatch.setattr(snapshot, "build_snapshot", fake_build_snapshot)

    tfl_zip = tmp_path / "tfl.zip"
    cif_zip = tmp_path / "cif.zip"
    cif_msn = tmp_path / "stations.MSN"
    hsp_dir = tmp_path / "hsp"
    osm_a = tmp_path / "london.osm.pbf"
    osm_b = tmp_path / "herts.osm.pbf"

    exit_code = cli.main(
        [
            "snapshot",
            "build",
            "--tfl-archive",
            str(tfl_zip),
            "--cif-archive",
            str(cif_zip),
            "--cif-msn",
            str(cif_msn),
            "--no-cif-bbox",
            "--weekday",
            "2027-01-19",
            "--saturday",
            "2027-01-23",
            "--hsp",
            str(hsp_dir),
            "--min-hsp-services",
            "15",
            "--osm",
            str(osm_a),
            "--osm",
            str(osm_b),
            "--out-dir",
            str(out_dir),
            "--snapshot-id",
            "2027-01-19",
        ]
    )

    assert exit_code == 0
    assert recorded == {
        "out_dir": out_dir,
        "stop_times_path": None,
        "tfl_archive_path": tfl_zip,
        "include_trams": True,
        "include_river_bus": True,
        "cif_archive_path": cif_zip,
        "cif_msn_path": cif_msn,
        "cif_bbox": None,
        "rail_gtfs_path": None,
        "weekday": date(2027, 1, 19),
        "saturday": date(2027, 1, 23),
        "ejt_path": None,
        "tfl_service_status_path": None,
        "tfl_operated_path": None,
        "tfl_statuses_path": None,
        "tfl_arrivals_path": None,
        "hsp_path": hsp_dir,
        "min_hsp_services": 15,
        "osm_path": [osm_a, osm_b],
        "walks_bin_path": None,
        "cycles_bin_path": None,
        "build_cycles": False,
        "drives_bin_path": None,
        "build_drives": False,
        "build_buses": False,
        "buses_timetable_bin_path": None,
        "buses_walks_bin_path": None,
        "postcodes_path": None,
        "ons_rents_path": None,
        "ppd_path": None,
        "rents_bin_path": None,
        "crime_bin_path": None,
        "build_crime": False,
        "police_source": None,
        "population_source": None,
        "crime_cache_dir": None,
        "crime_months": 12,
        "neighbourhood_bin_path": None,
        "build_neighbourhood": False,
        "neighbourhood_onspd_path": None,
        "neighbourhood_osm_path": None,
        "neighbourhood_ofsted_source": None,
        "neighbourhood_council_tax_source": None,
        "neighbourhood_no2_source": None,
        "neighbourhood_pm25_source": None,
        "neighbourhood_broadband_coverage_source": None,
        "neighbourhood_broadband_performance_source": None,
        "neighbourhood_cache_dir": None,
        "rent_trends": None,
        "snapshot_id": "2027-01-19",
        "modes": None,
        "coverage_note": None,
        "sources": {},
    }


def test_main_delays_build_dispatches_hsp_flags(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Dispatch `delays build --hsp --min-hsp-services` to build_tfl_delays."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    recorded: dict[str, Any] = {}
    out_bin = tmp_path / "delays.bin"
    hsp_dir = tmp_path / "hsp"

    def fake_build_tfl_delays(**kwargs: Any) -> delays.DelaysBuildResult:
        recorded.update(kwargs)
        return delays.DelaysBuildResult(
            out_path=out_bin,
            profiles_path=None,
            profiles=(
                delays.DelayProfile(
                    key="Great Northern:1",
                    line="Great Northern",
                    window_mask=delays.WINDOW_WEEKDAY_AM,
                    p_cancel_bps=250,
                    delay_quantiles_s=(0, 0, 0, 60, 120, 180, 300, 480, 720),
                    source="hsp",
                ),
            ),
            bytes_written=32,
        )

    monkeypatch.setattr(delays, "build_tfl_delays", fake_build_tfl_delays)

    exit_code = cli.main(
        [
            "delays",
            "build",
            "--hsp",
            str(hsp_dir),
            "--min-hsp-services",
            "20",
            "--out",
            str(out_bin),
        ]
    )

    assert exit_code == 0
    assert recorded == {
        "out_path": out_bin,
        "ejt_path": None,
        "tfl_service_status_path": None,
        "tfl_operated_path": None,
        "tfl_statuses_path": None,
        "tfl_arrivals_path": None,
        "hsp_path": hsp_dir,
        "profiles_out_path": None,
        "min_live_samples": delays.DEFAULT_MIN_LIVE_SAMPLES,
        "min_hsp_services": 20,
    }
    output = capsys.readouterr().out
    assert "1 profiles (1 hsp, 0 live, 32 bytes)" in output


def test_main_snapshot_build_rejects_malformed_source_flag(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Return exit code 2 when --source is not KEY=VALUE."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    exit_code = cli.main(
        [
            "snapshot",
            "build",
            "--stop-times",
            str(tmp_path / "st.parquet"),
            "--osm",
            str(tmp_path / "m.osm"),
            "--out-dir",
            str(tmp_path / "out"),
            "--source",
            "missing-equals",
        ]
    )

    assert exit_code == 2
    assert "KEY=VALUE" in capsys.readouterr().err


def test_main_snapshot_build_dispatches_cycles_flags(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Dispatch --build-cycles and --cycles-bin flags and print cycle summary."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    recorded_calls: list[dict[str, Any]] = []
    out_dir = tmp_path / "snap_cycles"

    def fake_build_snapshot(**kwargs: Any) -> snapshot.ValidatedSnapshot:
        recorded_calls.append(kwargs)
        file_names = (
            *snapshot.SNAPSHOT_BINARY_FILES,
            snapshot.SNAPSHOT_CYCLES_FILE,
            "manifest.json",
        )
        files = {
            name: snapshot.SnapshotFileInfo(
                filename=name,
                path=out_dir / name,
                size_bytes=24,
                sha256="b" * 64,
            )
            for name in file_names
        }
        return snapshot.ValidatedSnapshot(
            snapshot_dir=out_dir,
            manifest=snapshot.SnapshotManifest(
                schema_version=1,
                snapshot_id="2026-12-28",
                built_at_utc="2026-12-28T23:00:00Z",
                modes=("Tube", "DLR"),
                coverage_note="Tube & DLR",
                stations=4,
                hexes=10,
                delay_profiles=0,
                has_cycles=True,
            ),
            timetable=snapshot.TimetableHeader(8, 2, 2, 4, 4, 4, 4),
            walks_num_stations=4,
            walks_num_hexes=10,
            walks_num_edges=12,
            delays_num_profiles=0,
            rents_num_hexes=0,
            files=files,
            cycles_num_hexes=18,
            cycles_num_edges=22,
        )

    monkeypatch.setattr(snapshot, "build_snapshot", fake_build_snapshot)

    st = tmp_path / "st.parquet"
    osm = tmp_path / "london.osm"
    walks_bin = tmp_path / "h3_walks.bin"
    cycles_bin = tmp_path / "h3_cycles.bin"

    code_build = cli.main(
        [
            "snapshot",
            "build",
            "--stop-times",
            str(st),
            "--osm",
            str(osm),
            "--build-cycles",
            "--out-dir",
            str(out_dir),
        ]
    )
    assert code_build == 0
    assert recorded_calls[0]["build_cycles"] is True
    assert recorded_calls[0]["cycles_bin_path"] is None
    out_build = capsys.readouterr().out
    assert "18 cycle hexes" in out_build
    assert "h3_cycles.bin: 24 bytes" in out_build

    code_prebuilt = cli.main(
        [
            "snapshot",
            "build",
            "--stop-times",
            str(st),
            "--walks-bin",
            str(walks_bin),
            "--cycles-bin",
            str(cycles_bin),
            "--out-dir",
            str(out_dir),
        ]
    )
    assert code_prebuilt == 0
    assert recorded_calls[1]["build_cycles"] is False
    assert recorded_calls[1]["cycles_bin_path"] == cycles_bin
    capsys.readouterr()

    # Restore real build_snapshot to verify conflicting flags return exit code 2.
    monkeypatch.undo()
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    code_conflict = cli.main(
        [
            "snapshot",
            "build",
            "--stop-times",
            str(st),
            "--osm",
            str(osm),
            "--build-cycles",
            "--cycles-bin",
            str(cycles_bin),
            "--out-dir",
            str(out_dir),
        ]
    )
    assert code_conflict == 2
    assert "--build-cycles cannot be combined" in capsys.readouterr().err


def test_main_snapshot_build_dispatches_buses_flags(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Dispatch --build-buses and pre-built bus flags and print bus summary."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    recorded_calls: list[dict[str, Any]] = []
    out_dir = tmp_path / "snap_buses"

    def fake_build_snapshot(**kwargs: Any) -> snapshot.ValidatedSnapshot:
        recorded_calls.append(kwargs)
        file_names = (
            *snapshot.SNAPSHOT_BINARY_FILES,
            *snapshot.SNAPSHOT_BUSES_FILES,
            "manifest.json",
        )
        files = {
            name: snapshot.SnapshotFileInfo(
                filename=name,
                path=out_dir / name,
                size_bytes=32,
                sha256="c" * 64,
            )
            for name in file_names
        }
        return snapshot.ValidatedSnapshot(
            snapshot_dir=out_dir,
            manifest=snapshot.SnapshotManifest(
                schema_version=1,
                snapshot_id="2026-12-28",
                built_at_utc="2026-12-28T23:00:00Z",
                modes=("Tube", "DLR", "Bus"),
                coverage_note="Tube, DLR & Bus",
                stations=4,
                hexes=10,
                delay_profiles=3,
                has_buses=True,
            ),
            timetable=snapshot.TimetableHeader(8, 2, 2, 4, 4, 4, 4, (0, 3)),
            walks_num_stations=4,
            walks_num_hexes=10,
            walks_num_edges=12,
            delays_num_profiles=3,
            rents_num_hexes=0,
            files=files,
            buses_timetable=snapshot.TimetableHeader(
                14, 5, 8, 12, 20, 10, 12, (0, 3, 5)
            ),
            buses_num_stations=10,
            buses_num_hexes=30,
            buses_num_edges=45,
        )

    monkeypatch.setattr(snapshot, "build_snapshot", fake_build_snapshot)

    tfl_zip = tmp_path / "tfl.zip"
    osm = tmp_path / "london.osm"
    st = tmp_path / "st.parquet"
    walks_bin = tmp_path / "h3_walks.bin"
    buses_tt_bin = tmp_path / "timetable_buses.bin"
    buses_walks_bin = tmp_path / "h3_walks_buses.bin"

    code_build = cli.main(
        [
            "snapshot",
            "build",
            "--tfl-archive",
            str(tfl_zip),
            "--weekday",
            "2027-01-19",
            "--saturday",
            "2027-01-23",
            "--osm",
            str(osm),
            "--build-buses",
            "--out-dir",
            str(out_dir),
        ]
    )
    assert code_build == 0
    assert recorded_calls[0]["build_buses"] is True
    assert recorded_calls[0]["buses_timetable_bin_path"] is None
    assert recorded_calls[0]["buses_walks_bin_path"] is None
    out_build = capsys.readouterr().out
    assert "6 bus clusters (30 bus walk hexes)" in out_build
    assert "timetable_buses.bin: 32 bytes" in out_build
    assert "h3_walks_buses.bin: 32 bytes" in out_build

    code_prebuilt = cli.main(
        [
            "snapshot",
            "build",
            "--stop-times",
            str(st),
            "--walks-bin",
            str(walks_bin),
            "--buses-timetable-bin",
            str(buses_tt_bin),
            "--buses-walks-bin",
            str(buses_walks_bin),
            "--out-dir",
            str(out_dir),
        ]
    )
    assert code_prebuilt == 0
    assert recorded_calls[1]["build_buses"] is False
    assert recorded_calls[1]["buses_timetable_bin_path"] == buses_tt_bin
    assert recorded_calls[1]["buses_walks_bin_path"] == buses_walks_bin
    capsys.readouterr()

    # Conflicting --build-buses + pre-built bus flags return exit code 2.
    monkeypatch.undo()
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    code_conflict = cli.main(
        [
            "snapshot",
            "build",
            "--tfl-archive",
            str(tfl_zip),
            "--weekday",
            "2027-01-19",
            "--saturday",
            "2027-01-23",
            "--osm",
            str(osm),
            "--build-buses",
            "--buses-timetable-bin",
            str(buses_tt_bin),
            "--buses-walks-bin",
            str(buses_walks_bin),
            "--out-dir",
            str(out_dir),
        ]
    )
    assert code_conflict == 2
    assert "--build-buses cannot be combined" in capsys.readouterr().err


def test_main_snapshot_build_dispatches_crime_flags(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Dispatch crime and rent trend flags and print crime summary."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    recorded_calls: list[dict[str, Any]] = []
    out_dir = tmp_path / "snap_crime"

    def fake_build_snapshot(**kwargs: Any) -> snapshot.ValidatedSnapshot:
        recorded_calls.append(kwargs)
        file_names = (
            *snapshot.SNAPSHOT_BINARY_FILES,
            snapshot.SNAPSHOT_CRIME_FILE,
            "manifest.json",
        )
        files = {
            name: snapshot.SnapshotFileInfo(
                filename=name,
                path=out_dir / name,
                size_bytes=48 if name == snapshot.SNAPSHOT_CRIME_FILE else 32,
                sha256="d" * 64,
            )
            for name in file_names
        }
        return snapshot.ValidatedSnapshot(
            snapshot_dir=out_dir,
            manifest=snapshot.SnapshotManifest(
                schema_version=1,
                snapshot_id="2026-12-28",
                built_at_utc="2026-12-28T23:00:00Z",
                modes=("Tube", "DLR"),
                coverage_note="Tube & DLR",
                stations=4,
                hexes=10,
                delay_profiles=0,
                has_crime=True,
            ),
            timetable=snapshot.TimetableHeader(8, 2, 2, 4, 4, 4, 4, (0, 3)),
            walks_num_stations=4,
            walks_num_hexes=10,
            walks_num_edges=12,
            delays_num_profiles=0,
            rents_num_hexes=0,
            files=files,
            crime_num_hexes=10,
            crime_served_hexes=8,
            crime_months_covered=6,
            crime_latest_year_month=2026 * 12 + 10,
        )

    monkeypatch.setattr(snapshot, "build_snapshot", fake_build_snapshot)
    monkeypatch.setattr(snapshot, "fetch_rent_trends", lambda: {"month": "2026-11"})

    st = tmp_path / "st.parquet"
    osm = tmp_path / "london.osm"
    walks_bin = tmp_path / "h3_walks.bin"
    crime_bin = tmp_path / "crime.bin"
    crime_cache_dir = tmp_path / "crime_cache"
    police_src = "https://custom.police.test/latest.zip"
    pop_src = "https://custom.ons.test/ts001.zip"

    code_build = cli.main(
        [
            "snapshot",
            "build",
            "--stop-times",
            str(st),
            "--osm",
            str(osm),
            "--build-crime",
            "--police-source",
            police_src,
            "--population-source",
            pop_src,
            "--crime-cache-dir",
            str(crime_cache_dir),
            "--crime-months",
            "6",
            "--build-rent-trends",
            "--out-dir",
            str(out_dir),
        ]
    )
    assert code_build == 0
    assert recorded_calls[0]["rent_trends"] == {"month": "2026-11"}
    assert recorded_calls[0]["build_crime"] is True
    assert recorded_calls[0]["crime_bin_path"] is None
    assert recorded_calls[0]["police_source"] == police_src
    assert recorded_calls[0]["population_source"] == pop_src
    assert recorded_calls[0]["crime_cache_dir"] == crime_cache_dir
    assert recorded_calls[0]["crime_months"] == 6
    out_build = capsys.readouterr().out
    assert "8/10 crime hexes" in out_build
    assert f"crime.bin: 48 bytes sha256={'d' * 64}" in out_build

    code_prebuilt = cli.main(
        [
            "snapshot",
            "build",
            "--stop-times",
            str(st),
            "--walks-bin",
            str(walks_bin),
            "--crime-bin",
            str(crime_bin),
            "--out-dir",
            str(out_dir),
        ]
    )
    assert code_prebuilt == 0
    assert recorded_calls[1]["rent_trends"] is None
    assert recorded_calls[1]["build_crime"] is False
    assert recorded_calls[1]["crime_bin_path"] == crime_bin
    assert recorded_calls[1]["police_source"] is None
    assert recorded_calls[1]["population_source"] is None
    assert recorded_calls[1]["crime_cache_dir"] is None
    assert recorded_calls[1]["crime_months"] == snapshot.DEFAULT_CRIME_MONTHS
    capsys.readouterr()

    # Conflicting --build-crime + --crime-bin returns exit code 2.
    monkeypatch.undo()
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    code_conflict = cli.main(
        [
            "snapshot",
            "build",
            "--stop-times",
            str(st),
            "--osm",
            str(osm),
            "--build-crime",
            "--crime-bin",
            str(crime_bin),
            "--out-dir",
            str(out_dir),
        ]
    )
    assert code_conflict == 2
    assert "--build-crime cannot be combined" in capsys.readouterr().err


def test_main_snapshot_build_dispatches_neighbourhood_flags(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Dispatch neighbourhood flags and print summary and SHA-256 digest."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    recorded_calls: list[dict[str, Any]] = []
    out_dir = tmp_path / "snap_nb"

    def fake_build_snapshot(**kwargs: Any) -> snapshot.ValidatedSnapshot:
        recorded_calls.append(kwargs)
        file_names = (
            *snapshot.SNAPSHOT_BINARY_FILES,
            snapshot.SNAPSHOT_NEIGHBOURHOOD_FILE,
            "manifest.json",
        )
        files = {
            name: snapshot.SnapshotFileInfo(
                filename=name,
                path=out_dir / name,
                size_bytes=(64 if name == snapshot.SNAPSHOT_NEIGHBOURHOOD_FILE else 32),
                sha256="e" * 64,
            )
            for name in file_names
        }
        return snapshot.ValidatedSnapshot(
            snapshot_dir=out_dir,
            manifest=snapshot.SnapshotManifest(
                schema_version=1,
                snapshot_id="2026-12-28",
                built_at_utc="2026-12-28T23:00:00Z",
                modes=("Tube", "DLR"),
                coverage_note="Tube & DLR",
                stations=4,
                hexes=10,
                delay_profiles=0,
                has_neighbourhood=True,
            ),
            timetable=snapshot.TimetableHeader(8, 2, 2, 4, 4, 4, 4, (0, 3)),
            walks_num_stations=4,
            walks_num_hexes=10,
            walks_num_edges=12,
            delays_num_profiles=0,
            rents_num_hexes=0,
            files=files,
            neighbourhood_num_hexes=10,
            neighbourhood_served_hexes=9,
            neighbourhood_borough_hexes=9,
            neighbourhood_council_tax_hexes=9,
            neighbourhood_air_quality_hexes=9,
        )

    monkeypatch.setattr(snapshot, "build_snapshot", fake_build_snapshot)

    st = tmp_path / "st.parquet"
    osm = tmp_path / "london.osm"
    walks_bin = tmp_path / "h3_walks.bin"
    nb_bin = tmp_path / "neighbourhood.bin"
    nb_onspd = tmp_path / "onspd.parquet"
    nb_osm = tmp_path / "nb.osm.pbf"
    nb_cache = tmp_path / "nb_cache"

    code_build = cli.main(
        [
            "snapshot",
            "build",
            "--stop-times",
            str(st),
            "--osm",
            str(osm),
            "--build-neighbourhood",
            "--neighbourhood-onspd",
            str(nb_onspd),
            "--neighbourhood-osm",
            str(nb_osm),
            "--neighbourhood-ofsted-csv",
            "https://custom.gov.test/ofsted.csv",
            "--no-include-trams",
            "--no-include-river-bus",
            "--neighbourhood-council-tax-source",
            "https://custom.gov.test/ct.ods",
            "--neighbourhood-no2-source",
            "https://custom.defra.test/no2.csv",
            "--neighbourhood-pm25-source",
            "https://custom.defra.test/pm25.csv",
            "--neighbourhood-broadband-coverage-source",
            "https://custom.ofcom.test/cov.zip",
            "--neighbourhood-broadband-performance-source",
            "https://custom.ofcom.test/perf.zip",
            "--neighbourhood-cache-dir",
            str(nb_cache),
            "--out-dir",
            str(out_dir),
        ]
    )
    assert code_build == 0
    assert recorded_calls[0]["build_neighbourhood"] is True
    assert recorded_calls[0]["neighbourhood_bin_path"] is None
    assert recorded_calls[0]["neighbourhood_onspd_path"] == nb_onspd
    assert recorded_calls[0]["neighbourhood_osm_path"] == nb_osm
    assert (
        recorded_calls[0]["neighbourhood_ofsted_source"]
        == "https://custom.gov.test/ofsted.csv"
    )
    assert recorded_calls[0]["include_trams"] is False
    assert recorded_calls[0]["include_river_bus"] is False
    assert (
        recorded_calls[0]["neighbourhood_council_tax_source"]
        == "https://custom.gov.test/ct.ods"
    )
    assert (
        recorded_calls[0]["neighbourhood_no2_source"]
        == "https://custom.defra.test/no2.csv"
    )
    assert (
        recorded_calls[0]["neighbourhood_pm25_source"]
        == "https://custom.defra.test/pm25.csv"
    )
    assert (
        recorded_calls[0]["neighbourhood_broadband_coverage_source"]
        == "https://custom.ofcom.test/cov.zip"
    )
    assert (
        recorded_calls[0]["neighbourhood_broadband_performance_source"]
        == "https://custom.ofcom.test/perf.zip"
    )
    assert recorded_calls[0]["neighbourhood_cache_dir"] == nb_cache
    out_build = capsys.readouterr().out
    assert "9/10 neighbourhood hexes" in out_build
    assert f"neighbourhood.bin: 64 bytes sha256={'e' * 64}" in out_build

    code_prebuilt = cli.main(
        [
            "snapshot",
            "build",
            "--stop-times",
            str(st),
            "--walks-bin",
            str(walks_bin),
            "--neighbourhood-bin",
            str(nb_bin),
            "--out-dir",
            str(out_dir),
        ]
    )
    assert code_prebuilt == 0
    assert recorded_calls[1]["build_neighbourhood"] is False
    assert recorded_calls[1]["neighbourhood_bin_path"] == nb_bin
    assert recorded_calls[1]["neighbourhood_onspd_path"] is None
    assert recorded_calls[1]["neighbourhood_cache_dir"] is None
    capsys.readouterr()

    # Conflicting --build-neighbourhood + --neighbourhood-bin returns 2.
    monkeypatch.undo()
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    code_conflict = cli.main(
        [
            "snapshot",
            "build",
            "--stop-times",
            str(st),
            "--osm",
            str(osm),
            "--build-neighbourhood",
            "--neighbourhood-bin",
            str(nb_bin),
            "--out-dir",
            str(out_dir),
        ]
    )
    assert code_conflict == 2
    assert "--build-neighbourhood cannot be combined" in capsys.readouterr().err


def test_main_snapshot_publish_dispatches_and_reports_errors(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Dispatch `snapshot publish` flags and map validation/runtime codes."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    recorded: dict[str, Any] = {}
    snap_dir = tmp_path / "snap"

    def fake_publish_snapshot(**kwargs: Any) -> snapshot.SnapshotPublishResult:
        recorded.update(kwargs)
        files = {
            name: snapshot.SnapshotFileInfo(
                filename=name,
                path=snap_dir / name,
                size_bytes=12,
                sha256="a" * 64,
            )
            for name in snapshot.SNAPSHOT_FILES
        }
        validated = snapshot.ValidatedSnapshot(
            snapshot_dir=snap_dir,
            manifest=snapshot.SnapshotManifest(
                schema_version=1,
                snapshot_id="2026-12-28",
                built_at_utc="2026-12-28T23:00:00Z",
                modes=("Tube", "DLR"),
                coverage_note="Tube & DLR",
                stations=4,
                hexes=10,
                delay_profiles=0,
            ),
            timetable=snapshot.TimetableHeader(8, 2, 2, 4, 4, 4, 4),
            walks_num_stations=4,
            walks_num_hexes=10,
            walks_num_edges=12,
            delays_num_profiles=0,
            rents_num_hexes=0,
            files=files,
        )
        return snapshot.SnapshotPublishResult(
            snapshot=validated,
            uploads=(
                snapshot.PlannedUpload(
                    filename="timetable.bin",
                    local_path=snap_dir / "timetable.bin",
                    key="custom/2026-12-28/timetable.bin",
                    size_bytes=12,
                    sha256="a" * 64,
                    content_type=snapshot.BINARY_CONTENT_TYPE,
                    cache_control=snapshot.IMMUTABLE_CACHE_CONTROL,
                ),
            ),
            dry_run=kwargs["dry_run"],
        )

    monkeypatch.setattr(snapshot, "publish_snapshot", fake_publish_snapshot)

    exit_code = cli.main(
        [
            "snapshot",
            "publish",
            "--snapshot-dir",
            str(snap_dir),
            "--prefix",
            "custom",
            "--update-latest",
            "--dry-run",
        ]
    )

    assert exit_code == 0
    assert recorded == {
        "snapshot_dir": snap_dir,
        "prefix": "custom",
        "update_latest": True,
        "dry_run": True,
    }
    output = capsys.readouterr().out
    assert "Dry-run publish plan for snapshot 2026-12-28" in output
    assert "custom/2026-12-28/timetable.bin" in output
    assert "Cache-Control=public, max-age=31536000, immutable" in output

    def fail_runtime(**_kwargs: Any) -> snapshot.SnapshotPublishResult:
        raise RuntimeError("Uploaded size mismatch")

    monkeypatch.setattr(snapshot, "publish_snapshot", fail_runtime)
    assert cli.main(["snapshot", "publish", "--snapshot-dir", str(snap_dir)]) == 1
    assert "Uploaded size mismatch" in capsys.readouterr().err

    def fail_value(**_kwargs: Any) -> snapshot.SnapshotPublishResult:
        raise ValueError("Missing required snapshot file")

    monkeypatch.setattr(snapshot, "publish_snapshot", fail_value)
    assert cli.main(["snapshot", "publish", "--snapshot-dir", str(snap_dir)]) == 2
    assert "Missing required snapshot file" in capsys.readouterr().err


def test_main_rail_without_subcommand_prints_help(
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Print rail subcommand help when invoked as `commute-etl rail`."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    exit_code = cli.main(["rail"])

    assert exit_code == 0
    captured = capsys.readouterr()
    assert "commute-etl rail" in captured.out
    assert "timetable" in captured.out


def test_main_rail_timetable_dispatches_and_merges(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Dispatch `rail timetable` flags, merge stop times, and write Parquet."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    recorded: dict[str, Any] = {}

    rail_df = pl.DataFrame(
        [
            (
                "weekday",
                "cif:G10001",
                "Great Northern",
                "National Rail",
                0,
                "crs:HAT",
                "Hatfield (Herts)",
                51.763,
                -0.216,
                480,
                480,
            ),
            (
                "weekday",
                "cif:G10001",
                "Great Northern",
                "National Rail",
                1,
                "crs:KGX",
                "London Kings Cross",
                51.531,
                -0.123,
                505,
                505,
            ),
        ],
        schema=STOP_TIMES_SCHEMA,
        orient="row",
    )

    def fake_build(archive: Path, **kwargs: Any) -> pl.DataFrame:
        recorded["archive"] = archive
        recorded["kwargs"] = kwargs
        return rail_df

    monkeypatch.setattr(cif, "build_rail_stop_times", fake_build)

    archive = tmp_path / "cif.zip"
    archive.write_bytes(b"placeholder")
    msn = tmp_path / "stations.MSN"
    msn.write_text("", encoding="utf-8")
    existing = tmp_path / "tfl.parquet"
    pl.DataFrame(
        [
            (
                "weekday",
                "VJ1",
                "Victoria",
                "tube",
                0,
                "940GZZLUOXC",
                "Oxford Circus",
                51.515,
                -0.142,
                480,
                480,
            ),
            (
                "weekday",
                "VJ1",
                "Victoria",
                "tube",
                1,
                "940GZZLUVIC",
                "Victoria",
                51.496,
                -0.144,
                485,
                485,
            ),
        ],
        schema=STOP_TIMES_SCHEMA,
        orient="row",
    ).write_parquet(existing)
    out = tmp_path / "out" / "stop_times.parquet"

    exit_code = cli.main(
        [
            "rail",
            "timetable",
            "--archive",
            str(archive),
            "--msn",
            str(msn),
            "--weekday",
            "2027-01-19",
            "--saturday",
            "2027-01-23",
            "--merge-with",
            str(existing),
            "--no-bbox",
            "--out",
            str(out),
        ]
    )

    assert exit_code == 0
    assert recorded == {
        "archive": archive,
        "kwargs": {
            "weekday": date(2027, 1, 19),
            "saturday": date(2027, 1, 23),
            "msn": msn,
            "bbox": None,
        },
    }
    written = pl.read_parquet(out)
    assert written.height == 4
    output = capsys.readouterr().out
    assert "Rail weekday trips: National Rail 1, tube 1" in output
    assert "Wrote 4 stop times" in output


def test_main_rail_timetable_error_returns_exit_code_2(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Return exit code 2 for corrupt zip, missing files, and bad merge input."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    corrupt = tmp_path / "bad.zip"
    corrupt.write_bytes(b"corrupt")
    out = tmp_path / "stop_times.parquet"

    exit_code = cli.main(
        [
            "rail",
            "timetable",
            "--archive",
            str(corrupt),
            "--weekday",
            "2027-01-19",
            "--saturday",
            "2027-01-23",
            "--out",
            str(out),
        ]
    )

    assert exit_code == 2
    assert "error: " in capsys.readouterr().err
    assert not out.exists()

    with pytest.raises(SystemExit) as exc_info:
        cli.main(
            [
                "rail",
                "timetable",
                "--archive",
                str(corrupt),
                "--weekday",
                "20270119",
                "--saturday",
                "2027-01-23",
                "--out",
                str(out),
            ]
        )
    assert exc_info.value.code == 2

    # Missing --merge-with file and --out overwriting --archive both return 2.
    valid_mca = tmp_path / "tiny.MCA"
    valid_msn = tmp_path / "tiny.MSN"
    valid_mca.write_text("", encoding="utf-8")
    valid_msn.write_text("", encoding="utf-8")
    assert (
        cli.main(
            [
                "rail",
                "timetable",
                "--archive",
                str(valid_mca),
                "--msn",
                str(valid_msn),
                "--weekday",
                "2027-01-19",
                "--saturday",
                "2027-01-23",
                "--out",
                str(valid_mca),
            ]
        )
        == 2
    )
    assert "overwrite the archive" in capsys.readouterr().err

    monkeypatch.setattr(
        cif,
        "build_rail_stop_times",
        lambda *_args, **_kwargs: pl.DataFrame(schema=STOP_TIMES_SCHEMA),
    )
    assert (
        cli.main(
            [
                "rail",
                "timetable",
                "--archive",
                str(valid_mca),
                "--weekday",
                "2027-01-19",
                "--saturday",
                "2027-01-23",
                "--merge-with",
                str(tmp_path / "missing.parquet"),
                "--out",
                str(out),
            ]
        )
        == 2
    )
    assert "Merge file does not exist" in capsys.readouterr().err
