#![forbid(unsafe_code)]

use router_core::fixtures::{
    TimetableBuilder, build_benchmark_fixture, build_london_validation_fixture,
};
use router_core::monte_carlo::{
    AccessMode, AccessUnionIndex, DEFAULT_NUM_DRAWS, combine_dual_pins, explain_hex,
    explain_hex_with_max_walk, explain_union_hex, project_monte_carlo_to_hexes,
    project_monte_carlo_to_hexes_with_max_walk, project_monte_carlo_to_union_hexes,
    project_to_hexes, project_to_hexes_with_max_walk, run_monte_carlo, run_monte_carlo_sequential,
};
use router_core::raptor::{
    DEFAULT_MAX_ROUNDS, JourneyLeg, LegKind, QueryError, QueryMode, RaptorQuery, RaptorResult,
    RaptorScratch, SAME_STOP_BUS_TRANSFER_MINS, SAME_STOP_RAIL_TRANSFER_MINS, TRIP_CANCELLED,
    UNREACHABLE, run_raptor, run_raptor_durations_into,
};
use router_core::snapshot::{
    DelayTable, HexRentRecord, MAGIC_RENTS, MAX_HEXES, MAX_ROUTES, MAX_STOPS, NO_DELAY_PROFILE,
    RENTS_VERSION_V1, RENTS_VERSION_V2, RENTS_VERSION_V3, RentTable, SnapshotError, Timetable,
    TransitMode, WINDOW_SATURDAY_LATE, WINDOW_WEEKDAY_AM, WINDOW_WEEKDAY_PM, WalkTable,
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
    assert_eq!(rent_bytes.len(), 12 + 22 * fx.rents.num_hexes());
    assert_eq!(
        u16::from_le_bytes([rent_bytes[4], rent_bytes[5]]),
        RENTS_VERSION_V3
    );
    let rents_decoded = RentTable::from_bytes(&rent_bytes).expect("decode rents");
    assert_eq!(rents_decoded, fx.rents);

    // Verify fixture bedroom bands satisfy 1-bed < all <= 2-bed < 3-bed
    // and sold-price sample metadata round-trips through lookup_bands.
    for i in 0..fx.rents.num_hexes() {
        let r_all = fx.rents.median_rent_gbp[i];
        let r_1 = fx.rents.median_rent_1bed_gbp[i];
        let r_2 = fx.rents.median_rent_2bed_gbp[i];
        let r_3 = fx.rents.median_rent_3bed_gbp[i];
        assert!(r_1 > 0 && r_1 < r_all && r_all <= r_2 && r_2 < r_3);
        let rec = rents_decoded
            .lookup_bands(fx.rents.hex_h3_indices[i])
            .expect("lookup fixture hex");
        assert_eq!(rec.price_sales_count, Some(fx.rents.price_sales_count[i]));
        assert_eq!(rec.last_sold_days, Some(fx.rents.last_sold_days[i]));
    }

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

    // Walk minutes == 30 is valid (inclusive limit), > 30 is rejected.
    let mut max_walk = fx.walks.clone();
    max_walk.edge_walk_mins[0] = 30;
    assert!(max_walk.validate().is_ok());

    let mut bad_walk = fx.walks.clone();
    bad_walk.edge_walk_mins[0] = 31;
    assert!(matches!(
        bad_walk.validate(),
        Err(SnapshotError::WalkMinsOutOfRange { value: 31, .. })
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
fn walk_v1_rejects_flags_and_non_increasing_station_edges() {
    let mut walks = WalkTable {
        flags: 0,
        hex_h3_indices: vec![0x0891_94ad_1683_ffff, 0x0891_94ad_229b_ffff],
        station_edge_offsets: vec![0, 2, 4],
        edge_hex_ids: vec![0, 1, 0, 1],
        edge_walk_mins: vec![2, 3, 4, 5],
    };
    let valid = walks.to_bytes().unwrap();
    let mut bytes = valid.clone();
    bytes[6] = 1;
    walks.flags = 1;
    assert!(walks.to_bytes().is_err());
    assert!(WalkTable::from_bytes(&bytes).is_err());

    walks.flags = 0;
    let second_station = 20 + 8 * 2 + 4 * 3 + 2 * 2;
    for ids in [[1u16, 0], [1, 1]] {
        walks.edge_hex_ids[2..].copy_from_slice(&ids);
        let mut bytes = valid.clone();
        for (chunk, id) in bytes[second_station..]
            .as_chunks_mut::<2>()
            .0
            .iter_mut()
            .zip(ids)
        {
            chunk.copy_from_slice(&id.to_le_bytes());
        }
        assert!(walks.to_bytes().is_err());
        assert!(WalkTable::from_bytes(&bytes).is_err());
    }
}

#[test]
fn rent_table_decodes_legacy_v1_with_zero_bedroom_bands() {
    let h0 = 0x0891_94ad_1683_ffffu64;
    let h1 = 0x0891_94ad_229b_ffffu64;

    let mut v1_bytes = Vec::with_capacity(12 + 12 * 2);
    v1_bytes.extend_from_slice(&MAGIC_RENTS);
    v1_bytes.extend_from_slice(&RENTS_VERSION_V1.to_le_bytes());
    v1_bytes.extend_from_slice(&0u16.to_le_bytes());
    v1_bytes.extend_from_slice(&2u32.to_le_bytes());
    v1_bytes.extend_from_slice(&h0.to_le_bytes());
    v1_bytes.extend_from_slice(&h1.to_le_bytes());
    v1_bytes.extend_from_slice(&2400u16.to_le_bytes());
    v1_bytes.extend_from_slice(&0u16.to_le_bytes());
    v1_bytes.extend_from_slice(&650u16.to_le_bytes());
    v1_bytes.extend_from_slice(&500u16.to_le_bytes());

    let decoded = RentTable::from_bytes(&v1_bytes).expect("decode legacy LCMR v1");
    assert_eq!(decoded.flags, 0);
    assert_eq!(decoded.hex_h3_indices, vec![h0, h1]);
    assert_eq!(decoded.median_rent_gbp, vec![2400, 0]);
    assert_eq!(decoded.median_rent_1bed_gbp, vec![0, 0]);
    assert_eq!(decoded.median_rent_2bed_gbp, vec![0, 0]);
    assert_eq!(decoded.median_rent_3bed_gbp, vec![0, 0]);
    assert_eq!(decoded.median_price_k_gbp, vec![650, 500]);
    assert_eq!(decoded.price_sales_count, vec![0, 0]);
    assert_eq!(decoded.last_sold_days, vec![0, 0]);

    assert_eq!(decoded.lookup_h3(h0), Some((Some(2400), Some(650))));
    assert_eq!(
        decoded.lookup_bands(h0),
        Some(HexRentRecord {
            median_rent_gbp: Some(2400),
            median_rent_1bed_gbp: None,
            median_rent_2bed_gbp: None,
            median_rent_3bed_gbp: None,
            median_price_k_gbp: Some(650),
            price_sales_count: None,
            last_sold_days: None,
        })
    );
    assert_eq!(decoded.lookup_h3(h1), Some((None, Some(500))));

    // Re-encoding upgrades to canonical LCMR v3.
    let v3_bytes = decoded.to_bytes().expect("re-encode as v3");
    assert_eq!(v3_bytes.len(), 12 + 22 * 2);
    assert_eq!(
        u16::from_le_bytes([v3_bytes[4], v3_bytes[5]]),
        RENTS_VERSION_V3
    );
    assert_eq!(RentTable::from_bytes(&v3_bytes).unwrap(), decoded);
}

#[test]
fn rent_table_decodes_legacy_v2_with_zero_sales_metadata() {
    let h0 = 0x0891_94ad_1683_ffffu64;
    let h1 = 0x0891_94ad_229b_ffffu64;

    let mut v2_bytes = Vec::with_capacity(12 + 18 * 2);
    v2_bytes.extend_from_slice(&MAGIC_RENTS);
    v2_bytes.extend_from_slice(&RENTS_VERSION_V2.to_le_bytes());
    v2_bytes.extend_from_slice(&0u16.to_le_bytes());
    v2_bytes.extend_from_slice(&2u32.to_le_bytes());
    v2_bytes.extend_from_slice(&h0.to_le_bytes());
    v2_bytes.extend_from_slice(&h1.to_le_bytes());
    v2_bytes.extend_from_slice(&2400u16.to_le_bytes());
    v2_bytes.extend_from_slice(&0u16.to_le_bytes());
    v2_bytes.extend_from_slice(&1850u16.to_le_bytes());
    v2_bytes.extend_from_slice(&0u16.to_le_bytes());
    v2_bytes.extend_from_slice(&2500u16.to_le_bytes());
    v2_bytes.extend_from_slice(&0u16.to_le_bytes());
    v2_bytes.extend_from_slice(&3200u16.to_le_bytes());
    v2_bytes.extend_from_slice(&0u16.to_le_bytes());
    v2_bytes.extend_from_slice(&650u16.to_le_bytes());
    v2_bytes.extend_from_slice(&500u16.to_le_bytes());

    let decoded = RentTable::from_bytes(&v2_bytes).expect("decode legacy LCMR v2");
    assert_eq!(decoded.flags, 0);
    assert_eq!(decoded.hex_h3_indices, vec![h0, h1]);
    assert_eq!(decoded.median_rent_gbp, vec![2400, 0]);
    assert_eq!(decoded.median_rent_1bed_gbp, vec![1850, 0]);
    assert_eq!(decoded.median_rent_2bed_gbp, vec![2500, 0]);
    assert_eq!(decoded.median_rent_3bed_gbp, vec![3200, 0]);
    assert_eq!(decoded.median_price_k_gbp, vec![650, 500]);
    assert_eq!(decoded.price_sales_count, vec![0, 0]);
    assert_eq!(decoded.last_sold_days, vec![0, 0]);

    assert_eq!(
        decoded.lookup_bands(h0),
        Some(HexRentRecord {
            median_rent_gbp: Some(2400),
            median_rent_1bed_gbp: Some(1850),
            median_rent_2bed_gbp: Some(2500),
            median_rent_3bed_gbp: Some(3200),
            median_price_k_gbp: Some(650),
            price_sales_count: None,
            last_sold_days: None,
        })
    );
    assert_eq!(
        decoded.lookup_bands(h1),
        Some(HexRentRecord {
            median_rent_gbp: None,
            median_rent_1bed_gbp: None,
            median_rent_2bed_gbp: None,
            median_rent_3bed_gbp: None,
            median_price_k_gbp: Some(500),
            price_sales_count: None,
            last_sold_days: None,
        })
    );

    // Re-encoding upgrades to canonical LCMR v3.
    let v3_bytes = decoded.to_bytes().expect("re-encode as v3");
    assert_eq!(v3_bytes.len(), 12 + 22 * 2);
    assert_eq!(
        u16::from_le_bytes([v3_bytes[4], v3_bytes[5]]),
        RENTS_VERSION_V3
    );
    assert_eq!(RentTable::from_bytes(&v3_bytes).unwrap(), decoded);
}

#[test]
fn rent_table_v3_round_trips_sales_metadata_and_decodes_zero_as_none() {
    let h0 = 0x0891_94ad_1683_ffffu64;
    let h1 = 0x0891_94ad_229b_ffffu64;
    let rents = RentTable {
        flags: 0,
        hex_h3_indices: vec![h0, h1],
        median_rent_gbp: vec![2400, 1800],
        median_rent_1bed_gbp: vec![1850, 0],
        median_rent_2bed_gbp: vec![2500, 0],
        median_rent_3bed_gbp: vec![3200, 0],
        median_price_k_gbp: vec![650, 0],
        price_sales_count: vec![27, 0],
        last_sold_days: vec![20_150, 0],
    };

    let n = rents.num_hexes();
    let mut expected_bytes = Vec::with_capacity(12 + 22 * n);
    // 12-byte header: magic, version = 3, flags = 0, num_hexes = 2.
    expected_bytes.extend_from_slice(&MAGIC_RENTS);
    expected_bytes.extend_from_slice(&RENTS_VERSION_V3.to_le_bytes());
    expected_bytes.extend_from_slice(&0u16.to_le_bytes());
    expected_bytes.extend_from_slice(&(n as u32).to_le_bytes());
    // Exact little-endian wire layout for LCMR v3 body arrays.
    expected_bytes.extend_from_slice(&h0.to_le_bytes());
    expected_bytes.extend_from_slice(&h1.to_le_bytes());
    expected_bytes.extend_from_slice(&2400u16.to_le_bytes());
    expected_bytes.extend_from_slice(&1800u16.to_le_bytes());
    expected_bytes.extend_from_slice(&1850u16.to_le_bytes());
    expected_bytes.extend_from_slice(&0u16.to_le_bytes());
    expected_bytes.extend_from_slice(&2500u16.to_le_bytes());
    expected_bytes.extend_from_slice(&0u16.to_le_bytes());
    expected_bytes.extend_from_slice(&3200u16.to_le_bytes());
    expected_bytes.extend_from_slice(&0u16.to_le_bytes());
    expected_bytes.extend_from_slice(&650u16.to_le_bytes());
    expected_bytes.extend_from_slice(&0u16.to_le_bytes());
    expected_bytes.extend_from_slice(&27u16.to_le_bytes());
    expected_bytes.extend_from_slice(&0u16.to_le_bytes());
    expected_bytes.extend_from_slice(&20_150u16.to_le_bytes());
    expected_bytes.extend_from_slice(&0u16.to_le_bytes());

    let bytes = rents.to_bytes().expect("encode v3");
    assert_eq!(bytes.len(), 12 + 22 * n);
    assert_eq!(&bytes[0..4], &MAGIC_RENTS);
    assert_eq!(u16::from_le_bytes([bytes[4], bytes[5]]), RENTS_VERSION_V3);
    assert_eq!(u16::from_le_bytes([bytes[6], bytes[7]]), 0);
    assert_eq!(
        u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]),
        n as u32
    );
    assert_eq!(
        &bytes[12..12 + 8 * n],
        [h0.to_le_bytes(), h1.to_le_bytes()].concat()
    );
    assert_eq!(
        &bytes[12 + 8 * n..12 + 10 * n],
        [2400u16.to_le_bytes(), 1800u16.to_le_bytes()].concat()
    );
    assert_eq!(
        &bytes[12 + 10 * n..12 + 12 * n],
        [1850u16.to_le_bytes(), 0u16.to_le_bytes()].concat()
    );
    assert_eq!(
        &bytes[12 + 12 * n..12 + 14 * n],
        [2500u16.to_le_bytes(), 0u16.to_le_bytes()].concat()
    );
    assert_eq!(
        &bytes[12 + 14 * n..12 + 16 * n],
        [3200u16.to_le_bytes(), 0u16.to_le_bytes()].concat()
    );
    assert_eq!(
        &bytes[12 + 16 * n..12 + 18 * n],
        [650u16.to_le_bytes(), 0u16.to_le_bytes()].concat()
    );
    assert_eq!(
        &bytes[12 + 18 * n..12 + 20 * n],
        [27u16.to_le_bytes(), 0u16.to_le_bytes()].concat()
    );
    assert_eq!(
        &bytes[12 + 20 * n..12 + 22 * n],
        [20_150u16.to_le_bytes(), 0u16.to_le_bytes()].concat()
    );
    assert_eq!(bytes, expected_bytes);

    let decoded = RentTable::from_bytes(&expected_bytes).expect("decode v3");
    assert_eq!(decoded, rents);
    assert_eq!(
        decoded.lookup_bands(h0),
        Some(HexRentRecord {
            median_rent_gbp: Some(2400),
            median_rent_1bed_gbp: Some(1850),
            median_rent_2bed_gbp: Some(2500),
            median_rent_3bed_gbp: Some(3200),
            median_price_k_gbp: Some(650),
            price_sales_count: Some(27),
            last_sold_days: Some(20_150),
        })
    );
    assert_eq!(
        decoded.lookup_bands(h1),
        Some(HexRentRecord {
            median_rent_gbp: Some(1800),
            median_rent_1bed_gbp: None,
            median_rent_2bed_gbp: None,
            median_rent_3bed_gbp: None,
            median_price_k_gbp: None,
            price_sales_count: None,
            last_sold_days: None,
        })
    );

    // Unsupported version v4 returns expected = RENTS_VERSION_V3.
    let mut bad_ver = bytes.clone();
    bad_ver[4..6].copy_from_slice(&4u16.to_le_bytes());
    assert_eq!(
        RentTable::from_bytes(&bad_ver),
        Err(SnapshotError::UnsupportedVersion {
            expected: RENTS_VERSION_V3,
            actual: 4,
        })
    );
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
    assert_eq!(legs[0].to_stop_name, "King's Cross St. Pancras");
    assert_eq!(legs[1].from_stop_name, "King's Cross St. Pancras");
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
    assert_eq!(explanation.median_rent_1bed_gbp, Some(1130));
    assert_eq!(explanation.median_rent_2bed_gbp, Some(1520));
    assert_eq!(explanation.median_rent_3bed_gbp, Some(1960));
    assert_eq!(explanation.median_price_k_gbp, Some(410));
    assert_eq!(
        explanation.price_sales_count,
        Some(fx.rents.price_sales_count[hat_hex])
    );
    assert_eq!(
        explanation.last_sold_days,
        Some(fx.rents.last_sold_days[hat_hex])
    );
    assert_eq!(explanation.legs.len(), 1);
    let risk = explanation
        .dominant_risk
        .expect("Hatfield -> KGX must report dominant reliability risk");
    assert_eq!(risk.route_name, "Great Northern");
    assert_eq!(risk.p_cancel_bps, 750);
}

#[test]
fn zero_draws_report_scheduled_times_as_p50_and_p90() {
    let fx = build_london_validation_fixture();
    let target = [fx.journeys[0].destination_stop];
    let query = RaptorQuery::arrive_by(&target, 540, WINDOW_WEEKDAY_AM);
    let scheduled = run_raptor(&fx.timetable, &query, None).unwrap().durations;

    // `run_monte_carlo` is parallel when that feature is enabled.
    for run in [run_monte_carlo_sequential, run_monte_carlo] {
        let mc = run(&fx.timetable, &fx.delays, &query, 0, 42).unwrap();
        assert_eq!(mc.scheduled_mins, scheduled);
        assert_eq!(mc.p50_mins, scheduled);
        assert_eq!(mc.p90_mins, scheduled);
    }
}

#[test]
fn explaining_an_unreachable_hex_returns_no_station_or_legs() {
    let fx = build_london_validation_fixture();
    // No weekday AM service runs outbound to Hatfield.
    let target = [fx.journeys[0].origin_stop];
    let query = RaptorQuery::arrive_by(&target, 540, WINDOW_WEEKDAY_AM);
    let explanation = explain_hex(
        fx.journeys[1].origin_hex_index,
        &fx.timetable,
        &fx.delays,
        &fx.walks,
        Some(&fx.rents),
        &query,
        DEFAULT_NUM_DRAWS,
        42,
    )
    .unwrap();
    assert_eq!(explanation.scheduled_mins, UNREACHABLE);
    assert_eq!(explanation.p50_mins, UNREACHABLE);
    assert_eq!(explanation.p90_mins, UNREACHABLE);
    assert_eq!(explanation.best_station_id, None);
    assert_eq!(explanation.best_station_name, None);
    assert_eq!(explanation.walk_mins, None);
    assert_eq!(explanation.legs, [] as [JourneyLeg; 0]);
    assert!(explanation.dominant_risk.is_none());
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

#[test]
fn in_round_stop_mark_does_not_skip_downstream_route_depart_after() {
    // Round 0 seeds A at 480 and relaxes transfer A -> B (10m) to 490, marking
    // both A and B. In round 1, R0 (A -> B) is scanned first because it serves A
    // and improves B to 485. R1 (B -> C) is scanned second in the same round and
    // must still see B as marked from round 0 so B -> C -> D -> E -> F completes
    // within 4 transit rounds (and B -> C completes in max_rounds = 1).
    let mut builder = TimetableBuilder::new();
    let stop_a = builder.add_stop("A");
    let stop_b = builder.add_stop("B");
    let stop_c = builder.add_stop("C");
    let stop_d = builder.add_stop("D");
    let stop_e = builder.add_stop("E");
    let stop_f = builder.add_stop("F");

    builder.add_transfer(stop_a, stop_b, 10);

    let r0 = builder.add_route("R0 Fast", TransitMode::Tube, 1, vec![stop_a, stop_b]);
    builder.add_trip(
        r0,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![480, 485],
        vec![480, 485],
    );

    let r1 = builder.add_route("R1", TransitMode::Tube, 2, vec![stop_b, stop_c]);
    builder.add_trip(
        r1,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![492, 500],
        vec![492, 500],
    );

    let r2 = builder.add_route("R2", TransitMode::Tube, 3, vec![stop_c, stop_d]);
    builder.add_trip(
        r2,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![502, 510],
        vec![502, 510],
    );

    let r3 = builder.add_route("R3", TransitMode::Tube, 4, vec![stop_d, stop_e]);
    builder.add_trip(
        r3,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![512, 520],
        vec![512, 520],
    );

    let r4 = builder.add_route("R4", TransitMode::Tube, 5, vec![stop_e, stop_f]);
    builder.add_trip(
        r4,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![522, 530],
        vec![522, 530],
    );

    let tt = builder.build().unwrap();
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: Vec::new(),
        delay_quantiles_s: Vec::new(),
    };
    let target = [stop_a];

    // With max_rounds = 1, C must be reached in round 1 via Transfer(A->B) + R1.
    let q1 = RaptorQuery {
        target_stops: &target,
        mode: QueryMode::DepartAfter,
        time_mins: 480,
        max_rounds: 1,
        window_mask: WINDOW_WEEKDAY_AM,
    };
    let res1 = run_raptor(&tt, &q1, None).unwrap();
    assert_eq!(res1.best_times[usize::from(stop_b)], 485);
    assert_eq!(res1.best_times[usize::from(stop_c)], 500);
    assert_eq!(res1.durations[usize::from(stop_c)], 20);

    // With DEFAULT_MAX_ROUNDS = 4, F must be reached across 4 transit legs.
    let q4 = RaptorQuery {
        target_stops: &target,
        mode: QueryMode::DepartAfter,
        time_mins: 480,
        max_rounds: DEFAULT_MAX_ROUNDS,
        window_mask: WINDOW_WEEKDAY_AM,
    };
    let res4 = run_raptor(&tt, &q4, None).unwrap();
    assert_eq!(res4.best_times[usize::from(stop_f)], 530);
    assert_eq!(res4.durations[usize::from(stop_f)], 50);

    let legs = res4.reconstruct_legs(stop_f, &tt, &delays);
    assert_eq!(legs.len(), 5);
    assert_eq!(legs[0].kind, LegKind::Transfer);
    assert_eq!(legs[0].from_stop_id, stop_a);
    assert_eq!(legs[0].to_stop_id, stop_b);
    assert_eq!(legs[1].route_name.as_deref(), Some("R1"));
    assert_eq!(legs[4].route_name.as_deref(), Some("R4"));
    assert_eq!(legs[4].arrival_mins, Some(530));
}

#[test]
fn in_round_stop_mark_does_not_skip_downstream_route_arrive_by() {
    // Symmetric 4-leg ArriveBy journey: round 0 seeds F at 540 and relaxes
    // transfer E -> F (10m) to 530, marking both F and E. In round 1, R0 (E -> F)
    // is scanned first because it serves F and improves E to 535. R1 (D -> E)
    // must still see E as marked from round 0 so A -> B -> C -> D -> E + walk F
    // completes within DEFAULT_MAX_ROUNDS = 4.
    let mut builder = TimetableBuilder::new();
    let stop_f = builder.add_stop("F");
    let stop_e = builder.add_stop("E");
    let stop_d = builder.add_stop("D");
    let stop_c = builder.add_stop("C");
    let stop_b = builder.add_stop("B");
    let stop_a = builder.add_stop("A");

    builder.add_transfer(stop_e, stop_f, 10);

    let r0 = builder.add_route("R0 Fast", TransitMode::Tube, 1, vec![stop_e, stop_f]);
    builder.add_trip(
        r0,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![535, 540],
        vec![535, 540],
    );

    let r1 = builder.add_route("R1", TransitMode::Tube, 2, vec![stop_d, stop_e]);
    builder.add_trip(
        r1,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![520, 528],
        vec![520, 528],
    );

    let r2 = builder.add_route("R2", TransitMode::Tube, 3, vec![stop_c, stop_d]);
    builder.add_trip(
        r2,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![510, 518],
        vec![510, 518],
    );

    let r3 = builder.add_route("R3", TransitMode::Tube, 4, vec![stop_b, stop_c]);
    builder.add_trip(
        r3,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![500, 508],
        vec![500, 508],
    );

    let r4 = builder.add_route("R4", TransitMode::Tube, 5, vec![stop_a, stop_b]);
    builder.add_trip(
        r4,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![490, 498],
        vec![490, 498],
    );

    let tt = builder.build().unwrap();
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: Vec::new(),
        delay_quantiles_s: Vec::new(),
    };
    let target = [stop_f];
    let query = RaptorQuery {
        target_stops: &target,
        mode: QueryMode::ArriveBy,
        time_mins: 540,
        max_rounds: DEFAULT_MAX_ROUNDS,
        window_mask: WINDOW_WEEKDAY_AM,
    };

    let res = run_raptor(&tt, &query, None).unwrap();
    assert_eq!(res.best_times[usize::from(stop_e)], 535);
    assert_eq!(res.best_times[usize::from(stop_d)], 520);
    assert_eq!(res.best_times[usize::from(stop_a)], 490);
    assert_eq!(res.durations[usize::from(stop_a)], 50);

    let legs = res.reconstruct_legs(stop_a, &tt, &delays);
    assert_eq!(legs.len(), 5);
    assert_eq!(legs[0].route_name.as_deref(), Some("R4"));
    assert_eq!(legs[0].departure_mins, Some(490));
    assert_eq!(legs[3].route_name.as_deref(), Some("R1"));
    assert_eq!(legs[4].kind, LegKind::Transfer);
    assert_eq!(legs[4].from_stop_id, stop_e);
    assert_eq!(legs[4].to_stop_id, stop_f);
}

