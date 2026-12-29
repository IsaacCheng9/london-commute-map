"""Unit tests for commute_etl.hsp_delays."""

from datetime import date
from pathlib import Path
from typing import Any

import polars as pl
import pytest

from commute_etl import cif, hsp, hsp_delays
from commute_etl.delays import (
    DELAY_QUANTILE_COUNT,
    MAX_CANCEL_BPS,
    MAX_DELAY_QUANTILE_S,
    WINDOW_ALL,
    WINDOW_SATURDAY_LATE,
    WINDOW_WEEKDAY_AM,
    WINDOW_WEEKDAY_PM,
    parse_delays_binary,
    serialize_delays,
)


def _hsp_rows(
    *,
    from_loc: str = "HAT",
    to_loc: str = "KGX",
    chunk_from: date = date(2026, 1, 5),
    chunk_to: date = date(2026, 1, 11),
    from_time: str = "0730",
    to_time: str = "0930",
    days: str = "WEEKDAY",
    origin: str = "CBG",
    dest: str = "KGX",
    ptd: str = "0742",
    pta: str = "0808",
    toc_code: str = "GN",
    matched_services: int = 40,
    rids: list[str] | None = None,
    tolerances: list[tuple[int, int | None, int | None, float | None]] | None = None,
) -> list[dict[str, Any]]:
    """Build HSP_METRICS_SCHEMA-conforming rows for one service observation."""
    specs = (
        tolerances
        if tolerances is not None
        else [
            (3, 32, 8, 80.0),
            (5, 36, 4, 90.0),
            (10, 38, 2, 95.0),
        ]
    )
    rows: list[dict[str, Any]] = []
    for tol_val, num_tol, num_not_tol, pct in specs:
        rows.append(
            {
                "from_loc": from_loc,
                "to_loc": to_loc,
                "chunk_from_date": chunk_from,
                "chunk_to_date": chunk_to,
                "from_time": from_time,
                "to_time": to_time,
                "days": days,
                "origin_location": origin,
                "destination_location": dest,
                "gbtt_ptd": ptd,
                "gbtt_pta": pta,
                "toc_code": toc_code,
                "matched_services": matched_services,
                "rids": list(rids) if rids is not None else [],
                "tolerance_value": tol_val,
                "num_tolerance": num_tol,
                "num_not_tolerance": num_not_tol,
                "percent_tolerance": pct,
                "global_tolerance": False,
            }
        )
    return rows


