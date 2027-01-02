use std::fmt;

use router_core::fixtures::{TimetableBuilder, build_london_validation_fixture};
use router_core::monte_carlo::NO_ROUTE;
use router_core::raptor::UNREACHABLE;
use router_core::snapshot::{DelayTable, TransitMode, WINDOW_WEEKDAY_AM, WalkTable};

use crate::WasmRouter;

#[test]
fn wasm_router_access_modes_and_max_access_filtering() {
    let fx = build_london_validation_fixture();
    let mut router = WasmRouter::from_snapshot_slices(
        &fx.timetable.to_bytes().unwrap(),
        &fx.delays.to_bytes().unwrap(),
        &fx.walks.to_bytes().unwrap(),
    )
    .expect("construct WasmRouter");

    let kgx = fx.journeys[0].destination_stop;
    let pad = fx.journeys[8].destination_stop;
    let hat_stop = usize::from(fx.journeys[0].origin_stop);
    let hat_walk_hex_idx = fx.journeys[0].origin_hex_index;
    let hat_h3 = fx.walks.hex_h3_indices[hat_walk_hex_idx];

    assert!(!router.has_cycles());
    assert_eq!(
        router.compute_num_hexes_for_access(0).unwrap(),
        fx.walks.num_hexes()
    );
    assert_eq!(
        router.compute_hex_h3_indices_for_access(0).unwrap(),
        fx.walks.hex_h3_indices
    );

    // Cycle modes fail cleanly before load_cycles is called.
    for bad_mode in [1u8, 2u8] {
        assert!(
            router
                .compute_num_hexes_for_access(bad_mode)
                .unwrap_err()
                .contains("cycles table not loaded")
        );
        assert!(
            router
                .compute_hex_h3_indices_for_access(bad_mode)
                .unwrap_err()
                .contains("cycles table not loaded")
        );
        assert!(
            router
                .compute_isochrone_with_access(
                    kgx,
                    0,
                    540,
                    WINDOW_WEEKDAY_AM,
                    10,
                    42,
                    bad_mode,
                    15,
                    None
                )
                .unwrap_err()
                .contains("cycles table not loaded")
        );
        assert!(
            router
                .compute_hex_explanation_with_access(
                    hat_walk_hex_idx as u32,
                    kgx,
                    0,
                    540,
                    WINDOW_WEEKDAY_AM,
                    10,
                    42,
                    bad_mode,
                    15,
                    None
                )
                .unwrap_err()
                .contains("cycles table not loaded")
        );
    }

    assert!(router.resolve_access(0, 45).is_ok());
    for (mode, mins) in [
        (0, 46),
        (1, 31),
        (2, 46),
        (3, 46),
        (4, 21),
        (5, 31),
        (6, 46),
    ] {
        assert!(matches!(
            router.resolve_access(mode, mins),
            Err(message) if message.contains("max_access_mins")
        ));
    }
    // Reject invalid modes and walks longer than 45 minutes.
    assert!(
        router
            .compute_num_hexes_for_access(7)
            .unwrap_err()
            .contains("invalid access_mode")
    );
    assert!(
        router
            .compute_hex_h3_indices_for_access(7)
            .unwrap_err()
            .contains("invalid access_mode")
    );
    assert!(
        router
            .compute_isochrone_with_access(kgx, 0, 540, WINDOW_WEEKDAY_AM, 10, 42, 7, 15, None)
            .unwrap_err()
            .contains("invalid access_mode")
    );
    assert!(
        router
            .compute_isochrone_with_access(kgx, 0, 540, WINDOW_WEEKDAY_AM, 10, 42, 0, 46, None)
            .unwrap_err()
            .contains("max_access_mins")
    );
    assert!(
        router
            .compute_hex_explanation_with_access(
                hat_walk_hex_idx as u32,
                kgx,
                0,
                540,
                WINDOW_WEEKDAY_AM,
                10,
                42,
                7,
                15,
                None
            )
            .unwrap_err()
            .contains("invalid access_mode")
    );
    assert!(
        router
            .compute_hex_explanation_with_access(
                hat_walk_hex_idx as u32,
                kgx,
                0,
                540,
                WINDOW_WEEKDAY_AM,
                10,
                42,
                0,
                46,
                None
            )
            .unwrap_err()
            .contains("max_access_mins")
    );

    // Reject malformed cycles bytes and station count overflow.
    assert!(router.load_cycles_slice(b"BAD").is_err());
    let too_many_stations = WalkTable {
        flags: 0,
        hex_h3_indices: vec![hat_h3],
        station_edge_offsets: vec![0; fx.timetable.num_stops() + 2],
        edge_hex_ids: Vec::new(),
        edge_walk_mins: Vec::new(),
    };
    assert!(
        router
            .load_cycles_slice(&too_many_stations.to_bytes().unwrap())
            .unwrap_err()
            .contains("cycles/timetable mismatch")
    );

    // Max-walk filtering on Walk mode (Hatfield walk edge is 5m).
    let walk_30 = router
        .compute_isochrone_with_access(kgx, 0, 540, WINDOW_WEEKDAY_AM, 20, 42, 0, 30, None)
        .unwrap();
    let legacy = router
        .compute_isochrone(kgx, 0, 540, WINDOW_WEEKDAY_AM, 20, 42)
        .unwrap();
    assert_eq!(walk_30, legacy);
    let walk_30_exp = router
        .compute_hex_explanation_with_access(
            hat_walk_hex_idx as u32,
            kgx,
            0,
            540,
            WINDOW_WEEKDAY_AM,
            20,
            42,
            0,
            30,
            None,
        )
        .unwrap();
    assert_eq!(walk_30_exp.access_mode.as_deref(), Some("walk"));
    assert_eq!(walk_30_exp.walk_mins, Some(5));
    assert_eq!(
        walk_30_exp.scheduled_mins,
        walk_30.scheduled_mins[hat_walk_hex_idx]
    );
    assert_eq!(walk_30_exp.p50_mins, walk_30.p50_mins[hat_walk_hex_idx]);
    assert_eq!(walk_30_exp.p90_mins, walk_30.p90_mins[hat_walk_hex_idx]);

    let walk_4 = router
        .compute_isochrone_with_access(kgx, 0, 540, WINDOW_WEEKDAY_AM, 20, 42, 0, 4, None)
        .unwrap();
    assert_eq!(walk_4.scheduled_mins[hat_walk_hex_idx], UNREACHABLE);
    let walk_4_exp = router
        .compute_hex_explanation_with_access(
            hat_walk_hex_idx as u32,
            kgx,
            0,
            540,
            WINDOW_WEEKDAY_AM,
            20,
            42,
            0,
            4,
            None,
        )
        .unwrap();
    assert_eq!(walk_4_exp.scheduled_mins, UNREACHABLE);
    assert_eq!(walk_4_exp.access_mode, None);

    // Build a synthetic cycling table with:
    // - hat_h3 at 2m cycle (faster than 5m walk)
    // - second_h3 (another fixture hex) at 12m cycle (slower than walk)
    // - outer_h3 (cycle-only hex not in walks) at 8m cycle from Hatfield.
    let second_walk_idx = fx.journeys[1].origin_hex_index;
    let second_stop = usize::from(fx.journeys[1].origin_stop);
    let second_h3 = fx.walks.hex_h3_indices[second_walk_idx];
    let outer_h3 = fx.walks.hex_h3_indices.iter().copied().max().unwrap() + 1;

    let mut cycle_hexes = vec![hat_h3, second_h3, outer_h3];
    cycle_hexes.sort_unstable();
    let hat_c_id = cycle_hexes.binary_search(&hat_h3).unwrap() as u16;
    let second_c_id = cycle_hexes.binary_search(&second_h3).unwrap() as u16;
    let outer_c_id = cycle_hexes.binary_search(&outer_h3).unwrap() as u16;

    let num_stations = fx.timetable.num_stops();
    let mut offsets = Vec::with_capacity(num_stations + 1);
    let mut edge_hex_ids = Vec::new();
    let mut edge_walk_mins = Vec::new();
    offsets.push(0u32);
    for st in 0..num_stations {
        let mut edges: Vec<(u16, u8)> = Vec::new();
        if st == hat_stop {
            edges.push((hat_c_id, 2));
            edges.push((outer_c_id, 8));
        }
        if st == second_stop {
            edges.push((second_c_id, 12));
        }
        edges.sort_unstable_by_key(|&(id, _)| id);
        for (id, mins) in edges {
            edge_hex_ids.push(id);
            edge_walk_mins.push(mins);
        }
        offsets.push(edge_hex_ids.len() as u32);
    }

    let cycles = WalkTable {
        flags: 0,
        hex_h3_indices: cycle_hexes.clone(),
        station_edge_offsets: offsets,
        edge_hex_ids,
        edge_walk_mins,
    };
    router
        .load_cycles_slice(&cycles.to_bytes().unwrap())
        .expect("load valid cycles table");
    assert!(router.has_cycles());

    assert_eq!(router.compute_num_hexes_for_access(1).unwrap(), 3);
    assert_eq!(
        router.compute_hex_h3_indices_for_access(1).unwrap(),
        cycle_hexes
    );
    let union_hexes = router.compute_hex_h3_indices_for_access(2).unwrap();
    assert_eq!(union_hexes.len(), fx.walks.num_hexes() + 1);
    assert_eq!(
        router.compute_num_hexes_for_access(2).unwrap(),
        union_hexes.len()
    );
    assert!(union_hexes.is_sorted_by(|a, b| a < b));

    // Cycle mode (1) queries and explains Hatfield at 2m cycle access.
    let cycle_iso = router
        .compute_isochrone_with_access(kgx, 0, 540, WINDOW_WEEKDAY_AM, 20, 42, 1, 15, None)
        .unwrap();
    assert_eq!(cycle_iso.num_hexes, 3);
    assert_eq!(
        cycle_iso.scheduled_mins[usize::from(hat_c_id)],
        walk_30.scheduled_mins[hat_walk_hex_idx] - 3
    );
    assert_eq!(
        cycle_iso.scheduled_mins[usize::from(outer_c_id)],
        walk_30.scheduled_mins[hat_walk_hex_idx] + 3
    );
    let cycle_exp = router
        .compute_hex_explanation_with_access(
            u32::from(hat_c_id),
            kgx,
            0,
            540,
            WINDOW_WEEKDAY_AM,
            20,
            42,
            1,
            15,
            None,
        )
        .unwrap();
    assert_eq!(cycle_exp.access_mode.as_deref(), Some("cycle"));
    assert_eq!(cycle_exp.walk_mins, Some(2));
    assert_eq!(
        cycle_exp.scheduled_mins,
        cycle_iso.scheduled_mins[usize::from(hat_c_id)]
    );
    // Unreachable Cycle hex (outer_h3 has 8m cycle edge, pruned at max 5m) clears access_mode.
    let cycle_unreach_exp = router
        .compute_hex_explanation_with_access(
            u32::from(outer_c_id),
            kgx,
            0,
            540,
            WINDOW_WEEKDAY_AM,
            20,
            42,
            1,
            5,
            None,
        )
        .unwrap();
    assert_eq!(cycle_unreach_exp.best_station_id, None);
    assert_eq!(cycle_unreach_exp.scheduled_mins, UNREACHABLE);
    assert_eq!(cycle_unreach_exp.access_mode, None);

    // WalkOrCycle mode (2) picks cycle where faster, walk where faster, and reaches outer_h3.
    let union_iso = router
        .compute_isochrone_with_access(kgx, 0, 540, WINDOW_WEEKDAY_AM, 20, 42, 2, 15, None)
        .unwrap();
    assert_eq!(union_iso.num_hexes, union_hexes.len());

    let hat_union_idx = union_hexes.binary_search(&hat_h3).unwrap();
    let second_union_idx = union_hexes.binary_search(&second_h3).unwrap();
    let outer_union_idx = union_hexes.binary_search(&outer_h3).unwrap();

    let hat_union_exp = router
        .compute_hex_explanation_with_access(
            hat_union_idx as u32,
            kgx,
            0,
            540,
            WINDOW_WEEKDAY_AM,
            20,
            42,
            2,
            15,
            None,
        )
        .unwrap();
    assert_eq!(hat_union_exp.access_mode.as_deref(), Some("cycle"));
    assert_eq!(hat_union_exp.walk_mins, Some(2));
    assert_eq!(
        hat_union_exp.scheduled_mins,
        union_iso.scheduled_mins[hat_union_idx]
    );

    let second_union_exp = router
        .compute_hex_explanation_with_access(
            second_union_idx as u32,
            kgx,
            0,
            540,
            WINDOW_WEEKDAY_AM,
            20,
            42,
            2,
            15,
            None,
        )
        .unwrap();
    assert_eq!(second_union_exp.access_mode.as_deref(), Some("walk"));
    assert_eq!(
        second_union_exp.scheduled_mins,
        union_iso.scheduled_mins[second_union_idx]
    );

    let outer_union_exp = router
        .compute_hex_explanation_with_access(
            outer_union_idx as u32,
            kgx,
            0,
            540,
            WINDOW_WEEKDAY_AM,
            20,
            42,
            2,
            15,
            None,
        )
        .unwrap();
    assert_eq!(outer_union_exp.access_mode.as_deref(), Some("cycle"));
    assert_eq!(outer_union_exp.walk_mins, Some(8));
    assert_eq!(
        outer_union_exp.scheduled_mins,
        union_iso.scheduled_mins[outer_union_idx]
    );

    // Dual isochrone across all three access modes matches elementwise max(pin_a, pin_b).
    for access_mode in [0u8, 1u8, 2u8] {
        let a = router
            .compute_isochrone_with_access(
                kgx,
                0,
                540,
                WINDOW_WEEKDAY_AM,
                10,
                42,
                access_mode,
                15,
                None,
            )
            .unwrap();
        let b = router
            .compute_isochrone_with_access(
                pad,
                0,
                540,
                WINDOW_WEEKDAY_AM,
                10,
                42,
                access_mode,
                15,
                None,
            )
            .unwrap();
        let dual = router
            .compute_dual_isochrone_with_access(
                kgx,
                pad,
                0,
                540,
                WINDOW_WEEKDAY_AM,
                10,
                42,
                access_mode,
                15,
                None,
            )
            .unwrap();
        assert_eq!(dual.num_hexes, a.num_hexes);
        for (combined, lhs, rhs) in [
            (&dual.scheduled_mins, &a.scheduled_mins, &b.scheduled_mins),
            (&dual.p50_mins, &a.p50_mins, &b.p50_mins),
            (&dual.p90_mins, &a.p90_mins, &b.p90_mins),
        ] {
            let expected: Vec<u16> = lhs.iter().zip(rhs).map(|(&x, &y)| x.max(y)).collect();
            assert_eq!(combined, &expected);
        }
    }

    // The batched routes match a separate explanation of every hex, and
    // hexes that share a station share its legs.
    for access_mode in [0u8, 1u8, 2u8] {
        for (direction, time) in [(0u8, 540u16), (1u8, 480u16)] {
            for max_access in [4u8, 15u8, 30u8] {
                let batch = router
                    .compute_hex_routes_with_access(
                        kgx,
                        direction,
                        time,
                        WINDOW_WEEKDAY_AM,
                        access_mode,
                        max_access,
                        None,
                    )
                    .unwrap();
                assert_eq!(
                    batch.hex_routes.len(),
                    router.compute_num_hexes_for_access(access_mode).unwrap()
                );
                let mut stations = std::collections::BTreeSet::new();
                for (hex, &route) in batch.hex_routes.iter().enumerate() {
                    let exp = router
                        .compute_hex_explanation_with_access(
                            hex as u32,
                            kgx,
                            direction,
                            time,
                            WINDOW_WEEKDAY_AM,
                            0,
                            42,
                            access_mode,
                            max_access,
                            None,
                        )
                        .unwrap();
                    assert_eq!(route == NO_ROUTE, exp.best_station_id.is_none());
                    if let Some(station) = exp.best_station_id {
                        stations.insert(station);
                        assert_eq!(batch.routes[usize::from(route)], exp.legs);
                    }
                }
                assert_eq!(batch.routes.len(), stations.len());
            }
        }
    }
    assert!(
        router
            .compute_hex_routes_with_access(kgx, 0, 540, WINDOW_WEEKDAY_AM, 1, 31, None)
            .unwrap_err()
            .contains("max_access_mins")
    );
}