#[test]
fn same_round_footpath_relaxation_preserves_transit_parent_for_reconstruction() {
    // Minimal Moorgate / Liverpool Street / Bank reproducer:
    //   Origin -> Moorgate (Northern Line, arrives 510)
    //   Origin -> Liverpool Street (Elizabeth Line, arrives 518)
    //   Transfers: Moorgate -> Liverpool Street (3m), Liverpool Street -> Bank (6m).
    // Round 1 footpaths improve Liverpool Street to 513 via Moorgate, and improve
    // Bank to 524 via Liverpool Street's pre-footpath arrival (518 + 6).
    // Reconstructing Bank must emit Elizabeth Line + Liverpool Street -> Bank
    // matching best_times[Bank] = 524 without chaining Moorgate -> Liverpool Street.
    let mut b = TimetableBuilder::new();
    let origin = b.add_stop("Origin");
    let moorgate = b.add_stop("Moorgate");
    let lst = b.add_stop("Liverpool Street");
    let bank = b.add_stop("Bank");

    b.add_transfer(moorgate, lst, 3);
    b.add_transfer(lst, bank, 6);

    let northern = b.add_route(
        "Northern Line",
        TransitMode::Tube,
        1,
        vec![origin, moorgate],
    );
    b.add_trip(
        northern,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![490, 510],
        vec![490, 510],
    );

    let elizabeth = b.add_route(
        "Elizabeth Line",
        TransitMode::Elizabeth,
        2,
        vec![origin, lst],
    );
    b.add_trip(
        elizabeth,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![495, 518],
        vec![495, 518],
    );

    let tt = b.build().unwrap();
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: Vec::new(),
        delay_quantiles_s: Vec::new(),
    };
    let target = [origin];
    let q = RaptorQuery::depart_after(&target, 480, WINDOW_WEEKDAY_AM);
    let res = run_raptor(&tt, &q, None).unwrap();

    assert_eq!(res.best_times[usize::from(moorgate)], 510);
    assert_eq!(res.best_times[usize::from(lst)], 513);
    assert_eq!(res.best_times[usize::from(bank)], 524);

    let bank_legs = res.reconstruct_legs(bank, &tt, &delays);
    assert_eq!(bank_legs.len(), 2);
    assert_eq!(bank_legs[0].kind, LegKind::Transit);
    assert_eq!(bank_legs[0].route_name.as_deref(), Some("Elizabeth Line"));
    assert_eq!(bank_legs[0].from_stop_id, origin);
    assert_eq!(bank_legs[0].to_stop_id, lst);
    assert_eq!(bank_legs[0].arrival_mins, Some(518));
    assert_eq!(bank_legs[1].kind, LegKind::Transfer);
    assert_eq!(bank_legs[1].from_stop_id, lst);
    assert_eq!(bank_legs[1].to_stop_id, bank);
    assert_eq!(bank_legs[1].duration_mins, 6);
    assert_eq!(
        bank_legs[0].arrival_mins.unwrap() + bank_legs[1].duration_mins,
        res.best_times[usize::from(bank)]
    );

    let lst_legs = res.reconstruct_legs(lst, &tt, &delays);
    assert_eq!(lst_legs.len(), 2);
    assert_eq!(lst_legs[0].kind, LegKind::Transit);
    assert_eq!(lst_legs[0].route_name.as_deref(), Some("Northern Line"));
    assert_eq!(lst_legs[0].arrival_mins, Some(510));
    assert_eq!(lst_legs[1].kind, LegKind::Transfer);
    assert_eq!(lst_legs[1].from_stop_id, moorgate);
    assert_eq!(lst_legs[1].to_stop_id, lst);
    assert_eq!(lst_legs[1].duration_mins, 3);
    assert_eq!(
        lst_legs[0].arrival_mins.unwrap() + lst_legs[1].duration_mins,
        res.best_times[usize::from(lst)]
    );
}