def _write_hsp_parquet(path: Path, rows: list[dict[str, Any]]) -> Path:
    """Write rows with HSP_METRICS_SCHEMA to a Parquet file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    df = (
        pl.DataFrame(rows, schema=hsp.HSP_METRICS_SCHEMA)
        if rows
        else pl.DataFrame(schema=hsp.HSP_METRICS_SCHEMA)
    )
    df.write_parquet(path, compression="zstd")
    return path


def test_toc_to_line_name_matches_cif_mapping() -> None:
    """Match cif.py line names across all TOC_NAMES plus LO and XR."""
    for code, expected_name in cif.TOC_NAMES.items():
        assert hsp_delays.toc_to_line_name(code) == expected_name
        assert hsp_delays.toc_to_line_name(code.lower()) == expected_name
        assert cif._map_atoc_code(code)[0] == hsp_delays.toc_to_line_name(code)

    assert hsp_delays.toc_to_line_name("GN") == "Great Northern"
    assert hsp_delays.toc_to_line_name("TL") == "Thameslink"
    assert hsp_delays.toc_to_line_name("LO") == "Overground"
    assert hsp_delays.toc_to_line_name("XR") == "Elizabeth"
    assert hsp_delays.toc_to_line_name("LO") == cif._map_atoc_code("LO")[0]
    assert hsp_delays.toc_to_line_name("XR") == cif._map_atoc_code("XR")[0]
    assert hsp_delays.toc_to_line_name(" zz ") == "ZZ"

    with pytest.raises(ValueError, match="must not be empty"):
        hsp_delays.toc_to_line_name("   ")


def test_classify_hsp_window_mapping() -> None:
    """Classify standard commute windows, off-peak fallbacks, and bad values."""
    assert (
        hsp_delays.classify_hsp_window("WEEKDAY", "0730", "0930") == WINDOW_WEEKDAY_AM
    )
    assert (
        hsp_delays.classify_hsp_window("weekday", "0600", "1000") == WINDOW_WEEKDAY_AM
    )
    assert (
        hsp_delays.classify_hsp_window("WEEKDAY", "1630", "1930") == WINDOW_WEEKDAY_PM
    )
    assert (
        hsp_delays.classify_hsp_window("WEEKDAY", "1600", "2100") == WINDOW_WEEKDAY_PM
    )
    assert (
        hsp_delays.classify_hsp_window("SATURDAY", "2200", "2359")
        == WINDOW_SATURDAY_LATE
    )
    assert (
        hsp_delays.classify_hsp_window("SUNDAY", "0000", "0230") == WINDOW_SATURDAY_LATE
    )

    # Valid ranges outside the three specific commute windows map to WINDOW_ALL.
    assert hsp_delays.classify_hsp_window("WEEKDAY", "0000", "2359") == WINDOW_ALL
    assert hsp_delays.classify_hsp_window("WEEKDAY", "1100", "1400") == WINDOW_ALL
    assert hsp_delays.classify_hsp_window("SATURDAY", "1000", "1500") == WINDOW_ALL
    assert hsp_delays.classify_hsp_window("SUNDAY", "1200", "1800") == WINDOW_ALL

    # Invalid or inverted windows return None.
    assert hsp_delays.classify_hsp_window(None, "0730", "0930") is None
    assert hsp_delays.classify_hsp_window("FRIDAY", "0730", "0930") is None
    assert hsp_delays.classify_hsp_window("WEEKDAY", "0930", "0730") is None
    assert hsp_delays.classify_hsp_window("WEEKDAY", "bad", "0930") is None


def test_fit_hsp_quantiles_interpolation_and_exponential_tail() -> None:
    """Interpolate exact knots cleanly and extrapolate a smooth right tail."""
    # F(3m=180s)=0.80, F(5m=300s)=0.90, F(10m=600s)=0.97 ->
    # linear back-projection gives F(0) = 0.80 - 0.05 * 3 = 0.65.
    quantiles = hsp_delays.fit_hsp_quantiles([(3, 0.80), (5, 0.90), (10, 0.97)])

    assert len(quantiles) == DELAY_QUANTILE_COUNT
    assert list(quantiles) == sorted(quantiles)
    # p10, p25, p50, p60 are below F(0)=0.65 -> 0s.
    assert quantiles[:4] == (0, 0, 0, 0)
    # p70 interpolates 1/3 of the way from (0s, 0.65) to (180s, 0.80) -> 60s.
    assert quantiles[4] == 60
    # p80 hits knot T=3m -> 180s; p90 hits knot T=5m -> 300s.
    assert quantiles[5] == 180
    assert quantiles[6] == 300
    # p95 interpolates between (300s, 0.90) and (600s, 0.97) -> ~514s.
    assert quantiles[7] == round(300 + 300 * (0.05 / 0.07))
    # p99 lies smoothly above 600s via exponential right tail.
    assert 700 < quantiles[8] < 1200


def test_fit_hsp_quantiles_edge_cases() -> None:
    """Handle T=0, single knot, flat CDF, inversions, zeros, and clamping."""
    # Explicit 100% on-time at T=0 -> all quantiles 0s.
    assert hsp_delays.fit_hsp_quantiles([(0, 1.0)]) == (0,) * DELAY_QUANTILE_COUNT

    # Explicit T=0 knot with partial on-time mass.
    explicit_zero = hsp_delays.fit_hsp_quantiles([(0, 0.50), (5, 0.90), (10, 0.95)])
    assert explicit_zero[:3] == (0, 0, 0)
    assert explicit_zero[6] == 300
    assert explicit_zero[7] == 600
    assert explicit_zero[8] > 600
    assert list(explicit_zero) == sorted(explicit_zero)

    # Single tolerance knot and flat CDF remain smooth and monotonic.
    single = hsp_delays.fit_hsp_quantiles([(5, 0.85)])
    assert list(single) == sorted(single)
    assert single[8] > 300

    flat = hsp_delays.fit_hsp_quantiles([(3, 0.90), (5, 0.90)])
    assert list(flat) == sorted(flat)
    assert flat[6] <= 180
    assert flat[8] > 300

    # Non-monotonic input knots are corrected via isotonic regression.
    inverted = hsp_delays.fit_hsp_quantiles([(3, 0.85), (5, 0.75), (10, 0.95)])
    assert list(inverted) == sorted(inverted)
    assert all(0 <= q <= MAX_DELAY_QUANTILE_S for q in inverted)

    # Zero punctuality at all knots produces monotonic positive tail > T_max.
    all_late = hsp_delays.fit_hsp_quantiles([(3, 0.0), (10, 0.0)])
    assert list(all_late) == sorted(all_late)
    assert all_late[0] > 600

    # Huge threshold clamps cleanly to signed i16 max.
    huge = hsp_delays.fit_hsp_quantiles([(700, 0.50)])
    assert huge[-1] == MAX_DELAY_QUANTILE_S
    assert list(huge) == sorted(huge)

    with pytest.raises(ValueError, match="must not be empty"):
        hsp_delays.fit_hsp_quantiles([])
    with pytest.raises(ValueError, match="non-negative"):
        hsp_delays.fit_hsp_quantiles([(-1, 0.5)])
    for bad_prob in (float("nan"), float("inf"), float("-inf")):
        with pytest.raises(ValueError, match="finite"):
            hsp_delays.fit_hsp_quantiles([(3, bad_prob)])


def test_load_hsp_delay_profiles_no_double_counting_and_min_threshold(
    tmp_path: Path,
) -> None:
    """Do not double-count matched_services across tolerance rows or files."""
    # Single service with matched_services=20 repeated across 3 tolerance rows.
    # Total matched is 20 (NOT 60), so min_matched_services=30 must skip it.
    rows_20 = _hsp_rows(
        matched_services=20,
        tolerances=[(3, 16, 4, 80.0), (5, 18, 2, 90.0), (10, 19, 1, 95.0)],
    )
    file_a = _write_hsp_parquet(tmp_path / "chunk_a.parquet", rows_20)

    assert hsp_delays.load_hsp_delay_profiles(file_a, min_matched_services=30) == {}

    # Duplicating the exact same service observation in a second Parquet file
    # in a nested subdirectory still deduplicates to 20 matched services!
    _write_hsp_parquet(tmp_path / "nested" / "chunk_a_dup.parquet", rows_20)
    assert hsp_delays.load_hsp_delay_profiles(tmp_path, min_matched_services=30) == {}

    # Adding a second distinct service (matched_services=15) brings total to 35.
    rows_15 = _hsp_rows(
        ptd="0812",
        pta="0838",
        matched_services=15,
        tolerances=[(3, 12, 3, 80.0), (5, 13, 2, 86.7), (10, 15, 0, 100.0)],
    )
    _write_hsp_parquet(tmp_path / "nested" / "chunk_b.pq", rows_15)

    profiles = hsp_delays.load_hsp_delay_profiles(tmp_path, min_matched_services=30)
    assert list(profiles) == [("Great Northern", WINDOW_WEEKDAY_AM)]
    gn = profiles["Great Northern", WINDOW_WEEKDAY_AM]
    assert gn.key == f"Great Northern:{WINDOW_WEEKDAY_AM}"
    assert gn.line == "Great Northern"
    assert gn.window_mask == WINDOW_WEEKDAY_AM
    assert gn.source == "hsp"


def test_load_hsp_delay_profiles_drops_contained_partial_chunks(
    tmp_path: Path,
) -> None:
    """Drop partial date chunks superseded by a wider chunk for the same query."""
    # Partial chunk [Jan 5..7] (15 services, 0% on-time) is strictly contained
    # inside full chunk [Jan 5..11] (20 services, 80%/90%/95% on-time).
    partial_rows = _hsp_rows(
        chunk_from=date(2026, 1, 5),
        chunk_to=date(2026, 1, 7),
        matched_services=15,
        tolerances=[(3, 0, 15, 0.0), (5, 0, 15, 0.0), (10, 0, 15, 0.0)],
    )
    full_rows = _hsp_rows(
        chunk_from=date(2026, 1, 5),
        chunk_to=date(2026, 1, 11),
        matched_services=20,
        tolerances=[(3, 16, 4, 80.0), (5, 18, 2, 90.0), (10, 19, 1, 95.0)],
    )
    _write_hsp_parquet(tmp_path / "partial.parquet", partial_rows)
    _write_hsp_parquet(tmp_path / "full.parquet", full_rows)

    # Total matched is 20 (NOT 15 + 20 = 35), so min_matched_services=30 skips.
    assert hsp_delays.load_hsp_delay_profiles(tmp_path, min_matched_services=30) == {}

    # At min_matched_services=20, only the full chunk contributes to the CDF.
    profiles = hsp_delays.load_hsp_delay_profiles(tmp_path, min_matched_services=20)
    gn = profiles["Great Northern", WINDOW_WEEKDAY_AM]
    assert gn.delay_quantiles_s == hsp_delays.fit_hsp_quantiles(
        [(3, 0.80), (5, 0.90), (10, 0.95)]
    )


def test_load_hsp_delay_profiles_drops_staggered_overlapping_chunks(
    tmp_path: Path,
) -> None:
    """Drop partially overlapping staggered chunks so shared days count once."""
    chunk_jan_5_11 = _hsp_rows(
        chunk_from=date(2026, 1, 5),
        chunk_to=date(2026, 1, 11),
        matched_services=20,
        tolerances=[(3, 14, 4, 77.8), (5, 16, 2, 88.9), (10, 17, 1, 94.4)],
    )
    chunk_jan_8_14 = _hsp_rows(
        chunk_from=date(2026, 1, 8),
        chunk_to=date(2026, 1, 14),
        matched_services=20,
        tolerances=[(3, 0, 10, 0.0), (5, 0, 10, 0.0), (10, 0, 10, 0.0)],
    )
    chunk_jan_12_18 = _hsp_rows(
        chunk_from=date(2026, 1, 12),
        chunk_to=date(2026, 1, 18),
        matched_services=20,
        tolerances=[(3, 10, 8, 55.6), (5, 14, 4, 77.8), (10, 17, 1, 94.4)],
    )
    chunk_jan_15_21 = _hsp_rows(
        chunk_from=date(2026, 1, 15),
        chunk_to=date(2026, 1, 21),
        matched_services=20,
        tolerances=[(3, 0, 10, 0.0), (5, 0, 10, 0.0), (10, 0, 10, 0.0)],
    )

    staggered_dir = tmp_path / "staggered"
    _write_hsp_parquet(staggered_dir / "c1_jan05_11.parquet", chunk_jan_5_11)
    _write_hsp_parquet(staggered_dir / "c2_jan08_14.parquet", chunk_jan_8_14)
    _write_hsp_parquet(staggered_dir / "c3_jan12_18.parquet", chunk_jan_12_18)
    _write_hsp_parquet(staggered_dir / "c4_jan15_21.parquet", chunk_jan_15_21)

    disjoint_dir = tmp_path / "disjoint"
    _write_hsp_parquet(disjoint_dir / "c1_jan05_11.parquet", chunk_jan_5_11)
    _write_hsp_parquet(disjoint_dir / "c3_jan12_18.parquet", chunk_jan_12_18)

    # Only Jan 5-11 and Jan 12-18 survive (40 matched services, not 80).
    assert (
        hsp_delays.load_hsp_delay_profiles(staggered_dir, min_matched_services=41) == {}
    )

    staggered_profiles = hsp_delays.load_hsp_delay_profiles(
        staggered_dir, min_matched_services=40
    )
    disjoint_profiles = hsp_delays.load_hsp_delay_profiles(
        disjoint_dir, min_matched_services=40
    )
    staggered_gn = staggered_profiles["Great Northern", WINDOW_WEEKDAY_AM]
    disjoint_gn = disjoint_profiles["Great Northern", WINDOW_WEEKDAY_AM]

    assert staggered_gn.p_cancel_bps == disjoint_gn.p_cancel_bps == 1000
    assert staggered_gn.delay_quantiles_s == disjoint_gn.delay_quantiles_s
    assert staggered_gn.delay_quantiles_s == hsp_delays.fit_hsp_quantiles(
        [(3, 24 / 36), (5, 30 / 36), (10, 34 / 36)]
    )


def test_load_hsp_delay_profiles_drops_single_boundary_day_overlap(
    tmp_path: Path,
) -> None:
    """Drop a chunk whose start date equals the previous chunk's end date."""
    chunk_jan_5_11 = _hsp_rows(
        chunk_from=date(2026, 1, 5),
        chunk_to=date(2026, 1, 11),
        matched_services=20,
        tolerances=[(3, 16, 2, 88.9), (5, 17, 1, 94.4), (10, 18, 0, 100.0)],
    )
    chunk_jan_11_17 = _hsp_rows(
        chunk_from=date(2026, 1, 11),
        chunk_to=date(2026, 1, 17),
        matched_services=20,
        tolerances=[(3, 4, 16, 20.0), (5, 8, 12, 40.0), (10, 10, 10, 50.0)],
    )
    _write_hsp_parquet(tmp_path / "c1_jan05_11.parquet", chunk_jan_5_11)
    _write_hsp_parquet(tmp_path / "c2_jan11_17.parquet", chunk_jan_11_17)

    # Jan 11 is shared, so the second chunk overlaps and only the first counts.
    assert hsp_delays.load_hsp_delay_profiles(tmp_path, min_matched_services=21) == {}

    profiles = hsp_delays.load_hsp_delay_profiles(tmp_path, min_matched_services=20)
    gn = profiles["Great Northern", WINDOW_WEEKDAY_AM]
    assert gn.p_cancel_bps == 1000
    assert gn.delay_quantiles_s == hsp_delays.fit_hsp_quantiles(
        [(3, 16 / 18), (5, 17 / 18), (10, 1.0)]
    )


