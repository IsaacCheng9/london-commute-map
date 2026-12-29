#![forbid(unsafe_code)]

use router_core::fixtures::{TimetableBuilder, build_london_validation_fixture};
use router_core::monte_carlo::{
    DEFAULT_NUM_DRAWS, Xoshiro256StarStar, run_monte_carlo_sequential, sample_trip_perturbation,
    splitmix64,
};
use router_core::raptor::{RaptorQuery, TRIP_CANCELLED, UNREACHABLE};
use router_core::snapshot::{
    DelayTable, MAX_CANCEL_BPS, NO_DELAY_PROFILE, Timetable, TransitMode, WINDOW_SATURDAY_LATE,
    WINDOW_WEEKDAY_AM, WINDOW_WEEKDAY_PM,
};

/// Compute the nearest-rank percentile (`1..=100`) from an unsorted slice.
fn nearest_rank_percentile(values: &[u16], pct: usize) -> u16 {
    let mut sorted = values.to_vec();
    sorted.sort_unstable();
    let rank = (sorted.len() * pct).div_ceil(100);
    sorted[rank.saturating_sub(1).min(sorted.len() - 1)]
}

/// Compute the sample Pearson correlation coefficient between two equal-length
/// series.
fn pearson_correlation(xs: &[f64], ys: &[f64]) -> f64 {
    assert_eq!(xs.len(), ys.len());
    let n = xs.len() as f64;
    let mean_x = xs.iter().sum::<f64>() / n;
    let mean_y = ys.iter().sum::<f64>() / n;

    let mut cov = 0.0;
    let mut var_x = 0.0;
    let mut var_y = 0.0;
    for (&x, &y) in xs.iter().zip(ys.iter()) {
        let dx = x - mean_x;
        let dy = y - mean_y;
        cov += dx * dy;
        var_x += dx * dx;
        var_y += dy * dy;
    }
    cov / (var_x * var_y).sqrt()
}

/// Build a minimal timetable with `profiles.len()` single-stop-pair trips on
/// one route, assigning `profiles[i]` to trip `i`.
fn build_probe_timetable(profiles: &[u16], windows: &[u8]) -> Timetable {
    assert_eq!(profiles.len(), windows.len());
    let mut builder = TimetableBuilder::new();
    let a = builder.add_stop("Origin");
    let b = builder.add_stop("Dest");
    let route = builder.add_route("Probe Bus", TransitMode::Bus, 1, vec![a, b]);
    for (idx, (&profile_id, &window_mask)) in profiles.iter().zip(windows.iter()).enumerate() {
        let dep = 480 + (idx as u16);
        builder.add_trip(
            route,
            window_mask,
            profile_id,
            vec![dep, dep + 20],
            vec![dep, dep + 20],
        );
    }
    builder.build().expect("valid probe timetable")
}

#[test]
fn single_trip_marginal_quantiles_and_cancellation_rate_are_preserved() {
    // Realistic London bus profile: P10=0m, P25=1m, P50=2m, P60=3m, P70=4m,
    // P80=5m, P90=7m, P95=9m, P99=12m.
    let bus_quantiles = [0, 60, 120, 180, 240, 300, 420, 540, 720];
    // Wide profile (0..80m) to verify unbiased marginals without coarse
    // 1-minute rounding masking a shift.
    let wide_quantiles = [0, 600, 1200, 1800, 2400, 3000, 3600, 4200, 4800];

    let mut all_quantiles = Vec::new();
    all_quantiles.extend_from_slice(&bus_quantiles);
    all_quantiles.extend_from_slice(&wide_quantiles);
    all_quantiles.extend_from_slice(&bus_quantiles);

    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: vec![0, 0, 1500],
        delay_quantiles_s: all_quantiles,
    };

    let tt = build_probe_timetable(
        &[0, 1, 2],
        &[WINDOW_WEEKDAY_AM, WINDOW_WEEKDAY_AM, WINDOW_WEEKDAY_AM],
    );

    let num_draws = 4_000usize;
    let mut bus_samples = Vec::with_capacity(num_draws);
    let mut wide_samples = Vec::with_capacity(num_draws);
    let mut cancel_count = 0usize;
    let mut out = vec![0u16; tt.num_trips()];

    for draw_idx in 0..num_draws {
        let mut rng = Xoshiro256StarStar::seed_from_u64(splitmix64(101 + draw_idx as u64));
        sample_trip_perturbation(&tt, &delays, WINDOW_WEEKDAY_AM, &mut rng, &mut out);
        bus_samples.push(out[0]);
        wide_samples.push(out[1]);
        if out[2] == TRIP_CANCELLED {
            cancel_count += 1;
        }
    }

    // Bus profile marginals: exact P50 = 2m, P90 = 7m.
    assert_eq!(nearest_rank_percentile(&bus_samples, 50), 2);
    assert_eq!(nearest_rank_percentile(&bus_samples, 90), 7);

    // Wide profile marginals: expected P50 = 20m, P90 = 60m within +/- 2m.
    let wide_p50 = nearest_rank_percentile(&wide_samples, 50);
    let wide_p90 = nearest_rank_percentile(&wide_samples, 90);
    assert!(
        wide_p50.abs_diff(20) <= 2,
        "wide profile P50 {wide_p50}m drifted from 20m"
    );
    assert!(
        wide_p90.abs_diff(60) <= 2,
        "wide profile P90 {wide_p90}m drifted from 60m"
    );

    // Independent cancellation rate: expected 15% over 4,000 draws (+/- 2%).
    let cancel_rate = cancel_count as f64 / num_draws as f64;
    assert!(
        (0.13..=0.17).contains(&cancel_rate),
        "cancellation rate {cancel_rate:.4} drifted from 0.15"
    );
}