fn assert_reconstructed_invariants(
    res: &RaptorResult,
    target_stops: &[u16],
    tt: &Timetable,
    delays: &DelayTable,
) -> usize {
    let mut reachable = 0usize;

    for stop_idx in 0..tt.num_stops() {
        let stop_id = stop_idx as u16;
        let legs = res.reconstruct_legs(stop_id, tt, delays);

        if res.durations[stop_idx] == UNREACHABLE {
            assert!(
                legs.is_empty(),
                "unreachable stop {stop_id} must not return legs"
            );
            continue;
        }
        if target_stops.contains(&stop_id) {
            assert_eq!(res.durations[stop_idx], 0);
            assert_eq!(res.best_times[stop_idx], res.time_mins);
            assert!(legs.is_empty(), "target stop {stop_id} must have zero legs");
            continue;
        }

        reachable += 1;
        assert!(
            !legs.is_empty(),
            "reachable non-target stop {stop_id} must reconstruct at least one leg"
        );

        for pair in legs.windows(2) {
            assert!(
                !(pair[0].kind == LegKind::Transfer && pair[1].kind == LegKind::Transfer),
                "stop {stop_id} has chained consecutive transfers: {legs:?}"
            );
            assert_eq!(
                pair[0].to_stop_id, pair[1].from_stop_id,
                "stop {stop_id} has disconnected leg endpoints: {legs:?}"
            );
            if pair[0].kind == LegKind::Transit && pair[1].kind == LegKind::Transit {
                let min_buf = if pair[0].mode == Some(TransitMode::Bus)
                    || pair[1].mode == Some(TransitMode::Bus)
                {
                    SAME_STOP_BUS_TRANSFER_MINS
                } else {
                    SAME_STOP_RAIL_TRANSFER_MINS
                };
                let arr = pair[0].arrival_mins.expect("transit leg has arrival_mins");
                let dep = pair[1]
                    .departure_mins
                    .expect("transit leg has departure_mins");
                assert!(
                    dep >= arr + min_buf,
                    "stop {stop_id}: same-stop transit transfer gap ({arr} -> {dep}) < {min_buf}m: {legs:?}"
                );
            }
        }

        match res.mode {
            QueryMode::DepartAfter => {
                assert!(target_stops.contains(&legs[0].from_stop_id));
                assert_eq!(legs.last().unwrap().to_stop_id, stop_id);

                let mut cursor = res.time_mins;
                for leg in &legs {
                    match leg.kind {
                        LegKind::Transit => {
                            let dep = leg.departure_mins.expect("transit leg has departure_mins");
                            let arr = leg.arrival_mins.expect("transit leg has arrival_mins");
                            assert!(
                                dep >= cursor,
                                "stop {stop_id}: transit departs at {dep} before cursor {cursor}"
                            );
                            assert!(arr >= dep);
                            cursor = arr;
                        }
                        LegKind::Transfer => {
                            cursor += leg.duration_mins;
                        }
                    }
                }
                assert_eq!(
                    cursor, res.best_times[stop_idx],
                    "stop {stop_id}: reconstructed arrival {cursor} != best_times {}",
                    res.best_times[stop_idx]
                );
                assert_eq!(cursor - res.time_mins, res.durations[stop_idx]);
            }
            QueryMode::ArriveBy => {
                assert_eq!(legs[0].from_stop_id, stop_id);
                assert!(target_stops.contains(&legs.last().unwrap().to_stop_id));

                let reconstructed_dep = match legs[0].kind {
                    LegKind::Transit => legs[0]
                        .departure_mins
                        .expect("transit leg has departure_mins"),
                    LegKind::Transfer => {
                        if legs.len() == 1 {
                            res.time_mins - legs[0].duration_mins
                        } else {
                            assert_eq!(legs[1].kind, LegKind::Transit);
                            legs[1]
                                .departure_mins
                                .expect("transit leg has departure_mins")
                                - legs[0].duration_mins
                        }
                    }
                };
                assert_eq!(
                    reconstructed_dep, res.best_times[stop_idx],
                    "stop {stop_id}: reconstructed departure {reconstructed_dep} != best_times {}",
                    res.best_times[stop_idx]
                );
                assert_eq!(res.time_mins - reconstructed_dep, res.durations[stop_idx]);

                let mut cursor = reconstructed_dep;
                for leg in &legs {
                    match leg.kind {
                        LegKind::Transit => {
                            let dep = leg.departure_mins.expect("transit leg has departure_mins");
                            let arr = leg.arrival_mins.expect("transit leg has arrival_mins");
                            assert!(
                                dep >= cursor,
                                "stop {stop_id}: transit departs at {dep} before cursor {cursor}"
                            );
                            assert!(arr >= dep);
                            cursor = arr;
                        }
                        LegKind::Transfer => {
                            cursor += leg.duration_mins;
                        }
                    }
                }
                assert!(
                    cursor <= res.time_mins,
                    "stop {stop_id}: reconstructed arrival {cursor} exceeds target {}",
                    res.time_mins
                );
            }
        }
    }

    reachable
}

#[test]
fn benchmark_fixture_reconstruct_legs_invariants_hold_for_all_reachable_stops() {
    let bench = build_benchmark_fixture(800, 15_000, 42);
    let hub_target = [bench.central_hub_stop];

    // ArriveBy 09:00 (540).
    let arrive_q = RaptorQuery::arrive_by(&hub_target, 540, WINDOW_WEEKDAY_AM);
    let arrive_res = run_raptor(&bench.timetable, &arrive_q, None).unwrap();
    let arrive_reachable =
        assert_reconstructed_invariants(&arrive_res, &hub_target, &bench.timetable, &bench.delays);
    assert!(
        arrive_reachable > 400,
        "expected many reachable stops for ArriveBy, got {arrive_reachable}"
    );

    // DepartAfter 07:30 (450).
    let depart_q = RaptorQuery::depart_after(&hub_target, 450, WINDOW_WEEKDAY_AM);
    let depart_res = run_raptor(&bench.timetable, &depart_q, None).unwrap();
    let depart_reachable =
        assert_reconstructed_invariants(&depart_res, &hub_target, &bench.timetable, &bench.delays);
    assert!(
        depart_reachable > 400,
        "expected many reachable stops for DepartAfter, got {depart_reachable}"
    );
}

#[test]
fn snapshot_validation_rejects_csr_eof_count_length_and_cross_table_errors() {
    let fx = build_london_validation_fixture();

    // 1. validate_csr errors: non-zero start, decreasing offsets, mismatched final offset, empty.
    let mut nonzero_start = fx.walks.clone();
    nonzero_start.station_edge_offsets[0] = 1;
    assert!(matches!(
        nonzero_start.validate(),
        Err(SnapshotError::InvalidCsrOffsets {
            field: "station_edge_offsets",
            detail: "first offset must be 0",
        })
    ));

    let mut decreasing = fx.walks.clone();
    decreasing.station_edge_offsets[1] = decreasing.station_edge_offsets[2] + 1;
    assert!(matches!(
        decreasing.validate(),
        Err(SnapshotError::InvalidCsrOffsets {
            field: "station_edge_offsets",
            detail: "offsets must be monotonically non-decreasing",
        })
    ));

    let mut mismatched_final = fx.walks.clone();
    *mismatched_final.station_edge_offsets.last_mut().unwrap() += 1;
    assert!(matches!(
        mismatched_final.validate(),
        Err(SnapshotError::InvalidCsrOffsets {
            field: "station_edge_offsets",
            detail: "final offset does not match item count",
        })
    ));

    let mut empty_walk_offsets = fx.walks.clone();
    empty_walk_offsets.station_edge_offsets.clear();
    assert!(matches!(
        empty_walk_offsets.validate(),
        Err(SnapshotError::InvalidCsrOffsets {
            field: "station_edge_offsets",
            detail: "offsets must contain at least one element",
        })
    ));

    let mut empty_stop_routes = fx.timetable.clone();
    empty_stop_routes.stop_route_offsets.clear();
    assert!(matches!(
        empty_stop_routes.validate(),
        Err(SnapshotError::InvalidCsrOffsets {
            field: "stop_route_offsets",
            detail: "offsets must contain at least one element",
        })
    ));

    let mut empty_route_stops = fx.timetable.clone();
    empty_route_stops.route_stop_offsets.clear();
    assert!(matches!(
        empty_route_stops.validate(),
        Err(SnapshotError::InvalidCsrOffsets {
            field: "route_stop_offsets",
            detail: "offsets must contain at least one element",
        })
    ));

    let mut empty_trip_offsets = fx.timetable.clone();
    empty_trip_offsets.trip_stop_time_offsets.clear();
    assert!(matches!(
        empty_trip_offsets.validate(),
        Err(SnapshotError::InvalidCsrOffsets {
            field: "trip_stop_time_offsets",
            detail: "offsets must contain at least one element",
        })
    ));

    // 2. ByteReader::take truncation: UnexpectedEof on truncated headers and timetable.bin body.
    let walk_bytes = fx.walks.to_bytes().unwrap();
    let rent_bytes = fx.rents.to_bytes().unwrap();
    let delay_bytes = fx.delays.to_bytes().unwrap();
    let tt_bytes = fx.timetable.to_bytes().unwrap();

    assert!(matches!(
        WalkTable::from_bytes(&walk_bytes[..10]),
        Err(SnapshotError::UnexpectedEof { .. })
    ));
    assert!(matches!(
        RentTable::from_bytes(&rent_bytes[..6]),
        Err(SnapshotError::UnexpectedEof { .. })
    ));
    assert!(matches!(
        DelayTable::from_bytes(&delay_bytes[..8]),
        Err(SnapshotError::UnexpectedEof { .. })
    ));
    assert!(matches!(
        Timetable::from_bytes(&tt_bytes[..16]),
        Err(SnapshotError::UnexpectedEof { .. })
    ));
    assert!(matches!(
        Timetable::from_bytes(&tt_bytes[..tt_bytes.len() - 1]),
        Err(SnapshotError::UnexpectedEof { .. })
    ));

    // 3. CountOutOfRange on walks (num_hexes) and timetable (num_stops, num_routes).
    let mut oob_hex_count = walk_bytes;
    oob_hex_count[8..12].copy_from_slice(&((MAX_HEXES as u32) + 1).to_le_bytes());
    assert!(matches!(
        WalkTable::from_bytes(&oob_hex_count),
        Err(SnapshotError::CountOutOfRange {
            field: "num_hexes",
            max: MAX_HEXES,
            ..
        })
    ));

    let mut oob_stop_count = tt_bytes.clone();
    oob_stop_count[8..12].copy_from_slice(&((MAX_STOPS as u32) + 1).to_le_bytes());
    assert!(matches!(
        Timetable::from_bytes(&oob_stop_count),
        Err(SnapshotError::CountOutOfRange {
            field: "num_stops",
            max: MAX_STOPS,
            ..
        })
    ));

    let mut oob_route_count = tt_bytes;
    oob_route_count[12..16].copy_from_slice(&((MAX_ROUTES as u32) + 1).to_le_bytes());
    assert!(matches!(
        Timetable::from_bytes(&oob_route_count),
        Err(SnapshotError::CountOutOfRange {
            field: "num_routes",
            max: MAX_ROUTES,
            ..
        })
    ));

    // 4. TripStopCountMismatch.
    let mut b = TimetableBuilder::new();
    let s0 = b.add_stop("S0");
    let s1 = b.add_stop("S1");
    let r = b.add_route("R", TransitMode::Tube, 1, vec![s0, s1]);
    b.add_trip(
        r,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![480, 490],
        vec![480, 490],
    );
    b.add_trip(
        r,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![500, 510],
        vec![500, 510],
    );
    let mut bad_trip_stops = b.build().unwrap();
    bad_trip_stops.trip_stop_time_offsets[1] = 1;
    assert!(matches!(
        bad_trip_stops.validate(),
        Err(SnapshotError::TripStopCountMismatch {
            route_id: 0,
            trip_id: 0,
            expected: 2,
            actual: 1,
        })
    ));

    // 5. InvalidArrayLength across WalkTable, RentTable, DelayTable, and Timetable.
    let mut bad_walk_len = fx.walks.clone();
    bad_walk_len.edge_walk_mins.pop();
    assert!(matches!(
        bad_walk_len.validate(),
        Err(SnapshotError::InvalidArrayLength {
            field: "edge_walk_mins",
            ..
        })
    ));

    let mut bad_rent_len = fx.rents.clone();
    bad_rent_len.median_rent_gbp.pop();
    assert!(matches!(
        bad_rent_len.validate(),
        Err(SnapshotError::InvalidArrayLength {
            field: "median_rent_gbp",
            ..
        })
    ));

    let mut bad_1bed_len = fx.rents.clone();
    bad_1bed_len.median_rent_1bed_gbp.pop();
    assert!(matches!(
        bad_1bed_len.validate(),
        Err(SnapshotError::InvalidArrayLength {
            field: "median_rent_1bed_gbp",
            ..
        })
    ));

    let mut bad_2bed_len = fx.rents.clone();
    bad_2bed_len.median_rent_2bed_gbp.pop();
    assert!(matches!(
        bad_2bed_len.validate(),
        Err(SnapshotError::InvalidArrayLength {
            field: "median_rent_2bed_gbp",
            ..
        })
    ));

    let mut bad_3bed_len = fx.rents.clone();
    bad_3bed_len.median_rent_3bed_gbp.pop();
    assert!(matches!(
        bad_3bed_len.validate(),
        Err(SnapshotError::InvalidArrayLength {
            field: "median_rent_3bed_gbp",
            ..
        })
    ));

    let mut bad_sales_count_len = fx.rents.clone();
    bad_sales_count_len.price_sales_count.pop();
    assert!(matches!(
        bad_sales_count_len.validate(),
        Err(SnapshotError::InvalidArrayLength {
            field: "price_sales_count",
            ..
        })
    ));

    let mut bad_last_sold_len = fx.rents.clone();
    bad_last_sold_len.last_sold_days.pop();
    assert!(matches!(
        bad_last_sold_len.validate(),
        Err(SnapshotError::InvalidArrayLength {
            field: "last_sold_days",
            ..
        })
    ));

    let mut bad_delay_len = fx.delays.clone();
    bad_delay_len.delay_quantiles_s.pop();
    assert!(matches!(
        bad_delay_len.validate(),
        Err(SnapshotError::InvalidArrayLength {
            field: "delay_quantiles_s",
            ..
        })
    ));

    let mut bad_tt_len = fx.timetable.clone();
    bad_tt_len.departure_mins.pop();
    assert!(matches!(
        bad_tt_len.validate(),
        Err(SnapshotError::InvalidArrayLength {
            field: "departure_mins",
            ..
        })
    ));

    // 6. Invalid UTF-8 in route_names_utf8.
    let mut bad_route_utf8 = fx.timetable.clone();
    bad_route_utf8.route_names_utf8[0] = 0xFF;
    assert!(matches!(
        bad_route_utf8.validate(),
        Err(SnapshotError::InvalidUtf8 {
            field: "route_names_utf8",
            index: 0,
        })
    ));

    // 7. WalkTable::validate_against_timetable (StationCountMismatch).
    let mut extra_station_walks = fx.walks.clone();
    let last_offset = *extra_station_walks.station_edge_offsets.last().unwrap();
    extra_station_walks.station_edge_offsets.push(last_offset);
    extra_station_walks.validate().unwrap();
    assert!(matches!(
        extra_station_walks.validate_against_timetable(&fx.timetable),
        Err(SnapshotError::StationCountMismatch {
            walks_stations,
            timetable_stops,
        }) if walks_stations == timetable_stops + 1
    ));
}

