"""Tests for the delays.bin (LCMD v1) builder and TfL reliability ETL."""

import json
import struct
from dataclasses import replace
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

import polars as pl
import pytest

from commute_etl import cli, delays, hsp, hsp_delays
from commute_etl.delays import (
    DELAYS_HEADER_SIZE,
    DELAYS_MAGIC,
    MAX_CANCEL_BPS,
    WINDOW_ALL,
    WINDOW_SATURDAY_LATE,
    WINDOW_WEEKDAY_AM,
    WINDOW_WEEKDAY_PM,
    DelayProfile,
    build_tfl_delays,
    fit_ejt_quantiles,
    load_delay_profiles,
    load_ejt_profiles,
    load_tfl_operated_pct,
    load_tfl_service_status_profiles,
    normalize_line_name,
    parse_delays_binary,
    serialize_delays,
)
from commute_etl.tfl import ARRIVAL_SCHEMA, STATUS_SCHEMA


def _make_status_frame(
    *,
    line_id: str,
    line_name: str,
    start_utc: datetime,
    severities: list[int],
    step_mins: int = 1,
) -> pl.DataFrame:
    """Create a STATUS_SCHEMA DataFrame with one poll per severity entry."""
    rows = [
        {
            "polled_at_utc": start_utc + timedelta(minutes=i * step_mins),
            "line_id": line_id,
            "line_name": line_name,
            "mode_name": "tube" if line_id != "dlr" else "dlr",
            "severity_code": sev,
            "severity_desc": "Good Service" if sev == 10 else "Disrupted",
            "reason": None if sev == 10 else "Signal failure",
        }
        for i, sev in enumerate(severities)
    ]
    return pl.DataFrame(rows, schema=STATUS_SCHEMA)


def _make_arrivals_frame(
    *,
    line_id: str,
    stop_point_id: str,
    platform_name: str,
    start_utc: datetime,
    headway_batches: list[list[int]],
) -> pl.DataFrame:
    """Build an ARRIVAL_SCHEMA DataFrame from per-poll wait-time lists."""
    rows: list[dict[str, Any]] = []
    for poll_idx, times in enumerate(headway_batches):
        polled_at = start_utc + timedelta(minutes=poll_idx)
        for train_idx, tts in enumerate(times):
            rows.append(
                {
                    "polled_at_utc": polled_at,
                    "hub_key": "victoria",
                    "stop_point_id": stop_point_id,
                    "line_id": line_id,
                    "mode_name": "tube",
                    "direction": "inbound",
                    "destination_naptan_id": "940GZZLUVIC",
                    "destination_name": "Brixton",
                    "platform_name": platform_name,
                    "vehicle_id": f"v-{poll_idx}-{train_idx}",
                    "expected_arrival_utc": polled_at + timedelta(seconds=tts),
                    "time_to_station_s": tts,
                }
            )
    return pl.DataFrame(rows, schema=ARRIVAL_SCHEMA)


def test_serialize_and_parse_empty_delays_binary() -> None:
    """Round-trip an empty LCMD v1 payload with exact 12-byte header."""
    raw = serialize_delays([])
    assert raw == b"LCMD\x01\x00\x00\x00\x00\x00\x00\x00"
    assert len(raw) == DELAYS_HEADER_SIZE

    parsed = parse_delays_binary(raw)
    assert parsed.flags == 0
    assert parsed.num_profiles == 0
    assert parsed.p_cancel_bps == ()
    assert parsed.delay_quantiles_s == ()


def test_serialize_matches_router_core_lcmd_v1_layout() -> None:
    """Produce exact LCMD v1 byte layout matching router-core snapshot.rs."""
    profiles = [
        DelayProfile(
            key="Victoria:all",
            line="Victoria",
            window_mask=WINDOW_ALL,
            p_cancel_bps=30,
            delay_quantiles_s=(-30, 0, 30, 45, 60, 90, 120, 180, 300),
            source="ejt",
        ),
        DelayProfile(
            key="Piccadilly:all",
            line="Piccadilly",
            window_mask=WINDOW_ALL,
            p_cancel_bps=MAX_CANCEL_BPS,
            delay_quantiles_s=(-32768, -60, 0, 60, 120, 240, 480, 960, 32767),
            source="ejt",
        ),
    ]

    raw = serialize_delays(profiles)
    assert len(raw) == 12 + 20 * len(profiles)

    expected = (
        struct.pack("<4sHHI", DELAYS_MAGIC, 1, 0, 2)
        + struct.pack("<2H", 30, 10000)
        + struct.pack(
            "<18h",
            -30,
            0,
            30,
            45,
            60,
            90,
            120,
            180,
            300,
            -32768,
            -60,
            0,
            60,
            120,
            240,
            480,
            960,
            32767,
        )
    )
    assert raw == expected

    parsed = parse_delays_binary(raw)
    assert parsed.flags == 0
    assert parsed.num_profiles == 2
    assert parsed.p_cancel_bps == (30, 10000)
    assert parsed.delay_quantiles_s == (
        (-30, 0, 30, 45, 60, 90, 120, 180, 300),
        (-32768, -60, 0, 60, 120, 240, 480, 960, 32767),
    )


def test_lcmd_v1_matches_rust_shared_golden_file() -> None:
    """Verify Python LCMD v1 encode/decode matches the Rust golden file."""
    golden = Path(__file__).parents[2] / "engine/router-core/tests/golden/delays_v1.bin"
    golden_bytes = golden.read_bytes()
    profiles = [
        DelayProfile(
            key="Golden0:all",
            line="Golden0",
            window_mask=WINDOW_ALL,
            p_cancel_bps=0,
            delay_quantiles_s=(-45, -15, 0, 15, 30, 60, 120, 240, 480),
            source="ejt",
        ),
        DelayProfile(
            key="Golden1:weekday_am",
            line="Golden1",
            window_mask=WINDOW_WEEKDAY_AM,
            p_cancel_bps=425,
            delay_quantiles_s=(-120, 0, 30, 90, 180, 300, 540, 900, 1800),
            source="live",
        ),
    ]

    parsed = parse_delays_binary(golden_bytes)
    assert parsed.flags == 0
    assert parsed.num_profiles == 2
    assert parsed.p_cancel_bps == (0, 425)
    assert parsed.delay_quantiles_s == (
        (-45, -15, 0, 15, 30, 60, 120, 240, 480),
        (-120, 0, 30, 90, 180, 300, 540, 900, 1800),
    )
    assert serialize_delays(profiles) == golden_bytes


@pytest.mark.parametrize(
    ("p_cancel_bps", "quantiles", "match"),
    [
        (-1, (0, 0, 0, 0, 0, 0, 0, 0, 0), "out of range"),
        (10_001, (0, 0, 0, 0, 0, 0, 0, 0, 0), "out of range"),
        (100, (0, 0, 0, 0, 0, 0, 0, 0), "must have 9 entries"),
        (100, (0, 0, 0, 0, 0, 0, 0, 0, 0, 0), "must have 9 entries"),
        (100, (-32769, 0, 0, 0, 0, 0, 0, 0, 0), "out of range"),
        (100, (0, 0, 0, 0, 0, 0, 0, 0, 32768), "out of range"),
        (100, (0, 10, 20, 15, 30, 40, 50, 60, 70), "not monotonic"),
    ],
)
def test_serialize_delays_rejects_invalid_profiles(
    p_cancel_bps: int, quantiles: tuple[int, ...], match: str
) -> None:
    """Reject out-of-range or non-monotonic profiles before encoding."""
    bad = DelayProfile(
        key="Victoria:all",
        line="Victoria",
        window_mask=0,
        p_cancel_bps=p_cancel_bps,
        delay_quantiles_s=quantiles,
        source="ejt",
    )
    with pytest.raises(ValueError, match=match):
        serialize_delays([bad])


@pytest.mark.parametrize(
    ("raw", "match"),
    [
        (b"LCMD\x01\x00", "Truncated LCMD header"),
        (b"LCMX\x01\x00\x00\x00\x00\x00\x00\x00", "Invalid LCMD magic"),
        (b"LCMD\x02\x00\x00\x00\x00\x00\x00\x00", "Unsupported LCMD version"),
        (b"LCMD\x01\x00\x01\x00\x00\x00\x00\x00", "Unsupported LCMD flags"),
        (b"LCMD\x01\x00\x00\x00\x01\x00\x00\x00" + b"\x00" * 19, "length mismatch"),
        (b"LCMD\x01\x00\x00\x00\x00\x00\x00\x00\x00", "length mismatch"),
        (
            struct.pack("<4sHHI", b"LCMD", 1, 0, 1)
            + struct.pack("<H", 10_001)
            + struct.pack("<9h", 0, 0, 0, 0, 0, 0, 0, 0, 0),
            "exceeds 10000",
        ),
        (
            struct.pack("<4sHHI", b"LCMD", 1, 0, 1)
            + struct.pack("<H", 50)
            + struct.pack("<9h", 0, 10, 30, 20, 40, 50, 60, 70, 80),
            "not monotonic",
        ),
    ],
)
def test_parse_delays_binary_rejects_corrupt_payloads(raw: bytes, match: str) -> None:
    """Reject corrupt headers, lengths, cancel bps, and non-monotonic tails."""
    with pytest.raises(ValueError, match=match):
        parse_delays_binary(raw)


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("Bakerloo", "Bakerloo"),
        ("Bakerloo line", "Bakerloo"),
        ("  CENTRAL   LINE ", "Central"),
        ("Circle line", "Circle"),
        ("District", "District"),
        ("DLR", "DLR"),
        ("Docklands Light Railway", "DLR"),
        ("H&C", "Hammersmith & City"),
        ("H & C line", "Hammersmith & City"),
        ("Hammersmith and City", "Hammersmith & City"),
        ("hammersmith-city", "Hammersmith & City"),
        ("Jubilee Line", "Jubilee"),
        ("Met line", "Metropolitan"),
        ("Northern", "Northern"),
        ("Piccadilly line", "Piccadilly"),
        ("Victoria", "Victoria"),
        ("W&C", "Waterloo & City"),
        ("Waterloo and City line", "Waterloo & City"),
        ("waterloo-city", "Waterloo & City"),
        ("overground", "Overground"),
        ("Overground", "Overground"),
        ("London Overground", "Overground"),
        ("london-overground", "Overground"),
        ("London Overground line", "Overground"),
    ],
)
def test_normalize_line_name(raw: str, expected: str) -> None:
    """Normalise TfL line aliases to canonical transxchange.py line names."""
    assert normalize_line_name(raw) == expected


def test_normalize_line_name_rejects_blank() -> None:
    """Reject blank or suffix-only line names."""
    with pytest.raises(ValueError, match="must not be empty"):
        normalize_line_name("   ")
    with pytest.raises(ValueError, match="must not be empty"):
        normalize_line_name("line")


def test_fit_ejt_quantiles_properties() -> None:
    """Produce monotonic right-skewed quantiles scaling with EJT."""
    assert fit_ejt_quantiles(0.0) == (0,) * 9

    low = fit_ejt_quantiles(2.5)
    high = fit_ejt_quantiles(6.0)

    assert len(low) == 9
    assert list(low) == sorted(low)
    assert low[0] < low[2] < low[6] < low[8]
    # Right-skewed: median < mean (150 s) < P90.
    assert low[2] < 150 < low[6]
    # Higher EJT strictly shifts median and P90 upward.
    assert high[2] > low[2]
    assert high[6] > low[6]

    with pytest.raises(ValueError, match="finite and >= 0"):
        fit_ejt_quantiles(-0.5)
    with pytest.raises(ValueError, match="finite and >= 0"):
        fit_ejt_quantiles(float("nan"))


def test_ejt_csv_and_parquet_ingestion_and_multi_period_aggregation(
    tmp_path: Path,
) -> None:
    """Ingest EJT CSV and Parquet, aggregating recent periods via median."""
    csv_path = tmp_path / "ejt.csv"
    csv_path.write_text(
        "Line Name,Financial Year,Period,Average Excess Journey Time,"
        "Pct Scheduled Operated\n"
        "Victoria line,2023/24,P01,9.0,85.0%\n"
        "Victoria,2025/26,P02,2.0,98.5%\n"
        "Victoria line,2025/26,P10,3.0,97.5%\n"
        "H&C,2025/26,P02,5.0,94.0%\n"
        "Hammersmith and City,2025/26,P10,7.0,92.0%\n"
        "Docklands Light Railway,2025/26,P10,2.5,\n",
        encoding="utf-8",
    )

    # Keep 2 recent periods so Victoria drops the stale 2023/24 P01 outlier.
    profiles = load_ejt_profiles(csv_path, recent_periods=2)
    assert sorted(profiles) == ["DLR", "Hammersmith & City", "Victoria"]

    victoria = profiles["Victoria"]
    assert victoria.window_mask == WINDOW_ALL
    assert victoria.source == "ejt"
    # Median of 2.0 and 3.0 is 2.5 mins; median operated is 98.0% -> 200 bps.
    assert victoria.p_cancel_bps == 200
    assert victoria.delay_quantiles_s == fit_ejt_quantiles(2.5)

    hc = profiles["Hammersmith & City"]
    # Median of 5.0 and 7.0 is 6.0 mins; median operated is 93.0% -> 700 bps.
    assert hc.p_cancel_bps == 700
    assert hc.delay_quantiles_s == fit_ejt_quantiles(6.0)

    dlr = profiles["DLR"]
    # Operated pct missing -> conservative EJT-based fallback (> 0).
    assert dlr.p_cancel_bps > 0
    assert dlr.delay_quantiles_s == fit_ejt_quantiles(2.5)

    # Parquet with the same data produces identical delays.bin bytes.
    pq_path = tmp_path / "ejt.parquet"
    pl.read_csv(csv_path).write_parquet(pq_path)
    out_csv = tmp_path / "from_csv.bin"
    out_pq = tmp_path / "from_pq.bin"
    build_tfl_delays(out_path=out_csv, ejt_path=csv_path, recent_ejt_periods=2)
    build_tfl_delays(out_path=out_pq, ejt_path=pq_path, recent_ejt_periods=2)
    assert out_csv.read_bytes() == out_pq.read_bytes()