def test_load_hsp_delay_profiles_drops_overlapping_time_window_probes(
    tmp_path: Path,
) -> None:
    """Do not double-count overlapping time-window probes for the same service."""
    probe_0700_0900 = _hsp_rows(
        chunk_from=date(2026, 1, 5),
        chunk_to=date(2026, 1, 11),
        from_time="0700",
        to_time="0900",
        matched_services=20,
        tolerances=[(3, 16, 2, 88.9), (5, 17, 1, 94.4), (10, 18, 0, 100.0)],
    )
    probe_0730_0930 = _hsp_rows(
        chunk_from=date(2026, 1, 5),
        chunk_to=date(2026, 1, 11),
        from_time="0730",
        to_time="0930",
        matched_services=20,
        tolerances=[(3, 4, 16, 20.0), (5, 8, 12, 40.0), (10, 10, 10, 50.0)],
    )
    _write_hsp_parquet(tmp_path / "probe_0700_0900.parquet", probe_0700_0900)
    _write_hsp_parquet(tmp_path / "probe_0730_0930.parquet", probe_0730_0930)

    # Same service on the same dates across two AM probes -> 20 matched, not 40.
    assert hsp_delays.load_hsp_delay_profiles(tmp_path, min_matched_services=21) == {}

    profiles = hsp_delays.load_hsp_delay_profiles(tmp_path, min_matched_services=20)
    gn = profiles["Great Northern", WINDOW_WEEKDAY_AM]
    assert gn.p_cancel_bps == 1000
    assert gn.delay_quantiles_s == hsp_delays.fit_hsp_quantiles(
        [(3, 16 / 18), (5, 17 / 18), (10, 1.0)]
    )


