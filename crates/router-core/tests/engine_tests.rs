#![forbid(unsafe_code)]

use router_core::fixtures::{
    TimetableBuilder, build_benchmark_fixture, build_london_validation_fixture,
};
use router_core::monte_carlo::{
    DEFAULT_NUM_DRAWS, combine_dual_pins, explain_hex, project_monte_carlo_to_hexes,
    project_to_hexes, run_monte_carlo_sequential,
};
use router_core::raptor::{
    LegKind, QueryError, QueryMode, RaptorQuery, TRIP_CANCELLED, UNREACHABLE, run_raptor,
};
use router_core::snapshot::{
    DelayTable, NO_DELAY_PROFILE, RentTable, SnapshotError, Timetable, TransitMode,
    WINDOW_SATURDAY_LATE, WINDOW_WEEKDAY_AM, WalkTable,
};

#[test]
fn snapshot_binary_round_trips_all_four_formats() {
    let fx = build_london_validation_fixture();

    let walk_bytes = fx.walks.to_bytes().expect("encode walks");
    let expected_walk_len = 20
        + 8 * fx.walks.num_hexes()
        + 4 * (fx.walks.num_stations() + 1)
        + 3 * fx.walks.num_edges();
    assert_eq!(walk_bytes.len(), expected_walk_len);
    let walks_decoded = WalkTable::from_bytes(&walk_bytes).expect("decode walks");
    assert_eq!(walks_decoded, fx.walks);

    let rent_bytes = fx.rents.to_bytes().expect("encode rents");
    assert_eq!(rent_bytes.len(), 12 + 12 * fx.rents.num_hexes());
    let rents_decoded = RentTable::from_bytes(&rent_bytes).expect("decode rents");
    assert_eq!(rents_decoded, fx.rents);

    let delay_bytes = fx.delays.to_bytes().expect("encode delays");
    assert_eq!(delay_bytes.len(), 12 + 20 * fx.delays.num_profiles());
    let delays_decoded = DelayTable::from_bytes(&delay_bytes).expect("decode delays");
    assert_eq!(delays_decoded, fx.delays);

    let tt_bytes = fx.timetable.to_bytes().expect("encode timetable");
    let tt_decoded = Timetable::from_bytes(&tt_bytes).expect("decode timetable");
    assert_eq!(tt_decoded, fx.timetable);
}

#[test]
fn walk_table_rejects_corruption_and_bounds_violations() {
    let fx = build_london_validation_fixture();
    let valid = fx.walks.to_bytes().unwrap();

    // Bad magic.
    let mut bad_magic = valid.clone();
    bad_magic[0] = b'X';
    assert!(matches!(
        WalkTable::from_bytes(&bad_magic),
        Err(SnapshotError::InvalidMagic { .. })
    ));

    // Unsupported version.
    let mut bad_ver = valid.clone();
    bad_ver[4..6].copy_from_slice(&2u16.to_le_bytes());
    assert!(matches!(
        WalkTable::from_bytes(&bad_ver),
        Err(SnapshotError::UnsupportedVersion { actual: 2, .. })
    ));

    // Trailing extra byte.
    let mut trailing = valid.clone();
    trailing.push(0);
    assert!(matches!(
        WalkTable::from_bytes(&trailing),
        Err(SnapshotError::LengthMismatch { .. })
    ));

    // Walk minutes > 20.
    let mut bad_walk = fx.walks.clone();
    bad_walk.edge_walk_mins[0] = 21;
    assert!(matches!(
        bad_walk.validate(),
        Err(SnapshotError::WalkMinsOutOfRange { value: 21, .. })
    ));

    // Non-ascending hex indices.
    let mut non_asc = fx.walks.clone();
    non_asc.hex_h3_indices[1] = non_asc.hex_h3_indices[0];
    assert!(matches!(
        non_asc.validate(),
        Err(SnapshotError::HexIndicesNotStrictlyAscending { index: 1 })
    ));

    // Edge hex id out of bounds.
    let mut oob_hex = fx.walks.clone();
    oob_hex.edge_hex_ids[0] = oob_hex.num_hexes() as u16;
    assert!(matches!(
        oob_hex.validate(),
        Err(SnapshotError::IndexOutOfBounds {
            field: "edge_hex_ids",
            ..
        })
    ));
}

