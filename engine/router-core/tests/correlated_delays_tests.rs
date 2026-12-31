#![forbid(unsafe_code)]

use router_core::fixtures::{TimetableBuilder, build_london_validation_fixture};
use router_core::monte_carlo::{DEFAULT_NUM_DRAWS, run_monte_carlo_sequential};
use router_core::raptor::{RaptorQuery, UNREACHABLE};
use router_core::snapshot::{
    DelayTable, MAX_CANCEL_BPS, NO_DELAY_PROFILE, Timetable, TransitMode, WINDOW_WEEKDAY_AM,
};

/// Minutes late on a typical London bus, from the 10th percentile to the 99th.
/// The median is 2 minutes and the 90th percentile 7.
const BUS_QUANTILES_S: [i16; 9] = [0, 60, 120, 180, 240, 300, 420, 540, 720];

/// Give each line its own delays and share of trips cancelled.
fn delay_table(lines: &[([i16; 9], u16)]) -> DelayTable {
    DelayTable {
        flags: 0,
        p_cancel_bps: lines.iter().map(|line| line.1).collect(),
        delay_quantiles_s: lines.iter().flat_map(|line| line.0).collect(),
    }
}

/// Return the P50 and P90 of a 20-minute ride, given each trip's departure and
/// line. The journey starts at 08:00 = 480.
fn ride_times(trips: &[(u16, u16)], delays: &DelayTable, seed: u64) -> (u16, u16) {
    let mut builder = TimetableBuilder::new();
    let from = builder.add_stop("Peckham");
    let to = builder.add_stop("Bank");
    for (idx, &(dep, line)) in trips.iter().enumerate() {
        // Use a route for each trip, so that a later one can overtake.
        let route = builder.add_route("Bus", TransitMode::Bus, idx as u16, vec![from, to]);
        let times = vec![dep, dep + 20];
        builder.add_trip(route, WINDOW_WEEKDAY_AM, line, times.clone(), times);
    }
    let timetable = builder.build().expect("valid ride");
    let target = [from];
    let query = RaptorQuery::depart_after(&target, 480, WINDOW_WEEKDAY_AM);
    let times = run_monte_carlo_sequential(&timetable, delays, &query, DEFAULT_NUM_DRAWS, seed)
        .expect("ride times");
    assert_eq!(times.scheduled_mins[usize::from(to)], 20);
    (
        times.p50_mins[usize::from(to)],
        times.p90_mins[usize::from(to)],
    )
}

#[test]
fn delays_match_the_delay_profile() {
    let wide = [0, 600, 1200, 1800, 2400, 3000, 3600, 4200, 4800];
    let delays = delay_table(&[(BUS_QUANTILES_S, 0), (wide, 0)]);
    // On average over many maps, so that no lucky seed can hide a lean.
    let average = |line| {
        let maps = (0..50).map(|seed| ride_times(&[(480, line)], &delays, seed));
        let (p50, p90) = maps.fold((0, 0), |sum, map| (sum.0 + map.0, sum.1 + map.1));
        (f64::from(p50) / 50.0, f64::from(p90) / 50.0)
    };
    for (line, expected) in [(0, (22.0, 27.0)), (1, (40.0, 80.0))] {
        let (p50, p90) = average(line);
        assert!((p50 - expected.0).abs() <= 1.0, "line {line}: P50 {p50}");
        // Longer delays are rarer, so averaging a few days leans a little late.
        assert!((p90 - expected.1).abs() <= 1.5, "line {line}: P90 {p90}");
    }
}

#[test]
fn trips_on_a_line_are_late_together_but_not_equally() {
    // If all five were equally late, the first would take 40 minutes on the
    // middle day. If they had nothing in common, a bad day would take about 35.
    let wide = [0, 600, 1200, 1800, 2400, 3000, 3600, 4200, 4800];
    for seed in 0..50 {
        let (p50, p90) = ride_times(&[(480, 0); 5], &delay_table(&[(wide, 0)]), seed);
        assert!(p50 <= 36 && p90 >= 45, "P50 {p50}, P90 {p90}");
    }
}

#[test]
fn trips_are_cancelled_as_often_as_the_profile_says() {
    // Anyone whose bus is cancelled waits for the one half an hour later.
    let trips = [(480, 0), (510, 1)];
    for seed in 0..50 {
        let p90 = |cancel_bps| {
            let delays = delay_table(&[([0; 9], cancel_bps), ([0; 9], 0)]);
            ride_times(&trips, &delays, seed).1
        };
        assert_eq!((p90(600), p90(1400)), (20, 50), "seed {seed}");
    }
}