#[test]
fn query_validation_rejects_invalid_inputs() {
    let fx = build_london_validation_fixture();
    let num_stops = fx.timetable.num_stops();
    let valid_target = [fx.journeys[0].destination_stop];
    let valid_query = RaptorQuery::arrive_by(&valid_target, 540, WINDOW_WEEKDAY_AM);

    // EmptyTargetStops.
    let empty_q = RaptorQuery::arrive_by(&[], 540, WINDOW_WEEKDAY_AM);
    assert_eq!(
        run_raptor(&fx.timetable, &empty_q, None).unwrap_err(),
        QueryError::EmptyTargetStops
    );

    // StopOutOfBounds.
    let oob_target = [num_stops as u16];
    let oob_q = RaptorQuery::arrive_by(&oob_target, 540, WINDOW_WEEKDAY_AM);
    assert_eq!(
        run_raptor(&fx.timetable, &oob_q, None).unwrap_err(),
        QueryError::StopOutOfBounds {
            stop_id: num_stops as u16,
            num_stops,
        }
    );

    // InvalidPerturbationLength (both run_raptor and run_raptor_durations_into).
    assert_eq!(
        run_raptor(&fx.timetable, &valid_query, Some(&[0])).unwrap_err(),
        QueryError::InvalidPerturbationLength {
            expected: fx.timetable.num_trips(),
            actual: 1,
        }
    );
    let mut scratch = RaptorScratch::new(&fx.timetable);
    let mut out_durations = vec![UNREACHABLE; num_stops];
    assert_eq!(
        run_raptor_durations_into(
            &fx.timetable,
            &valid_query,
            Some(&[0, 1]),
            &mut scratch,
            &mut out_durations,
        )
        .unwrap_err(),
        QueryError::InvalidPerturbationLength {
            expected: fx.timetable.num_trips(),
            actual: 2,
        }
    );

    // InvalidQueryMode.
    assert_eq!(QueryMode::from_u8(0), Ok(QueryMode::ArriveBy));
    assert_eq!(QueryMode::from_u8(1), Ok(QueryMode::DepartAfter));
    assert_eq!(
        QueryMode::from_u8(2),
        Err(QueryError::InvalidQueryMode { mode: 2 })
    );

    // HexOutOfBounds.
    let oob_hex = fx.walks.num_hexes();
    assert_eq!(
        explain_hex(
            oob_hex,
            &fx.timetable,
            &fx.delays,
            &fx.walks,
            Some(&fx.rents),
            &valid_query,
            10,
            42,
        )
        .unwrap_err(),
        QueryError::HexOutOfBounds {
            hex_index: oob_hex,
            num_hexes: oob_hex,
        }
    );
}

#[test]
fn faster_walk_cannot_replace_transit_before_another_walk() {
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: vec![],
        delay_quantiles_s: vec![],
    };
    for reverse in [false, true] {
        let mut builder = TimetableBuilder::new();
        let a = builder.add_stop("A");
        let b = builder.add_stop("B");
        let c = builder.add_stop("C");
        builder.add_transfer(a, b, 3);
        builder.add_transfer(b, c, 3);
        let stops = if reverse { vec![b, c] } else { vec![a, b] };
        let line = builder.add_route("Train", TransitMode::Tube, 1, stops);
        builder.add_trip(
            line,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![485, 490],
            vec![485, 490],
        );
        let tt = builder.build().unwrap();
        let origin = [a];
        let destination = [c];
        let (query, end, expected, walk_time, kinds) = if reverse {
            (
                RaptorQuery::arrive_by(&destination, 490, WINDOW_WEEKDAY_AM),
                a,
                482,
                487,
                [LegKind::Transfer, LegKind::Transit],
            )
        } else {
            (
                RaptorQuery::depart_after(&origin, 485, WINDOW_WEEKDAY_AM),
                c,
                493,
                488,
                [LegKind::Transit, LegKind::Transfer],
            )
        };
        let result = run_raptor(&tt, &query, None).unwrap();
        assert_eq!(result.best_times[usize::from(b)], walk_time);
        assert_eq!(result.best_times[usize::from(end)], expected);
        let legs = result.reconstruct_legs(end, &tt, &delays);
        assert_eq!(legs.iter().map(|leg| leg.kind).collect::<Vec<_>>(), kinds);
        assert_reconstructed_invariants(&result, query.target_stops, &tt, &delays);
        let cancelled = run_raptor(&tt, &query, Some(&[TRIP_CANCELLED])).unwrap();
        assert_eq!(cancelled.best_times[usize::from(end)], UNREACHABLE);
    }
}

#[test]
fn delayed_interchange_uses_effective_departures_but_preserves_first_board_time() {
    for walk in [0, 3] {
        let mut builder = TimetableBuilder::new();
        let a = builder.add_stop("A");
        let b = builder.add_stop("B");
        let c = builder.add_stop("C");
        let platform = if walk == 0 {
            b
        } else {
            let platform = builder.add_stop("Platform");
            builder.add_transfer(b, platform, walk);
            platform
        };
        let first = builder.add_route("First", TransitMode::Tube, 1, vec![a, b]);
        builder.add_trip(first, WINDOW_WEEKDAY_AM, 0, vec![480, 500], vec![480, 500]);
        let last = builder.add_route("Last", TransitMode::Tube, 2, vec![platform, c]);
        builder.add_trip(last, WINDOW_WEEKDAY_AM, 1, vec![502, 520], vec![502, 520]);
        let tt = builder.build().unwrap();
        let origin = [a];
        let destination = [c];
        for (query, end, duration) in [
            (
                RaptorQuery::arrive_by(&destination, 530, WINDOW_WEEKDAY_AM),
                a,
                50,
            ),
            (
                RaptorQuery::depart_after(&origin, 480, WINDOW_WEEKDAY_AM),
                c,
                45,
            ),
        ] {
            for delay in [4, 8] {
                let delays = DelayTable {
                    flags: 0,
                    p_cancel_bps: vec![0, 0],
                    delay_quantiles_s: [[i16::try_from(delay * 60).unwrap(); 9], [300; 9]].concat(),
                };
                let res = run_raptor(&tt, &query, Some(&[delay, 5])).unwrap();
                let expected = if delay == 4 { duration } else { UNREACHABLE };
                let index = usize::from(end);
                assert_eq!(res.durations[index], expected);
                let mc = run_monte_carlo_sequential(&tt, &delays, &query, 5, 42).unwrap();
                assert_eq!(mc.p50_mins[index], expected);
                assert_eq!(mc.p90_mins[index], expected);
                assert_reconstructed_invariants(&res, query.target_stops, &tt, &delays);
                if delay == 4 {
                    let legs = res.reconstruct_legs(end, &tt, &delays);
                    assert_eq!(legs.len(), if walk == 0 { 2 } else { 3 });
                    assert_eq!(legs[0].arrival_mins, Some(504));
                    assert_eq!(legs.last().unwrap().departure_mins, Some(507));
                    if query.mode == QueryMode::ArriveBy {
                        assert_eq!(res.best_times[usize::from(b)], 502 - u16::from(walk));
                    }
                }
            }
        }
    }
}

#[test]
fn reverse_parents_follow_the_selected_scheduled_or_effective_trip() {
    let mut builder = TimetableBuilder::new();
    let a = builder.add_stop("A");
    let b = builder.add_stop("B");
    let c = builder.add_stop("C");
    for (name, from, to, times) in [
        ("Feeder", a, b, [480, 506]),
        ("Delayed", b, c, [502, 520]),
        ("On time", b, c, [505, 521]),
    ] {
        let route = builder.add_route(name, TransitMode::Tube, 1, vec![from, to]);
        builder.add_trip(
            route,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            times.to_vec(),
            times.to_vec(),
        );
    }
    let tt = builder.build().unwrap();
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: vec![],
        delay_quantiles_s: vec![],
    };
    let target = [c];
    let query = RaptorQuery::arrive_by(&target, 530, WINDOW_WEEKDAY_AM);
    let res = run_raptor(&tt, &query, Some(&[0, 5, 0])).unwrap();
    assert_eq!(res.best_times, [480, 505, 530]);
    let from_b = res.reconstruct_legs(b, &tt, &delays);
    assert_eq!(from_b[0].route_name.as_deref(), Some("On time"));
    let from_a = res.reconstruct_legs(a, &tt, &delays);
    assert_eq!(from_a[1].route_name.as_deref(), Some("Delayed"));
    assert_eq!(from_a[1].departure_mins, Some(507));
    assert_reconstructed_invariants(&res, &target, &tt, &delays);
}

#[test]
fn monte_carlo_rejects_missing_delay_profiles() {
    let fx = build_london_validation_fixture();
    let target = [fx.journeys[0].destination_stop];
    let query = RaptorQuery::arrive_by(&target, 540, WINDOW_WEEKDAY_AM);

    // Drop the last profile, which the Hatfield trips reference.
    let mut delays = fx.delays.clone();
    let missing = delays.num_profiles() - 1;
    delays.p_cancel_bps.pop();
    delays.delay_quantiles_s.truncate(9 * missing);
    delays.validate().unwrap();
    let expected = QueryError::IncompatibleSnapshots(
        fx.timetable.validate_against_delays(&delays).unwrap_err(),
    );

    // Zero draws must fail too, so the check cannot depend on sampling.
    for draws in [0, DEFAULT_NUM_DRAWS] {
        let sequential =
            run_monte_carlo_sequential(&fx.timetable, &delays, &query, draws, 42).unwrap_err();
        assert_eq!(sequential, expected);
        let dispatched = run_monte_carlo(&fx.timetable, &delays, &query, draws, 42).unwrap_err();
        assert_eq!(dispatched, expected);
        #[cfg(feature = "parallel")]
        assert_eq!(
            router_core::monte_carlo::run_monte_carlo_parallel(
                &fx.timetable,
                &delays,
                &query,
                draws,
                42,
            )
            .unwrap_err(),
            expected
        );
    }
}

#[test]
fn raptor_durations_reject_wrong_output_length() {
    let fx = build_london_validation_fixture();
    let num_stops = fx.timetable.num_stops();
    let target = [fx.journeys[0].destination_stop];
    let query = RaptorQuery::arrive_by(&target, 540, WINDOW_WEEKDAY_AM);
    let mut scratch = RaptorScratch::new(&fx.timetable);

    for actual in [0, num_stops - 1, num_stops + 1] {
        let mut out = vec![7; actual];
        assert_eq!(
            run_raptor_durations_into(&fx.timetable, &query, None, &mut scratch, &mut out)
                .unwrap_err(),
            QueryError::InvalidOutputLength {
                expected: num_stops,
                actual,
            }
        );
        assert!(out.iter().all(|&mins| mins == 7));
    }
}

#[test]
fn london_validation_fixture_covers_all_office_hubs_across_all_windows() {
    let fx = build_london_validation_fixture();
    let office_hubs = [
        "Bank",
        "Liverpool Street",
        "Oxford Circus",
        "Farringdon",
        "Canary Wharf",
        "London Bridge",
        "Victoria",
        "Old Street",
        "King's Cross St. Pancras",
        "Paddington",
        "Stratford",
    ];

    let mut any_pm_differs_from_am = false;
    for hub_name in office_hubs {
        let stop_id = (0..fx.timetable.num_stops())
            .find(|&idx| fx.timetable.stop_name(idx) == hub_name)
            .unwrap_or_else(|| panic!("missing preset office hub '{hub_name}' in fixture"))
            as u16;
        let target = [stop_id];

        let am_q = RaptorQuery::arrive_by(&target, 540, WINDOW_WEEKDAY_AM);
        let pm_q = RaptorQuery::depart_after(&target, 1050, WINDOW_WEEKDAY_PM);
        let sat_q = RaptorQuery::depart_after(&target, 1410, WINDOW_SATURDAY_LATE);

        let am_res = run_raptor(&fx.timetable, &am_q, None).unwrap();
        let pm_res = run_raptor(&fx.timetable, &pm_q, None).unwrap();
        let sat_res = run_raptor(&fx.timetable, &sat_q, None).unwrap();

        let am_hexes = project_to_hexes(&am_res.durations, &fx.walks);
        let pm_hexes = project_to_hexes(&pm_res.durations, &fx.walks);
        let sat_hexes = project_to_hexes(&sat_res.durations, &fx.walks);

        for (label, hexes) in [
            ("AM", &am_hexes),
            ("PM", &pm_hexes),
            ("Sat Late", &sat_hexes),
        ] {
            let reachable = hexes.iter().filter(|&&mins| mins < UNREACHABLE).count();
            assert!(
                reachable > 1,
                "hub '{hub_name}' reached only {reachable} hexes in {label}"
            );
        }

        if am_hexes != pm_hexes {
            any_pm_differs_from_am = true;
        }
    }

    assert!(
        any_pm_differs_from_am,
        "weekday PM hex durations should differ from weekday AM on at least one hub"
    );
}