#[test]
fn rent_and_delay_tables_reject_corruption() {
    let fx = build_london_validation_fixture();

    // Rent table length mismatch.
    let mut rent_bytes = fx.rents.to_bytes().unwrap();
    rent_bytes.pop();
    assert!(matches!(
        RentTable::from_bytes(&rent_bytes),
        Err(SnapshotError::LengthMismatch { .. })
    ));

    // Rent table non-ascending H3 indices.
    let mut bad_rents = fx.rents.clone();
    bad_rents.hex_h3_indices.swap(0, 1);
    assert!(matches!(
        bad_rents.validate(),
        Err(SnapshotError::HexIndicesNotStrictlyAscending { index: 1 })
    ));

    // Delay table p_cancel_bps > 10000.
    let mut bad_cancel = fx.delays.clone();
    bad_cancel.p_cancel_bps[0] = 10_001;
    assert!(matches!(
        bad_cancel.validate(),
        Err(SnapshotError::CancelBpsOutOfRange {
            profile_id: 0,
            value: 10_001
        })
    ));

    // Delay table non-monotonic quantiles.
    let mut bad_q = fx.delays.clone();
    bad_q.delay_quantiles_s[3] = bad_q.delay_quantiles_s[2] - 10;
    assert!(matches!(
        bad_q.validate(),
        Err(SnapshotError::DelayQuantilesNotMonotonic {
            profile_id: 0,
            quantile_index: 3
        })
    ));
}

#[test]
fn timetable_rejects_corruption_and_invalid_utf8() {
    let fx = build_london_validation_fixture();
    let valid = fx.timetable.to_bytes().unwrap();

    // Trailing byte.
    let mut trailing = valid.clone();
    trailing.push(0xFF);
    assert!(matches!(
        Timetable::from_bytes(&trailing),
        Err(SnapshotError::LengthMismatch { .. })
    ));

    // Invalid route mode.
    let mut bad_mode = fx.timetable.clone();
    bad_mode.route_mode[0] = 9;
    assert!(matches!(
        bad_mode.validate(),
        Err(SnapshotError::InvalidRouteMode { mode: 9 })
    ));

    // Invalid UTF-8 in stop names.
    let mut bad_utf8 = fx.timetable.clone();
    bad_utf8.stop_names_utf8[0] = 0xFF;
    assert!(matches!(
        bad_utf8.validate(),
        Err(SnapshotError::InvalidUtf8 {
            field: "stop_names_utf8",
            ..
        })
    ));

    // Out-of-bounds delay profile reference.
    let mut bad_profile = fx.timetable.clone();
    bad_profile.trip_delay_profile_id[0] = 99;
    assert!(matches!(
        bad_profile.validate_against_delays(&fx.delays),
        Err(SnapshotError::DelayProfileOutOfBounds {
            trip_id: 0,
            profile_id: 99,
            ..
        })
    ));
}

