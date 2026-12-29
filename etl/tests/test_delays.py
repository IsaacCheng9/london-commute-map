"""Tests for the delays.bin (LCMD v1) builder and TfL reliability ETL."""

import json
import struct
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import polars as pl
import pytest

from commute_etl import cli, delays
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

    # Nested Hive-partitioned directories matching `tfl poll` output layout.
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