@pytest.mark.parametrize(
    ("csv_text", "match"),
    [
        ("", "Could not read"),
        ("line,ejt_mins\n", "is empty"),
        ("wrong_col,ejt_mins\nVictoria,2.5\n", "missing a line column"),
        ("line,wrong_metric\nVictoria,2.5\n", "missing an EJT column"),
        ("line,ejt_mins\n,2.5\n", "missing line name"),
        ("line,ejt_mins\nVictoria,-1.0\n", "negative EJT"),
        ("line,ejt_mins\nVictoria,abc\n", "Invalid numeric"),
        ("line,ejt_mins,operated_pct\nVictoria,2.5,105.0\n", "out of \\[0, 100\\]"),
        ("line,ejt_mins,operated_pct\nVictoria,2.5,-2.0\n", "out of \\[0, 100\\]"),
    ],
)
def test_ejt_invalid_inputs_raise_value_error(
    tmp_path: Path, csv_text: str, match: str
) -> None:
    """Reject malformed, empty, or out-of-range EJT tables cleanly."""
    bad_csv = tmp_path / "bad.csv"
    bad_csv.write_text(csv_text, encoding="utf-8")
    with pytest.raises(ValueError, match=match):
        load_ejt_profiles(bad_csv)


def test_live_tfl_statuses_and_arrivals_with_ejt_fallback(
    tmp_path: Path,
) -> None:
    """Override EJT only where live (line, window) meets --min-live-samples."""
    ejt_csv = tmp_path / "ejt.csv"
    ejt_csv.write_text(
        "line,ejt_mins,operated_pct\nVictoria,2.5,98.0\nCentral,5.0,95.0\n",
        encoding="utf-8",
    )

    # Nested Hive-partitioned directories matching the R2 layout of daily files.
    statuses_dir = tmp_path / "statuses" / "dt=2026-04-06"
    statuses_dir.mkdir(parents=True)
    arrivals_dir = tmp_path / "arrivals" / "dt=2026-04-06"
    arrivals_dir.mkdir(parents=True)

    # 2026-04-06 is Monday in BST (UTC+1): 07:00 UTC = 08:00 BST (Weekday AM).
    am_start = datetime(2026, 4, 6, 7, 0, tzinfo=UTC)
    # 16:30 UTC = 17:30 BST (Weekday PM).
    pm_start = datetime(2026, 4, 6, 16, 30, tzinfo=UTC)
    # 2026-04-12 00:30 UTC = Sunday 01:30 BST (Saturday Late window).
    sat_late_start = datetime(2026, 4, 12, 0, 30, tzinfo=UTC)

    # Victoria AM: 60 polls (40 Good Service, 10 Minor, 10 Severe) -> >= 50.
    vic_am_sevs = [10] * 40 + [9] * 10 + [6] * 10
    # Add a duplicate severity-10 row at the first timestamp to verify that
    # duplicate rows at the same timestamp are not overcounted.
    vic_am_df = pl.concat(
        [
            _make_status_frame(
                line_id="victoria",
                line_name="Victoria",
                start_utc=am_start,
                severities=vic_am_sevs,
            ),
            _make_status_frame(
                line_id="victoria",
                line_name="Victoria",
                start_utc=am_start,
                severities=[10],
            ),
        ]
    )
    # Victoria PM: only 10 polls -> below threshold 50, must fall back to EJT.
    vic_pm_df = _make_status_frame(
        line_id="victoria",
        line_name="Victoria",
        start_utc=pm_start,
        severities=[6] * 10,
    )
    # Central Saturday late: 55 polls -> meets threshold 50.
    cen_sat_df = _make_status_frame(
        line_id="central",
        line_name="Central",
        start_utc=sat_late_start,
        severities=[10] * 50 + [3] * 5,
    )
    pl.concat([vic_am_df, vic_pm_df]).write_parquet(statuses_dir / "weekday.parquet")
    cen_sat_df.write_parquet(statuses_dir / "sat_late.parquet")

    # Victoria AM arrivals: 30 polls with 3 trains each -> 60 headway samples.
    # Headways alternate between 120 s (baseline) and 240 s (+120 s excess).
    batches = [[60, 180, 420] for _ in range(30)]
    vic_arrivals = _make_arrivals_frame(
        line_id="victoria",
        stop_point_id="940GZZLUVIC",
        platform_name="Northbound - Platform 3",
        start_utc=am_start,
        headway_batches=batches,
    )
    vic_arrivals.write_parquet(arrivals_dir / "070000.parquet")

    out_bin = tmp_path / "delays.bin"
    profiles_pq = tmp_path / "profiles.parquet"
    result = build_tfl_delays(
        out_path=out_bin,
        ejt_path=ejt_csv,
        tfl_statuses_path=tmp_path / "statuses",
        tfl_arrivals_path=tmp_path / "arrivals",
        profiles_out_path=profiles_pq,
        min_live_samples=50,
    )

    by_key = {(p.line, p.window_mask): p for p in result.profiles}
    assert set(by_key) == {
        ("Central", WINDOW_ALL),
        ("Central", WINDOW_SATURDAY_LATE),
        ("Victoria", WINDOW_ALL),
        ("Victoria", WINDOW_WEEKDAY_AM),
    }
    # Victoria PM did not reach 50 samples, so no live PM profile was emitted.
    assert ("Victoria", WINDOW_WEEKDAY_PM) not in by_key

    assert by_key["Victoria", WINDOW_ALL].source == "ejt"
    assert by_key["Central", WINDOW_ALL].source == "ejt"

    vic_live = by_key["Victoria", WINDOW_WEEKDAY_AM]
    assert vic_live.source == "live"
    # Empirical status cancel rate: (10*0.03 + 10*0.15) / 60 * 10000 = 300 bps.
    assert vic_live.p_cancel_bps == 300
    # Combines arrival headway excess (120 s median) with Severe tail (900 s).
    assert vic_live.delay_quantiles_s[2] >= 60
    assert vic_live.delay_quantiles_s[6] == 900

    cen_live = by_key["Central", WINDOW_SATURDAY_LATE]
    assert cen_live.source == "live"
    # 5 Part Suspended (0.5 weight) out of 55 polls -> 455 bps.
    assert cen_live.p_cancel_bps == round((5 * 0.5 / 55) * 10_000)

    # Verify binary and Parquet profiles match.
    parsed = parse_delays_binary(out_bin.read_bytes())
    assert parsed.num_profiles == len(result.profiles)
    prof_df = pl.read_parquet(profiles_pq)
    assert prof_df.columns == [
        "profile_id",
        "line",
        "window_mask",
        "p_cancel_bps",
        "p50_s",
        "p90_s",
        "source",
    ]
    assert prof_df.height == 4
    assert prof_df["source"].to_list().count("live") == 2
    assert prof_df["source"].to_list().count("ejt") == 2


def test_live_arrivals_only_without_ejt_or_statuses(tmp_path: Path) -> None:
    """Support arrivals-only input when headway samples meet threshold."""
    arrivals_path = tmp_path / "arrivals.parquet"
    am_start = datetime(2026, 1, 12, 8, 0, tzinfo=UTC)
    # 25 polls with 3 trains each -> 50 headways, with >900 s tail excess.
    batches = [[30, 150, 270] for _ in range(15)] + [[30, 210, 1320] for _ in range(10)]
    _make_arrivals_frame(
        line_id="piccadilly",
        stop_point_id="940GZZLUPCC",
        platform_name="Eastbound",
        start_utc=am_start,
        headway_batches=batches,
    ).write_parquet(arrivals_path)

    out_bin = tmp_path / "delays.bin"
    result = build_tfl_delays(
        out_path=out_bin,
        tfl_arrivals_path=arrivals_path,
        min_live_samples=50,
    )
    assert len(result.profiles) == 1
    profile = result.profiles[0]
    assert profile.line == "Piccadilly"
    assert profile.window_mask == WINDOW_WEEKDAY_AM
    assert profile.source == "live"
    assert profile.p_cancel_bps > 0
    assert profile.delay_quantiles_s[6] > profile.delay_quantiles_s[2]


def test_live_arrivals_with_ejt_uses_ejt_cancel_rate_and_live_quantiles(
    tmp_path: Path,
) -> None:
    """Use EJT cancel rate with live arrival quantiles without statuses."""
    ejt_csv = tmp_path / "ejt.csv"
    # 96.5% scheduled operated -> 350 bps cancel rate.
    ejt_csv.write_text(
        "line,ejt_mins,operated_pct\nPiccadilly,3.0,96.5\n",
        encoding="utf-8",
    )

    arrivals_path = tmp_path / "arrivals.parquet"
    am_start = datetime(2026, 1, 12, 8, 0, tzinfo=UTC)
    # 25 polls with 3 trains each -> 50 headways (10 severe >= 900 s excess,
    # giving arrival fallback_cancel_bps = 1000 != 350 from EJT).
    batches = [[30, 150, 270] for _ in range(15)] + [[30, 210, 1320] for _ in range(10)]
    _make_arrivals_frame(
        line_id="piccadilly",
        stop_point_id="940GZZLUPCC",
        platform_name="Eastbound",
        start_utc=am_start,
        headway_batches=batches,
    ).write_parquet(arrivals_path)

    arrival_stats = delays._load_live_arrival_stats(
        [arrivals_path], min_live_samples=50
    )["Piccadilly", WINDOW_WEEKDAY_AM]

    result = build_tfl_delays(
        out_path=tmp_path / "delays.bin",
        ejt_path=ejt_csv,
        tfl_arrivals_path=arrivals_path,
        min_live_samples=50,
    )
    by_key = {(p.line, p.window_mask): p for p in result.profiles}
    assert set(by_key) == {
        ("Piccadilly", WINDOW_ALL),
        ("Piccadilly", WINDOW_WEEKDAY_AM),
    }

    ejt_profile = by_key["Piccadilly", WINDOW_ALL]
    live_profile = by_key["Piccadilly", WINDOW_WEEKDAY_AM]
    assert ejt_profile.source == "ejt"
    assert ejt_profile.p_cancel_bps == 350
    assert arrival_stats.fallback_cancel_bps != ejt_profile.p_cancel_bps

    assert live_profile.source == "live"
    assert live_profile.p_cancel_bps == ejt_profile.p_cancel_bps
    assert live_profile.delay_quantiles_s == arrival_stats.quantiles_s
    assert live_profile.delay_quantiles_s != ejt_profile.delay_quantiles_s