#[test]
fn trips_sharing_a_profile_are_strongly_positively_correlated() {
    let quantiles = [0, 600, 1200, 1500, 1800, 2100, 2700, 3300, 4200];
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: vec![0],
        delay_quantiles_s: quantiles.to_vec(),
    };
    let tt = build_probe_timetable(&[0, 0], &[WINDOW_WEEKDAY_AM, WINDOW_WEEKDAY_AM]);

    let num_draws = 2_000usize;
    let mut t0 = Vec::with_capacity(num_draws);
    let mut t1 = Vec::with_capacity(num_draws);
    let mut out = vec![0u16; 2];

    for draw_idx in 0..num_draws {
        let mut rng = Xoshiro256StarStar::seed_from_u64(splitmix64(202 + draw_idx as u64));
        sample_trip_perturbation(&tt, &delays, WINDOW_WEEKDAY_AM, &mut rng, &mut out);
        t0.push(f64::from(out[0]));
        t1.push(f64::from(out[1]));
    }

    let r = pearson_correlation(&t0, &t1);
    assert!(
        (0.55..=0.85).contains(&r),
        "expected strong within-profile correlation in [0.55, 0.85], got {r:.4}"
    );
}

#[test]
fn trips_on_different_profiles_remain_independent() {
    let quantiles = [0, 600, 1200, 1500, 1800, 2100, 2700, 3300, 4200];
    let mut all_quantiles = Vec::with_capacity(18);
    all_quantiles.extend_from_slice(&quantiles);
    all_quantiles.extend_from_slice(&quantiles);

    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: vec![0, 0],
        delay_quantiles_s: all_quantiles,
    };
    let tt = build_probe_timetable(&[0, 1], &[WINDOW_WEEKDAY_AM, WINDOW_WEEKDAY_AM]);

    let num_draws = 2_000usize;
    let mut t0 = Vec::with_capacity(num_draws);
    let mut t1 = Vec::with_capacity(num_draws);
    let mut out = vec![0u16; 2];

    for draw_idx in 0..num_draws {
        let mut rng = Xoshiro256StarStar::seed_from_u64(splitmix64(303 + draw_idx as u64));
        sample_trip_perturbation(&tt, &delays, WINDOW_WEEKDAY_AM, &mut rng, &mut out);
        t0.push(f64::from(out[0]));
        t1.push(f64::from(out[1]));
    }

    let r = pearson_correlation(&t0, &t1);
    assert!(
        r.abs() < 0.15,
        "expected near-zero cross-profile correlation (|r| < 0.15), got {r:.4}"
    );
}