#[test]
fn max_walk_filtering_matches_projection_and_explanation_1_to_1() {
    let mut b = TimetableBuilder::new();
    let s0 = b.add_stop("Fast Station");
    let s1 = b.add_stop("Slow Station");
    let dst = b.add_stop("Central Hub");
    // Fast Station -> Central Hub: 08:50 -> 09:00 (10m transit).
    let r0 = b.add_route("Fast Line", TransitMode::Tube, 1, vec![s0, dst]);
    b.add_trip(
        r0,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![530, 540],
        vec![530, 540],
    );
    // Slow Station -> Central Hub: 08:35 -> 09:00 (25m transit).
    let r1 = b.add_route("Slow Line", TransitMode::Tube, 2, vec![s1, dst]);
    b.add_trip(
        r1,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![515, 540],
        vec![515, 540],
    );
    let tt = b.build().unwrap();
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: Vec::new(),
        delay_quantiles_s: Vec::new(),
    };

    // Hex 0: S0 walk 15m (total 25m) vs S1 walk 5m (total 30m).
    // Hex 1: S0 walk 25m (total 35m), no S1 edge.
    // Hex 2: S0 walk 0m (total 10m).
    let walks = WalkTable {
        flags: 0,
        hex_h3_indices: vec![
            0x0891_94ad_1000_ffff,
            0x0891_94ad_2000_ffff,
            0x0891_94ad_3000_ffff,
        ],
        station_edge_offsets: vec![0, 3, 4, 4],
        edge_hex_ids: vec![0, 1, 2, 0],
        edge_walk_mins: vec![15, 25, 0, 5],
    };
    walks.validate().unwrap();

    let target = [dst];
    let query = RaptorQuery::arrive_by(&target, 540, WINDOW_WEEKDAY_AM);
    let mc = run_monte_carlo_sequential(&tt, &delays, &query, 10, 7).unwrap();

    // Unfiltered (30m) matches legacy project_to_hexes identically.
    assert_eq!(
        project_to_hexes_with_max_walk(&mc.scheduled_mins, &walks, 30),
        project_to_hexes(&mc.scheduled_mins, &walks)
    );
    assert_eq!(
        project_to_hexes_with_max_walk(&mc.scheduled_mins, &walks, 30),
        vec![25, 35, 10]
    );

    // At max_walk_mins = 10: Hex 0 falls back to S1 (30m, 5m walk); Hex 1 is pruned.
    let proj_10 = project_monte_carlo_to_hexes_with_max_walk(&mc, &walks, 10);
    assert_eq!(proj_10.scheduled_mins, vec![30, UNREACHABLE, 10]);

    let exp0 = explain_hex_with_max_walk(0, &tt, &delays, &walks, None, &query, 10, 7, 10).unwrap();
    assert_eq!(exp0.best_station_id, Some(s1));
    assert_eq!(exp0.best_station_name.as_deref(), Some("Slow Station"));
    assert_eq!(exp0.walk_mins, Some(5));
    assert_eq!(exp0.scheduled_mins, proj_10.scheduled_mins[0]);
    assert_eq!(exp0.p50_mins, proj_10.p50_mins[0]);
    assert_eq!(exp0.p90_mins, proj_10.p90_mins[0]);
    assert_eq!(exp0.legs.len(), 1);
    assert_eq!(exp0.legs[0].from_stop_id, s1);

    let exp1 = explain_hex_with_max_walk(1, &tt, &delays, &walks, None, &query, 10, 7, 10).unwrap();
    assert_eq!(exp1.best_station_id, None);
    assert_eq!(exp1.scheduled_mins, UNREACHABLE);
    assert_eq!(exp1.p50_mins, UNREACHABLE);
    assert_eq!(exp1.p90_mins, UNREACHABLE);
    assert_eq!(exp1.legs, [] as [JourneyLeg; 0]);

    // At max_walk_mins = 0: only Hex 2 remains reachable.
    let proj_0 = project_monte_carlo_to_hexes_with_max_walk(&mc, &walks, 0);
    assert_eq!(proj_0.scheduled_mins, vec![UNREACHABLE, UNREACHABLE, 10]);
    let exp2 = explain_hex_with_max_walk(2, &tt, &delays, &walks, None, &query, 10, 7, 0).unwrap();
    assert_eq!(exp2.best_station_id, Some(s0));
    assert_eq!(exp2.walk_mins, Some(0));
    assert_eq!(exp2.scheduled_mins, 10);
}

#[test]
fn access_union_index_and_walk_or_cycle_projection_and_explanation() {
    assert_eq!(AccessMode::from_u8(0), Some(AccessMode::Walk));
    assert_eq!(AccessMode::from_u8(1), Some(AccessMode::Cycle));
    assert_eq!(AccessMode::from_u8(2), Some(AccessMode::WalkOrCycle));
    assert_eq!(AccessMode::from_u8(3), None);
    assert_eq!(AccessMode::Walk.as_str(), "walk");
    assert_eq!(AccessMode::Cycle.as_str(), "cycle");
    assert_eq!(AccessMode::WalkOrCycle.as_str(), "walk_or_cycle");

    // Three trips on st -> dst so scheduled (20m), P50 (30m), and P90 (40m)
    // all differ under the non-empty delay profile.
    let mut b = TimetableBuilder::new();
    let st = b.add_stop("Origin");
    let dst = b.add_stop("Dest");
    let r = b.add_route("Line", TransitMode::Tube, 1, vec![st, dst]);
    // Fallback trip (40m): no delay profile so it is always available.
    b.add_trip(
        r,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![500, 520],
        vec![500, 520],
    );
    // Middle trip (30m): survives moderate delays (<= 10m), misses tail delays.
    b.add_trip(r, WINDOW_WEEKDAY_AM, 0, vec![510, 530], vec![510, 530]);
    // Tight scheduled trip (20m): misses 09:00 under any positive delay.
    b.add_trip(r, WINDOW_WEEKDAY_AM, 0, vec![520, 540], vec![520, 540]);
    let tt = b.build().unwrap();
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: vec![0],
        delay_quantiles_s: vec![60, 180, 360, 420, 480, 660, 840, 900, 960],
    };
    delays.validate().unwrap();

    let h0 = 0x0891_94ad_1000_ffffu64;
    let h1 = 0x0891_94ad_2000_ffffu64;
    let h2 = 0x0891_94ad_3000_ffffu64;
    let h3 = 0x0891_94ad_4000_ffffu64;
    let h4 = 0x0891_94ad_5000_ffffu64;
    // Strictly greater than every H3 index in cycles so AccessUnionIndex::build
    // exercises its trailing walk-hex loop.
    let h5 = 0x0891_94ad_6000_ffffu64;

    // Walks covers H0 (4m), H1 (15m), H3 (8m), H5 (12m -> trailing walk-only).
    let walks = WalkTable {
        flags: 0,
        hex_h3_indices: vec![h0, h1, h3, h5],
        station_edge_offsets: vec![0, 4, 4],
        edge_hex_ids: vec![0, 1, 2, 3],
        edge_walk_mins: vec![4, 15, 8, 12],
    };
    // Cycles covers H1 (6m -> faster), H2 (10m -> cycle-only), H3 (8m -> tie), H4 (20m).
    let cycles = WalkTable {
        flags: 0,
        hex_h3_indices: vec![h1, h2, h3, h4],
        station_edge_offsets: vec![0, 4, 4],
        edge_hex_ids: vec![0, 1, 2, 3],
        edge_walk_mins: vec![6, 10, 8, 20],
    };
    walks.validate().unwrap();
    cycles.validate().unwrap();

    let union = AccessUnionIndex::build(&walks, &cycles);
    assert_eq!(union.hex_h3_indices, vec![h0, h1, h2, h3, h4, h5]);
    assert_eq!(union.walk_hex_to_union, vec![0, 1, 3, 5]);
    assert_eq!(union.cycle_hex_to_union, vec![1, 2, 3, 4]);

    // Also verify the swapped order exercises the trailing cycle-hex loop.
    let swapped_union = AccessUnionIndex::build(&cycles, &walks);
    assert_eq!(swapped_union.hex_h3_indices, vec![h0, h1, h2, h3, h4, h5]);
    assert_eq!(swapped_union.walk_hex_to_union, vec![1, 2, 3, 4]);
    assert_eq!(swapped_union.cycle_hex_to_union, vec![0, 1, 3, 5]);

    let target = [dst];
    let query = RaptorQuery::arrive_by(&target, 540, WINDOW_WEEKDAY_AM);
    let num_draws = DEFAULT_NUM_DRAWS;
    let seed = 99;
    let mc = run_monte_carlo_sequential(&tt, &delays, &query, num_draws, seed).unwrap();

    let st_idx = usize::from(st);
    assert_eq!(mc.scheduled_mins[st_idx], 20);
    assert!(
        mc.scheduled_mins[st_idx] < mc.p50_mins[st_idx]
            && mc.p50_mins[st_idx] < mc.p90_mins[st_idx]
            && mc.p90_mins[st_idx] < UNREACHABLE,
        "expected distinct reachable scheduled < p50 < p90, got ({}, {}, {})",
        mc.scheduled_mins[st_idx],
        mc.p50_mins[st_idx],
        mc.p90_mins[st_idx]
    );

    let check_cutoffs =
        |max_walk: u8, max_cycle: u8, expected_modes: [(usize, Option<&str>, Option<u8>); 6]| {
            let walk_proj = project_monte_carlo_to_hexes_with_max_walk(&mc, &walks, max_walk);
            let cycle_proj = project_monte_carlo_to_hexes_with_max_walk(&mc, &cycles, max_cycle);
            let mut expected_sched = vec![UNREACHABLE; union.num_hexes()];
            let mut expected_p50 = vec![UNREACHABLE; union.num_hexes()];
            let mut expected_p90 = vec![UNREACHABLE; union.num_hexes()];
            for (idx, &h3) in union.hex_h3_indices.iter().enumerate() {
                let (ws, w50, w90) = walks.find_hex_index(h3).map_or(
                    (UNREACHABLE, UNREACHABLE, UNREACHABLE),
                    |w_idx| {
                        (
                            walk_proj.scheduled_mins[w_idx],
                            walk_proj.p50_mins[w_idx],
                            walk_proj.p90_mins[w_idx],
                        )
                    },
                );
                let (cs, c50, c90) = cycles.find_hex_index(h3).map_or(
                    (UNREACHABLE, UNREACHABLE, UNREACHABLE),
                    |c_idx| {
                        (
                            cycle_proj.scheduled_mins[c_idx],
                            cycle_proj.p50_mins[c_idx],
                            cycle_proj.p90_mins[c_idx],
                        )
                    },
                );
                expected_sched[idx] = ws.min(cs);
                expected_p50[idx] = w50.min(c50);
                expected_p90[idx] = w90.min(c90);
            }

            let proj = project_monte_carlo_to_union_hexes(
                &mc, &walks, &cycles, &union, max_walk, max_cycle,
            );
            assert_eq!(proj.num_hexes, 6);
            assert_eq!(proj.scheduled_mins, expected_sched);
            assert_eq!(proj.p50_mins, expected_p50);
            assert_eq!(proj.p90_mins, expected_p90);

            for (idx, expected_mode, expected_access_mins) in expected_modes {
                let exp = explain_union_hex(
                    idx, &tt, &delays, &walks, &cycles, &union, None, &query, num_draws, seed,
                    max_walk, max_cycle,
                )
                .unwrap();
                assert_eq!(exp.h3_index, union.hex_h3_indices[idx]);
                assert_eq!(exp.access_mode.as_deref(), expected_mode);
                assert_eq!(exp.walk_mins, expected_access_mins);
                assert_eq!(exp.scheduled_mins, expected_sched[idx]);
                assert_eq!(exp.p50_mins, expected_p50[idx]);
                assert_eq!(exp.p90_mins, expected_p90[idx]);
                if expected_mode.is_some() {
                    assert!(exp.scheduled_mins < exp.p50_mins && exp.p50_mins < exp.p90_mins);
                }
            }
        };

    // Equal 15m cutoffs: prunes H4 (20m cycle), breaks H3 tie in favour of walk,
    // and keeps trailing walk-only H5 (12m).
    check_cutoffs(
        15,
        15,
        [
            (0, Some("walk"), Some(4)),
            (1, Some("cycle"), Some(6)),
            (2, Some("cycle"), Some(10)),
            (3, Some("walk"), Some(8)),
            (4, None, None),
            (5, Some("walk"), Some(12)),
        ],
    );

    // Unequal cutoffs (max_walk = 5, max_cycle = 15): H3 switches to cycle and H5 is pruned.
    check_cutoffs(
        5,
        15,
        [
            (0, Some("walk"), Some(4)),
            (1, Some("cycle"), Some(6)),
            (2, Some("cycle"), Some(10)),
            (3, Some("cycle"), Some(8)),
            (4, None, None),
            (5, None, None),
        ],
    );

    // Reversed unequal cutoffs (max_walk = 15, max_cycle = 5): H1 switches to walk,
    // H2 is pruned, and H5 remains reachable by walk.
    check_cutoffs(
        15,
        5,
        [
            (0, Some("walk"), Some(4)),
            (1, Some("walk"), Some(15)),
            (2, None, None),
            (3, Some("walk"), Some(8)),
            (4, None, None),
            (5, Some("walk"), Some(12)),
        ],
    );

    // Out-of-bounds union hex index returns HexOutOfBounds.
    assert!(matches!(
        explain_union_hex(
            6, &tt, &delays, &walks, &cycles, &union, None, &query, num_draws, seed, 15, 15,
        ),
        Err(QueryError::HexOutOfBounds {
            hex_index: 6,
            num_hexes: 6,
        })
    ));
}

#[test]
fn transit_mode_bus_decode_display_and_invalid_upper_bound() {
    assert_eq!(TransitMode::from_u8(5), Ok(TransitMode::Bus));
    assert_eq!(TransitMode::Bus as u8, 5);
    assert_eq!(TransitMode::Bus.as_str(), "Bus");
    assert_eq!(TransitMode::Bus.to_string(), "Bus");
    assert_eq!(TransitMode::from_u8(6), Ok(TransitMode::Tram));
    assert_eq!(TransitMode::Tram as u8, 6);
    assert_eq!(TransitMode::Tram.as_str(), "Tram");
    assert_eq!(TransitMode::from_u8(7), Ok(TransitMode::RiverBus));
    assert_eq!(TransitMode::RiverBus as u8, 7);
    assert_eq!(TransitMode::RiverBus.as_str(), "River Bus");
    assert_eq!(
        TransitMode::from_u8(8),
        Err(SnapshotError::InvalidRouteMode { mode: 8 })
    );
    assert_eq!(
        TransitMode::from_u8(u8::MAX),
        Err(SnapshotError::InvalidRouteMode { mode: u8::MAX })
    );
}

#[test]
fn bus_route_roundtrips_and_explains_with_bus_mode() {
    let mut b = TimetableBuilder::new();
    let origin = b.add_stop("Battersea Park Bus");
    let dest = b.add_stop("Victoria Station");
    let route = b.add_route("Route 44", TransitMode::Bus, 44, vec![origin, dest]);
    b.add_trip(route, WINDOW_WEEKDAY_AM, 0, vec![510, 528], vec![510, 528]);
    let tt = b.build().expect("valid bus timetable");

    let bytes = tt.to_bytes().expect("encode bus timetable");
    let decoded = Timetable::from_bytes(&bytes).expect("decode bus timetable");
    assert_eq!(decoded, tt);
    assert_eq!(decoded.route_transit_mode(0), TransitMode::Bus);

    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: vec![200],
        delay_quantiles_s: vec![0, 0, 60, 120, 180, 240, 300, 420, 600],
    };
    decoded
        .validate_against_delays(&delays)
        .expect("delay profile must match");

    // Verify RAPTOR leg reconstruction directly for both query directions.
    let dest_stops = [dest];
    let arrive_query = RaptorQuery::arrive_by(&dest_stops, 540, WINDOW_WEEKDAY_AM);
    let arrive_res = run_raptor(&decoded, &arrive_query, None).expect("arrive-by RAPTOR");
    let arrive_legs = arrive_res.reconstruct_legs(origin, &decoded, &delays);
    assert_eq!(arrive_legs.len(), 1);
    assert_eq!(arrive_legs[0].kind, LegKind::Transit);
    assert_eq!(arrive_legs[0].mode, Some(TransitMode::Bus));
    assert_eq!(arrive_legs[0].route_name.as_deref(), Some("Route 44"));

    let origin_stops = [origin];
    let depart_query = RaptorQuery::depart_after(&origin_stops, 500, WINDOW_WEEKDAY_AM);
    let depart_res = run_raptor(&decoded, &depart_query, None).expect("depart-after RAPTOR");
    let depart_legs = depart_res.reconstruct_legs(dest, &decoded, &delays);
    assert_eq!(depart_legs.len(), 1);
    assert_eq!(depart_legs[0].kind, LegKind::Transit);
    assert_eq!(depart_legs[0].mode, Some(TransitMode::Bus));

    // Verify explain_hex propagates TransitMode::Bus on both legs and dominant_risk.
    let walks = WalkTable {
        flags: 0,
        hex_h3_indices: vec![0x8919_5da0_0000_0001],
        station_edge_offsets: vec![0, 1, 1],
        edge_hex_ids: vec![0],
        edge_walk_mins: vec![4],
    };
    walks.validate_against_timetable(&decoded).unwrap();

    let exp = explain_hex(0, &decoded, &delays, &walks, None, &arrive_query, 20, 42)
        .expect("explain bus hex");
    assert_eq!(exp.best_station_id, Some(origin));
    assert_eq!(exp.walk_mins, Some(4));
    assert_eq!(exp.legs.len(), 1);
    assert_eq!(exp.legs[0].mode, Some(TransitMode::Bus));
    let risk = exp.dominant_risk.expect("bus leg has non-zero delay risk");
    assert_eq!(risk.mode, TransitMode::Bus);
}