/// Display a mode through its serde unit-variant name.
struct SerdeName(TransitMode);

impl fmt::Display for SerdeName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        serde::Serialize::serialize(&self.0, f)
    }
}

#[test]
fn wasm_router_supports_bus_mode_serialization_and_smaller_cycles_table() {
    // Confirm serde emits exact enum variant names across all modes.
    for (mode, expected_variant) in [
        (TransitMode::Tube, "Tube"),
        (TransitMode::Elizabeth, "Elizabeth"),
        (TransitMode::Overground, "Overground"),
        (TransitMode::Dlr, "Dlr"),
        (TransitMode::NationalRail, "NationalRail"),
        (TransitMode::Bus, "Bus"),
        (TransitMode::Tram, "Tram"),
        (TransitMode::RiverBus, "RiverBus"),
    ] {
        assert_eq!(SerdeName(mode).to_string(), expected_variant);
    }

    // Build a bus-enabled timetable with 2 rail stops (0..=1) and 1 appended bus stop (2).
    let mut b = TimetableBuilder::new();
    let hub = b.add_stop("Victoria Station");
    let rail_stop = b.add_stop("Brixton Underground");
    let bus_stop = b.add_stop("Battersea Park Bus");

    let tube = b.add_route("Victoria Line", TransitMode::Tube, 1, vec![rail_stop, hub]);
    b.add_trip(tube, WINDOW_WEEKDAY_AM, 0, vec![520, 530], vec![520, 530]);

    let bus = b.add_route("Route 44", TransitMode::Bus, 44, vec![bus_stop, hub]);
    b.add_trip(bus, WINDOW_WEEKDAY_AM, 0, vec![512, 530], vec![512, 530]);

    let timetable = b.build().expect("valid bus-enabled timetable");
    assert_eq!(timetable.num_stops(), 3);

    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: vec![150],
        delay_quantiles_s: vec![0, 0, 60, 120, 180, 240, 300, 420, 540],
    };

    let rail_hex = 0x8919_5da0_0000_0001u64;
    let bus_hex = 0x8919_5da0_0000_0002u64;

    // Walk table covers all 3 stops (including the bus stop at index 2).
    let walks = WalkTable {
        flags: 0,
        hex_h3_indices: vec![rail_hex, bus_hex],
        station_edge_offsets: vec![0, 0, 1, 2],
        edge_hex_ids: vec![0, 1],
        edge_walk_mins: vec![5, 3],
    };

    let mut router = WasmRouter::from_snapshot_slices(
        &timetable.to_bytes().unwrap(),
        &delays.to_bytes().unwrap(),
        &walks.to_bytes().unwrap(),
    )
    .expect("construct bus-enabled WasmRouter");

    // Cycling table only covers rail stops (2 < 3 timetable stops).
    let cycles = WalkTable {
        flags: 0,
        hex_h3_indices: vec![rail_hex],
        station_edge_offsets: vec![0, 0, 1],
        edge_hex_ids: vec![0],
        edge_walk_mins: vec![2],
    };
    assert!(cycles.num_stations() < timetable.num_stops());
    router
        .load_cycles_slice(&cycles.to_bytes().unwrap())
        .expect("smaller h3_cycles.bin must load cleanly against bus-enabled timetable");
    assert!(router.has_cycles());

    // Explain the bus-served hex via Walk and verify the Bus mode fields.
    let walk_exp = router
        .compute_hex_explanation(1, hub, 0, 540, WINDOW_WEEKDAY_AM, 20, 42)
        .expect("explain bus hex");
    assert_eq!(
        walk_exp.best_station_name.as_deref(),
        Some("Battersea Park Bus")
    );
    assert_eq!(walk_exp.legs.len(), 1);
    assert_eq!(walk_exp.legs[0].mode, Some(TransitMode::Bus));
    assert_eq!(
        walk_exp.dominant_risk.as_ref().map(|r| r.mode),
        Some(TransitMode::Bus)
    );

    // Cycle-only mode still serves rail_hex while WalkOrCycle serves both rail and bus hexes.
    let cycle_iso = router
        .compute_isochrone_with_access(hub, 0, 540, WINDOW_WEEKDAY_AM, 20, 42, 1, 15, None)
        .expect("cycle isochrone");
    assert_eq!(cycle_iso.num_hexes, 1);
    assert!(cycle_iso.scheduled_mins[0] < UNREACHABLE);

    let union_iso = router
        .compute_isochrone_with_access(hub, 0, 540, WINDOW_WEEKDAY_AM, 20, 42, 2, 15, None)
        .expect("union isochrone");
    assert_eq!(union_iso.num_hexes, 2);
    assert_ne!(union_iso.scheduled_mins[0], UNREACHABLE);
    assert_ne!(union_iso.scheduled_mins[1], UNREACHABLE);

    let union_rail_exp = router
        .compute_hex_explanation_with_access(0, hub, 0, 540, WINDOW_WEEKDAY_AM, 20, 42, 2, 15, None)
        .expect("union explain rail hex");
    assert_eq!(union_rail_exp.access_mode.as_deref(), Some("cycle"));
    assert_eq!(union_rail_exp.walk_mins, Some(2));

    let union_exp = router
        .compute_hex_explanation_with_access(1, hub, 0, 540, WINDOW_WEEKDAY_AM, 20, 42, 2, 15, None)
        .expect("union explain bus hex");
    assert_eq!(union_exp.access_mode.as_deref(), Some("walk"));
    assert_eq!(union_exp.legs.len(), 1);
    assert_eq!(union_exp.legs[0].mode, Some(TransitMode::Bus));

    // Add driving beside cycling: 4 minutes where walking takes 5, and 12
    // minutes to an area that nobody can walk or cycle from.
    let map = |router: &WasmRouter, access, limit| {
        router.compute_isochrone_with_access(
            hub,
            0,
            540,
            WINDOW_WEEKDAY_AM,
            20,
            42,
            access,
            limit,
            None,
        )
    };
    let others = |router: &WasmRouter| [0, 1, 2].map(|access| map(router, access, 15));
    let before = others(&router);
    assert!(
        map(&router, 3, 15)
            .unwrap_err()
            .contains("drives table not loaded")
    );
    let drives = WalkTable {
        flags: 0,
        hex_h3_indices: vec![rail_hex, rail_hex + 2],
        station_edge_offsets: vec![0, 0, 2],
        edge_hex_ids: vec![0, 1],
        edge_walk_mins: vec![4, 12],
    };
    assert!(router.load_drives_slice(b"BAD").is_err());
    router
        .load_drives_slice(&drives.to_bytes().unwrap())
        .expect("load drives");
    assert_eq!(others(&router), before);

    // Give the way to the station and its minutes for each area. A drive that
    // saves a minute isn't worth it unless the walk is over the limit.
    let walk = |mins| Some(("walk", mins));
    let drive = |mins| Some(("drive", mins));
    for (limit, expected) in [
        (12, [walk(5), walk(3), drive(12)]),
        (11, [walk(5), walk(3), None]),
        (4, [drive(4), walk(3), None]),
        (2, [None; 3]),
    ] {
        let times = map(&router, 3, limit).unwrap();
        let routes = router
            .compute_hex_routes_with_access(hub, 0, 540, WINDOW_WEEKDAY_AM, 3, limit, None)
            .unwrap();
        for (hex, access) in expected.into_iter().enumerate() {
            let exp = router
                .compute_hex_explanation_with_access(
                    hex as u32,
                    hub,
                    0,
                    540,
                    WINDOW_WEEKDAY_AM,
                    20,
                    42,
                    3,
                    limit,
                    None,
                )
                .unwrap();
            assert_eq!(exp.access_mode.as_deref().zip(exp.walk_mins), access);
            assert_eq!(exp.scheduled_mins, times.scheduled_mins[hex]);
            assert_eq!(routes.hex_routes[hex] == NO_ROUTE, access.is_none());
            let is_drive = access.is_some_and(|(mode, _)| mode == "drive");
            assert_eq!(routes.hex_ways[hex], u8::from(is_drive));
        }
    }
}