#[test]
fn cancellations_within_same_profile_remain_independent() {
    let quantiles = [0, 60, 120, 180, 240, 300, 420, 540, 720];
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: vec![2000],
        delay_quantiles_s: quantiles.to_vec(),
    };
    let tt = build_probe_timetable(&[0, 0], &[WINDOW_WEEKDAY_AM, WINDOW_WEEKDAY_AM]);

    let num_draws = 4_000usize;
    let mut c0 = Vec::with_capacity(num_draws);
    let mut c1 = Vec::with_capacity(num_draws);
    let mut c0_count = 0usize;
    let mut c1_count = 0usize;
    let mut both_count = 0usize;
    let mut out = vec![0u16; 2];

    for draw_idx in 0..num_draws {
        let mut rng = Xoshiro256StarStar::seed_from_u64(splitmix64(404 + draw_idx as u64));
        sample_trip_perturbation(&tt, &delays, WINDOW_WEEKDAY_AM, &mut rng, &mut out);
        let trip0_cancelled = out[0] == TRIP_CANCELLED;
        let trip1_cancelled = out[1] == TRIP_CANCELLED;
        c0.push(if trip0_cancelled { 1.0 } else { 0.0 });
        c1.push(if trip1_cancelled { 1.0 } else { 0.0 });
        if trip0_cancelled {
            c0_count += 1;
        }
        if trip1_cancelled {
            c1_count += 1;
        }
        if trip0_cancelled && trip1_cancelled {
            both_count += 1;
        }
    }

    let rate0 = c0_count as f64 / num_draws as f64;
    let rate1 = c1_count as f64 / num_draws as f64;
    let joint_rate = both_count as f64 / num_draws as f64;
    let r = pearson_correlation(&c0, &c1);

    assert!(
        (0.17..=0.23).contains(&rate0),
        "trip 0 cancellation rate {rate0:.4} drifted from 0.20"
    );
    assert!(
        (0.17..=0.23).contains(&rate1),
        "trip 1 cancellation rate {rate1:.4} drifted from 0.20"
    );
    assert!(
        (0.02..=0.06).contains(&joint_rate),
        "joint cancellation rate {joint_rate:.4} drifted from independent p*p = 0.04"
    );
    assert!(
        r.abs() < 0.15,
        "expected independent within-profile cancellations (|r| < 0.15), got {r:.4}"
    );
}

/// Build a frequent corridor from `Peckham` to `Bank` with five parallel bus
/// routes on profile 0 plus five optional alternative routes on a given mode
/// and profile to test corridor P90 preservation and cross-profile hedging.
fn build_corridor_timetable(
    second_route_profile: Option<(TransitMode, u16)>,
) -> (Timetable, u16, u16) {
    let mut builder = TimetableBuilder::new();
    let origin = builder.add_stop("Peckham");
    let dest = builder.add_stop("Bank");

    // 5 parallel bus services departing every minute around 08:30 (20m ride),
    // all sharing Bus delay profile 0.
    for bus_idx in 0..5u16 {
        let route = builder.add_route(
            format!("Bus {}", 10 + bus_idx),
            TransitMode::Bus,
            10 + bus_idx,
            vec![origin, dest],
        );
        let dep = 510 + bus_idx;
        builder.add_trip(
            route,
            WINDOW_WEEKDAY_AM,
            0,
            vec![dep, dep + 20],
            vec![dep, dep + 20],
        );
    }

    if let Some((mode, profile_id)) = second_route_profile {
        for alt_idx in 0..5u16 {
            let route = builder.add_route(
                format!("Alt {}", 100 + alt_idx),
                mode,
                100 + alt_idx,
                vec![origin, dest],
            );
            let dep = 510 + alt_idx;
            builder.add_trip(
                route,
                WINDOW_WEEKDAY_AM,
                profile_id,
                vec![dep, dep + 20],
                vec![dep, dep + 20],
            );
        }
    }

    let tt = builder.build().expect("valid corridor timetable");
    (tt, origin, dest)
}