#[test]
fn same_stop_transfer_buffers_enforce_mode_thresholds() {
    assert_eq!(SAME_STOP_RAIL_TRANSFER_MINS, 1);
    assert_eq!(SAME_STOP_BUS_TRANSFER_MINS, 3);

    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: Vec::new(),
        delay_quantiles_s: Vec::new(),
    };
    let cases = [
        (
            TransitMode::Bus,
            TransitMode::Bus,
            SAME_STOP_BUS_TRANSFER_MINS,
        ),
        (
            TransitMode::Tube,
            TransitMode::Tube,
            SAME_STOP_RAIL_TRANSFER_MINS,
        ),
        (
            TransitMode::NationalRail,
            TransitMode::Elizabeth,
            SAME_STOP_RAIL_TRANSFER_MINS,
        ),
        (
            TransitMode::Bus,
            TransitMode::Tube,
            SAME_STOP_BUS_TRANSFER_MINS,
        ),
        (
            TransitMode::Tube,
            TransitMode::Bus,
            SAME_STOP_BUS_TRANSFER_MINS,
        ),
    ];

    for (mode_a, mode_b, min_buf) in cases {
        for gap in 0..=min_buf {
            let mut b = TimetableBuilder::new();
            let s0 = b.add_stop("Origin");
            let mid = b.add_stop("Shared Stop");
            let s2 = b.add_stop("Dest");

            let r1 = b.add_route("Leg 1", mode_a, 1, vec![s0, mid]);
            b.add_trip(
                r1,
                WINDOW_WEEKDAY_AM,
                NO_DELAY_PROFILE,
                vec![500, 510],
                vec![500, 510],
            );
            let dep2 = 510 + gap;
            let arr2 = dep2 + 10;
            let r2 = b.add_route("Leg 2", mode_b, 2, vec![mid, s2]);
            b.add_trip(
                r2,
                WINDOW_WEEKDAY_AM,
                NO_DELAY_PROFILE,
                vec![dep2, arr2],
                vec![dep2, arr2],
            );
            let tt = b.build().unwrap();

            let expected_reachable = gap >= min_buf;

            // ArriveBy.
            let target_arr = [s2];
            let q_arr = RaptorQuery::arrive_by(&target_arr, 540, WINDOW_WEEKDAY_AM);
            let res_arr = run_raptor(&tt, &q_arr, None).unwrap();
            assert_reconstructed_invariants(&res_arr, &target_arr, &tt, &delays);
            if expected_reachable {
                assert_eq!(res_arr.durations[usize::from(s0)], 40);
                let legs = res_arr.reconstruct_legs(s0, &tt, &delays);
                assert_eq!(legs.len(), 2);
            } else {
                assert_eq!(
                    res_arr.durations[usize::from(s0)],
                    UNREACHABLE,
                    "ArriveBy {mode_a}->{mode_b} with gap={gap}m must be rejected"
                );
            }

            // DepartAfter.
            let target_dep = [s0];
            let q_dep = RaptorQuery::depart_after(&target_dep, 500, WINDOW_WEEKDAY_AM);
            let res_dep = run_raptor(&tt, &q_dep, None).unwrap();
            assert_reconstructed_invariants(&res_dep, &target_dep, &tt, &delays);
            if expected_reachable {
                assert_eq!(res_dep.durations[usize::from(s2)], arr2 - 500);
                let legs = res_dep.reconstruct_legs(s2, &tt, &delays);
                assert_eq!(legs.len(), 2);
            } else {
                assert_eq!(
                    res_dep.durations[usize::from(s2)],
                    UNREACHABLE,
                    "DepartAfter {mode_a}->{mode_b} with gap={gap}m must be rejected"
                );
            }
        }
    }
}

#[test]
fn explicit_footpath_and_round0_seed_incur_no_extra_transfer_buffer() {
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: Vec::new(),
        delay_quantiles_s: Vec::new(),
    };

    // 1. Round 0 seed incurs 0 extra buffer for both Bus and Tube at exact query.time_mins.
    for mode in [TransitMode::Bus, TransitMode::Tube] {
        let mut b = TimetableBuilder::new();
        let a = b.add_stop("A");
        let c = b.add_stop("C");
        let r = b.add_route("Direct", mode, 1, vec![a, c]);
        b.add_trip(
            r,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![500, 515],
            vec![500, 515],
        );
        let tt = b.build().unwrap();

        let target_arr = [c];
        let res_arr = run_raptor(
            &tt,
            &RaptorQuery::arrive_by(&target_arr, 515, WINDOW_WEEKDAY_AM),
            None,
        )
        .unwrap();
        assert_eq!(res_arr.durations[usize::from(a)], 15);
        assert_reconstructed_invariants(&res_arr, &target_arr, &tt, &delays);

        let target_dep = [a];
        let res_dep = run_raptor(
            &tt,
            &RaptorQuery::depart_after(&target_dep, 500, WINDOW_WEEKDAY_AM),
            None,
        )
        .unwrap();
        assert_eq!(res_dep.durations[usize::from(c)], 15);
        assert_reconstructed_invariants(&res_dep, &target_dep, &tt, &delays);
    }

    // 2. Explicit footpath transfer (walk_mins = 2) requires 0 extra slack beyond walk_mins.
    for (mode_a, mode_b) in [
        (TransitMode::Bus, TransitMode::Bus),
        (TransitMode::Bus, TransitMode::Tube),
        (TransitMode::Tube, TransitMode::Bus),
    ] {
        let mut b = TimetableBuilder::new();
        let s0 = b.add_stop("S0");
        let s1 = b.add_stop("S1");
        let s2 = b.add_stop("S2");
        let s3 = b.add_stop("S3");
        b.add_transfer(s1, s2, 2);

        let r1 = b.add_route("Leg 1", mode_a, 1, vec![s0, s1]);
        b.add_trip(
            r1,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![500, 510],
            vec![500, 510],
        );
        // Departs S2 at exact 510 + 2 = 512 (zero extra buffer beyond walk_mins).
        let r2 = b.add_route("Leg 2", mode_b, 2, vec![s2, s3]);
        b.add_trip(
            r2,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![512, 525],
            vec![512, 525],
        );
        let tt = b.build().unwrap();

        let target_arr = [s3];
        let res_arr = run_raptor(
            &tt,
            &RaptorQuery::arrive_by(&target_arr, 525, WINDOW_WEEKDAY_AM),
            None,
        )
        .unwrap();
        assert_eq!(res_arr.durations[usize::from(s0)], 25);
        let arr_legs = res_arr.reconstruct_legs(s0, &tt, &delays);
        assert_eq!(arr_legs.len(), 3);
        assert_eq!(arr_legs[1].kind, LegKind::Transfer);
        assert_eq!(arr_legs[1].duration_mins, 2);
        assert_reconstructed_invariants(&res_arr, &target_arr, &tt, &delays);

        let target_dep = [s0];
        let res_dep = run_raptor(
            &tt,
            &RaptorQuery::depart_after(&target_dep, 500, WINDOW_WEEKDAY_AM),
            None,
        )
        .unwrap();
        assert_eq!(res_dep.durations[usize::from(s3)], 25);
        let dep_legs = res_dep.reconstruct_legs(s3, &tt, &delays);
        assert_eq!(dep_legs.len(), 3);
        assert_eq!(dep_legs[1].kind, LegKind::Transfer);
        assert_eq!(dep_legs[1].duration_mins, 2);
        assert_reconstructed_invariants(&res_dep, &target_dep, &tt, &delays);
    }
}

#[test]
fn dominance_prefers_unbuffered_footpath_over_faster_buffered_transit_and_reconstructs_transfer() {
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: Vec::new(),
        delay_quantiles_s: Vec::new(),
    };

    // Case 1: ArriveBy (unperturbed + perturbed).
    // Stop S has two ways to reach Dest by 09:00 (540):
    //   - Fast Bus (S -> Dest): sched 08:30 (510) -> 08:40 (520) with 0m delay,
    //     giving effective bus limit 510 - 3 = 507.
    //   - Footpath S -> RailStop (4m walk) + Tube (RailStop -> Dest, 08:32 -> 08:40):
    //     gives walk_or_seed[S] = 512 - 4 = 508, with 0 extra buffer (limit 508).
    // Feeder Bus (Origin -> S) has two trips:
    //   - Trip 0: sched 479 -> 507 (under +1m delay: sched dep 479, eff dep 480, eff arr 508).
    //   - Trip 1: sched 482 -> 508 (unperturbed arrival 508).
    // Any trip arriving at S at 508 cannot connect to Fast Bus (508 > 507) and must
    // connect via Transfer(S -> RailStop, 4m) + Tube.
    // Meanwhile, starting directly at S (unperturbed) must use Fast Bus (510 > 508).
    {
        let mut b = TimetableBuilder::new();
        let origin = b.add_stop("Origin");
        let s = b.add_stop("Shared Bus Hub");
        let rail_stop = b.add_stop("Nearby Tube");
        let dest = b.add_stop("Dest");

        b.add_transfer(s, rail_stop, 4);

        let feeder = b.add_route("Feeder Bus", TransitMode::Bus, 1, vec![origin, s]);
        // Trip 0: sched 479 -> 507 (on time arrives 507; with +1m delay arrives 508, sched dep 479).
        b.add_trip(
            feeder,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![479, 507],
            vec![479, 507],
        );
        // Trip 1: sched 482 -> 508 (only feasible via footpath limit 508, NOT Fast Bus limit 507).
        b.add_trip(
            feeder,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![482, 508],
            vec![482, 508],
        );

        let fast_bus = b.add_route("Fast Bus", TransitMode::Bus, 2, vec![s, dest]);
        // Trip 2: sched 510 -> 520 (0m delay; effective bus limit 510 - 3 = 507).
        b.add_trip(
            fast_bus,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![510, 520],
            vec![510, 520],
        );

        let tube = b.add_route("Tube", TransitMode::Tube, 3, vec![rail_stop, dest]);
        // Trip 3: sched 512 -> 520 (walk_or_seed[S] = 512 - 4 = 508).
        b.add_trip(
            tube,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![512, 520],
            vec![512, 520],
        );

        let tt = b.build().unwrap();
        let target = [dest];
        let query = RaptorQuery::arrive_by(&target, 540, WINDOW_WEEKDAY_AM);

        // Unperturbed: S's own best is Fast Bus (dep 510), while Origin takes Trip 1 (dep 482,
        // arr 508) -> Transfer (S -> rail_stop, 4m) -> Tube (512 -> 520).
        let res = run_raptor(&tt, &query, None).unwrap();
        assert_eq!(res.best_times[usize::from(s)], 510);
        assert_eq!(res.best_times[usize::from(origin)], 482);
        assert_reconstructed_invariants(&res, &target, &tt, &delays);

        let s_legs = res.reconstruct_legs(s, &tt, &delays);
        assert_eq!(s_legs.len(), 1);
        assert_eq!(s_legs[0].route_name.as_deref(), Some("Fast Bus"));

        let origin_legs = res.reconstruct_legs(origin, &tt, &delays);
        assert_eq!(origin_legs.len(), 3);
        assert_eq!(origin_legs[0].route_name.as_deref(), Some("Feeder Bus"));
        assert_eq!(origin_legs[0].departure_mins, Some(482));
        assert_eq!(origin_legs[0].arrival_mins, Some(508));
        assert_eq!(origin_legs[1].kind, LegKind::Transfer);
        assert_eq!(origin_legs[1].from_stop_id, s);
        assert_eq!(origin_legs[1].to_stop_id, rail_stop);
        assert_eq!(origin_legs[1].duration_mins, 4);
        assert_eq!(origin_legs[2].route_name.as_deref(), Some("Tube"));
        assert_eq!(origin_legs[2].departure_mins, Some(512));

        // Perturbed ArriveBy: cancel Trip 1, delay Trip 0 by +1m (sched dep 479, eff arr 508),
        // delay Tube by +0m (walk_or_seed[S] = 508), and keep Fast Bus at 510 (eff limit 507).
        // Origin must report scheduled departure 479 (duration 540 - 479 = 61) and reconstruct
        // Feeder Bus (479 -> 508) -> Transfer (4m) -> Tube (512 -> 520).
        let res_pert = run_raptor(&tt, &query, Some(&[1, TRIP_CANCELLED, 0, 0])).unwrap();
        assert_eq!(res_pert.best_times[usize::from(origin)], 479);
        assert_eq!(res_pert.durations[usize::from(origin)], 61);
        assert_reconstructed_invariants(&res_pert, &target, &tt, &delays);

        let pert_legs = res_pert.reconstruct_legs(origin, &tt, &delays);
        assert_eq!(pert_legs.len(), 3);
        assert_eq!(pert_legs[0].route_name.as_deref(), Some("Feeder Bus"));
        assert_eq!(pert_legs[0].departure_mins, Some(479));
        assert_eq!(pert_legs[0].arrival_mins, Some(508));
        assert_eq!(pert_legs[1].kind, LegKind::Transfer);
        assert_eq!(pert_legs[1].from_stop_id, s);
        assert_eq!(pert_legs[1].to_stop_id, rail_stop);
        assert_eq!(pert_legs[2].route_name.as_deref(), Some("Tube"));
        assert_eq!(pert_legs[2].departure_mins, Some(512));
    }

    // Case 2: DepartAfter.
    // Origin -> S via Fast Bus arrives 510 (bus_transit = 510, eff limit 513).
    // Origin -> RailStop via Tube arrives 508 + Transfer(RailStop -> S, 4m) = 512
    //   (walk_or_seed[S] = 512, eff limit 512 < 513!).
    // Onward Bus (S -> Dest) departs 512 -> 525: cannot connect from Fast Bus (510 + 3 = 513 > 512),
    // MUST connect from Transfer(RailStop -> S)!
    // Meanwhile, S itself has best_times[S] = 510 via Fast Bus.
    {
        let mut b = TimetableBuilder::new();
        let origin = b.add_stop("Origin");
        let rail_stop = b.add_stop("Rail Stop");
        let s = b.add_stop("Shared Bus Hub");
        let dest = b.add_stop("Dest");

        b.add_transfer(rail_stop, s, 4);

        let fast_bus = b.add_route("Fast Bus", TransitMode::Bus, 1, vec![origin, s]);
        b.add_trip(
            fast_bus,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![500, 510],
            vec![500, 510],
        );

        let tube = b.add_route("Tube", TransitMode::Tube, 2, vec![origin, rail_stop]);
        b.add_trip(
            tube,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![500, 508],
            vec![500, 508],
        );

        let onward = b.add_route("Onward Bus", TransitMode::Bus, 3, vec![s, dest]);
        b.add_trip(
            onward,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![512, 525],
            vec![512, 525],
        );

        let tt = b.build().unwrap();
        let target = [origin];
        let query = RaptorQuery::depart_after(&target, 500, WINDOW_WEEKDAY_AM);
        let res = run_raptor(&tt, &query, None).unwrap();

        assert_eq!(res.best_times[usize::from(s)], 510);
        assert_eq!(res.best_times[usize::from(dest)], 525);
        assert_reconstructed_invariants(&res, &target, &tt, &delays);

        let s_legs = res.reconstruct_legs(s, &tt, &delays);
        assert_eq!(s_legs.len(), 1);
        assert_eq!(s_legs[0].route_name.as_deref(), Some("Fast Bus"));

        let dest_legs = res.reconstruct_legs(dest, &tt, &delays);
        assert_eq!(dest_legs.len(), 3);
        assert_eq!(dest_legs[0].route_name.as_deref(), Some("Tube"));
        assert_eq!(dest_legs[1].kind, LegKind::Transfer);
        assert_eq!(dest_legs[1].from_stop_id, rail_stop);
        assert_eq!(dest_legs[1].to_stop_id, s);
        assert_eq!(dest_legs[1].duration_mins, 4);
        assert_eq!(dest_legs[2].route_name.as_deref(), Some("Onward Bus"));
        assert_eq!(dest_legs[2].departure_mins, Some(512));
    }
}