#[test]
fn drives_must_save_ten_minutes_by_the_timetable_both_ways() {
    // Two trains each from a station that people walk to and one that they
    // drive to. The later one is slower, and going home runs the clock back.
    // The walkers' trains always run 20 minutes late.
    let near = [[486, 524], [489, 540]];
    let far = [[500, 530], [505, 539]];
    let table = |hexes: &[u64], edges: [&[(u16, u8)]; 2]| WalkTable {
        flags: 0,
        hex_h3_indices: hexes.to_vec(),
        station_edge_offsets: vec![
            0,
            edges[0].len() as u32,
            edges.concat().len() as u32,
            edges.concat().len() as u32,
        ],
        edge_hex_ids: edges.concat().iter().map(|edge| edge.0).collect(),
        edge_walk_mins: edges.concat().iter().map(|edge| edge.1).collect(),
    };
    let walks = table(&[1, 2, 3], [&[(0, 14), (1, 13), (2, 10)], &[]]);
    let drives = table(
        &[1, 2, 3, 4],
        [&[(2, 10)], &[(0, 12), (1, 12), (2, 19), (3, 20)]],
    );
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: vec![0; 2],
        delay_quantiles_s: [[1200; 9], [0; 9]].concat(),
    };
    for mode in [0, 1] {
        let mut b = TimetableBuilder::new();
        let stops = ["Near", "Far", "Office"].map(|name| b.add_stop(name));
        for (profile, (stop, trains)) in stops.into_iter().zip([near, far]).enumerate() {
            for [leave, arrive] in trains {
                let (ends, times) = match mode {
                    0 => (vec![stop, stops[2]], vec![leave, arrive]),
                    _ => (vec![stops[2], stop], vec![1080 - arrive, 1080 - leave]),
                };
                let line = b.add_route("Line", TransitMode::NationalRail, 1, ends);
                b.add_trip(
                    line,
                    WINDOW_WEEKDAY_AM,
                    profile as u16,
                    times.clone(),
                    times,
                );
            }
        }
        let mut router = WasmRouter::from_snapshot_slices(
            &b.build().unwrap().to_bytes().unwrap(),
            &delays.to_bytes().unwrap(),
            &walks.to_bytes().unwrap(),
        )
        .unwrap();
        router
            .load_drives_slice(&drives.to_bytes().unwrap())
            .unwrap();
        let (stop, window) = (stops[2], WINDOW_WEEKDAY_AM);
        let routes = router
            .compute_hex_routes_with_access(stop, mode, 540, window, 3, 20, None)
            .unwrap();
        for num_draws in [0, 5] {
            let times = router
                .compute_isochrone_with_access(stop, mode, 540, window, num_draws, 42, 3, 20, None)
                .unwrap();
            let on_foot = router
                .compute_isochrone_with_access(stop, mode, 540, window, num_draws, 42, 0, 30, None)
                .unwrap();
            // Drive to save 10 minutes, but not 9, or with no route on foot. Keep
            // to that on every kind of day, however late the walkers' trains are.
            for (hex, (way, mins, total, leaves)) in [
                ("drive", 12, 42, [488, 550]),
                ("walk", 13, 51, [473, 556]),
                ("walk", 10, 48, [476, 556]),
                ("drive", 20, 50, [480, 550]),
            ]
            .into_iter()
            .enumerate()
            {
                let id = hex as u32;
                let exp = router
                    .compute_hex_explanation_with_access(
                        id, stop, mode, 540, window, num_draws, 42, 3, 20, None,
                    )
                    .unwrap();
                let shown = (exp.access_mode.as_deref(), exp.walk_mins);
                assert_eq!(shown, (Some(way), Some(mins)), "{mode} {num_draws} {hex}");
                assert_eq!(exp.departure_mins, Some(leaves[usize::from(mode)]));
                assert_eq!(routes.hex_ways[hex], u8::from(way == "drive"));
                assert_eq!(routes.routes[usize::from(routes.hex_routes[hex])], exp.legs);
                let late = match (num_draws, way) {
                    (0, _) => [total; 2],
                    (_, "walk") => [on_foot.p50_mins[hex], on_foot.p90_mins[hex]],
                    _ => [total; 2],
                };
                assert_eq!(late[1] > total + 10, num_draws > 0 && way == "walk");
                let expected = [total, late[0], late[1]];
                let map = [&times.scheduled_mins, &times.p50_mins, &times.p90_mins];
                assert_eq!(
                    map.map(|mins| mins[hex]),
                    expected,
                    "{mode} {num_draws} {hex}"
                );
                assert_eq!([exp.scheduled_mins, exp.p50_mins, exp.p90_mins], expected);
            }
        }

        // Any mix is the best of its ways alone, by the same rule.
        let cycles = table(&[1, 3, 5], [&[(0, 3), (2, 6)], &[(0, 25), (1, 21)]]);
        router
            .load_cycles_slice(&cycles.to_bytes().unwrap())
            .unwrap();
        let map = |access, limit, num_draws| {
            let times = router
                .compute_isochrone_with_access(
                    stop, mode, 540, window, num_draws, 42, access, limit, None,
                )
                .unwrap();
            let hexes = router.compute_hex_h3_indices_for_access(access).unwrap();
            let times = [times.scheduled_mins, times.p50_mins, times.p90_mins];
            let entry = |(hex, id)| (id, [0, 1, 2].map(|day: usize| times[day][hex]));
            hexes.into_iter().enumerate().map(entry).collect::<Vec<_>>()
        };
        for num_draws in [0, 5] {
            for (access, singles) in [
                (2, vec![(0, "walk"), (1, "cycle")]),
                (3, vec![(0, "walk"), (4, "drive")]),
                (4, vec![(4, "drive")]),
                (5, vec![(1, "cycle"), (4, "drive")]),
                (6, vec![(0, "walk"), (1, "cycle"), (4, "drive")]),
            ] {
                for limit in [5, 12, 20] {
                    let alone = singles.iter().map(|&(way, _)| map(way, limit, num_draws));
                    let alone: Vec<_> = alone.collect();
                    let routes = router
                        .compute_hex_routes_with_access(
                            stop, mode, 540, window, access, limit, None,
                        )
                        .unwrap();
                    for (hex, (id, times)) in map(access, limit, num_draws).into_iter().enumerate()
                    {
                        let mut best = [UNREACHABLE; 3];
                        let mut best_way = None;
                        for (&(_, name), found) in singles.iter().zip(&alone) {
                            let Some((_, new)) = found.iter().find(|(other, _)| *other == id)
                            else {
                                continue;
                            };
                            let saves = best[0].saturating_sub(new[0]);
                            if saves >= if name == "drive" { 10 } else { 1 } {
                                best_way = Some(name);
                                if name == "drive" {
                                    best = *new;
                                }
                            }
                            if name != "drive" {
                                best = [0, 1, 2].map(|day| best[day].min(new[day]));
                            }
                        }
                        let context = format!("{mode} {num_draws} {access} {limit} {id}");
                        assert_eq!(times, best, "{context}");
                        let exp = router
                            .compute_hex_explanation_with_access(
                                hex as u32, stop, mode, 540, window, num_draws, 42, access, limit,
                                None,
                            )
                            .unwrap();
                        let shown = [exp.scheduled_mins, exp.p50_mins, exp.p90_mins];
                        assert_eq!(shown, best, "{context}");
                        assert_eq!(exp.access_mode.as_deref(), best_way, "{context}");
                        let route = routes.hex_routes[hex];
                        assert_eq!(route == NO_ROUTE, best_way.is_none(), "{context}");
                        if best_way.is_some() {
                            let way = usize::from(routes.hex_ways[hex]);
                            assert_eq!(Some(singles[way].1), best_way, "{context}");
                        }
                    }
                }
            }
        }
    }
}