#[test]
fn frequent_bus_corridor_preserves_p90_tail_and_independent_tube_hedges_better() {
    // Both profiles have identical single-trip delay distributions (P50=+2m,
    // P90=+7m), differing only in profile_id so profile 0 vs 1 are independent.
    let bus_quantiles = [0, 60, 120, 180, 240, 300, 420, 540, 720];
    let mut both_quantiles = Vec::with_capacity(18);
    both_quantiles.extend_from_slice(&bus_quantiles);
    both_quantiles.extend_from_slice(&bus_quantiles);

    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: vec![0, 0],
        delay_quantiles_s: both_quantiles,
    };

    let num_draws = 500;
    let seed = 42;

    // 1. Five parallel buses sharing profile 0: P90 degradation must stay
    // realistic (>= 5m) rather than collapsing to <= 3m under i.i.d. draws.
    let (tt_bus_only, origin, dest) = build_corridor_timetable(None);
    let target = [origin];
    let query = RaptorQuery::depart_after(&target, 510, WINDOW_WEEKDAY_AM);
    let mc_bus = run_monte_carlo_sequential(&tt_bus_only, &delays, &query, num_draws, seed)
        .expect("bus-only MC");
    let dst_idx = usize::from(dest);
    let bus_sched = mc_bus.scheduled_mins[dst_idx];
    let bus_p90_delta = mc_bus.p90_mins[dst_idx].saturating_sub(bus_sched);
    assert_eq!(bus_sched, 20);
    assert!(
        bus_p90_delta >= 5,
        "frequent correlated bus corridor P90 delta collapsed to +{bus_p90_delta}m (expected >= +5m)"
    );

    // 2. Adding 5 more buses on the SAME profile 0 barely hedges the shared
    // congestion shock.
    let (tt_more_buses, origin_b, dest_b) = build_corridor_timetable(Some((TransitMode::Bus, 0)));
    let target_b = [origin_b];
    let query_b = RaptorQuery::depart_after(&target_b, 510, WINDOW_WEEKDAY_AM);
    let mc_more_buses =
        run_monte_carlo_sequential(&tt_more_buses, &delays, &query_b, num_draws, seed)
            .expect("more-buses MC");
    let more_buses_delta = mc_more_buses.p90_mins[usize::from(dest_b)]
        .saturating_sub(mc_more_buses.scheduled_mins[usize::from(dest_b)]);
    assert!(
        more_buses_delta >= 5,
        "extra buses on same profile should still show P90 delta >= +5m, got +{more_buses_delta}m"
    );

    // 3. Adding an independent Tube route (profile 1, same single-trip P90)
    // hedges reliability strictly better than adding more buses on profile 0.
    let (tt_bus_plus_tube, origin_t, dest_t) =
        build_corridor_timetable(Some((TransitMode::Tube, 1)));
    let target_t = [origin_t];
    let query_t = RaptorQuery::depart_after(&target_t, 510, WINDOW_WEEKDAY_AM);
    let mc_hedged =
        run_monte_carlo_sequential(&tt_bus_plus_tube, &delays, &query_t, num_draws, seed)
            .expect("bus+tube MC");
    let hedged_delta = mc_hedged.p90_mins[usize::from(dest_t)]
        .saturating_sub(mc_hedged.scheduled_mins[usize::from(dest_t)]);
    assert!(
        hedged_delta < more_buses_delta,
        "independent Tube route P90 delta (+{hedged_delta}m) should hedge better than more correlated buses (+{more_buses_delta}m)"
    );

    // 4. Verify the same corridor P90 preservation under Reverse-RAPTOR
    // (ArriveBy 09:00 = 540) with frequent departures every 2 minutes from
    // 08:20..08:40 (20m ride time -> scheduled duration 20m).
    let mut rev_builder = TimetableBuilder::new();
    let rev_origin = rev_builder.add_stop("Peckham");
    let rev_dest = rev_builder.add_stop("Bank");
    let rev_bus = rev_builder.add_route("Bus 63", TransitMode::Bus, 63, vec![rev_origin, rev_dest]);
    for step in 0..=10u16 {
        let dep = 500 + step * 2;
        rev_builder.add_trip(
            rev_bus,
            WINDOW_WEEKDAY_AM,
            0,
            vec![dep, dep + 20],
            vec![dep, dep + 20],
        );
    }
    let tt_rev = rev_builder.build().expect("valid arrive-by corridor");
    let rev_target = [rev_dest];
    let rev_query = RaptorQuery::arrive_by(&rev_target, 540, WINDOW_WEEKDAY_AM);
    let mc_rev = run_monte_carlo_sequential(&tt_rev, &delays, &rev_query, num_draws, seed)
        .expect("arrive-by corridor MC");
    let rev_origin_idx = usize::from(rev_origin);
    let rev_sched = mc_rev.scheduled_mins[rev_origin_idx];
    let rev_p90_delta = mc_rev.p90_mins[rev_origin_idx].saturating_sub(rev_sched);
    assert_eq!(rev_sched, 20);
    assert!(
        rev_p90_delta >= 5,
        "arrive-by frequent bus corridor P90 delta collapsed to +{rev_p90_delta}m (expected >= +5m)"
    );
}