def test_load_hsp_delay_profiles_deduplicates_shared_rids_across_corridors(
    tmp_path: Path,
) -> None:
    """Count distinct RIDs across corridors so shared trains do not inflate."""
    shared_rids = [f"202601{day:02d}7100001" for day in range(1, 21)]
    hat_rows = _hsp_rows(
        from_loc="HAT",
        to_loc="KGX",
        matched_services=20,
        rids=shared_rids,
        tolerances=[(3, 16, 4, 80.0), (5, 18, 2, 90.0), (10, 19, 1, 95.0)],
    )
    svg_rows = _hsp_rows(
        from_loc="SVG",
        to_loc="KGX",
        matched_services=20,
        rids=shared_rids,
        tolerances=[(3, 16, 4, 80.0), (5, 18, 2, 90.0), (10, 19, 1, 95.0)],
    )
    _write_hsp_parquet(tmp_path / "hat_kgx.parquet", hat_rows)
    _write_hsp_parquet(tmp_path / "svg_kgx.parquet", svg_rows)

    # Same 20 trains observed on two corridors -> only 20 distinct RIDs (< 30).
    assert hsp_delays.load_hsp_delay_profiles(tmp_path, min_matched_services=30) == {}

    # Adding 15 new distinct RIDs brings the unique train count to 35 (>= 30).
    extra_rids = [f"202601{day:02d}7200002" for day in range(1, 16)]
    extra_rows = _hsp_rows(
        from_loc="SVG",
        to_loc="KGX",
        ptd="0812",
        pta="0838",
        matched_services=15,
        rids=extra_rids,
        tolerances=[(3, 12, 3, 80.0), (5, 13, 2, 86.7), (10, 15, 0, 100.0)],
    )
    _write_hsp_parquet(tmp_path / "extra.parquet", extra_rows)

    profiles = hsp_delays.load_hsp_delay_profiles(tmp_path, min_matched_services=30)
    assert list(profiles) == [("Great Northern", WINDOW_WEEKDAY_AM)]