#[test]
fn dominance_re_marks_stop_when_slower_rail_or_walk_wins_effective_limit() {
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: Vec::new(),
        delay_quantiles_s: Vec::new(),
    };

    // Multi-round RailTransit vs BusTransit dominance (DepartAfter):
    //   Round 1: Fast Bus reaches S at 510 (bus_transit = 510 -> rail limit 513).
    //   Round 1: Tube A reaches Mid at 505.
    //   Round 2: Tube B (Mid -> S, 506 -> 511) reaches S at 511 (slower than best[S] = 510,
    //     yet improves rail limit from 513 to 511 + 1 = 512). S must be marked for Round 3.
    //   Round 3: Tube C (S -> Dest, 512 -> 520) boards at 512 via Tube B (Round 2).
    {
        let mut b = TimetableBuilder::new();
        let origin = b.add_stop("Origin");
        let mid = b.add_stop("Mid");
        let s = b.add_stop("S");
        let dest = b.add_stop("Dest");

        let fast_bus = b.add_route("Fast Bus", TransitMode::Bus, 1, vec![origin, s]);
        b.add_trip(
            fast_bus,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![500, 510],
            vec![500, 510],
        );

        let tube_a = b.add_route("Tube A", TransitMode::Tube, 2, vec![origin, mid]);
        b.add_trip(
            tube_a,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![500, 505],
            vec![500, 505],
        );

        let tube_b = b.add_route("Tube B", TransitMode::Tube, 3, vec![mid, s]);
        b.add_trip(
            tube_b,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![506, 511],
            vec![506, 511],
        );

        let tube_c = b.add_route("Tube C", TransitMode::Tube, 4, vec![s, dest]);
        b.add_trip(
            tube_c,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![512, 520],
            vec![512, 520],
        );

        let tt = b.build().unwrap();
        let target = [origin];
        let res = run_raptor(
            &tt,
            &RaptorQuery::depart_after(&target, 500, WINDOW_WEEKDAY_AM),
            None,
        )
        .unwrap();

        assert_eq!(res.best_times[usize::from(s)], 510);
        assert_eq!(res.best_times[usize::from(dest)], 520);
        assert_reconstructed_invariants(&res, &target, &tt, &delays);

        let dest_legs = res.reconstruct_legs(dest, &tt, &delays);
        assert_eq!(dest_legs.len(), 3);
        assert_eq!(dest_legs[0].route_name.as_deref(), Some("Tube A"));
        assert_eq!(dest_legs[1].route_name.as_deref(), Some("Tube B"));
        assert_eq!(dest_legs[2].route_name.as_deref(), Some("Tube C"));
    }

    // Cross-round WalkOrSeed (Round 2) winning over BusTransit (Round 1) in ArriveBy:
    //   Round 1: Bus 2 (S -> Dest, 537 -> 540) commits bus_transit[S] = 537 (best[S] = 537,
    //     prev_bus_limit[S] = 537 - 3 = 534). Tube 1 (Mid -> Dest, 538 -> 540) marks Mid.
    //   Round 2: Feeder Bus (Origin -> S, 520 -> 535) fails against prev_bus_limit[S] = 534,
    //     leaving Origin unsettled. Tube 2 (Peer -> Mid, 536 -> 537) + Transfer (S -> Peer, 1m)
    //     sets walk_or_seed[S] = 535 (slower than best[S] = 537, yet better than bt_any = 534).
    //     commit_round_limits must update prev_bus_limit[S] to 535 (not let bt_any clobber it)
    //     and re-mark S for Round 3.
    //   Round 3: Feeder Bus (Origin -> S, 520 -> 535) connects to Round 2 Transfer (535).
    {
        let mut b = TimetableBuilder::new();
        let origin = b.add_stop("Origin");
        let s = b.add_stop("S");
        let peer = b.add_stop("Peer");
        let mid = b.add_stop("Mid");
        let dest = b.add_stop("Dest");
        b.add_transfer(s, peer, 1);

        let bus2 = b.add_route("Bus 2", TransitMode::Bus, 1, vec![s, dest]);
        b.add_trip(
            bus2,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![537, 540],
            vec![537, 540],
        );

        let tube1 = b.add_route("Tube 1", TransitMode::Tube, 2, vec![mid, dest]);
        b.add_trip(
            tube1,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![538, 540],
            vec![538, 540],
        );

        let tube2 = b.add_route("Tube 2", TransitMode::Tube, 3, vec![peer, mid]);
        b.add_trip(
            tube2,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![536, 537],
            vec![536, 537],
        );

        let feeder = b.add_route("Feeder Bus", TransitMode::Bus, 4, vec![origin, s]);
        b.add_trip(
            feeder,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![520, 535],
            vec![520, 535],
        );

        let tt = b.build().unwrap();
        let target = [dest];
        let res = run_raptor(
            &tt,
            &RaptorQuery::arrive_by(&target, 540, WINDOW_WEEKDAY_AM),
            None,
        )
        .unwrap();

        assert_eq!(res.best_times[usize::from(s)], 537);
        assert_eq!(res.best_times[usize::from(origin)], 520);
        assert_reconstructed_invariants(&res, &target, &tt, &delays);

        let s_legs = res.reconstruct_legs(s, &tt, &delays);
        assert_eq!(s_legs.len(), 1);
        assert_eq!(s_legs[0].route_name.as_deref(), Some("Bus 2"));

        let origin_legs = res.reconstruct_legs(origin, &tt, &delays);
        assert_eq!(origin_legs.len(), 4);
        assert_eq!(origin_legs[0].route_name.as_deref(), Some("Feeder Bus"));
        assert_eq!(origin_legs[0].departure_mins, Some(520));
        assert_eq!(origin_legs[0].arrival_mins, Some(535));
        assert_eq!(origin_legs[1].kind, LegKind::Transfer);
        assert_eq!(origin_legs[1].from_stop_id, s);
        assert_eq!(origin_legs[1].to_stop_id, peer);
        assert_eq!(origin_legs[1].duration_mins, 1);
        assert_eq!(origin_legs[2].route_name.as_deref(), Some("Tube 2"));
        assert_eq!(origin_legs[3].route_name.as_deref(), Some("Tube 1"));
    }

    // DepartAfter bus-only limit improvement (rail_improved = false, bus_improved = true):
    //   Round 1: Tube Direct reaches S at 510 (rail limit 511, bus limit 513).
    //     Tube A reaches Mid at 505.
    //   Round 2: Tube B (Mid -> Peer, 506 -> 510) + Transfer (Peer -> S, 2m) reaches S at 512.
    //     At S, rail_lim remains 511 (rail_improved = false), while bus_lim improves from 513
    //     to 512 (bus_improved = true), so S must be re-marked for Round 3.
    //   Round 3: Onward Bus (S -> Dest, 512 -> 525) boards at 512 via the Round 2 footpath.
    {
        let mut b = TimetableBuilder::new();
        let origin = b.add_stop("Origin");
        let mid = b.add_stop("Mid");
        let peer = b.add_stop("Peer");
        let s = b.add_stop("S");
        let dest = b.add_stop("Dest");
        b.add_transfer(peer, s, 2);

        let tube_direct = b.add_route("Tube Direct", TransitMode::Tube, 1, vec![origin, s]);
        b.add_trip(
            tube_direct,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![500, 510],
            vec![500, 510],
        );

        let tube_a = b.add_route("Tube A", TransitMode::Tube, 2, vec![origin, mid]);
        b.add_trip(
            tube_a,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![500, 505],
            vec![500, 505],
        );

        let tube_b = b.add_route("Tube B", TransitMode::Tube, 3, vec![mid, peer]);
        b.add_trip(
            tube_b,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![506, 510],
            vec![506, 510],
        );

        let onward_bus = b.add_route("Onward Bus", TransitMode::Bus, 4, vec![s, dest]);
        b.add_trip(
            onward_bus,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![512, 525],
            vec![512, 525],
        );

        let tt = b.build().unwrap();
        let target = [origin];
        let res = run_raptor(
            &tt,
            &RaptorQuery::depart_after(&target, 500, WINDOW_WEEKDAY_AM),
            None,
        )
        .unwrap();

        assert_eq!(res.best_times[usize::from(s)], 510);
        assert_eq!(res.best_times[usize::from(dest)], 525);
        assert_reconstructed_invariants(&res, &target, &tt, &delays);

        let s_legs = res.reconstruct_legs(s, &tt, &delays);
        assert_eq!(s_legs.len(), 1);
        assert_eq!(s_legs[0].route_name.as_deref(), Some("Tube Direct"));

        let dest_legs = res.reconstruct_legs(dest, &tt, &delays);
        assert_eq!(dest_legs.len(), 4);
        assert_eq!(dest_legs[0].route_name.as_deref(), Some("Tube A"));
        assert_eq!(dest_legs[1].route_name.as_deref(), Some("Tube B"));
        assert_eq!(dest_legs[2].kind, LegKind::Transfer);
        assert_eq!(dest_legs[2].from_stop_id, peer);
        assert_eq!(dest_legs[2].to_stop_id, s);
        assert_eq!(dest_legs[2].duration_mins, 2);
        assert_eq!(dest_legs[3].route_name.as_deref(), Some("Onward Bus"));
        assert_eq!(dest_legs[3].departure_mins, Some(512));
    }
}

#[test]
fn same_round_slower_channel_does_not_overwrite_peer_transit_source_for_footpath() {
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: Vec::new(),
        delay_quantiles_s: Vec::new(),
    };

    // Test both channel orders so the slower channel is always scanned second in Round 1,
    // improving its own mode channel from UNREACHABLE without beating transit[peer].
    for (fast_mode, slow_mode) in [
        (TransitMode::Tube, TransitMode::Bus),
        (TransitMode::Bus, TransitMode::Tube),
    ] {
        // DepartAfter: Fast reaches Peer at 508, Slow reaches Peer at 510, then 2m walk to Dest.
        {
            let mut b = TimetableBuilder::new();
            let origin = b.add_stop("Origin");
            let peer = b.add_stop("Peer");
            let dest = b.add_stop("Dest");
            b.add_transfer(peer, dest, 2);

            let fast = b.add_route("Fast", fast_mode, 1, vec![origin, peer]);
            b.add_trip(
                fast,
                WINDOW_WEEKDAY_AM,
                NO_DELAY_PROFILE,
                vec![500, 508],
                vec![500, 508],
            );

            let slow = b.add_route("Slow", slow_mode, 2, vec![origin, peer]);
            b.add_trip(
                slow,
                WINDOW_WEEKDAY_AM,
                NO_DELAY_PROFILE,
                vec![500, 510],
                vec![500, 510],
            );

            let tt = b.build().unwrap();
            let target = [origin];
            let res = run_raptor(
                &tt,
                &RaptorQuery::depart_after(&target, 500, WINDOW_WEEKDAY_AM),
                None,
            )
            .unwrap();

            assert_eq!(res.best_times[usize::from(dest)], 510);
            assert_reconstructed_invariants(&res, &target, &tt, &delays);

            let legs = res.reconstruct_legs(dest, &tt, &delays);
            assert_eq!(legs.len(), 2);
            assert_eq!(legs[0].route_name.as_deref(), Some("Fast"));
            assert_eq!(legs[0].mode, Some(fast_mode));
            assert_eq!(legs[0].arrival_mins, Some(508));
            assert_eq!(legs[1].kind, LegKind::Transfer);
            assert_eq!(legs[1].from_stop_id, peer);
            assert_eq!(legs[1].to_stop_id, dest);
            assert_eq!(legs[1].duration_mins, 2);
        }

        // ArriveBy: Fast departs Peer at 510, Slow departs Peer at 508, with 2m walk from Origin.
        {
            let mut b = TimetableBuilder::new();
            let origin = b.add_stop("Origin");
            let peer = b.add_stop("Peer");
            let dest = b.add_stop("Dest");
            b.add_transfer(origin, peer, 2);

            let fast = b.add_route("Fast", fast_mode, 1, vec![peer, dest]);
            b.add_trip(
                fast,
                WINDOW_WEEKDAY_AM,
                NO_DELAY_PROFILE,
                vec![510, 520],
                vec![510, 520],
            );

            let slow = b.add_route("Slow", slow_mode, 2, vec![peer, dest]);
            b.add_trip(
                slow,
                WINDOW_WEEKDAY_AM,
                NO_DELAY_PROFILE,
                vec![508, 520],
                vec![508, 520],
            );

            let tt = b.build().unwrap();
            let target = [dest];
            let res = run_raptor(
                &tt,
                &RaptorQuery::arrive_by(&target, 540, WINDOW_WEEKDAY_AM),
                None,
            )
            .unwrap();

            assert_eq!(res.best_times[usize::from(origin)], 508);
            assert_reconstructed_invariants(&res, &target, &tt, &delays);

            let legs = res.reconstruct_legs(origin, &tt, &delays);
            assert_eq!(legs.len(), 2);
            assert_eq!(legs[0].kind, LegKind::Transfer);
            assert_eq!(legs[0].from_stop_id, origin);
            assert_eq!(legs[0].to_stop_id, peer);
            assert_eq!(legs[0].duration_mins, 2);
            assert_eq!(legs[1].route_name.as_deref(), Some("Fast"));
            assert_eq!(legs[1].mode, Some(fast_mode));
            assert_eq!(legs[1].departure_mins, Some(510));
        }
    }
}