#[test]
fn reverse_and_forward_raptor_handle_delay_reordering() {
    // Route A -> B with two trips:
    // Trip 0: 08:20 -> 08:40
    // Trip 1: 08:30 -> 08:50
    let mut b = TimetableBuilder::new();
    let a = b.add_stop("Origin A");
    let dst = b.add_stop("Dest B");
    let r = b.add_route("Test Line", TransitMode::NationalRail, 1, vec![a, dst]);
    b.add_trip(
        r,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![500, 520],
        vec![500, 520],
    );
    b.add_trip(
        r,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![510, 530],
        vec![510, 530],
    );
    let tt = b.build().unwrap();

    // Case 1 (Forward-RAPTOR, depart 08:15 = 495):
    // Delay Trip 0 by +20m (08:40 -> 09:00), Trip 1 on time (08:30 -> 08:50).
    // Trip 1 overtakes Trip 0! Earliest arrival must be 08:50 (530), duration = 35m.
    let fwd_target = [a];
    let fwd_q = RaptorQuery::depart_after(&fwd_target, 495, WINDOW_WEEKDAY_AM);
    let fwd_res = run_raptor(&tt, &fwd_q, Some(&[20, 0])).unwrap();
    assert_eq!(fwd_res.best_times[usize::from(dst)], 530);
    assert_eq!(fwd_res.durations[usize::from(dst)], 35);

    // Case 2 (Reverse-RAPTOR, arrive by 09:00 = 540):
    // Delay Trip 0 by +25m (arrives 09:05 > 09:00 -> invalid), Trip 1 delayed +5m (arrives 08:55 <= 09:00).
    // Must pick Trip 1 (scheduled dep 08:30 = 510), duration = 540 - 510 = 30m (never shrinks under delay).
    let rev_target = [dst];
    let rev_q = RaptorQuery::arrive_by(&rev_target, 540, WINDOW_WEEKDAY_AM);
    let rev_res = run_raptor(&tt, &rev_q, Some(&[25, 5])).unwrap();
    assert_eq!(rev_res.best_times[usize::from(a)], 510);
    assert_eq!(rev_res.durations[usize::from(a)], 30);

    // Case 3 (Reverse-RAPTOR): Trip 1 delayed +15m (arrives 09:05 > 09:00), Trip 0 delayed +10m (arrives 08:50 <= 09:00).
    // Must fall back to Trip 0 (dep 08:20 = 500), duration = 40m.
    let rev_res_2 = run_raptor(&tt, &rev_q, Some(&[10, 15])).unwrap();
    assert_eq!(rev_res_2.best_times[usize::from(a)], 500);
    assert_eq!(rev_res_2.durations[usize::from(a)], 40);
}

#[test]
fn interchange_misses_under_delay_and_cancellation() {
    // A -> B1 (Leg 1) + 5m transfer B1 -> B2 + B2 -> C (Leg 2).
    // Leg 1 trips:
    //   Trip 0 (earlier): A 08:00 (480) -> B1 08:20 (500)
    //   Trip 1 (tight):   A 08:15 (495) -> B1 08:35 (515)
    // Leg 2 trip:
    //   Trip 2:           B2 08:42 (522) -> C 08:58 (538)
    // Scheduled: Trip 1 arrives B1 at 515 + 5m walk = 520 <= 522 -> catches Trip 2 (dep A = 495, dur = 45m).
    // Delay Trip 1 by +4m -> arrives B1 at 519 + 5m walk = 524 > 522 -> MISSES Trip 2!
    // Must fall back to Trip 0 (dep A = 480, dur = 60m).
    let mut b = TimetableBuilder::new();
    let a = b.add_stop("A");
    let b1 = b.add_stop("B1");
    let b2 = b.add_stop("B2");
    let c = b.add_stop("C");

    // Directed transfer B1 -> B2 only (verifies Reverse-RAPTOR uses incoming transfer transpose).
    b.add_transfer(b1, b2, 5);

    let r1 = b.add_route("Line 1", TransitMode::NationalRail, 1, vec![a, b1]);
    b.add_trip(
        r1,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![480, 500],
        vec![480, 500],
    );
    b.add_trip(
        r1,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![495, 515],
        vec![495, 515],
    );

    let r2 = b.add_route("Line 2", TransitMode::Tube, 2, vec![b2, c]);
    b.add_trip(
        r2,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![522, 538],
        vec![522, 538],
    );

    let tt = b.build().unwrap();
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: Vec::new(),
        delay_quantiles_s: Vec::new(),
    };
    let target_c = [c];
    let q = RaptorQuery::arrive_by(&target_c, 540, WINDOW_WEEKDAY_AM);

    // Scheduled catches tight connection via Trip 1.
    let sched = run_raptor(&tt, &q, None).unwrap();
    assert_eq!(sched.durations[usize::from(a)], 45);
    let legs = sched.reconstruct_legs(a, &tt, &delays);
    assert_eq!(legs.len(), 3);
    assert_eq!(legs[0].kind, LegKind::Transit);
    assert_eq!(legs[1].kind, LegKind::Transfer);
    assert_eq!(legs[1].duration_mins, 5);
    assert_eq!(legs[2].kind, LegKind::Transit);

    // +4m delay on Trip 1 breaks the interchange -> falls back to Trip 0 (60m).
    let delayed = run_raptor(&tt, &q, Some(&[0, 4, 0])).unwrap();
    assert_eq!(delayed.durations[usize::from(a)], 60);

    // Cancelling Leg 2 makes A unreachable.
    let cancelled = run_raptor(&tt, &q, Some(&[0, 0, TRIP_CANCELLED])).unwrap();
    assert_eq!(cancelled.durations[usize::from(a)], UNREACHABLE);
}