def test_load_hsp_delay_profiles_combines_count_and_percent_only_rows(
    tmp_path: Path,
) -> None:
    """Combine count-bearing and percent-only rows via weighted pseudo-counts."""
    count_rows = _hsp_rows(
        toc_code="GN",
        from_loc="HAT",
        to_loc="KGX",
        ptd="0742",
        pta="0808",
        matched_services=5,
        tolerances=[
            (3, 5, 0, 100.0),
            (5, 5, 0, 100.0),
            (10, 5, 0, 100.0),
        ],
    )
    pct_only_rows = _hsp_rows(
        toc_code="GN",
        from_loc="SVG",
        to_loc="KGX",
        ptd="0812",
        pta="0838",
        matched_services=95,
        tolerances=[
            (3, None, None, 40.0),
            (5, None, None, 60.0),
            (10, None, None, 80.0),
        ],
    )
    path = _write_hsp_parquet(tmp_path / "mixed.parquet", count_rows + pct_only_rows)

    profiles = hsp_delays.load_hsp_delay_profiles(path, min_matched_services=30)
    gn = profiles["Great Northern", WINDOW_WEEKDAY_AM]
    # Combined F(3m) = (5 * 1.0 + 95 * 0.40) / 100 = 0.43 (not 1.0),
    # F(5m) = (5 * 1.0 + 95 * 0.60) / 100 = 0.62,
    # F(10m) = (5 * 1.0 + 95 * 0.80) / 100 = 0.81.
    expected = hsp_delays.fit_hsp_quantiles([(3, 0.43), (5, 0.62), (10, 0.81)])
    assert gn.delay_quantiles_s == expected
    assert gn.delay_quantiles_s[2] > 180