#[test]
fn sequential_and_parallel_monte_carlo_match_bit_for_bit() {
    let fx = build_london_validation_fixture();
    let kgx = [fx.journeys[0].destination_stop];
    let query = RaptorQuery::arrive_by(&kgx, 540, WINDOW_WEEKDAY_AM);

    let seq_a =
        run_monte_carlo_sequential(&fx.timetable, &fx.delays, &query, DEFAULT_NUM_DRAWS, 42)
            .expect("sequential run A");
    let seq_b =
        run_monte_carlo_sequential(&fx.timetable, &fx.delays, &query, DEFAULT_NUM_DRAWS, 42)
            .expect("sequential run B");
    assert_eq!(seq_a, seq_b);

    #[cfg(feature = "parallel")]
    {
        let par = router_core::monte_carlo::run_monte_carlo_parallel(
            &fx.timetable,
            &fx.delays,
            &query,
            DEFAULT_NUM_DRAWS,
            42,
        )
        .expect("parallel run");
        assert_eq!(
            seq_a, par,
            "parallel correlated Monte Carlo must match sequential bit-for-bit"
        );
    }
}

#[test]
fn edge_cases_zero_profiles_no_profile_full_cancel_and_window_mask() {
    // Case 1: num_profiles == 0 clears pre-existing non-zero delay slots.
    let tt_no_prof = build_probe_timetable(
        &[NO_DELAY_PROFILE, 0],
        &[WINDOW_WEEKDAY_AM, WINDOW_WEEKDAY_AM],
    );
    let empty_delays = DelayTable {
        flags: 0,
        p_cancel_bps: Vec::new(),
        delay_quantiles_s: Vec::new(),
    };
    let mut out = vec![77u16; tt_no_prof.num_trips()];
    let mut rng = Xoshiro256StarStar::seed_from_u64(1);
    sample_trip_perturbation(
        &tt_no_prof,
        &empty_delays,
        WINDOW_WEEKDAY_AM,
        &mut rng,
        &mut out,
    );
    assert_eq!(out, vec![0, 0]);

    // Case 2: NO_DELAY_PROFILE, out-of-bounds profile_id, MAX_CANCEL_BPS, and
    // window_mask filtering all behave cleanly together.
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: vec![MAX_CANCEL_BPS, 0],
        delay_quantiles_s: vec![
            // Profile 0: always cancelled.
            600, 600, 600, 600, 600, 600, 600, 600, 600,
            // Profile 1: never cancelled, constant +5m delay.
            300, 300, 300, 300, 300, 300, 300, 300, 300,
        ],
    };
    let tt_mixed = build_probe_timetable(
        &[
            NO_DELAY_PROFILE, // trip 0: active window, no delay profile -> 0
            0,                // trip 1: active window, MAX_CANCEL_BPS -> TRIP_CANCELLED
            0,                // trip 2: inactive window (PM only), MAX_CANCEL_BPS -> 0
            1,                // trip 3: active window, constant +5m -> 5
            1,                // trip 4: inactive window (Sat late), +5m -> 0
            99,               // trip 5: active window, out-of-bounds profile -> 0
        ],
        &[
            WINDOW_WEEKDAY_AM,
            WINDOW_WEEKDAY_AM,
            WINDOW_WEEKDAY_PM,
            WINDOW_WEEKDAY_AM,
            WINDOW_SATURDAY_LATE,
            WINDOW_WEEKDAY_AM,
        ],
    );

    let mut mixed_out = vec![123u16; tt_mixed.num_trips()];
    for draw in 0..20u64 {
        let mut draw_rng = Xoshiro256StarStar::seed_from_u64(splitmix64(900 + draw));
        sample_trip_perturbation(
            &tt_mixed,
            &delays,
            WINDOW_WEEKDAY_AM,
            &mut draw_rng,
            &mut mixed_out,
        );
        assert_eq!(mixed_out, vec![0, TRIP_CANCELLED, 0, 5, 0, 0]);
    }

    // End-to-end check: a single-trip corridor with MAX_CANCEL_BPS becomes
    // UNREACHABLE at both P50 and P90 while scheduled remains finite.
    let tt_cancel = build_probe_timetable(&[0], &[WINDOW_WEEKDAY_AM]);
    let target = [0u16];
    let q = RaptorQuery::depart_after(&target, 480, WINDOW_WEEKDAY_AM);
    let mc = run_monte_carlo_sequential(&tt_cancel, &delays, &q, 25, 7).expect("cancel MC");
    assert_eq!(mc.scheduled_mins[1], 20);
    assert_eq!(mc.p50_mins[1], UNREACHABLE);
    assert_eq!(mc.p90_mins[1], UNREACHABLE);
}