#[test]
fn forward_raptor_supports_midnight_rollover() {
    let fx = build_london_validation_fixture();
    let sat_journey = &fx.journeys[9];
    assert_eq!(sat_journey.mode, QueryMode::DepartAfter);
    assert_eq!(sat_journey.time_mins, 1410); // 23:30

    let sat_origin = [sat_journey.origin_stop];
    let q = RaptorQuery::depart_after(&sat_origin, sat_journey.time_mins, WINDOW_SATURDAY_LATE);
    let res = run_raptor(&fx.timetable, &q, None).unwrap();
    let dst = usize::from(sat_journey.destination_stop);
    // Piccadilly 23:36 -> KGX 23:44, Great Northern 23:55 -> Hatfield 24:25 (1465).
    assert_eq!(res.best_times[dst], 1465);
    assert_eq!(res.durations[dst], 55);

    let legs = res.reconstruct_legs(sat_journey.destination_stop, &fx.timetable, &fx.delays);
    assert_eq!(legs.len(), 2);
    assert_eq!(legs[0].from_stop_name, "Leicester Square");
    assert_eq!(legs[0].to_stop_name, "King's Cross");
    assert_eq!(legs[1].from_stop_name, "King's Cross");
    assert_eq!(legs[1].to_stop_name, "Hatfield");
    assert_eq!(legs[1].arrival_mins, Some(1465));
}