def test_load_hsp_delay_profiles_cancellation_extraction_and_tail_floor(
    tmp_path: Path,
) -> None:
    """Compute unreported cancel rate when < matched, else conservative floor."""
    # Case 1: GN has matched=100, reported=num_tol+num_not_tol=92 -> 8% (800 bps).
    gn_rows = _hsp_rows(
        toc_code="GN",
        matched_services=100,
        tolerances=[
            (3, 74, 18, 80.4),
            (5, 83, 9, 90.2),
            (10, 88, 4, 95.7),
        ],
    )
    # Case 2: TL has matched=100, reported=100, F(10m)=0.90 -> tail_late=0.10 ->
    # conservative floor = 0.10 * 0.25 * 10000 = 250 bps.
    tl_rows = _hsp_rows(
        toc_code="TL",
        from_loc="SAC",
        to_loc="STP",
        origin="BDM",
        dest="BTN",
        matched_services=100,
        tolerances=[
            (3, 60, 40, 60.0),
            (5, 75, 25, 75.0),
            (10, 90, 10, 90.0),
        ],
    )
    # Case 3: XR (Elizabeth) has matched=50, reported=50, F(10m)=1.00 -> 0 bps.
    xr_rows = _hsp_rows(
        toc_code="XR",
        from_loc="RDG",
        to_loc="PAD",
        origin="RDG",
        dest="PAD",
        matched_services=50,
        tolerances=[
            (3, 45, 5, 90.0),
            (5, 48, 2, 96.0),
            (10, 50, 0, 100.0),
        ],
    )
    # Case 4: LO (Overground) in weekday_pm window with 4% unreported cancels.
    lo_rows = _hsp_rows(
        toc_code="LO",
        from_loc="EUS",
        to_loc="WFJ",
        from_time="1630",
        to_time="1930",
        origin="EUS",
        dest="WFJ",
        matched_services=50,
        tolerances=[
            (3, 40, 8, 83.3),
            (5, 44, 4, 91.7),
            (10, 47, 1, 97.9),
        ],
    )

    parquet_path = _write_hsp_parquet(
        tmp_path / "multi_toc.parquet",
        gn_rows + tl_rows + xr_rows + lo_rows,
    )
    profiles = hsp_delays.load_hsp_delay_profiles(parquet_path, min_matched_services=30)

    assert set(profiles) == {
        ("Great Northern", WINDOW_WEEKDAY_AM),
        ("Thameslink", WINDOW_WEEKDAY_AM),
        ("Elizabeth", WINDOW_WEEKDAY_AM),
        ("Overground", WINDOW_WEEKDAY_PM),
    }

    assert profiles["Great Northern", WINDOW_WEEKDAY_AM].p_cancel_bps == 800
    assert profiles["Thameslink", WINDOW_WEEKDAY_AM].p_cancel_bps == 250
    assert profiles["Elizabeth", WINDOW_WEEKDAY_AM].p_cancel_bps == 0
    assert profiles["Overground", WINDOW_WEEKDAY_PM].p_cancel_bps == 400

    # Every emitted DelayProfile must round-trip cleanly through LCMD v1 binary.
    ordered = tuple(profiles.values())
    payload = serialize_delays(ordered)
    parsed = parse_delays_binary(payload)
    assert parsed.num_profiles == len(ordered)
    for idx, profile in enumerate(ordered):
        assert 0 <= profile.p_cancel_bps <= MAX_CANCEL_BPS
        assert parsed.p_cancel_bps[idx] == profile.p_cancel_bps
        assert parsed.delay_quantiles_s[idx] == profile.delay_quantiles_s