#[test]
fn a_line_does_not_lose_all_its_trips_at_once() {
    // Each bus is cancelled on 15 days in 100, but both on only 2 or so.
    let delays = delay_table(&[([0; 9], 1500), ([0; 9], 0)]);
    for seed in 0..50 {
        let times = ride_times(&[(480, 0), (480, 0), (510, 1)], &delays, seed);
        assert_eq!(times, (20, 20), "seed {seed}");
    }
}

#[test]
fn trips_without_usable_delays_run_on_time() {
    let delays = delay_table(&[([600; 9], MAX_CANCEL_BPS), ([300; 9], 0)]);
    let cases = [
        (NO_DELAY_PROFILE, (20, 20)),
        (0, (UNREACHABLE, UNREACHABLE)),
        (1, (25, 25)),
    ];
    for (line, expected) in cases {
        assert_eq!(ride_times(&[(480, line)], &delays, 7), expected);
    }
    assert_eq!(
        ride_times(&[(480, NO_DELAY_PROFILE)], &delay_table(&[]), 7),
        (20, 20)
    );
}

#[test]
fn a_map_is_close_to_one_from_many_more_days() {
    let fx = build_london_validation_fixture();
    let bank = [fx.journeys[0].destination_stop];
    let query = RaptorQuery::arrive_by(&bank, 540, WINDOW_WEEKDAY_AM);
    let run = |days, seed| {
        run_monte_carlo_sequential(&fx.timetable, &fx.delays, &query, days, seed).expect("map")
    };
    let truth = run(4_000, 1_000);
    let (mut p50_error, mut p90_error, mut lean, mut count) = (0.0, 0.0, 0.0, 0.0);
    for seed in 0..20 {
        let map = run(DEFAULT_NUM_DRAWS, seed);
        for stop in 0..map.p90_mins.len() {
            let times = [
                map.scheduled_mins[stop],
                map.p50_mins[stop],
                map.p90_mins[stop],
            ];
            assert!(times.is_sorted(), "stop {stop}: {times:?}");
            if map.p90_mins[stop] == UNREACHABLE || truth.p90_mins[stop] == UNREACHABLE {
                continue;
            }
            let p90 = f64::from(map.p90_mins[stop]) - f64::from(truth.p90_mins[stop]);
            p50_error += (f64::from(map.p50_mins[stop]) - f64::from(truth.p50_mins[stop])).powi(2);
            p90_error += p90.powi(2);
            lean += p90;
            count += 1.0;
        }
    }
    let (p50, p90, lean) = (
        (p50_error / count).sqrt(),
        (p90_error / count).sqrt(),
        lean / count,
    );
    // Leaving each day to chance misses the middle day by 0.5 minutes.
    assert!(
        p50 < 0.4 && p90 < 0.8 && lean.abs() < 0.2,
        "P50 {p50}, P90 {p90}, lean {lean}"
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

    // 4. To work by 09:00 = 540, people set off for the 08:40, but the buses
    // before it are late too and still to come. So a bus every 2 minutes hides
    // most of a shared delay, and one every 10 minutes does not.
    let p90_delta = |every: u16| {
        let mut builder = TimetableBuilder::new();
        let origin = builder.add_stop("Peckham");
        let dest = builder.add_stop("Bank");
        let bus = builder.add_route("Bus 63", TransitMode::Bus, 63, vec![origin, dest]);
        for step in 0..=20 / every {
            let dep = 500 + step * every;
            let times = vec![dep, dep + 20];
            builder.add_trip(bus, WINDOW_WEEKDAY_AM, 0, times.clone(), times);
        }
        let tt = builder.build().expect("valid arrive-by corridor");
        let target = [dest];
        let query = RaptorQuery::arrive_by(&target, 540, WINDOW_WEEKDAY_AM);
        let mc = run_monte_carlo_sequential(&tt, &delays, &query, num_draws, seed)
            .expect("arrive-by corridor MC");
        assert_eq!(mc.scheduled_mins[usize::from(origin)], 20);
        mc.p90_mins[usize::from(origin)] - 20
    };
    let (frequent, sparse) = (p90_delta(2), p90_delta(10));
    assert!(
        frequent <= 3,
        "frequent buses should hide delays, got +{frequent}m"
    );
    assert!(
        sparse >= 5,
        "sparse buses should show delays, got +{sparse}m"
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
    let other_seed =
        run_monte_carlo_sequential(&fx.timetable, &fx.delays, &query, DEFAULT_NUM_DRAWS, 43)
            .expect("run with another seed");
    assert_ne!(seq_a.p90_mins, other_seed.p90_mins);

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