#[test]
fn monte_carlo_is_deterministic_and_shows_p90_degradation() {
    let fx = build_london_validation_fixture();
    let hatfield_journey = &fx.journeys[0]; // Hatfield -> King's Cross (Great Northern)
    let vic_journey = &fx.journeys[5]; // Victoria -> Canary Wharf (Tube)

    let kgx_target = [hatfield_journey.destination_stop];
    let q_kgx = RaptorQuery::arrive_by(&kgx_target, 540, WINDOW_WEEKDAY_AM);
    let mc1 = run_monte_carlo_sequential(&fx.timetable, &fx.delays, &q_kgx, DEFAULT_NUM_DRAWS, 42)
        .unwrap();
    let mc2 = run_monte_carlo_sequential(&fx.timetable, &fx.delays, &q_kgx, DEFAULT_NUM_DRAWS, 42)
        .unwrap();
    assert_eq!(mc1, mc2, "same seed must be bit-for-bit deterministic");

    #[cfg(feature = "parallel")]
    {
        let mc_par = router_core::monte_carlo::run_monte_carlo_parallel(
            &fx.timetable,
            &fx.delays,
            &q_kgx,
            DEFAULT_NUM_DRAWS,
            42,
        )
        .unwrap();
        assert_eq!(
            mc1, mc_par,
            "parallel Monte Carlo must match sequential bit-for-bit"
        );
    }

    let hat = usize::from(hatfield_journey.origin_stop);
    assert!(mc1.scheduled_mins[hat] < UNREACHABLE);
    assert!(mc1.p50_mins[hat] >= mc1.scheduled_mins[hat]);
    assert!(
        mc1.p90_mins[hat] > mc1.scheduled_mins[hat],
        "Hatfield Great Northern P90 ({}) should degrade above scheduled ({})",
        mc1.p90_mins[hat],
        mc1.scheduled_mins[hat]
    );

    // Compare against reliable Victoria -> Canary Wharf Tube journey.
    let cwf_target = [vic_journey.destination_stop];
    let q_cwf = RaptorQuery::arrive_by(&cwf_target, 540, WINDOW_WEEKDAY_AM);
    let mc_cwf =
        run_monte_carlo_sequential(&fx.timetable, &fx.delays, &q_cwf, DEFAULT_NUM_DRAWS, 42)
            .unwrap();
    let vic = usize::from(vic_journey.origin_stop);
    let hat_spread = mc1.p90_mins[hat] - mc1.scheduled_mins[hat];
    let vic_spread = mc_cwf.p90_mins[vic] - mc_cwf.scheduled_mins[vic];
    assert!(
        hat_spread > vic_spread,
        "Great Northern P90 spread ({hat_spread}m) should exceed Tube spread ({vic_spread}m)"
    );
}

#[test]
fn cancelled_draws_push_p90_to_unreachable_on_single_trip_corridor() {
    let mut builder = TimetableBuilder::new();
    let origin = builder.add_stop("Origin");
    let dest = builder.add_stop("Dest");
    let route = builder.add_route(
        "Sparse Rail",
        TransitMode::NationalRail,
        1,
        vec![origin, dest],
    );
    builder.add_trip(route, WINDOW_WEEKDAY_AM, 0, vec![500, 530], vec![500, 530]);
    let tt = builder.build().unwrap();

    // 25% cancellation rate on a single-trip corridor -> >10% draws fail, so P90 == UNREACHABLE
    // while P50 remains reachable.
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: vec![2500],
        delay_quantiles_s: vec![0, 0, 0, 0, 0, 0, 0, 0, 0],
    };
    let dest_target = [dest];
    let query = RaptorQuery::arrive_by(&dest_target, 540, WINDOW_WEEKDAY_AM);
    let mc = run_monte_carlo_sequential(&tt, &delays, &query, 100, 7).unwrap();
    assert_eq!(mc.scheduled_mins[usize::from(origin)], 40);
    assert_eq!(mc.p50_mins[usize::from(origin)], 40);
    assert_eq!(mc.p90_mins[usize::from(origin)], UNREACHABLE);
}