def test_load_hsp_delay_profiles_percent_fallback_and_mixed_subset_monotonicity(
    tmp_path: Path,
) -> None:
    """Fall back to percent_tolerance when counts are null and pool by weight."""
    # Service 1 has T=3 at 90% (weight 20), Service 2 has T=5 at 60% and T=10
    # at 95% (weight 80), both with null counts. Weighted isotonic pooling gives
    # F(3)=F(5)=(20*0.90 + 80*0.60)/100 = 0.66 (not unweighted 0.75).
    rows = _hsp_rows(
        toc_code="SW",
        from_loc="GLD",
        to_loc="WAT",
        matched_services=20,
        tolerances=[(3, None, None, 90.0)],
    ) + _hsp_rows(
        toc_code="SW",
        from_loc="WOK",
        to_loc="WAT",
        ptd="0800",
        pta="0830",
        matched_services=80,
        tolerances=[(5, None, None, 60.0), (10, None, None, 95.0)],
    )
    # Include an empty checkpoint file in the same directory to verify skip.
    _write_hsp_parquet(tmp_path / "empty.parquet", [])
    _write_hsp_parquet(tmp_path / "swr.parquet", rows)

    profiles = hsp_delays.load_hsp_delay_profiles(tmp_path, min_matched_services=30)
    assert ("South Western Railway", WINDOW_WEEKDAY_AM) in profiles
    swr = profiles["South Western Railway", WINDOW_WEEKDAY_AM]
    assert list(swr.delay_quantiles_s) == sorted(swr.delay_quantiles_s)
    expected_weighted = hsp_delays.fit_hsp_quantiles([(3, 0.66), (5, 0.66), (10, 0.95)])
    unweighted_quantiles = hsp_delays.fit_hsp_quantiles(
        [(3, 0.75), (5, 0.75), (10, 0.95)]
    )
    assert swr.delay_quantiles_s == expected_weighted
    assert swr.delay_quantiles_s != unweighted_quantiles
    assert swr.delay_quantiles_s[4] == 341
    assert swr.delay_quantiles_s[5] == 445
    assert swr.p_cancel_bps > 0
    # Valid LCMD v1 round-trip.
    parsed = parse_delays_binary(serialize_delays([swr]))
    assert parsed.delay_quantiles_s == (swr.delay_quantiles_s,)