#[test]
fn same_stop_transfer_buffer_handles_timestamp_underflow_and_overflow() {
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: Vec::new(),
        delay_quantiles_s: Vec::new(),
    };

    // 1. ArriveBy underflow edge cases at timestamps 0..=3.
    {
        let mut b = TimetableBuilder::new();
        let a = b.add_stop("A");
        let mid = b.add_stop("Mid");
        let dst = b.add_stop("Dst");

        // Bus A -> Mid (0 -> 0) and Bus Mid -> Dst (2 -> 2): 2 < 3 buffer must NOT underflow.
        let r1 = b.add_route("Bus 1", TransitMode::Bus, 1, vec![a, mid]);
        b.add_trip(
            r1,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![0, 0],
            vec![0, 0],
        );
        let r2 = b.add_route("Bus 2", TransitMode::Bus, 2, vec![mid, dst]);
        b.add_trip(
            r2,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![2, 2],
            vec![2, 2],
        );
        let tt = b.build().unwrap();

        let target = [dst];
        let res = run_raptor(
            &tt,
            &RaptorQuery::arrive_by(&target, 2, WINDOW_WEEKDAY_AM),
            None,
        )
        .unwrap();
        assert_eq!(res.best_times[usize::from(mid)], 2);
        assert_eq!(res.durations[usize::from(a)], UNREACHABLE);
        assert_reconstructed_invariants(&res, &target, &tt, &delays);
    }

    // ArriveBy at timestamp 1 for rail: Rail Mid -> Dst (1 -> 1) yields rail limit 0,
    // so Rail A -> Mid (0 -> 0) connects cleanly while Bus A -> Mid (0 -> 0) does not.
    {
        let mut b = TimetableBuilder::new();
        let a_rail = b.add_stop("A Rail");
        let a_bus = b.add_stop("A Bus");
        let mid = b.add_stop("Mid");
        let dst = b.add_stop("Dst");

        let r_rail = b.add_route("Rail 1", TransitMode::Tube, 1, vec![a_rail, mid]);
        b.add_trip(
            r_rail,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![0, 0],
            vec![0, 0],
        );
        let r_bus = b.add_route("Bus 1", TransitMode::Bus, 2, vec![a_bus, mid]);
        b.add_trip(
            r_bus,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![0, 0],
            vec![0, 0],
        );
        let r_next = b.add_route("Rail 2", TransitMode::Tube, 3, vec![mid, dst]);
        b.add_trip(
            r_next,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![1, 1],
            vec![1, 1],
        );
        let tt = b.build().unwrap();

        let target = [dst];
        let res = run_raptor(
            &tt,
            &RaptorQuery::arrive_by(&target, 1, WINDOW_WEEKDAY_AM),
            None,
        )
        .unwrap();
        assert_eq!(res.durations[usize::from(a_rail)], 1);
        assert_eq!(res.durations[usize::from(a_bus)], UNREACHABLE);
        assert_reconstructed_invariants(&res, &target, &tt, &delays);
    }

    // 2. DepartAfter overflow edge cases near UNREACHABLE (via large perturbation delays).
    {
        let mut b = TimetableBuilder::new();
        let a = b.add_stop("A");
        let mid = b.add_stop("Mid");
        let dst_rail = b.add_stop("Dst Rail");
        let dst_bus = b.add_stop("Dst Bus");

        let r1 = b.add_route("Rail 1", TransitMode::Tube, 1, vec![a, mid]);
        b.add_trip(
            r1,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![10, 10],
            vec![10, 10],
        );
        let r2 = b.add_route("Rail 2", TransitMode::Tube, 2, vec![mid, dst_rail]);
        b.add_trip(
            r2,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![11, 11],
            vec![11, 11],
        );
        let r3 = b.add_route("Bus 2", TransitMode::Bus, 3, vec![mid, dst_bus]);
        b.add_trip(
            r3,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![13, 13],
            vec![13, 13],
        );
        let tt = b.build().unwrap();

        let target = [a];
        let query = RaptorQuery::depart_after(&target, 0, WINDOW_WEEKDAY_AM);

        // Shift Trip 0 arrival at Mid to UNREACHABLE - 4:
        //   rail limit = UNREACHABLE - 3, bus limit = UNREACHABLE - 1.
        // Shift Trip 1 and Trip 2 to UNREACHABLE - 1 (last valid timestamp): both connect!
        let d_base = UNREACHABLE - 14;
        let res_ok = run_raptor(&tt, &query, Some(&[d_base, d_base + 2, d_base])).unwrap();
        assert_eq!(res_ok.best_times[usize::from(mid)], UNREACHABLE - 4);
        assert_eq!(res_ok.best_times[usize::from(dst_rail)], UNREACHABLE - 1);
        assert_eq!(res_ok.best_times[usize::from(dst_bus)], UNREACHABLE - 1);
        assert_reconstructed_invariants(&res_ok, &target, &tt, &delays);

        // Shift Trip 0 arrival at Mid to UNREACHABLE - 2:
        //   rail limit = UNREACHABLE - 1 (Trip 1 at UNREACHABLE - 1 connects),
        //   bus limit overflows to UNREACHABLE (Trip 2 at UNREACHABLE - 1 must NOT connect!).
        let d_rail_only = UNREACHABLE - 12;
        let res_rail_only = run_raptor(
            &tt,
            &query,
            Some(&[d_rail_only, d_rail_only, UNREACHABLE - 14]),
        )
        .unwrap();
        assert_eq!(res_rail_only.best_times[usize::from(mid)], UNREACHABLE - 2);
        assert_eq!(
            res_rail_only.best_times[usize::from(dst_rail)],
            UNREACHABLE - 1
        );
        assert_eq!(res_rail_only.durations[usize::from(dst_bus)], UNREACHABLE);
        assert_reconstructed_invariants(&res_rail_only, &target, &tt, &delays);

        // Shift Trip 0 arrival at Mid to UNREACHABLE - 1:
        //   both rail limit (+1 == UNREACHABLE) and bus limit (+3 overflows) become UNREACHABLE.
        let d_max = UNREACHABLE - 11;
        let res_none = run_raptor(&tt, &query, Some(&[d_max, d_rail_only, d_base])).unwrap();
        assert_eq!(res_none.best_times[usize::from(mid)], UNREACHABLE - 1);
        assert_eq!(res_none.durations[usize::from(dst_rail)], UNREACHABLE);
        assert_eq!(res_none.durations[usize::from(dst_bus)], UNREACHABLE);
        assert_reconstructed_invariants(&res_none, &target, &tt, &delays);
    }
}

#[test]
fn tram_and_river_bus_modes_round_trip_and_reject_mode_8() {
    for (raw, mode, label) in [
        (0u8, TransitMode::Tube, "Tube"),
        (1u8, TransitMode::Elizabeth, "Elizabeth"),
        (2u8, TransitMode::Overground, "Overground"),
        (3u8, TransitMode::Dlr, "DLR"),
        (4u8, TransitMode::NationalRail, "National Rail"),
        (5u8, TransitMode::Bus, "Bus"),
        (6u8, TransitMode::Tram, "Tram"),
        (7u8, TransitMode::RiverBus, "River Bus"),
    ] {
        assert_eq!(TransitMode::from_u8(raw), Ok(mode));
        assert_eq!(mode as u8, raw);
        assert_eq!(mode.as_str(), label);
        assert_eq!(mode.to_string(), label);
    }
    for invalid in [8u8, 9u8, 255u8] {
        assert_eq!(
            TransitMode::from_u8(invalid),
            Err(SnapshotError::InvalidRouteMode { mode: invalid })
        );
    }

    let mut b = TimetableBuilder::new();
    let wim = b.add_stop("Wimbledon Tram");
    let ecr = b.add_stop("East Croydon");
    let wmp = b.add_stop("Westminster Pier");
    let cwy = b.add_stop("Canary Wharf Pier");

    let tram_route = b.add_route(
        "Tram to East Croydon",
        TransitMode::Tram,
        10,
        vec![wim, ecr],
    );
    b.add_trip(
        tram_route,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![480, 505],
        vec![480, 505],
    );
    let river_route = b.add_route(
        "RB1 to Canary Wharf Pier",
        TransitMode::RiverBus,
        11,
        vec![wmp, cwy],
    );
    b.add_trip(
        river_route,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        vec![490, 515],
        vec![490, 515],
    );

    let tt = b.build().expect("valid tram and river bus timetable");
    let bytes = tt.to_bytes().expect("serialise LCMT v1");
    let decoded = Timetable::from_bytes(&bytes).expect("decode LCMT v1");
    assert_eq!(decoded, tt);
    assert_eq!(decoded.route_transit_mode(0), TransitMode::Tram);
    assert_eq!(decoded.route_transit_mode(1), TransitMode::RiverBus);

    // Mutate route 0 mode to 8 and confirm binary validation rejects it.
    let mut corrupt = tt;
    corrupt.route_mode[0] = 8;
    assert_eq!(
        corrupt.validate(),
        Err(SnapshotError::InvalidRouteMode { mode: 8 })
    );
}

#[test]
fn raptor_routes_over_tram_and_river_bus_with_mode_transfer_buffers() {
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: Vec::new(),
        delay_quantiles_s: Vec::new(),
    };

    // 1. Tram uses the 1-min rail buffer (SAME_STOP_RAIL_TRANSFER_MINS):
    //    Tube -> Tram with a 0-min gap fails, 1-min gap succeeds in both
    //    DepartAfter and ArriveBy.
    {
        let mut b = TimetableBuilder::new();
        let origin = b.add_stop("Origin");
        let mid = b.add_stop("Wimbledon");
        let dest_tight = b.add_stop("Mitcham");
        let dest_ok = b.add_stop("East Croydon");

        let tube = b.add_route("District line", TransitMode::Tube, 1, vec![origin, mid]);
        b.add_trip(
            tube,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![480, 490],
            vec![480, 490],
        );

        let tram_0m = b.add_route("Tram 0m", TransitMode::Tram, 2, vec![mid, dest_tight]);
        b.add_trip(
            tram_0m,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![490, 505],
            vec![490, 505],
        );

        let tram_1m = b.add_route("Tram 1m", TransitMode::Tram, 3, vec![mid, dest_ok]);
        b.add_trip(
            tram_1m,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![491, 506],
            vec![491, 506],
        );

        let tt = b.build().unwrap();

        let fwd = run_raptor(
            &tt,
            &RaptorQuery::depart_after(&[origin], 480, WINDOW_WEEKDAY_AM),
            None,
        )
        .unwrap();
        assert_eq!(fwd.durations[usize::from(dest_tight)], UNREACHABLE);
        assert_eq!(fwd.durations[usize::from(dest_ok)], 26);
        let fwd_legs = fwd.reconstruct_legs(dest_ok, &tt, &delays);
        assert_eq!(fwd_legs.len(), 2);
        assert_eq!(fwd_legs[0].mode, Some(TransitMode::Tube));
        assert_eq!(fwd_legs[1].mode, Some(TransitMode::Tram));
        assert_reconstructed_invariants(&fwd, &[origin], &tt, &delays);

        let rev_tight = run_raptor(
            &tt,
            &RaptorQuery::arrive_by(&[dest_tight], 510, WINDOW_WEEKDAY_AM),
            None,
        )
        .unwrap();
        assert_eq!(rev_tight.durations[usize::from(origin)], UNREACHABLE);

        let rev_ok = run_raptor(
            &tt,
            &RaptorQuery::arrive_by(&[dest_ok], 510, WINDOW_WEEKDAY_AM),
            None,
        )
        .unwrap();
        assert_eq!(rev_ok.best_times[usize::from(origin)], 480);
        let rev_legs = rev_ok.reconstruct_legs(origin, &tt, &delays);
        assert_eq!(rev_legs.len(), 2);
        assert_eq!(rev_legs[0].mode, Some(TransitMode::Tube));
        assert_eq!(rev_legs[1].mode, Some(TransitMode::Tram));
        assert_reconstructed_invariants(&rev_ok, &[dest_ok], &tt, &delays);
    }

    // 2. RiverBus uses the 3-min surface-boarding buffer
    //    (SAME_STOP_BUS_TRANSFER_MINS): Tram -> RiverBus and RiverBus -> Tube
    //    with a 2-min gap fail, while a 3-min gap succeeds in both
    //    DepartAfter and ArriveBy.
    for (first_mode, second_mode) in [
        (TransitMode::Tram, TransitMode::RiverBus),
        (TransitMode::RiverBus, TransitMode::Tube),
        (TransitMode::RiverBus, TransitMode::RiverBus),
    ] {
        let mut b = TimetableBuilder::new();
        let origin = b.add_stop("Origin Pier");
        let mid = b.add_stop("Interchange Pier");
        let dest_2m = b.add_stop("Tight Pier");
        let dest_3m = b.add_stop("Reachable Pier");

        let leg1 = b.add_route("Leg 1", first_mode, 1, vec![origin, mid]);
        b.add_trip(
            leg1,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![500, 510],
            vec![500, 510],
        );

        let leg2_tight = b.add_route("Leg 2 Tight", second_mode, 2, vec![mid, dest_2m]);
        b.add_trip(
            leg2_tight,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![512, 525],
            vec![512, 525],
        );

        let leg2_ok = b.add_route("Leg 2 OK", second_mode, 3, vec![mid, dest_3m]);
        b.add_trip(
            leg2_ok,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![513, 526],
            vec![513, 526],
        );

        let tt = b.build().unwrap();

        let fwd = run_raptor(
            &tt,
            &RaptorQuery::depart_after(&[origin], 500, WINDOW_WEEKDAY_AM),
            None,
        )
        .unwrap();
        assert_eq!(fwd.durations[usize::from(dest_2m)], UNREACHABLE);
        assert_eq!(fwd.durations[usize::from(dest_3m)], 26);
        let fwd_legs = fwd.reconstruct_legs(dest_3m, &tt, &delays);
        assert_eq!(fwd_legs.len(), 2);
        assert_eq!(fwd_legs[0].mode, Some(first_mode));
        assert_eq!(fwd_legs[1].mode, Some(second_mode));
        assert_reconstructed_invariants(&fwd, &[origin], &tt, &delays);

        let rev_2m = run_raptor(
            &tt,
            &RaptorQuery::arrive_by(&[dest_2m], 530, WINDOW_WEEKDAY_AM),
            None,
        )
        .unwrap();
        assert_eq!(rev_2m.durations[usize::from(origin)], UNREACHABLE);

        let rev_3m = run_raptor(
            &tt,
            &RaptorQuery::arrive_by(&[dest_3m], 530, WINDOW_WEEKDAY_AM),
            None,
        )
        .unwrap();
        assert_eq!(rev_3m.best_times[usize::from(origin)], 500);
        let rev_legs = rev_3m.reconstruct_legs(origin, &tt, &delays);
        assert_eq!(rev_legs.len(), 2);
        assert_eq!(rev_legs[0].mode, Some(first_mode));
        assert_eq!(rev_legs[1].mode, Some(second_mode));
        assert_reconstructed_invariants(&rev_3m, &[dest_3m], &tt, &delays);
    }
}