#[test]
fn hex_projection_dual_pin_and_explainability() {
    let fx = build_london_validation_fixture();
    let kgx = fx.journeys[0].destination_stop;
    let pad = fx.journeys[8].destination_stop;

    let kgx_target = [kgx];
    let pad_target = [pad];
    let q_kgx = RaptorQuery::arrive_by(&kgx_target, 540, WINDOW_WEEKDAY_AM);
    let q_pad = RaptorQuery::arrive_by(&pad_target, 540, WINDOW_WEEKDAY_AM);

    let mc_kgx =
        run_monte_carlo_sequential(&fx.timetable, &fx.delays, &q_kgx, DEFAULT_NUM_DRAWS, 42)
            .unwrap();
    let mc_pad =
        run_monte_carlo_sequential(&fx.timetable, &fx.delays, &q_pad, DEFAULT_NUM_DRAWS, 42)
            .unwrap();

    let hex_kgx = project_monte_carlo_to_hexes(&mc_kgx, &fx.walks);
    let hex_pad = project_monte_carlo_to_hexes(&mc_pad, &fx.walks);
    assert_eq!(hex_kgx.num_hexes, fx.walks.num_hexes());

    // Verify single-pass hex projection adds exact walk time.
    let hat_hex = fx.journeys[0].origin_hex_index;
    let hat_stop = usize::from(fx.journeys[0].origin_stop);
    assert_eq!(
        hex_kgx.scheduled_mins[hat_hex],
        mc_kgx.scheduled_mins[hat_stop] + 5
    );

    // Dual-pin overlap takes elementwise max and propagates UNREACHABLE.
    let dual = combine_dual_pins(&hex_kgx.p50_mins, &hex_pad.p50_mins).unwrap();
    for (i, &combined) in dual.iter().enumerate() {
        assert_eq!(combined, hex_kgx.p50_mins[i].max(hex_pad.p50_mins[i]));
    }
    let with_unreach = combine_dual_pins(&[20, UNREACHABLE, 30], &[25, 15, 10]).unwrap();
    assert_eq!(with_unreach, vec![25, UNREACHABLE, 30]);
    assert!(matches!(
        combine_dual_pins(&[10], &[10, 20]),
        Err(QueryError::PinLengthMismatch { .. })
    ));

    // Direct project_to_hexes skips unreachable stations cleanly.
    let all_unreach = vec![UNREACHABLE; fx.timetable.num_stops()];
    let hex_unreach = project_to_hexes(&all_unreach, &fx.walks);
    assert!(hex_unreach.iter().all(|&t| t == UNREACHABLE));

    // Explain Hatfield hex -> King's Cross.
    let explanation = explain_hex(
        hat_hex,
        &fx.timetable,
        &fx.delays,
        &fx.walks,
        Some(&fx.rents),
        &q_kgx,
        DEFAULT_NUM_DRAWS,
        42,
    )
    .unwrap();
    assert_eq!(explanation.best_station_name.as_deref(), Some("Hatfield"));
    assert_eq!(explanation.walk_mins, Some(5));
    assert_eq!(explanation.scheduled_mins, hex_kgx.scheduled_mins[hat_hex]);
    assert_eq!(explanation.median_rent_gbp, Some(1450));
    assert_eq!(explanation.legs.len(), 1);
    let risk = explanation
        .dominant_risk
        .expect("Hatfield -> KGX must report dominant reliability risk");
    assert_eq!(risk.route_name, "Great Northern");
    assert_eq!(risk.p_cancel_bps, 750);
}

#[test]
fn benchmark_fixture_round_trips_and_routes() {
    let bench = build_benchmark_fixture(120, 1_500, 42);
    let tt_bytes = bench.timetable.to_bytes().unwrap();
    let delay_bytes = bench.delays.to_bytes().unwrap();
    let walk_bytes = bench.walks.to_bytes().unwrap();
    let rent_bytes = bench.rents.to_bytes().unwrap();

    assert_eq!(Timetable::from_bytes(&tt_bytes).unwrap(), bench.timetable);
    assert_eq!(DelayTable::from_bytes(&delay_bytes).unwrap(), bench.delays);
    assert_eq!(WalkTable::from_bytes(&walk_bytes).unwrap(), bench.walks);
    assert_eq!(RentTable::from_bytes(&rent_bytes).unwrap(), bench.rents);

    let hub_target = [bench.central_hub_stop];
    let q = RaptorQuery::arrive_by(&hub_target, 540, WINDOW_WEEKDAY_AM);
    let mc = run_monte_carlo_sequential(&bench.timetable, &bench.delays, &q, 10, 42).unwrap();
    let hexes = project_monte_carlo_to_hexes(&mc, &bench.walks);
    let reachable = hexes
        .scheduled_mins
        .iter()
        .filter(|&&t| t < UNREACHABLE)
        .count();
    assert!(
        reachable > 1_000,
        "expected majority of benchmark hexes to be reachable, got {reachable}"
    );
}