def test_load_hsp_delay_profiles_multi_window_and_error_paths(
    tmp_path: Path,
) -> None:
    """Separate profiles per window and reject invalid paths or schemas."""
    rows = (
        _hsp_rows(
            toc_code="SE",
            from_loc="SEV",
            to_loc="LBG",
            from_time="0730",
            to_time="0930",
            days="WEEKDAY",
            matched_services=40,
        )
        + _hsp_rows(
            toc_code="SE",
            from_loc="LBG",
            to_loc="SEV",
            from_time="1630",
            to_time="1930",
            days="WEEKDAY",
            matched_services=40,
        )
        + _hsp_rows(
            toc_code="SE",
            from_loc="LBG",
            to_loc="SEV",
            from_time="2200",
            to_time="2359",
            days="SATURDAY",
            matched_services=40,
        )
    )
    valid_file = _write_hsp_parquet(tmp_path / "se.parquet", rows)
    profiles = hsp_delays.load_hsp_delay_profiles(valid_file, min_matched_services=30)
    assert set(profiles) == {
        ("Southeastern", WINDOW_WEEKDAY_AM),
        ("Southeastern", WINDOW_WEEKDAY_PM),
        ("Southeastern", WINDOW_SATURDAY_LATE),
    }

    # Validation error paths.
    for bad_min in (0, -5, True):
        with pytest.raises(ValueError, match="min_matched_services"):
            hsp_delays.load_hsp_delay_profiles(valid_file, min_matched_services=bad_min)

    with pytest.raises(ValueError, match="does not exist"):
        hsp_delays.load_hsp_delay_profiles(tmp_path / "missing.parquet")

    empty_dir = tmp_path / "empty_dir"
    empty_dir.mkdir()
    with pytest.raises(ValueError, match="No Parquet files found"):
        hsp_delays.load_hsp_delay_profiles(empty_dir)

    bad_ext = tmp_path / "data.csv"
    bad_ext.write_text("a,b\n1,2\n", encoding="utf-8")
    with pytest.raises(ValueError, match="Unsupported HSP file format"):
        hsp_delays.load_hsp_delay_profiles(bad_ext)

    bad_schema = tmp_path / "bad_schema.parquet"
    pl.DataFrame({"foo": [1, 2]}).write_parquet(bad_schema)
    with pytest.raises(ValueError, match="missing required columns"):
        hsp_delays.load_hsp_delay_profiles(bad_schema)

    corrupt = tmp_path / "corrupt.parquet"
    corrupt.write_bytes(b"not a parquet file")
    with pytest.raises(ValueError, match="Could not read HSP Parquet"):
        hsp_delays.load_hsp_delay_profiles(corrupt)