def test_cli_delays_help_and_build_json_profiles(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Print help for `delays` and build binary + JSON profiles via CLI."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)

    assert cli.main(["delays"]) == 0
    assert "build" in capsys.readouterr().out

    ejt_csv = tmp_path / "ejt.csv"
    ejt_csv.write_text(
        "line,ejt_mins,operated_pct\nVictoria,2.5,98.5\nDLR,3.0,97.5\n",
        encoding="utf-8",
    )
    out_bin = tmp_path / "delays.bin"
    profiles_json = tmp_path / "profiles.json"

    exit_code = cli.main(
        [
            "delays",
            "build",
            "--ejt",
            str(ejt_csv),
            "--out",
            str(out_bin),
            "--profiles-out",
            str(profiles_json),
        ]
    )
    assert exit_code == 0
    stdout = capsys.readouterr().out
    assert "2 profiles (2 ejt, 0 live, 52 bytes)" in stdout
    assert str(profiles_json) in stdout

    records = json.loads(profiles_json.read_text(encoding="utf-8"))
    assert len(records) == 2
    assert records[0]["line"] == "DLR"
    assert records[1]["line"] == "Victoria"
    loaded = load_delay_profiles(profiles_json)
    assert loaded == {("DLR", 0): 0, ("Victoria", 0): 1}


def test_build_tfl_delays_atomic_staging_and_path_collision_guards(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Keep existing files untouched if path checks or staged writes fail."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    ejt_csv = tmp_path / "ejt.csv"
    ejt_csv.write_text("line,ejt_mins\nVictoria,2.5\n", encoding="utf-8")
    out_bin = tmp_path / "delays.bin"
    out_profiles = tmp_path / "profiles.parquet"
    out_bin.write_bytes(b"old-delays")
    out_profiles.write_bytes(b"old-profiles")

    # Colliding output and input path is rejected before modifying anything.
    assert (
        cli.main(
            [
                "delays",
                "build",
                "--ejt",
                str(ejt_csv),
                "--out",
                str(ejt_csv),
            ]
        )
        == 2
    )
    assert "overwrite an input file" in capsys.readouterr().err

    # Colliding --out and --profiles-out is rejected.
    assert (
        cli.main(
            [
                "delays",
                "build",
                "--ejt",
                str(ejt_csv),
                "--out",
                str(out_profiles),
                "--profiles-out",
                str(out_profiles),
            ]
        )
        == 2
    )
    assert "must be different files" in capsys.readouterr().err

    # Failure while writing profiles leaves both existing outputs unchanged.
    def fail_write(*_args: Any, **_kwargs: Any) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(delays, "_write_profiles_file", fail_write)
    assert (
        cli.main(
            [
                "delays",
                "build",
                "--ejt",
                str(ejt_csv),
                "--out",
                str(out_bin),
                "--profiles-out",
                str(out_profiles),
            ]
        )
        == 2
    )
    assert "disk full" in capsys.readouterr().err
    assert out_bin.read_bytes() == b"old-delays"
    assert out_profiles.read_bytes() == b"old-profiles"


def test_live_status_severity_alias_and_single_arrival_fallback(
    tmp_path: Path,
) -> None:
    """Accept `status_severity` alias and single-train arrival polls."""
    statuses_pq = tmp_path / "statuses_alias.parquet"
    am_start = datetime(2026, 1, 12, 8, 0, tzinfo=UTC)
    pl.DataFrame(
        [
            {
                "polled_at_utc": am_start + timedelta(minutes=i),
                "line_name": "Jubilee",
                "status_severity": 10 if i < 16 else 6,
            }
            for i in range(20)
        ]
    ).write_parquet(statuses_pq)

    arrivals_pq = tmp_path / "single_arrivals.parquet"
    _make_arrivals_frame(
        line_id="jubilee",
        stop_point_id="940GZZLUCYF",
        platform_name="Westbound",
        start_utc=am_start,
        headway_batches=[[60 + (i % 5) * 60] for i in range(20)],
    ).write_parquet(arrivals_pq)

    out_bin = tmp_path / "delays.bin"
    result = build_tfl_delays(
        out_path=out_bin,
        tfl_statuses_path=statuses_pq,
        tfl_arrivals_path=arrivals_pq,
        min_live_samples=20,
    )
    assert len(result.profiles) == 1
    jubilee = result.profiles[0]
    assert jubilee.line == "Jubilee"
    assert jubilee.window_mask == WINDOW_WEEKDAY_AM
    assert jubilee.source == "live"
    assert jubilee.p_cancel_bps == round((4 * 0.15 / 20) * 10_000)
    assert jubilee.delay_quantiles_s[2] > 0
    assert jubilee.delay_quantiles_s[6] == 900


def test_build_tfl_delays_validation_errors(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Reject missing sources, bad thresholds, and empty live results."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    out_bin = tmp_path / "delays.bin"

    assert cli.main(["delays", "build", "--out", str(out_bin)]) == 2
    assert "Provide at least one" in capsys.readouterr().err

    statuses_pq = tmp_path / "statuses.parquet"
    _make_status_frame(
        line_id="victoria",
        line_name="Victoria",
        start_utc=datetime(2026, 1, 12, 8, 0, tzinfo=UTC),
        severities=[10] * 5,
    ).write_parquet(statuses_pq)

    assert (
        cli.main(
            [
                "delays",
                "build",
                "--tfl-statuses",
                str(statuses_pq),
                "--min-live-samples",
                "0",
                "--out",
                str(out_bin),
            ]
        )
        == 2
    )
    assert "min_live_samples must be >= 1" in capsys.readouterr().err

    assert (
        cli.main(
            [
                "delays",
                "build",
                "--tfl-statuses",
                str(statuses_pq),
                "--min-live-samples",
                "50",
                "--out",
                str(out_bin),
            ]
        )
        == 2
    )
    assert "No delay profiles produced" in capsys.readouterr().err


def test_load_delay_profiles_rejects_invalid_and_conflicting_entries(
    tmp_path: Path,
) -> None:
    """Reject sentinel IDs, missing fields, and conflicting duplicate keys."""
    sentinel_json = tmp_path / "sentinel.json"
    sentinel_json.write_text(
        '[{"profile_id": 65535, "line": "Victoria", "window_mask": 0}]\n',
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="out of range"):
        load_delay_profiles(sentinel_json)

    conflict_json = tmp_path / "conflict.json"
    conflict_json.write_text(
        "["
        '{"profile_id": 0, "line": "Victoria", "window_mask": 0},'
        '{"profile_id": 1, "line": "Victoria line", "window_mask": 0}'
        "]\n",
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="Conflicting profile_id"):
        load_delay_profiles(conflict_json)


def test_service_closed_polls_are_skipped_in_saturday_late_window(
    tmp_path: Path,
) -> None:
    """Skip severity 20 ('Service Closed') so overnight closures keep EJT."""
    ejt_csv = tmp_path / "ejt.csv"
    ejt_csv.write_text(
        "line,ejt_mins,operated_pct\nBakerloo,4.0,96.0\nCentral,5.0,95.0\n",
        encoding="utf-8",
    )

    # Sunday 00:30 UTC = 01:30 BST (WINDOW_SATURDAY_LATE).
    sat_late = datetime(2026, 4, 12, 0, 30, tzinfo=UTC)
    # Bakerloo is closed overnight (non-Night Tube): 60 polls of code 20 must
    # be skipped completely so EJT is not overridden by a zero-delay profile.
    bakerloo_closed = _make_status_frame(
        line_id="bakerloo",
        line_name="Bakerloo",
        start_utc=sat_late,
        severities=[20] * 60,
    )
    # Central has 50 operating polls (40 Good Service, 10 Severe Delays) plus
    # 30 closed polls at distinct timestamps: closed polls must not dilute the
    # disruption rate (10 * 0.15 / 50 = 300 bps, not / 80).
    central_mixed = _make_status_frame(
        line_id="central",
        line_name="Central",
        start_utc=sat_late,
        severities=[10] * 40 + [6] * 10 + [20] * 30,
    )
    statuses_pq = tmp_path / "sat_late_statuses.parquet"
    pl.concat([bakerloo_closed, central_mixed]).write_parquet(statuses_pq)

    result = build_tfl_delays(
        out_path=tmp_path / "delays.bin",
        ejt_path=ejt_csv,
        tfl_statuses_path=statuses_pq,
        min_live_samples=50,
    )
    by_key = {(p.line, p.window_mask): p for p in result.profiles}

    assert ("Bakerloo", WINDOW_SATURDAY_LATE) not in by_key
    assert by_key["Bakerloo", WINDOW_ALL].source == "ejt"
    assert ("Central", WINDOW_SATURDAY_LATE) in by_key
    central_live = by_key["Central", WINDOW_SATURDAY_LATE]
    assert central_live.source == "live"
    assert central_live.p_cancel_bps == round((10 * 0.15 / 50) * MAX_CANCEL_BPS)


def test_disruption_severity_codes_above_ten_are_mapped_explicitly(
    tmp_path: Path,
) -> None:
    """Map TfL codes 11 ('Part Closed') and 16 ('Not Running') as disruptions."""
    assert delays._severity_impact(11) == (0.50, 1200)
    assert delays._severity_impact(16) == (1.00, 1800)
    assert delays._severity_impact(10) == (0.0, 0)
    assert delays._severity_impact(18) == (0.0, 0)
    assert delays._severity_impact(19) == (0.0, 0)

    am_start = datetime(2026, 1, 12, 8, 0, tzinfo=UTC)
    # 40 polls: 30 Good Service (10), 5 Part Closed (11), 5 Not Running (16).
    statuses_pq = tmp_path / "high_codes.parquet"
    _make_status_frame(
        line_id="district",
        line_name="District",
        start_utc=am_start,
        severities=[10] * 30 + [11] * 5 + [16] * 5,
    ).write_parquet(statuses_pq)

    result = build_tfl_delays(
        out_path=tmp_path / "delays.bin",
        tfl_statuses_path=statuses_pq,
        min_live_samples=40,
    )
    assert len(result.profiles) == 1
    district = result.profiles[0]
    assert district.line == "District"
    assert district.window_mask == WINDOW_WEEKDAY_AM
    # Cancel rate: (5 * 0.50 + 5 * 1.00) / 40 = 0.1875 -> 1875 bps.
    assert district.p_cancel_bps == 1875
    # Top 25% of polls are disrupted (P80 -> 1200 s, P90 -> 1800 s).
    assert district.delay_quantiles_s[5] == 1200
    assert district.delay_quantiles_s[6] == 1800


@pytest.mark.parametrize(
    ("first_sev", "second_sev", "expected_cancel_bps", "expected_delay_s"),
    [
        (0, 2, 10_000, 1800),
        (2, 0, 10_000, 1800),
        (0, 5, 5_000, 1200),
        (5, 0, 5_000, 1200),
        (10, 6, 1_500, 900),
        (6, 10, 1_500, 900),
        (10, 16, 10_000, 1800),
        (16, 10, 10_000, 1800),
    ],
)
def test_live_status_dedup_selects_highest_impact_regardless_of_order(
    tmp_path: Path,
    first_sev: int,
    second_sev: int,
    expected_cancel_bps: int,
    expected_delay_s: int,
) -> None:
    """Deduplicate same-poll statuses by highest impact, not numeric min."""
    am_start = datetime(2026, 1, 12, 8, 0, tzinfo=UTC)
    poll_count = 20
    first_df = _make_status_frame(
        line_id="northern",
        line_name="Northern",
        start_utc=am_start,
        severities=[first_sev] * poll_count,
    )
    second_df = _make_status_frame(
        line_id="northern",
        line_name="Northern",
        start_utc=am_start,
        severities=[second_sev] * poll_count,
    )
    statuses_pq = tmp_path / f"dedup_{first_sev}_{second_sev}.parquet"
    pl.concat([first_df, second_df]).write_parquet(statuses_pq)

    stats = delays._load_live_status_stats([statuses_pq])
    northern = stats["Northern", WINDOW_WEEKDAY_AM]
    assert northern.sample_count == poll_count
    assert northern.p_cancel_bps == expected_cancel_bps
    assert northern.quantiles_s == (expected_delay_s,) * 9


def test_live_arrivals_falls_back_to_waits_when_headways_below_threshold(
    tmp_path: Path,
) -> None:
    """Use wait-time fallback when headway count is below min_live_samples."""
    arrivals_pq = tmp_path / "sparse_headways.parquet"
    am_start = datetime(2026, 1, 12, 8, 0, tzinfo=UTC)
    # 1 multi-train poll (1 headway sample) plus 50 single-train polls
    # (51 wait samples total): the single headway must not shadow the waits.
    batches: list[list[int]] = [[60, 180]] + [[60 + (i % 5) * 60] for i in range(50)]
    _make_arrivals_frame(
        line_id="bakerloo",
        stop_point_id="940GZZLUBST",
        platform_name="Southbound",
        start_utc=am_start,
        headway_batches=batches,
    ).write_parquet(arrivals_pq)

    stats = delays._load_live_arrival_stats([arrivals_pq], min_live_samples=50)
    assert stats["Bakerloo", WINDOW_WEEKDAY_AM].sample_count == 51

    result = build_tfl_delays(
        out_path=tmp_path / "delays.bin",
        tfl_arrivals_path=arrivals_pq,
        min_live_samples=50,
    )
    assert len(result.profiles) == 1
    bakerloo = result.profiles[0]
    assert bakerloo.line == "Bakerloo"
    assert bakerloo.window_mask == WINDOW_WEEKDAY_AM
    assert bakerloo.source == "live"
    assert bakerloo.delay_quantiles_s[2] > 0


def test_ejt_csv_infers_schema_past_first_thousand_rows(tmp_path: Path) -> None:
    """Parse EJT CSVs whose column format changes after row 1000."""
    csv_path = tmp_path / "long_ejt.csv"
    lines = ["line,ejt_mins,operated_pct\n"]
    # First 1005 rows use plain numeric operated_pct; row 1006 adds a '%'.
    lines.extend("Victoria,2,98\n" for _ in range(1005))
    lines.append("Victoria,2.5,97.5%\n")
    csv_path.write_text("".join(lines), encoding="utf-8")

    profiles = load_ejt_profiles(csv_path)
    assert "Victoria" in profiles
    assert profiles["Victoria"].p_cancel_bps == 200


@pytest.mark.parametrize(
    ("timestamp", "expected_mask"),
    [
        # GMT (winter, UTC+0): Saturday late boundaries.
        (datetime(2026, 1, 17, 22, 29, tzinfo=UTC), WINDOW_ALL),
        (datetime(2026, 1, 17, 22, 30, tzinfo=UTC), WINDOW_SATURDAY_LATE),
        (datetime(2026, 1, 17, 23, 59, tzinfo=UTC), WINDOW_SATURDAY_LATE),
        (datetime(2026, 1, 18, 3, 0, tzinfo=UTC), WINDOW_SATURDAY_LATE),
        (datetime(2026, 1, 18, 3, 1, tzinfo=UTC), WINDOW_ALL),
        # GMT weekday AM, midday out-of-window, and PM boundaries.
        (datetime(2026, 1, 19, 5, 59, tzinfo=UTC), WINDOW_ALL),
        (datetime(2026, 1, 19, 6, 0, tzinfo=UTC), WINDOW_WEEKDAY_AM),
        (datetime(2026, 1, 19, 10, 0, tzinfo=UTC), WINDOW_WEEKDAY_AM),
        (datetime(2026, 1, 19, 10, 1, tzinfo=UTC), WINDOW_ALL),
        (datetime(2026, 1, 19, 12, 30, tzinfo=UTC), WINDOW_ALL),
        (datetime(2026, 1, 19, 15, 59, tzinfo=UTC), WINDOW_ALL),
        (datetime(2026, 1, 19, 16, 0, tzinfo=UTC), WINDOW_WEEKDAY_PM),
        (datetime(2026, 1, 19, 21, 0, tzinfo=UTC), WINDOW_WEEKDAY_PM),
        (datetime(2026, 1, 19, 21, 1, tzinfo=UTC), WINDOW_ALL),
        # BST (summer, UTC+1) boundaries shift by 1 hour relative to UTC.
        (datetime(2026, 6, 15, 4, 59, tzinfo=UTC), WINDOW_ALL),
        (datetime(2026, 6, 15, 5, 0, tzinfo=UTC), WINDOW_WEEKDAY_AM),
        (datetime(2026, 6, 15, 9, 0, tzinfo=UTC), WINDOW_WEEKDAY_AM),
        (datetime(2026, 6, 15, 9, 1, tzinfo=UTC), WINDOW_ALL),
        (datetime(2026, 6, 15, 11, 30, tzinfo=UTC), WINDOW_ALL),
        (datetime(2026, 6, 15, 15, 0, tzinfo=UTC), WINDOW_WEEKDAY_PM),
        (datetime(2026, 6, 15, 20, 0, tzinfo=UTC), WINDOW_WEEKDAY_PM),
        (datetime(2026, 6, 15, 20, 1, tzinfo=UTC), WINDOW_ALL),
        (datetime(2026, 6, 20, 21, 29, tzinfo=UTC), WINDOW_ALL),
        (datetime(2026, 6, 20, 21, 30, tzinfo=UTC), WINDOW_SATURDAY_LATE),
        (datetime(2026, 6, 20, 22, 59, tzinfo=UTC), WINDOW_SATURDAY_LATE),
        (datetime(2026, 6, 21, 2, 0, tzinfo=UTC), WINDOW_SATURDAY_LATE),
        (datetime(2026, 6, 21, 2, 1, tzinfo=UTC), WINDOW_ALL),
        # Spring-forward GMT -> BST night (2026-03-29 01:00 UTC -> 02:00 BST).
        (datetime(2026, 3, 29, 0, 59, tzinfo=UTC), WINDOW_SATURDAY_LATE),
        (datetime(2026, 3, 29, 1, 0, tzinfo=UTC), WINDOW_SATURDAY_LATE),
        (datetime(2026, 3, 29, 2, 0, tzinfo=UTC), WINDOW_SATURDAY_LATE),
        (datetime(2026, 3, 29, 2, 1, tzinfo=UTC), WINDOW_ALL),
        # Fall-back BST -> GMT night (2026-10-25 01:00 UTC -> 01:00 GMT).
        (datetime(2026, 10, 25, 0, 30, tzinfo=UTC), WINDOW_SATURDAY_LATE),
        (datetime(2026, 10, 25, 1, 30, tzinfo=UTC), WINDOW_SATURDAY_LATE),
        (datetime(2026, 10, 25, 3, 0, tzinfo=UTC), WINDOW_SATURDAY_LATE),
        (datetime(2026, 10, 25, 3, 1, tzinfo=UTC), WINDOW_ALL),
    ],
)
def test_timestamp_to_window_mask_boundaries(
    timestamp: datetime, expected_mask: int
) -> None:
    """Map UTC timestamps across GMT, BST, and DST transitions to windows."""
    assert delays._timestamp_to_window_mask(timestamp) == expected_mask


def test_live_loaders_filter_out_of_window_observations(tmp_path: Path) -> None:
    """Drop weekday midday polls from both live status and arrival loaders."""
    midday_start = datetime(2026, 1, 19, 12, 0, tzinfo=UTC)
    statuses_pq = tmp_path / "midday_statuses.parquet"
    _make_status_frame(
        line_id="victoria",
        line_name="Victoria",
        start_utc=midday_start,
        severities=[6] * 60,
    ).write_parquet(statuses_pq)

    arrivals_pq = tmp_path / "midday_arrivals.parquet"
    _make_arrivals_frame(
        line_id="victoria",
        stop_point_id="940GZZLUVIC",
        platform_name="Northbound",
        start_utc=midday_start,
        headway_batches=[[60, 180, 300] for _ in range(30)],
    ).write_parquet(arrivals_pq)

    assert delays._load_live_status_stats([statuses_pq]) == {}
    assert delays._load_live_arrival_stats([arrivals_pq], min_live_samples=50) == {}

    with pytest.raises(ValueError, match="No delay profiles produced"):
        build_tfl_delays(
            out_path=tmp_path / "delays.bin",
            tfl_statuses_path=statuses_pq,
            tfl_arrivals_path=arrivals_pq,
            min_live_samples=50,
        )


def test_tfl_service_status_csv_parquet_dir_and_combined_ch_expansion(
    tmp_path: Path,
) -> None:
    """Parse Service Status CSV/Parquet/dirs, expand C&H, and avoid double count."""
    status_dir = tmp_path / "service_status"
    status_dir.mkdir()

    # Single weekday (Mon 2026-01-05, GMT): AM 06:00-10:00 (240m),
    # PM 16:00-21:00 (300m).
    # Victoria AM: Minor Delays 07:00-09:00 overlapped by Severe 08:00-08:30.
    # Net: 120m Good, 90m Minor (0.03, 300s), 30m Severe (0.15, 900s).
    # Weighted cancel = (90*0.03 + 30*0.15) / 240 = 0.03 -> 300 bps.
    csv_path = status_dir / "part1.csv"
    csv_path.write_text(
        "Line,Start Date/Time,End Date/Time,Service Status,Status Message Details\n"
        "Victoria,05/01/2026 07:00:00,05/01/2026 09:00:00,Minor Delays,Signal fault\n"
        "Victoria,05/01/2026 08:00,05/01/2026 08:30,Severe Delays,Escalated\n"
        "C&H,2026-01-05 16:00:00,2026-01-05 18:30:00,Part Suspended,Track fault\n"
        "Circle & Hammersmith,2026-01-05 18:30:00,2026-01-05 19:00:00,"
        "Reduced Service,Recovery\n"
        # Reversed and malformed rows should be skipped cleanly.
        "Victoria,05/01/2026 09:00:00,05/01/2026 08:00:00,Suspended,Reversed\n"
        "Victoria,not-a-date,05/01/2026 09:30:00,Suspended,Malformed\n",
        encoding="utf-8",
    )

    # Second file (Parquet) with alternate column aliases and ISO-8601 UTC times.
    pq_path = status_dir / "part2.parquet"
    pl.DataFrame(
        [
            {
                "line_name": "H&C / Circle",
                "start_time": "2026-01-05T06:00:00Z",
                "end_time": "2026-01-05T07:00:00Z",
                "severity": "Planned Work",
            },
            {
                "line_name": "Circle and Hammersmith & City",
                "start_time": "2026-01-05T06:30:00Z",
                "end_time": "2026-01-05T07:00:00Z",
                "severity": "Not Running",
            },
            {
                "line_name": "Hammersmith & City and Circle",
                "start_time": "2026-01-05T09:00:00Z",
                "end_time": "2026-01-05T09:30:00Z",
                "severity": "Special Service",
            },
        ]
    ).write_parquet(pq_path)

    profiles = load_tfl_service_status_profiles(status_dir)
    assert ("Victoria", WINDOW_WEEKDAY_AM) in profiles
    assert ("Victoria", WINDOW_WEEKDAY_PM) in profiles
    assert ("Circle", WINDOW_WEEKDAY_AM) in profiles
    assert ("Hammersmith & City", WINDOW_WEEKDAY_AM) in profiles
    assert ("Circle", WINDOW_WEEKDAY_PM) in profiles
    assert ("Hammersmith & City", WINDOW_WEEKDAY_PM) in profiles
    # Monday-only span has no Saturday Late window.
    assert ("Victoria", WINDOW_SATURDAY_LATE) not in profiles

    vic_am = profiles["Victoria", WINDOW_WEEKDAY_AM]
    assert vic_am.source == "tfl_service_status"
    assert vic_am.p_cancel_bps == 300
    # 50% Good (0), 37.5% Minor (300), 12.5% Severe (900).
    assert vic_am.delay_quantiles_s == (0, 0, 0, 300, 300, 300, 900, 900, 900)

    vic_pm = profiles["Victoria", WINDOW_WEEKDAY_PM]
    assert vic_pm.p_cancel_bps == 0
    assert vic_pm.delay_quantiles_s == (0,) * 9

    # Circle and Hammersmith & City must get identical profiles from combined labels.
    assert (
        profiles["Circle", WINDOW_WEEKDAY_AM].p_cancel_bps
        == profiles["Hammersmith & City", WINDOW_WEEKDAY_AM].p_cancel_bps
    )
    assert (
        profiles["Circle", WINDOW_WEEKDAY_AM].delay_quantiles_s
        == profiles["Hammersmith & City", WINDOW_WEEKDAY_AM].delay_quantiles_s
    )
    # AM: 30m Planned Work (0.5), 30m Not Running (1.0), 30m Special (0.1), 150m Good.
    expected_ch_am_bps = round(((30 * 0.5 + 30 * 1.0 + 30 * 0.1) / 240) * 10_000)
    assert profiles["Circle", WINDOW_WEEKDAY_AM].p_cancel_bps == expected_ch_am_bps
    # PM (300m): 150m Part Suspended (0.5), 30m Reduced (0.25), 120m Good.
    expected_ch_pm_bps = round(((150 * 0.5 + 30 * 0.25) / 300) * 10_000)
    assert profiles["Circle", WINDOW_WEEKDAY_PM].p_cancel_bps == expected_ch_pm_bps


def test_tfl_service_status_dst_transitions_and_service_closed_exclusion(
    tmp_path: Path,
) -> None:
    """Handle Europe/London DST nights accurately and exclude Service Closed."""
    # Spring-forward night: Sat 2026-03-28 22:30 GMT -> Sun 2026-03-29 03:00 BST
    # is 210 actual minutes (01:00-02:00 does not exist).
    spring_csv = tmp_path / "spring.csv"
    spring_csv.write_text(
        "Line,Start Date/Time,End Date/Time,Service Status\n"
        # Central: 23:30 GMT -> 02:30 BST = 120 actual mins Severe Delays.
        "Central,28/03/2026 23:30:00,29/03/2026 02:30:00,Severe Delays\n"
        # Bakerloo: 22:30-23:30 Minor Delays (60m), 00:30-03:00 Service Closed (90m).
        # Operating minutes = 210 - 90 = 120m -> 60/120 * 0.03 = 150 bps.
        "Bakerloo,28/03/2026 22:30:00,28/03/2026 23:30:00,Minor Delays\n"
        "Bakerloo,29/03/2026 00:30:00,29/03/2026 03:00:00,Service Closed\n",
        encoding="utf-8",
    )
    spring_profiles = load_tfl_service_status_profiles(spring_csv)
    cen_spring = spring_profiles["Central", WINDOW_SATURDAY_LATE]
    assert cen_spring.p_cancel_bps == round((120 / 210) * 0.15 * MAX_CANCEL_BPS)
    bak_spring = spring_profiles["Bakerloo", WINDOW_SATURDAY_LATE]
    assert bak_spring.p_cancel_bps == round((60 / 120) * 0.03 * MAX_CANCEL_BPS)

    # Fall-back night: Sat 2026-10-24 22:30 BST -> Sun 2026-10-25 03:00 GMT
    # is 330 actual minutes (01:00-02:00 occurs twice).
    autumn_csv = tmp_path / "autumn.csv"
    autumn_csv.write_text(
        "Line,Start Date/Time,End Date/Time,Service Status\n"
        # 23:30 BST -> 02:30 GMT = 240 actual mins Suspended (1.0).
        "Jubilee,24/10/2026 23:30:00,25/10/2026 02:30:00,Suspended\n"
        # Ambiguous naive fall-back interval: 01:45 BST -> 01:15 GMT = 30 mins.
        "Victoria,25/10/2026 01:45:00,25/10/2026 01:15:00,Closed\n",
        encoding="utf-8",
    )
    autumn_profiles = load_tfl_service_status_profiles(autumn_csv)
    jub_autumn = autumn_profiles["Jubilee", WINDOW_SATURDAY_LATE]
    assert jub_autumn.p_cancel_bps == round((240 / 330) * 1.0 * MAX_CANCEL_BPS)
    vic_autumn = autumn_profiles["Victoria", WINDOW_SATURDAY_LATE]
    assert vic_autumn.p_cancel_bps == round((30 / 330) * 1.0 * MAX_CANCEL_BPS)

    # Sunday early-morning-only interval (00:30-01:30) still maps to Saturday Late.
    sun_early_csv = tmp_path / "sun_early.csv"
    sun_early_csv.write_text(
        "Line,Start Date/Time,End Date/Time,Service Status\n"
        "Northern,11/01/2026 00:30:00,11/01/2026 01:30:00,Bus Service\n",
        encoding="utf-8",
    )
    sun_profiles = load_tfl_service_status_profiles(sun_early_csv)
    assert set(sun_profiles) == {("Northern", WINDOW_SATURDAY_LATE)}
    assert sun_profiles["Northern", WINDOW_SATURDAY_LATE].p_cancel_bps == round(
        (60 / 270) * 0.25 * MAX_CANCEL_BPS
    )


@pytest.mark.parametrize(
    ("csv_text", "match"),
    [
        ("Line,Start Date/Time,End Date/Time,Service Status\n", "zero valid"),
        (
            "Line,Start Date/Time,Service Status\n"
            "Victoria,05/01/2026 08:00,Minor Delays\n",
            "missing required columns",
        ),
        (
            "Line,Start Date/Time,End Date/Time,Service Status\n"
            "Victoria,05/01/2026 09:00,05/01/2026 08:00,Minor Delays\n"
            "Victoria,bad-ts,05/01/2026 09:00,Minor Delays\n",
            "zero valid",
        ),
        (
            "Line,Start Date/Time,End Date/Time,Service Status\n"
            "Victoria,05/01/2026 01:00,05/01/2026 05:00,Service Closed\n",
            "zero valid",
        ),
    ],
)
def test_tfl_service_status_invalid_inputs_raise_value_error(
    tmp_path: Path, csv_text: str, match: str
) -> None:
    """Reject empty, missing-column, closed-only, or all-malformed inputs."""
    bad = tmp_path / "bad_status.csv"
    bad.write_text(csv_text, encoding="utf-8")
    with pytest.raises(ValueError, match=match):
        load_tfl_service_status_profiles(bad)


def test_tfl_operated_long_and_wide_formats_recent_periods_and_dlr(
    tmp_path: Path,
) -> None:
    """Parse long and wide Service Operated % CSV/Parquet with recent slicing."""
    long_csv = tmp_path / "operated_long.csv"
    long_csv.write_text(
        "Line Name,Financial Year,Period,Service Operated %\n"
        "Victoria,2023/24,P01,80.0%\n"
        "Victoria,2025/26,P02,97.0%\n"
        "Victoria,2025/26,P10,99.0%\n"
        "Victoria,2025/26,P11,N/A\n"
        "DLR,2025/26,P02,98.0\n"
        "DLR,2025/26,P10,98.4%\n"
        "All Underground,2025/26,P10,95.0%\n",
        encoding="utf-8",
    )
    long_res = load_tfl_operated_pct(long_csv, recent_periods=2)
    assert long_res == {"DLR": 98.2, "Victoria": 98.0}

    wide_csv = tmp_path / "operated_wide.csv"
    wide_csv.write_text(
        "Financial Year,Period,Victoria,Bakerloo,C&H,DLR,"
        "All Underground,Network,Total,LU Total\n"
        "2023/24,P01,82.0%,85.0%,80.0%,90.0%,84.0%,84.0%,84.0%,84.0%\n"
        "2025/26,P02,96.0%,94.0%,92.0%,98.0%,95.0%,95.0%,95.0%,95.0%\n"
        "2025/26,P10,98.0%,-,-,99.0%,96.0%,96.0%,96.0%,96.0%\n"
        "2025/26,P11,..,96.0%,94.0%,,96.0%,96.0%,96.0%,96.0%\n",
        encoding="utf-8",
    )
    wide_res = load_tfl_operated_pct(wide_csv, recent_periods=2)
    assert sorted(wide_res) == [
        "Bakerloo",
        "Circle",
        "DLR",
        "Hammersmith & City",
        "Victoria",
    ]
    assert wide_res["Victoria"] == 97.0
    assert wide_res["Bakerloo"] == 95.0
    assert wide_res["Circle"] == 93.0
    assert wide_res["Hammersmith & City"] == 93.0
    assert wide_res["DLR"] == 98.5

    # Parquet wide table yields identical values.
    wide_pq = tmp_path / "operated_wide.parquet"
    pl.read_csv(wide_csv, infer_schema_length=None).write_parquet(wide_pq)
    assert load_tfl_operated_pct(wide_pq, recent_periods=2) == wide_res


@pytest.mark.parametrize(
    ("csv_text", "match"),
    [
        ("Line,Service Operated %\n", "is empty"),
        ("Period,Foo,Bar\nP01,95.0,96.0\n", "neither long format"),
        ("Line,Service Operated %\nVictoria,105.0%\n", "out of \\[0, 100\\]"),
        ("Line,Service Operated %\nVictoria,-1.0\n", "out of \\[0, 100\\]"),
        ("Line,Service Operated %\nVictoria,-\nDLR,..\n", "no valid percentage"),
    ],
)
def test_tfl_operated_invalid_inputs_raise_value_error(
    tmp_path: Path, csv_text: str, match: str
) -> None:
    """Reject empty, unrecognised, out-of-range, or all-suppressed operated tables."""
    bad = tmp_path / "bad_operated.csv"
    bad.write_text(csv_text, encoding="utf-8")
    with pytest.raises(ValueError, match=match):
        load_tfl_operated_pct(bad)


def test_build_tfl_delays_precedence_live_status_ejt_operated(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Verify precedence: live > tfl_service_status > ejt > tfl_operated."""
    # Operated % covers Victoria (96.0% -> 400 bps), Central (95.0% -> 500 bps),
    # and DLR (98.0% -> 200 bps, unoperated 2% -> implied EJT 1.0m).
    operated_csv = tmp_path / "operated.csv"
    operated_csv.write_text(
        "Period,Victoria,Central,DLR,Piccadilly\n2025/26 P10,96.0%,95.0%,98.0%,40.0%\n",
        encoding="utf-8",
    )
    # EJT covers Central only.
    ejt_csv = tmp_path / "ejt.csv"
    ejt_csv.write_text(
        "line,ejt_mins,operated_pct\nCentral,4.0,95.5\n", encoding="utf-8"
    )
    # Service Status covers Victoria on Mon 2026-01-05:
    # AM has 60m Minor Delays -> status cancel = 60/240 * 0.03 = 75 bps (< 400 bps
    # from operated %, so operated % floors Victoria AM/PM to 400 bps!).
    status_csv = tmp_path / "service_status.csv"
    status_csv.write_text(
        "Line,Start Date/Time,End Date/Time,Service Status\n"
        "Victoria,05/01/2026 07:00:00,05/01/2026 08:00:00,Minor Delays\n",
        encoding="utf-8",
    )
    # Live statuses cover Victoria AM with 50 polls (10 Severe -> 300 bps).
    live_pq = tmp_path / "live_statuses.parquet"
    _make_status_frame(
        line_id="victoria",
        line_name="Victoria",
        start_utc=datetime(2026, 1, 5, 8, 0, tzinfo=UTC),
        severities=[10] * 40 + [6] * 10,
    ).write_parquet(live_pq)

    out_bin = tmp_path / "delays.bin"
    result = build_tfl_delays(
        out_path=out_bin,
        ejt_path=ejt_csv,
        tfl_service_status_path=status_csv,
        tfl_operated_path=operated_csv,
        tfl_statuses_path=live_pq,
        min_live_samples=50,
    )
    by_key = {(p.line, p.window_mask): p for p in result.profiles}

    # 1. Victoria AM: live overrides tfl_service_status.
    assert by_key["Victoria", WINDOW_WEEKDAY_AM].source == "live"
    assert by_key["Victoria", WINDOW_WEEKDAY_AM].p_cancel_bps == 300
    # 2. Victoria PM: tfl_service_status, floored by operated % (400 bps).
    assert by_key["Victoria", WINDOW_WEEKDAY_PM].source == "tfl_service_status"
    assert by_key["Victoria", WINDOW_WEEKDAY_PM].p_cancel_bps == 400
    # Victoria has service_status so it does not emit a separate tfl_operated row.
    assert ("Victoria", WINDOW_ALL) not in by_key
    # 3. Central: EJT overrides tfl_operated.
    assert by_key["Central", WINDOW_ALL].source == "ejt"
    assert by_key["Central", WINDOW_ALL].p_cancel_bps == 450
    # 4. DLR & Piccadilly: tfl_operated fallback (Piccadilly EJT proxy capped at 15m).
    dlr = by_key["DLR", WINDOW_ALL]
    assert dlr.source == "tfl_operated"
    assert dlr.p_cancel_bps == 200
    assert dlr.delay_quantiles_s == fit_ejt_quantiles(1.0)
    picc = by_key["Piccadilly", WINDOW_ALL]
    assert picc.source == "tfl_operated"
    assert picc.p_cancel_bps == 6000
    assert picc.delay_quantiles_s == fit_ejt_quantiles(15.0)

    # CLI wiring works end-to-end with --tfl-service-status and --tfl-operated.
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    cli_out = tmp_path / "cli_delays.bin"
    code = cli.main(
        [
            "delays",
            "build",
            "--tfl-service-status",
            str(status_csv),
            "--tfl-operated",
            str(operated_csv),
            "--out",
            str(cli_out),
        ]
    )
    assert code == 0
    stdout = capsys.readouterr().out
    assert "tfl_service_status" in stdout
    assert "tfl_operated" in stdout
    assert parse_delays_binary(cli_out.read_bytes()).num_profiles == 5


def test_tfl_operated_official_csv_bom_trailing_columns_combined_and_summary(
    tmp_path: Path,
) -> None:
    """Ingest official TfL serviceoperated.csv quirks cleanly."""
    trailing = "," * 64
    rows = [
        (
            "Financial Year,Period,Line,"
            "Service Operated for Period - Weekday,"
            "Service Operated Year to Date - Weekday,"
            "Service Operated for Period - Weekend,"
            "Service Operated Year to Date - Weekend,"
            "Service Operated for Period - All Week,"
            "Service Operated Year to Date - All Week" + trailing
        ),
        "2024-25,1,Bakerloo,80.0%,80.0%,80.0%,80.0%,80.0%,80.0%" + trailing,
        "2025-26,2,Bakerloo,95.0%,94.0%,93.0%,92.0%,94.5%,93.5%" + trailing,
        "2025-26,10,Bakerloo,97.0%,96.0%,95.0%,94.0%,96.5%,95.5%" + trailing,
        (
            "2025-26,10,Circle Hammersmith & City,"
            "91.0%,90.0%,89.0%,88.0%,90.4%,89.4%" + trailing
        ),
        "2025-26,10,Network,95.0%,95.0%,95.0%,95.0%,95.0%,95.0%" + trailing,
        "2025-26,10,All Underground,95.0%,95.0%,95.0%,95.0%,95.0%,95.0%" + trailing,
        "2025-26,10,All Lines,95.0%,95.0%,95.0%,95.0%,95.0%,95.0%" + trailing,
        "2025-26,10,LU Total,95.0%,95.0%,95.0%,95.0%,95.0%,95.0%" + trailing,
        "2025-26,10,Total,95.0%,95.0%,95.0%,95.0%,95.0%,95.0%" + trailing,
        "2025-26,10,Underground,95.0%,95.0%,95.0%,95.0%,95.0%,95.0%" + trailing,
        "," * (8 + 64),
        " , , , , , , , , " + trailing,
        "",
    ]
    official_csv = tmp_path / "serviceoperated.csv"
    official_csv.write_bytes(("\ufeff" + "\n".join(rows) + "\n").encode("utf-8"))

    result = load_tfl_operated_pct(official_csv, recent_periods=2)
    assert sorted(result) == ["Bakerloo", "Circle", "Hammersmith & City"]
    # Uses 'Service Operated for Period - All Week' (median of 94.5% and 96.5%).
    assert result["Bakerloo"] == pytest.approx(95.5)
    # Expands 'Circle Hammersmith & City' to both lines.
    assert result["Circle"] == pytest.approx(90.4)
    assert result["Hammersmith & City"] == pytest.approx(90.4)

    # Falls back to Period - Weekday when All Week is absent.
    weekday_only_csv = tmp_path / "serviceoperated_weekday.csv"
    weekday_only_csv.write_text(
        "Financial Year,Period,Line,Service Operated for Period - Weekday\n"
        "2025-26,10,Victoria,98.2%\n",
        encoding="utf-8",
    )
    assert load_tfl_operated_pct(weekday_only_csv) == {"Victoria": pytest.approx(98.2)}

    # Falls back to Period - Weekend when All Week and Weekday are absent.
    weekend_only_csv = tmp_path / "serviceoperated_weekend.csv"
    weekend_only_csv.write_text(
        "Financial Year,Period,Line,Service Operated for Period - Weekend\n"
        "2025-26,10,Victoria,96.4%\n",
        encoding="utf-8",
    )
    assert load_tfl_operated_pct(weekend_only_csv) == {"Victoria": pytest.approx(96.4)}


@pytest.mark.parametrize(
    ("label_fmt", "years"),
    [
        ("P{p:02d} {y}/{yn:02d}", (2023, 2024, 2025)),
        ("{p:02d}_{ys:02d}/{yn:02d}", (2022, 2023, 2025)),
    ],
)
def test_period_and_financial_year_multi_year_sorting_operated_and_ejt(
    tmp_path: Path,
    label_fmt: str,
    years: tuple[int, int, int],
) -> None:
    """Sort 'Period and Financial Year' chronologically across >13 periods."""
    old_y1, old_y2, latest_y = years
    # Build 26 periods across two older years (low operated %, high EJT) plus
    # 13 periods in the latest year (high operated %, low EJT), so natural
    # string sorting would wrongly keep P13 of older years and drop P01..P12 of
    # the latest year.
    op_long_rows = ["Line,Period and Financial Year,Service Operated %"]
    op_wide_rows = ["Period and Financial Year,Victoria"]
    ejt_rows = ["Line,Period and Financial Year,EJT Mins,Operated Pct"]

    all_entries: list[tuple[str, float, float]] = []
    for year, op_pct, ejt_mins in (
        (old_y1, 78.0, 9.0),
        (old_y2, 82.0, 8.0),
        (latest_y, 97.5, 2.0),
    ):
        for period in range(1, 14):
            label = label_fmt.format(
                p=period, y=year, ys=year % 100, yn=(year + 1) % 100
            )
            all_entries.append((label, op_pct, ejt_mins))

    # Reverse input order to ensure sorting does not depend on file order.
    for label, op_pct, ejt_mins in reversed(all_entries):
        op_long_rows.append(f"Victoria,{label},{op_pct:.1f}%")
        op_wide_rows.append(f"{label},{op_pct:.1f}%")
        ejt_rows.append(f"Victoria,{label},{ejt_mins:.1f},{op_pct:.1f}")

    op_long_csv = tmp_path / "op_long.csv"
    op_long_csv.write_text("\n".join(op_long_rows) + "\n", encoding="utf-8")
    op_wide_csv = tmp_path / "op_wide.csv"
    op_wide_csv.write_text("\n".join(op_wide_rows) + "\n", encoding="utf-8")
    ejt_csv = tmp_path / "ejt.csv"
    ejt_csv.write_text("\n".join(ejt_rows) + "\n", encoding="utf-8")

    assert load_tfl_operated_pct(op_long_csv, recent_periods=13) == {
        "Victoria": pytest.approx(97.5)
    }
    assert load_tfl_operated_pct(op_wide_csv, recent_periods=13) == {
        "Victoria": pytest.approx(97.5)
    }
    ejt_profiles = load_ejt_profiles(ejt_csv, recent_periods=13)
    assert ejt_profiles["Victoria"].p_cancel_bps == 250
    assert ejt_profiles["Victoria"].delay_quantiles_s == fit_ejt_quantiles(2.0)


def test_period_sort_key_handles_mixed_and_standard_formats(
    tmp_path: Path,
) -> None:
    """Order period-before-year, year-before-period, ISO/UK dates, and P1..P13."""
    mixed = [
        "P01 2025/26",
        "P13 2023/24",
        "01_25/26",
        "10_22/23",
        "P1 2025-26",
        "Period 1 2025/26",
        "01 2025/26",
        "2025/26 P02",
        "2024/25 P13",
    ]
    ordered = sorted(mixed, key=delays._period_sort_key)
    assert ordered[0] == "10_22/23"
    assert ordered[1] == "P13 2023/24"
    assert ordered[2] == "2024/25 P13"
    assert ordered[-1] == "2025/26 P02"

    # Year-before-period formats sort chronologically via natural sort.
    year_first = ["2025/26 P10", "2025/26 P02", "2024/25 P13", "2025/26 P01"]
    assert sorted(year_first, key=delays._period_sort_key) == [
        "2024/25 P13",
        "2025/26 P01",
        "2025/26 P02",
        "2025/26 P10",
    ]

    # ISO dates (including MM == (YYYY % 100) + 1 such as 2011-12-01) sort
    # chronologically without being misparsed as financial years.
    iso_dates = [
        "2026-01-15",
        "2011-12-01",
        "2011-01-15",
        "2011-11-30",
        "2012-01-01",
        "2025-12-01",
        "2026-02-01",
    ]
    assert sorted(iso_dates, key=delays._period_sort_key) == [
        "2011-01-15",
        "2011-11-30",
        "2011-12-01",
        "2012-01-01",
        "2025-12-01",
        "2026-01-15",
        "2026-02-01",
    ]
    assert delays._period_sort_key("2011-12-01") == delays._natural_sort_key(
        "2011-12-01"
    )

    # UK DD/MM/YYYY (and DD-MM-YYYY) dates sort chronologically, not by day.
    uk_dates = ["01/02/2025", "15/01/2025", "31/12/2024", "28/02/2025", "05-03-2025"]
    assert sorted(uk_dates, key=delays._period_sort_key) == [
        "31/12/2024",
        "15/01/2025",
        "01/02/2025",
        "28/02/2025",
        "05-03-2025",
    ]
    uk_csv = tmp_path / "uk_dates.csv"
    uk_csv.write_text(
        "Date,Victoria\n28/01/2025,80.0%\n01/02/2025,96.0%\n05/03/2025,98.0%\n",
        encoding="utf-8",
    )
    assert load_tfl_operated_pct(uk_csv, recent_periods=2) == {
        "Victoria": pytest.approx(97.0)
    }

    # Hyphenated DD-MM-YY strings are not misparsed as financial years.
    for token in ("01-02-03", "01-02-04", "05-24-25"):
        assert delays._period_sort_key(token) == delays._natural_sort_key(token)
    assert sorted(["01-02-04", "01-02-03"], key=delays._period_sort_key) == [
        "01-02-03",
        "01-02-04",
    ]

    plain_periods = ["P10", "P2", "P1", "P13"]
    assert sorted(plain_periods, key=delays._period_sort_key) == [
        "P1",
        "P2",
        "P10",
        "P13",
    ]


def test_tfl_service_status_no_dilution_across_file_gaps_or_late_starting_line(
    tmp_path: Path,
) -> None:
    """Do not dilute disruption rates across multi-year file gaps or pre-launch."""
    # (a) Directory with 2022.csv and 2025.csv sharing identical 1-week patterns
    # must produce identical rates and quantiles to 2025.csv alone.
    gap_dir = tmp_path / "gap_dir"
    gap_dir.mkdir()
    csv_2022 = gap_dir / "2022.csv"
    csv_2022.write_text(
        "Line,Start Date/Time,End Date/Time,Service Status\n"
        # Mon 2022-01-03 AM: 120m Minor Delays (out of 240m).
        "Victoria,03/01/2022 07:00:00,03/01/2022 09:00:00,Minor Delays\n"
        # Tue 2022-01-04 PM: 60m Severe Delays (out of 300m).
        "Victoria,04/01/2022 17:00:00,04/01/2022 18:00:00,Severe Delays\n",
        encoding="utf-8",
    )
    csv_2025 = gap_dir / "2025.csv"
    csv_2025.write_text(
        "Line,Start Date/Time,End Date/Time,Service Status\n"
        # Mon 2025-01-06 AM: 120m Minor Delays (out of 240m).
        "Victoria,06/01/2025 07:00:00,06/01/2025 09:00:00,Minor Delays\n"
        # Tue 2025-01-07 PM: 60m Severe Delays (out of 300m).
        "Victoria,07/01/2025 17:00:00,07/01/2025 18:00:00,Severe Delays\n",
        encoding="utf-8",
    )

    single_profiles = load_tfl_service_status_profiles(csv_2025)
    combined_profiles = load_tfl_service_status_profiles(gap_dir)
    for window_mask in (WINDOW_WEEKDAY_AM, WINDOW_WEEKDAY_PM):
        assert (
            combined_profiles["Victoria", window_mask].p_cancel_bps
            == single_profiles["Victoria", window_mask].p_cancel_bps
        )
        assert (
            combined_profiles["Victoria", window_mask].delay_quantiles_s
            == single_profiles["Victoria", window_mask].delay_quantiles_s
        )

    # (b) Late-starting line in a multi-year 2021-2025 file gets zero pre-launch
    # dilution before its first active date.
    multi_year_csv = tmp_path / "multi_year.csv"
    multi_year_csv.write_text(
        "Line,Start Date/Time,End Date/Time,Service Status\n"
        "Victoria,04/01/2021 07:00:00,04/01/2021 08:00:00,Minor Delays\n"
        "Victoria,06/01/2025 07:00:00,06/01/2025 08:00:00,Minor Delays\n"
        # Elizabeth appears only on Mon 2025-01-06: 120m Severe Delays in 240m AM
        # -> 50% Severe (0.15) = 750 bps.
        "Elizabeth,06/01/2025 07:00:00,06/01/2025 09:00:00,Severe Delays\n",
        encoding="utf-8",
    )
    multi_profiles = load_tfl_service_status_profiles(multi_year_csv)
    eliz_am = multi_profiles["Elizabeth", WINDOW_WEEKDAY_AM]
    assert eliz_am.p_cancel_bps == round(0.5 * 0.15 * MAX_CANCEL_BPS)
    assert eliz_am.delay_quantiles_s == (0, 0, 0, 900, 900, 900, 900, 900, 900)


@pytest.mark.parametrize(
    ("use_service_status", "use_operated", "expected_cancel_bps"),
    [
        # (a1) Direct --tfl-service-status (60m/240m Severe = 375 bps).
        (True, False, 375),
        # (a2) --tfl-service-status floored by --tfl-operated (95.5% -> 450 bps).
        (True, True, 450),
        # (b) --tfl-operated alone (95.5% -> 450 bps).
        (False, True, 450),
    ],
)
def test_build_tfl_delays_live_arrivals_only_inherits_historical_cancel_fallback(
    tmp_path: Path,
    use_service_status: bool,
    use_operated: bool,
    expected_cancel_bps: int,
) -> None:
    """Inherit p_cancel_bps when live arrivals qualify but live statuses do not."""
    am_start = datetime(2026, 1, 5, 8, 0, tzinfo=UTC)

    # Live arrivals meet min_live_samples=50 (50 polls x 2 headways = 100 samples).
    arrivals_pq = tmp_path / "arrivals.parquet"
    _make_arrivals_frame(
        line_id="victoria",
        stop_point_id="940GZZLUVIC",
        platform_name="Northbound",
        start_utc=am_start,
        headway_batches=[[60, 180, 360] for _ in range(50)],
    ).write_parquet(arrivals_pq)

    # Live statuses stay below min_live_samples=50 (only 5 polls).
    statuses_pq = tmp_path / "statuses_sparse.parquet"
    _make_status_frame(
        line_id="victoria",
        line_name="Victoria",
        start_utc=am_start,
        severities=[2] * 5,
    ).write_parquet(statuses_pq)

    status_csv: Path | None = None
    if use_service_status:
        status_csv = tmp_path / "service_status.csv"
        status_csv.write_text(
            "Line,Start Date/Time,End Date/Time,Service Status\n"
            # Mon 2026-01-05 AM: 60m Severe Delays in 240m -> 375 bps.
            "Victoria,05/01/2026 07:00:00,05/01/2026 08:00:00,Severe Delays\n",
            encoding="utf-8",
        )

    operated_csv: Path | None = None
    if use_operated:
        operated_csv = tmp_path / "operated.csv"
        operated_csv.write_text(
            "Line,Financial Year,Period,Service Operated %\n"
            "Victoria,2025/26,P10,95.5%\n",
            encoding="utf-8",
        )

    expected_arrival_quantiles = delays._load_live_arrival_stats(
        [arrivals_pq], min_live_samples=50
    )["Victoria", WINDOW_WEEKDAY_AM].quantiles_s

    result = build_tfl_delays(
        out_path=tmp_path / "delays.bin",
        tfl_service_status_path=status_csv,
        tfl_operated_path=operated_csv,
        tfl_statuses_path=statuses_pq,
        tfl_arrivals_path=arrivals_pq,
        min_live_samples=50,
    )
    by_key = {(p.line, p.window_mask): p for p in result.profiles}
    vic_am = by_key["Victoria", WINDOW_WEEKDAY_AM]
    assert vic_am.source == "live"
    assert vic_am.p_cancel_bps == expected_cancel_bps
    assert vic_am.delay_quantiles_s == expected_arrival_quantiles


def test_tfl_service_status_warns_on_unrecognised_status_labels(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Emit a stderr warning with count and up to 5 sample unknown labels."""
    csv_path = tmp_path / "unknown_labels.csv"
    csv_path.write_text(
        "Line,Start Date/Time,End Date/Time,Service Status\n"
        "Victoria,05/01/2026 07:00:00,05/01/2026 08:00:00,Minor Delays\n"
        "Victoria,05/01/2026 08:00:00,05/01/2026 08:10:00,Mystery Label 1\n"
        "Victoria,05/01/2026 08:10:00,05/01/2026 08:20:00,Mystery Label 1\n"
        "Victoria,05/01/2026 08:20:00,05/01/2026 08:30:00,Mystery Label 2\n"
        "Victoria,05/01/2026 08:30:00,05/01/2026 08:40:00,Mystery Label 3\n"
        "Victoria,05/01/2026 08:40:00,05/01/2026 08:50:00,Mystery Label 4\n"
        "Victoria,05/01/2026 08:50:00,05/01/2026 09:00:00,Mystery Label 5\n"
        "Victoria,05/01/2026 09:00:00,05/01/2026 09:10:00,Mystery Label 6\n"
        "Victoria,05/01/2026 09:10:00,05/01/2026 09:20:00,\n",
        encoding="utf-8",
    )

    profiles = load_tfl_service_status_profiles(csv_path)
    assert ("Victoria", WINDOW_WEEKDAY_AM) in profiles

    stderr = capsys.readouterr().err
    assert "warning: skipped 7" in stderr
    assert "'Mystery Label 1'" in stderr
    assert "'Mystery Label 5'" in stderr
    assert "'Mystery Label 6'" not in stderr


def test_tfl_operated_rejects_fractional_proportion_tables(tmp_path: Path) -> None:
    """Reject CSV and Parquet Service Operated tables scaled to [0, 1]."""
    csv_path = tmp_path / "fractional.csv"
    csv_path.write_text(
        "Line,Financial Year,Period,Service Operated %\n"
        "Victoria,2025/26,P10,0.965\n"
        "Central,2025/26,P10,0.942\n",
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match=r"0\.\.100"):
        load_tfl_operated_pct(csv_path)

    pq_path = tmp_path / "fractional.parquet"
    pl.DataFrame(
        {
            "Period": ["2025/26 P10"],
            "Victoria": [0.965],
            "DLR": [0.985],
        }
    ).write_parquet(pq_path)
    with pytest.raises(ValueError, match=r"0\.\.100"):
        load_tfl_operated_pct(pq_path)


def test_tfl_service_status_native_datetimes_and_numeric_severities(
    tmp_path: Path,
) -> None:
    """Support native Polars Datetime (naive & UTC) and int/digit severities."""
    # Summer weekday (Mon 2026-06-15, BST = UTC+1) so naive local timestamps
    # and UTC timestamps differ by 1 hour.
    naive_pq = tmp_path / "native_naive_int.parquet"
    pl.DataFrame(
        {
            "line": ["Victoria", "Victoria"],
            # Naive Europe/London: 06:00-08:00 BST Severe (6) = 120m;
            # 08:00-10:00 BST Service Closed (20) = 120m excluded.
            # Operating AM duration = 240 - 120 = 120m -> 100% Severe (1500 bps).
            "start_time": [
                datetime(2026, 6, 15, 6, 0),
                datetime(2026, 6, 15, 8, 0),
            ],
            "end_time": [
                datetime(2026, 6, 15, 8, 0),
                datetime(2026, 6, 15, 10, 0),
            ],
            "severity": [6, 20],
        },
        schema={
            "line": pl.String,
            "start_time": pl.Datetime("us"),
            "end_time": pl.Datetime("us"),
            "severity": pl.Int64,
        },
    ).write_parquet(naive_pq)

    naive_profiles = load_tfl_service_status_profiles(naive_pq)
    vic_am = naive_profiles["Victoria", WINDOW_WEEKDAY_AM]
    assert vic_am.p_cancel_bps == 1500
    assert vic_am.delay_quantiles_s == (900,) * 9

    utc_pq = tmp_path / "native_utc_str_codes.parquet"
    pl.DataFrame(
        {
            "line": ["Central", "Central"],
            # UTC 05:00-07:00 == 06:00-08:00 BST Minor Delays ("9") = 120m;
            # UTC 07:00-09:00 == 08:00-10:00 BST Service Closed ("20") = 120m.
            # Operating AM duration = 120m -> 100% Minor (300 bps, 300s).
            "start_time": [
                datetime(2026, 6, 15, 5, 0, tzinfo=UTC),
                datetime(2026, 6, 15, 7, 0, tzinfo=UTC),
            ],
            "end_time": [
                datetime(2026, 6, 15, 7, 0, tzinfo=UTC),
                datetime(2026, 6, 15, 9, 0, tzinfo=UTC),
            ],
            "severity": ["9", "20"],
        },
        schema={
            "line": pl.String,
            "start_time": pl.Datetime("us", "UTC"),
            "end_time": pl.Datetime("us", "UTC"),
            "severity": pl.String,
        },
    ).write_parquet(utc_pq)

    utc_profiles = load_tfl_service_status_profiles(utc_pq)
    cen_am = utc_profiles["Central", WINDOW_WEEKDAY_AM]
    assert cen_am.p_cancel_bps == 300
    assert cen_am.delay_quantiles_s == (300,) * 9


def test_tfl_service_status_skips_extreme_intervals_without_overflow(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Skip intervals longer than 366 days and avoid date.max OverflowError."""
    csv_path = tmp_path / "extreme_intervals.csv"
    csv_path.write_text(
        "Line,Start Date/Time,End Date/Time,Service Status\n"
        # Valid Mon 2025-01-06 AM: 120m Minor Delays in 240m -> 150 bps.
        "Victoria,06/01/2025 07:00:00,06/01/2025 09:00:00,Minor Delays\n"
        # Open-ended 31/12/9999 placeholder must be skipped cleanly.
        "Victoria,06/01/2025 07:00:00,31/12/9999 23:59:59,Severe Delays\n"
        # 367-day Service Closed interval must also be skipped cleanly.
        "Victoria,06/01/2025 00:00:00,08/01/2026 00:00:00,Service Closed\n",
        encoding="utf-8",
    )

    profiles = load_tfl_service_status_profiles(csv_path)
    vic_am = profiles["Victoria", WINDOW_WEEKDAY_AM]
    assert vic_am.p_cancel_bps == 150
    assert vic_am.delay_quantiles_s == (0, 0, 0, 300, 300, 300, 300, 300, 300)

    stderr = capsys.readouterr().err
    assert "warning: skipped 2" in stderr
    assert "366 days" in stderr

    # Direct date.max spans also terminate without OverflowError.
    max_slices = delays._build_window_slices([(date(9999, 12, 30), date(9999, 12, 31))])
    assert len(max_slices[WINDOW_WEEKDAY_AM]) == 2


def _make_hsp_rows(
    *,
    from_loc: str = "HAT",
    to_loc: str = "KGX",
    from_time: str = "0730",
    to_time: str = "0930",
    days: str = "WEEKDAY",
    toc_code: str = "GN",
    matched_services: int = 40,
    tolerances: list[tuple[int, int, int, float]] | None = None,
) -> list[dict[str, Any]]:
    """Build HSP_METRICS_SCHEMA rows for one operator and commute window."""
    specs = (
        tolerances
        if tolerances is not None
        else [
            (3, 30, 10, 75.0),
            (5, 34, 6, 85.0),
            (10, 38, 2, 95.0),
        ]
    )
    return [
        {
            "from_loc": from_loc,
            "to_loc": to_loc,
            "chunk_from_date": date(2026, 1, 5),
            "chunk_to_date": date(2026, 1, 11),
            "from_time": from_time,
            "to_time": to_time,
            "days": days,
            "origin_location": from_loc,
            "destination_location": to_loc,
            "gbtt_ptd": from_time,
            "gbtt_pta": to_time,
            "toc_code": toc_code,
            "matched_services": matched_services,
            "rids": [
                f"{toc_code}-{days}-{from_time}-{i}" for i in range(matched_services)
            ],
            "tolerance_value": tol_val,
            "num_tolerance": num_tol,
            "num_not_tolerance": num_not_tol,
            "percent_tolerance": pct,
            "global_tolerance": False,
        }
        for tol_val, num_tol, num_not_tol, pct in specs
    ]


def _write_hsp_parquet(path: Path, rows: list[dict[str, Any]]) -> Path:
    """Write HSP serviceMetrics rows to a Parquet file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    pl.DataFrame(rows, schema=hsp.HSP_METRICS_SCHEMA).write_parquet(path)
    return path


def test_build_tfl_delays_hsp_alone_and_directory_tree(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Build delays.bin from --hsp alone (file or directory) with CLI output."""
    hsp_dir = tmp_path / "hsp_data"
    _write_hsp_parquet(
        hsp_dir / "HAT_KGX" / "chunk1.parquet",
        _make_hsp_rows(toc_code="GN", matched_services=40),
    )
    _write_hsp_parquet(
        hsp_dir / "SAC_STP" / "chunk2.pq",
        _make_hsp_rows(
            from_loc="SAC",
            to_loc="STP",
            from_time="1630",
            to_time="1930",
            toc_code="TL",
            matched_services=35,
        ),
    )
    # Low-sample operator excluded by min_hsp_services=30.
    _write_hsp_parquet(
        hsp_dir / "LOW" / "chunk3.parquet",
        _make_hsp_rows(
            from_loc="RDG",
            to_loc="PAD",
            toc_code="GW",
            matched_services=10,
        ),
    )

    out_bin = tmp_path / "delays.bin"
    profiles_out = tmp_path / "profiles.parquet"
    result = build_tfl_delays(
        out_path=out_bin,
        hsp_path=hsp_dir,
        profiles_out_path=profiles_out,
    )

    by_key = {(p.line, p.window_mask): p for p in result.profiles}
    assert set(by_key) == {
        ("Great Northern", WINDOW_WEEKDAY_AM),
        ("Thameslink", WINDOW_WEEKDAY_PM),
    }
    assert all(p.source == "hsp" for p in result.profiles)
    parsed = parse_delays_binary(out_bin.read_bytes())
    assert parsed.num_profiles == 2
    assert load_delay_profiles(profiles_out) == {
        ("Great Northern", WINDOW_WEEKDAY_AM): 0,
        ("Thameslink", WINDOW_WEEKDAY_PM): 1,
    }

    # Lowering --min-hsp-services via CLI admits Great Western Railway too.
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    cli_out = tmp_path / "cli_delays.bin"
    exit_code = cli.main(
        [
            "delays",
            "build",
            "--hsp",
            str(hsp_dir),
            "--min-hsp-services",
            "10",
            "--out",
            str(cli_out),
        ]
    )
    assert exit_code == 0
    stdout = capsys.readouterr().out
    assert "3 profiles" in stdout
    assert "3 hsp" in stdout
    assert parse_delays_binary(cli_out.read_bytes()).num_profiles == 3


def test_build_tfl_delays_hsp_precedence_with_tfl_sources_and_live_polls(
    tmp_path: Path,
) -> None:
    """Keep live polls above HSP and preserve TfL and National Rail profiles."""
    # Historical TfL service status covers Victoria (AM+PM) and Elizabeth (AM+PM).
    status_csv = tmp_path / "service_status.csv"
    status_csv.write_text(
        "Line,Start Date/Time,End Date/Time,Service Status\n"
        "Victoria,05/01/2026 07:00:00,05/01/2026 08:00:00,Minor Delays\n"
        "Elizabeth,05/01/2026 07:00:00,05/01/2026 08:00:00,Minor Delays\n"
        "Elizabeth,05/01/2026 17:00:00,05/01/2026 18:00:00,Minor Delays\n",
        encoding="utf-8",
    )
    operated_csv = tmp_path / "operated.csv"
    operated_csv.write_text(
        "Line,Service Operated %\nVictoria,96.0%\nDLR,98.5%\n",
        encoding="utf-8",
    )
    # HSP covers Great Northern (AM) plus Elizabeth (AM and PM via TOC 'XR').
    hsp_pq = _write_hsp_parquet(
        tmp_path / "hsp.parquet",
        [
            *_make_hsp_rows(toc_code="GN", matched_services=40),
            *_make_hsp_rows(
                from_loc="RDG",
                to_loc="PAD",
                from_time="0730",
                to_time="0930",
                toc_code="XR",
                matched_services=40,
            ),
            *_make_hsp_rows(
                from_loc="PAD",
                to_loc="RDG",
                from_time="1630",
                to_time="1930",
                toc_code="XR",
                matched_services=40,
            ),
        ],
    )
    # Live TfL polls cover Elizabeth weekday AM (>= 50 samples).
    live_statuses_pq = tmp_path / "live_statuses.parquet"
    _make_status_frame(
        line_id="elizabeth",
        line_name="Elizabeth line",
        start_utc=datetime(2026, 1, 5, 7, 0, tzinfo=UTC),
        severities=[10] * 45 + [6] * 10,
    ).write_parquet(live_statuses_pq)

    result = build_tfl_delays(
        out_path=tmp_path / "delays.bin",
        tfl_service_status_path=status_csv,
        tfl_operated_path=operated_csv,
        tfl_statuses_path=live_statuses_pq,
        hsp_path=hsp_pq,
        min_live_samples=50,
    )
    by_key = {(p.line, p.window_mask): p for p in result.profiles}

    # Live poll beats HSP on overlapping (Elizabeth, WINDOW_WEEKDAY_AM).
    assert by_key["Elizabeth", WINDOW_WEEKDAY_AM].source == "live"
    # HSP supplies non-live-poll (Elizabeth, WINDOW_WEEKDAY_PM) and National Rail.
    assert by_key["Elizabeth", WINDOW_WEEKDAY_PM].source == "hsp"
    assert by_key["Great Northern", WINDOW_WEEKDAY_AM].source == "hsp"
    # Existing TfL sources remain intact with operated-% floor on Victoria.
    assert by_key["Victoria", WINDOW_WEEKDAY_AM].source == "tfl_service_status"
    assert by_key["Victoria", WINDOW_WEEKDAY_AM].p_cancel_bps == 400
    assert by_key["DLR", WINDOW_ALL].source == "tfl_operated"


def test_build_tfl_delays_live_arrivals_only_inherits_hsp_over_service_status(
    tmp_path: Path,
) -> None:
    """Prefer window HSP over WINDOW_ALL HSP and service status on arrivals."""
    am_start = datetime(2026, 1, 5, 8, 0, tzinfo=UTC)

    # Live arrivals meet min_live_samples=50 with no live statuses.
    arrivals_pq = tmp_path / "elizabeth_arrivals.parquet"
    _make_arrivals_frame(
        line_id="elizabeth",
        stop_point_id="910GPADTLL",
        platform_name="Eastbound",
        start_utc=am_start,
        headway_batches=[[60, 180, 360] for _ in range(50)],
    ).write_parquet(arrivals_pq)

    # Historical TfL service status for Elizabeth AM: 60m Severe in 240m = 375 bps.
    status_csv = tmp_path / "service_status.csv"
    status_csv.write_text(
        "Line,Start Date/Time,End Date/Time,Service Status\n"
        "Elizabeth,05/01/2026 07:00:00,05/01/2026 08:00:00,Severe Delays\n",
        encoding="utf-8",
    )

    # Window-specific HSP for Elizabeth AM (TOC 'XR', 4/40 cancelled = 1000 bps)
    # alongside all-day WINDOW_ALL HSP (8/40 cancelled = 2000 bps).
    hsp_pq = _write_hsp_parquet(
        tmp_path / "hsp.parquet",
        _make_hsp_rows(
            from_loc="RDG",
            to_loc="PAD",
            from_time="0730",
            to_time="0930",
            days="WEEKDAY",
            toc_code="XR",
            matched_services=40,
            tolerances=[
                (3, 28, 8, 70.0),
                (5, 32, 4, 80.0),
                (10, 34, 2, 85.0),
            ],
        )
        + _make_hsp_rows(
            from_loc="RDG",
            to_loc="PAD",
            from_time="0000",
            to_time="2359",
            days="WEEKDAY",
            toc_code="XR",
            matched_services=40,
            tolerances=[
                (3, 24, 8, 60.0),
                (5, 28, 4, 70.0),
                (10, 30, 2, 75.0),
            ],
        ),
    )

    hsp_profiles = hsp_delays.load_hsp_delay_profiles(hsp_pq)
    hsp_expected = hsp_profiles["Elizabeth", WINDOW_WEEKDAY_AM]
    hsp_all_expected = hsp_profiles["Elizabeth", WINDOW_ALL]
    status_expected = load_tfl_service_status_profiles(status_csv)[
        "Elizabeth", WINDOW_WEEKDAY_AM
    ]
    assert hsp_expected.p_cancel_bps != status_expected.p_cancel_bps
    assert hsp_expected.p_cancel_bps != hsp_all_expected.p_cancel_bps
    expected_quantiles = delays._load_live_arrival_stats(
        [arrivals_pq], min_live_samples=50
    )["Elizabeth", WINDOW_WEEKDAY_AM].quantiles_s

    result = build_tfl_delays(
        out_path=tmp_path / "delays.bin",
        tfl_service_status_path=status_csv,
        tfl_arrivals_path=arrivals_pq,
        hsp_path=hsp_pq,
        min_live_samples=50,
    )
    by_key = {(p.line, p.window_mask): p for p in result.profiles}
    liz_am = by_key["Elizabeth", WINDOW_WEEKDAY_AM]
    assert liz_am.source == "live"
    assert liz_am.p_cancel_bps == hsp_expected.p_cancel_bps
    assert liz_am.delay_quantiles_s == expected_quantiles


def test_build_tfl_delays_live_arrivals_only_falls_back_to_window_all_hsp(
    tmp_path: Path,
) -> None:
    """Inherit p_cancel_bps from line-wide WINDOW_ALL HSP on live arrivals."""
    am_start = datetime(2026, 1, 5, 8, 0, tzinfo=UTC)

    arrivals_pq = tmp_path / "elizabeth_arrivals.parquet"
    _make_arrivals_frame(
        line_id="elizabeth",
        stop_point_id="910GPADTLL",
        platform_name="Eastbound",
        start_utc=am_start,
        headway_batches=[[60, 180, 360] for _ in range(50)],
    ).write_parquet(arrivals_pq)

    # All-day HSP query (0000-2359) classifies as WINDOW_ALL.
    hsp_pq = _write_hsp_parquet(
        tmp_path / "hsp_all.parquet",
        _make_hsp_rows(
            from_loc="RDG",
            to_loc="PAD",
            from_time="0000",
            to_time="2359",
            days="WEEKDAY",
            toc_code="XR",
            matched_services=40,
            tolerances=[
                (3, 28, 8, 70.0),
                (5, 32, 4, 80.0),
                (10, 34, 2, 85.0),
            ],
        ),
    )

    hsp_all = hsp_delays.load_hsp_delay_profiles(hsp_pq)["Elizabeth", WINDOW_ALL]
    assert hsp_all.p_cancel_bps > 0
    expected_quantiles = delays._load_live_arrival_stats(
        [arrivals_pq], min_live_samples=50
    )["Elizabeth", WINDOW_WEEKDAY_AM].quantiles_s

    result = build_tfl_delays(
        out_path=tmp_path / "delays.bin",
        tfl_arrivals_path=arrivals_pq,
        hsp_path=hsp_pq,
        min_live_samples=50,
    )
    by_key = {(p.line, p.window_mask): p for p in result.profiles}
    liz_am = by_key["Elizabeth", WINDOW_WEEKDAY_AM]
    assert liz_am.source == "live"
    assert liz_am.p_cancel_bps == hsp_all.p_cancel_bps
    assert liz_am.delay_quantiles_s == expected_quantiles
    assert by_key["Elizabeth", WINDOW_ALL].source == "hsp"


def test_build_tfl_delays_hsp_validation_and_collision_guards(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Reject invalid min_hsp_services, bad --hsp paths, and overwrites."""
    hsp_pq = _write_hsp_parquet(
        tmp_path / "hsp.parquet",
        _make_hsp_rows(toc_code="GN", matched_services=40),
    )

    for bad_min in (0, -5, True, False):
        with pytest.raises(ValueError, match="min_hsp_services"):
            build_tfl_delays(
                out_path=tmp_path / "delays.bin",
                hsp_path=hsp_pq,
                min_hsp_services=bad_min,
            )

    with pytest.raises(ValueError, match="HSP path does not exist"):
        build_tfl_delays(
            out_path=tmp_path / "delays.bin",
            hsp_path=tmp_path / "missing.parquet",
        )

    bad_ext = tmp_path / "hsp.csv"
    bad_ext.write_text("col\n1\n", encoding="utf-8")
    with pytest.raises(ValueError, match="Unsupported HSP file format"):
        build_tfl_delays(
            out_path=tmp_path / "delays.bin",
            hsp_path=bad_ext,
        )

    empty_dir = tmp_path / "empty_hsp"
    empty_dir.mkdir()
    with pytest.raises(ValueError, match="No Parquet files found under HSP"):
        build_tfl_delays(
            out_path=tmp_path / "delays.bin",
            hsp_path=empty_dir,
        )

    # Collision with --profiles-out or --out on a file inside an --hsp dir.
    with pytest.raises(ValueError, match="overwrite an input file"):
        build_tfl_delays(
            out_path=tmp_path / "delays.bin",
            hsp_path=hsp_pq,
            profiles_out_path=hsp_pq,
        )
    with pytest.raises(ValueError, match="overwrite an input file"):
        build_tfl_delays(
            out_path=hsp_pq,
            hsp_path=hsp_pq,
        )
    hsp_dir = tmp_path / "hsp_dir_collide"
    nested_pq = _write_hsp_parquet(
        hsp_dir / "nested.parquet",
        _make_hsp_rows(toc_code="GN", matched_services=40),
    )
    with pytest.raises(ValueError, match="overwrite an input file"):
        build_tfl_delays(
            out_path=tmp_path / "delays.bin",
            hsp_path=hsp_dir,
            profiles_out_path=nested_pq,
        )

    # All HSP rows filtered below min_hsp_services raises cleanly.
    with pytest.raises(ValueError, match="No delay profiles produced"):
        build_tfl_delays(
            out_path=tmp_path / "delays.bin",
            hsp_path=hsp_pq,
            min_hsp_services=100,
        )

    # CLI returns exit code 2 on invalid --min-hsp-services.
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    code = cli.main(
        [
            "delays",
            "build",
            "--hsp",
            str(hsp_pq),
            "--min-hsp-services",
            "0",
            "--out",
            str(tmp_path / "bad.bin"),
        ]
    )
    assert code == 2
    assert "min_hsp_services" in capsys.readouterr().err


def test_calibrated_bus_delay_profiles_and_append() -> None:
    """Verify calibrated Bus profiles, normalisation, binary round-trip, and append."""
    assert normalize_line_name("bus") == "Bus"
    assert normalize_line_name("London Buses") == "Bus"

    profiles = delays.bus_delay_profiles()
    assert len(profiles) == 3
    by_window = {p.window_mask: p for p in profiles}
    assert set(by_window) == {
        WINDOW_WEEKDAY_AM,
        WINDOW_SATURDAY_LATE,
        WINDOW_WEEKDAY_PM,
    }
    # Verify calibrated cancel rates, p50, and p90 seconds match TfL priors.
    assert by_window[WINDOW_WEEKDAY_AM].p_cancel_bps == 250
    assert by_window[WINDOW_WEEKDAY_AM].delay_quantiles_s[2] == 120
    assert by_window[WINDOW_WEEKDAY_AM].delay_quantiles_s[6] == 420
    assert by_window[WINDOW_WEEKDAY_PM].p_cancel_bps == 250
    assert by_window[WINDOW_WEEKDAY_PM].delay_quantiles_s[2] == 120
    assert by_window[WINDOW_WEEKDAY_PM].delay_quantiles_s[6] == 360
    assert by_window[WINDOW_SATURDAY_LATE].p_cancel_bps == 150
    assert by_window[WINDOW_SATURDAY_LATE].delay_quantiles_s[2] == 60
    assert by_window[WINDOW_SATURDAY_LATE].delay_quantiles_s[6] == 240

    # Round-trip through LCMD v1 binary format.
    parsed = parse_delays_binary(serialize_delays(profiles))
    assert parsed.num_profiles == 3

    # Appending preserves existing rail profile IDs and skips already-present windows.
    rail_profile = DelayProfile(
        key="Victoria:all",
        line="Victoria",
        window_mask=WINDOW_ALL,
        p_cancel_bps=120,
        delay_quantiles_s=(0, 0, 60, 90, 120, 180, 300, 420, 600),
        source="ejt",
    )
    existing_bus_am = DelayProfile(
        key="Bus:weekday_am",
        line="Bus",
        window_mask=WINDOW_WEEKDAY_AM,
        p_cancel_bps=300,
        delay_quantiles_s=(0, 60, 150, 180, 240, 300, 450, 600, 900),
        source="live",
    )
    appended = delays.append_bus_delay_profiles((rail_profile, existing_bus_am))
    assert appended[0] == rail_profile
    assert appended[1] == existing_bus_am
    assert len(appended) == 4
    assert [p.window_mask for p in appended[2:]] == [
        WINDOW_SATURDAY_LATE,
        WINDOW_WEEKDAY_PM,
    ]


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("tram", "Tram"),
        ("Tram", "Tram"),
        ("TRM", "Tram"),
        ("Tramlink", "Tram"),
        ("london trams", "Tram"),
        ("London Trams", "Tram"),
        ("london_trams", "Tram"),
        ("river_bus", "River Bus"),
        ("river-bus", "River Bus"),
        ("river bus", "River Bus"),
        ("River Bus", "River Bus"),
        ("Thames Clippers", "River Bus"),
        ("Uber Boat", "River Bus"),
        ("RB1", "River Bus"),
        ("rb2", "River Bus"),
        ("RB3", "River Bus"),
        ("RB4", "River Bus"),
        ("RB5", "River Bus"),
        ("RB6", "River Bus"),
        ("RB1X", "River Bus"),
    ],
)
def test_normalize_tram_and_river_bus_line_names(raw: str, expected: str) -> None:
    """Normalise Tram and River Bus aliases to canonical profile names."""
    assert normalize_line_name(raw) == expected


def test_tram_and_river_bus_ejt_operated_and_fallback_priors(
    tmp_path: Path,
) -> None:
    """Match TfL EJT/operated rows and supply conservative fallback priors."""
    ejt_csv = tmp_path / "ejt.csv"
    ejt_csv.write_text(
        "line,ejt_mins,operated_pct\nLondon Trams,1.9,98.2\nRB1,2.8,97.5\n",
        encoding="utf-8",
    )
    ejt_profiles = load_ejt_profiles(ejt_csv)
    assert set(ejt_profiles) == {"Tram", "River Bus"}
    assert ejt_profiles["Tram"].p_cancel_bps == 180
    assert ejt_profiles["River Bus"].p_cancel_bps == 250

    wide_op_csv = tmp_path / "operated.csv"
    wide_op_csv.write_text(
        "period,Victoria,London Trams,River Bus\nP01 2026/27,96.5,98.0,97.0\n",
        encoding="utf-8",
    )
    operated = load_tfl_operated_pct(wide_op_csv)
    assert operated == {"River Bus": 97.0, "Tram": 98.0, "Victoria": 96.5}

    # Verify fallback priors round-trip via LCMD v1 and append idempotently.
    priors = delays.tram_and_river_bus_delay_profiles()
    assert [p.line for p in priors] == ["Tram", "River Bus"]
    assert all(p.window_mask == WINDOW_ALL for p in priors)
    parsed = parse_delays_binary(serialize_delays(priors))
    assert parsed.num_profiles == 2
    assert parsed.p_cancel_bps == (150, 200)
    assert parsed.delay_quantiles_s[0][6] > parsed.delay_quantiles_s[0][2] > 0
    assert parsed.delay_quantiles_s[1][6] > parsed.delay_quantiles_s[1][2] > 0

    existing_tram = ejt_profiles["Tram"]
    appended = delays.append_tram_and_river_bus_delay_profiles((existing_tram,))
    assert len(appended) == 2
    assert appended[0] == existing_tram
    assert appended[1].line == "River Bus"
    assert appended[1].source == "tfl_river_bus_prior"


@pytest.mark.parametrize(
    ("window_masks", "expect_prior"),
    [
        ((), True),
        ((WINDOW_WEEKDAY_AM,), True),
        ((WINDOW_WEEKDAY_AM, WINDOW_SATURDAY_LATE), True),
        ((WINDOW_WEEKDAY_AM, WINDOW_SATURDAY_LATE, WINDOW_WEEKDAY_PM), False),
        ((WINDOW_ALL,), False),
        ((WINDOW_ALL, WINDOW_WEEKDAY_AM), False),
    ],
)
def test_append_tram_prior_unless_every_window_is_covered(
    window_masks: tuple[int, ...], expect_prior: bool
) -> None:
    """Append the line-wide Tram prior while any commute window lacks data."""
    prior = delays.tram_delay_profile()
    existing = tuple(
        replace(prior, key=f"Tram:{mask}", window_mask=mask, source="live")
        for mask in window_masks
    )
    appended = delays.append_tram_and_river_bus_delay_profiles(
        existing, include_river_bus=False
    )
    assert appended == ((*existing, prior) if expect_prior else existing)


def test_append_tram_and_river_bus_priors_respects_include_flags() -> None:
    """Append only the priors for the requested modes."""
    append = delays.append_tram_and_river_bus_delay_profiles
    assert [p.line for p in append(())] == ["Tram", "River Bus"]
    assert [p.line for p in append((), include_trams=False)] == ["River Bus"]
    assert append((), include_trams=False, include_river_bus=False) == ()


def test_rail_operator_profiles_match_the_published_figures() -> None:
    """Reproduce ORR's punctuality points and cancellation rate."""
    (profile,) = delays.append_rail_operator_delay_profiles((), ["Southeastern"])
    assert profile.p_cancel_bps == 220
    assert profile.window_mask == WINDOW_ALL
    assert profile.source == "orr_operator_average"
    # 65.9% arrive within a minute, 84.3% within 3, and 98.5% within 15, so
    # the 60th, 80th, 90th and 99th percentiles fall either side of those.
    by_percentile = dict(
        zip(delays.DELAY_PERCENTILES, profile.delay_quantiles_s, strict=True)
    )
    assert by_percentile[60] == 0
    assert 60 < by_percentile[70] < by_percentile[80] < 180
    assert 180 < by_percentile[90] < by_percentile[95] < 900 < by_percentile[99]


def test_punctuality_quantiles_pass_through_each_published_point() -> None:
    """Return exactly 1, 3 and 15 minutes at the published percentages."""
    assert delays._punctuality_quantiles(50.0, 80.0, 95.0) == (
        *(0, 0, 0),
        *(89, 127, 180),
        *(540, 900, 1736),
    )


def test_rail_operator_profiles_only_fill_gaps() -> None:
    """Keep existing profiles and IDs, and never leave a line without delays."""
    existing = DelayProfile(
        key="Elizabeth:all",
        line="Elizabeth",
        window_mask=WINDOW_ALL,
        p_cancel_bps=100,
        delay_quantiles_s=(0,) * 9,
        source="live",
    )
    partial = replace(
        existing, key="Mildmay:am", line="Mildmay", window_mask=WINDOW_WEEKDAY_AM
    )
    result = delays.append_rail_operator_delay_profiles(
        (existing, partial), ["Mildmay", "Elizabeth", "New Operator", "Mildmay"]
    )
    assert result[:2] == (existing, partial)
    added = [(p.line, p.window_mask, p.p_cancel_bps) for p in result[2:]]
    # Use the average for Great Britain when the operator is unknown.
    assert added == [("Mildmay", WINDOW_ALL, 550), ("New Operator", WINDOW_ALL, 400)]
    assert parse_delays_binary(serialize_delays(result)).num_profiles == 4


def test_every_operator_figure_is_usable() -> None:
    """Check that each row is in order and within a plausible range."""
    for line, row in delays._ORR_PERFORMANCE.items():
        within_1, within_3, within_15, cancelled = row
        assert 50 < within_1 < within_3 < within_15 < 100, line
        assert 0 < cancelled < 10, line
        assert normalize_line_name(line) == line
