use router_core::fixtures::{TimetableBuilder, build_london_validation_fixture};
use router_core::raptor::{JourneyLeg, UNREACHABLE};
use router_core::snapshot::{DelayTable, TransitMode, WINDOW_WEEKDAY_AM, WalkTable};

use crate::WasmRouter;

#[test]
fn wasm_router_loads_snapshots_and_queries() {
    let fx = build_london_validation_fixture();
    let router = WasmRouter::from_snapshot_slices(
        &fx.timetable.to_bytes().unwrap(),
        &fx.delays.to_bytes().unwrap(),
        &fx.walks.to_bytes().unwrap(),
    )
    .expect("construct WasmRouter");

    assert_eq!(router.num_stops(), fx.timetable.num_stops());
    assert_eq!(router.num_hexes(), fx.walks.num_hexes());
    assert_eq!(
        router.stop_name(0).as_deref(),
        Some("King's Cross St. Pancras")
    );

    let kgx = fx.journeys[0].destination_stop;
    let pad = fx.journeys[8].destination_stop;
    let iso = router
        .compute_isochrone(kgx, 0, 540, WINDOW_WEEKDAY_AM, 50, 42)
        .unwrap();
    assert_eq!(iso.num_hexes, fx.walks.num_hexes());
    assert!(iso.p90_mins[fx.journeys[0].origin_hex_index] < UNREACHABLE);

    let dual = router
        .compute_dual_isochrone(kgx, pad, 0, 540, WINDOW_WEEKDAY_AM, 50, 42)
        .unwrap();
    assert_eq!(dual.num_hexes, fx.walks.num_hexes());
    let pad_iso = router
        .compute_isochrone(pad, 0, 540, WINDOW_WEEKDAY_AM, 50, 42)
        .unwrap();
    for (combined, a, b) in [
        (
            &dual.scheduled_mins,
            &iso.scheduled_mins,
            &pad_iso.scheduled_mins,
        ),
        (&dual.p50_mins, &iso.p50_mins, &pad_iso.p50_mins),
        (&dual.p90_mins, &iso.p90_mins, &pad_iso.p90_mins),
    ] {
        let expected: Vec<u16> = a.iter().zip(b).map(|(&a, &b)| a.max(b)).collect();
        assert_ne!(a, &expected, "pin A alone must not give the overlap");
        assert_ne!(b, &expected, "pin B alone must not give the overlap");
        assert_eq!(combined, &expected);
    }

    let exp = router
        .compute_hex_explanation(
            fx.journeys[0].origin_hex_index as u32,
            kgx,
            0,
            540,
            WINDOW_WEEKDAY_AM,
            50,
            42,
        )
        .unwrap();
    assert_eq!(exp.best_station_name.as_deref(), Some("Hatfield"));
    assert_eq!(exp.access_mode, None);
    assert_eq!(exp.median_rent_gbp, None);
    assert!(exp.dominant_risk.is_some());
}

#[test]
fn wasm_router_limits_changes() {
    let mut b = TimetableBuilder::new();
    let home = b.add_stop("Home");
    let hub = b.add_stop("Hub");
    let junction = b.add_stop("Junction");
    let mut add = |name, mode, stops: Vec<u16>, times: Vec<u16>| {
        let route = b.add_route(name, mode, 1, stops);
        b.add_trip(route, WINDOW_WEEKDAY_AM, 0, times.clone(), times);
    };
    // Offer a slow bus, or a faster pair of trains with one change.
    add("Bus", TransitMode::Bus, vec![home, hub], vec![480, 535]);
    add(
        "First",
        TransitMode::Tube,
        vec![home, junction],
        vec![510, 518],
    );
    add(
        "Second",
        TransitMode::Tube,
        vec![junction, hub],
        vec![520, 535],
    );
    let timetable = b.build().unwrap();
    let hexes = vec![0x8919_5da0_0000_0001u64, 0x8919_5da0_0000_0002u64];
    // Serve one hex from home and the other only from the hub itself.
    let walks = WalkTable {
        flags: 0,
        hex_h3_indices: hexes,
        station_edge_offsets: vec![0, 1, 2, 2],
        edge_hex_ids: vec![0, 1],
        edge_walk_mins: vec![5, 5],
    };
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: vec![0],
        delay_quantiles_s: vec![0; 9],
    };
    let router = WasmRouter::from_snapshot_slices(
        &timetable.to_bytes().unwrap(),
        &delays.to_bytes().unwrap(),
        &walks.to_bytes().unwrap(),
    )
    .unwrap();

    for (max_changes, mins, rides) in [(None, 30, 2), (Some(1), 30, 2), (Some(0), 60, 1)] {
        let iso = router
            .compute_isochrone_with_access(
                hub,
                0,
                540,
                WINDOW_WEEKDAY_AM,
                5,
                42,
                0,
                30,
                max_changes,
            )
            .unwrap();
        let exp = router
            .compute_hex_explanation_with_access(
                0,
                hub,
                0,
                540,
                WINDOW_WEEKDAY_AM,
                5,
                42,
                0,
                30,
                max_changes,
            )
            .unwrap();
        // Slow the area down to its direct route instead of hiding it.
        assert_eq!((iso.scheduled_mins[0], iso.p90_mins[0]), (mins, mins));
        assert_eq!((exp.scheduled_mins, exp.p90_mins), (mins, mins));
        assert_eq!(exp.legs.len(), rides);
        // Batch the same limited route that the explanation shows.
        let batch = router
            .compute_hex_routes_with_access(hub, 0, 540, WINDOW_WEEKDAY_AM, 0, 30, max_changes)
            .unwrap();
        assert_eq!(batch.routes[usize::from(batch.hex_routes[0])], exp.legs);
        // Always allow a journey without a ride.
        assert_eq!(iso.scheduled_mins[1], 5);

        // Limit both commutes, whichever workplace takes longer.
        let near = router
            .compute_isochrone_with_access(
                home,
                0,
                540,
                WINDOW_WEEKDAY_AM,
                5,
                42,
                0,
                30,
                max_changes,
            )
            .unwrap();
        assert!(near.scheduled_mins[0] < mins);
        for (first, second) in [(home, hub), (hub, home)] {
            let dual = router
                .compute_dual_isochrone_with_access(
                    first,
                    second,
                    0,
                    540,
                    WINDOW_WEEKDAY_AM,
                    5,
                    42,
                    0,
                    30,
                    max_changes,
                )
                .unwrap();
            assert_eq!((dual.scheduled_mins[0], dual.p90_mins[0]), (mins, mins));
            for hex in 0..dual.num_hexes {
                assert_eq!(
                    dual.scheduled_mins[hex],
                    iso.scheduled_mins[hex].max(near.scheduled_mins[hex])
                );
                assert_eq!(
                    dual.p90_mins[hex],
                    iso.p90_mins[hex].max(near.p90_mins[hex])
                );
            }
        }
    }

    // Reject a limit looser than having no limit.
    let too_many = router.compute_dual_isochrone_with_access(
        hub,
        hub,
        0,
        540,
        WINDOW_WEEKDAY_AM,
        5,
        42,
        0,
        30,
        Some(4),
    );
    assert!(too_many.unwrap_err().contains("max_changes"));
}

#[test]
fn searched_workplaces_use_the_best_stop_nearby_both_ways() {
    // Home is a long walk or a short ride or drive from its station. Work is
    // 4 minutes from Near, 12 from Far, and too far from Express.
    // Trains take 30, 10 and 1 minutes to them. Another area is by Far, and
    // the last one is a short ride or drive from Near.
    let table = |walks: [&[(u16, u8)]; 4]| WalkTable {
        flags: 0,
        hex_h3_indices: vec![1, 2, 3, 4, 5],
        station_edge_offsets: (0..=4)
            .map(|end| walks[..end].concat().len() as u32)
            .collect(),
        edge_hex_ids: walks.concat().iter().map(|walk| walk.0).collect(),
        edge_walk_mins: walks.concat().iter().map(|walk| walk.1).collect(),
    };
    let walks = table([
        &[(0, 13)],
        &[(1, 4)],
        &[(1, 12), (2, 2)],
        &[(1, 31), (3, 31)],
    ]);
    let quicker = table([&[(0, 3)], &[(4, 3)], &[], &[]]).to_bytes().unwrap();
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: vec![0],
        delay_quantiles_s: vec![0; 9],
    };
    let mut b = TimetableBuilder::new();
    let [home, near, far, express] =
        ["Home", "Near", "Far", "Express"].map(|name| b.add_stop(name));
    for (stop, mins) in [(near, 30), (far, 10), (express, 1)] {
        for (ends, leave) in [(vec![home, stop], 520 - mins), (vec![stop, home], 560)] {
            let line = b.add_route("Line", TransitMode::Tube, 1, ends);
            let times = vec![leave, leave + mins];
            b.add_trip(line, WINDOW_WEEKDAY_AM, 0, times.clone(), times);
        }
    }
    let timetable = b.build().unwrap().to_bytes().unwrap();
    let load = |walks: &[u8]| {
        let mut router =
            WasmRouter::from_snapshot_slices(&timetable, &delays.to_bytes().unwrap(), walks)
                .unwrap();
        router.load_cycles_slice(&quicker).unwrap();
        router.load_drives_slice(&quicker).unwrap();
        router
    };
    let mut router = load(&walks.to_bytes().unwrap());

    let work = router.workplace_stop(2).unwrap();
    let other = router.workplace_stop(3).unwrap();
    assert_eq!([work, other], [4, 5]);
    assert_eq!(router.stops_near(work), [1, 4, 2, 12]);
    assert_eq!(router.workplace_stop(2), Some(work));
    for unknown_or_far in [9, 4] {
        assert_eq!(router.workplace_stop(unknown_or_far), None);
    }

    let window = WINDOW_WEEKDAY_AM;
    for mode in [0, 1] {
        for (access, way, mins) in [
            (0, "walk", 13_u8),
            (1, "cycle", 3),
            (2, "cycle", 3),
            (3, "drive", 3),
            (4, "drive", 3),
            (5, "cycle", 3),
            (6, "cycle", 3),
        ] {
            for (stop, last) in [(work, 12), (other, 2)] {
                let context = format!("{mode} {way} {stop}");
                let total = u16::from(mins) + 10 + last;
                let times = router
                    .compute_isochrone_with_access(stop, mode, 540, window, 5, 42, access, 20, None)
                    .unwrap();
                for found in [&times.scheduled_mins, &times.p50_mins, &times.p90_mins] {
                    assert_eq!(found[0], total, "{context}");
                }
                let shown = router
                    .compute_hex_explanation_with_access(
                        0, stop, mode, 540, window, 5, 42, access, 20, None,
                    )
                    .unwrap();
                assert_eq!(shown.scheduled_mins, total, "{context}");
                assert_eq!(shown.access_mode.as_deref(), Some(way));
                let leave = [510 - u16::from(mins), 560 - last][usize::from(mode)];
                assert_eq!(shown.departure_mins, Some(leave), "{context}");
                let ends =
                    |leg: &JourneyLeg| [leg.from_stop_name.clone(), leg.to_stop_name.clone()];
                let mut legs: Vec<_> = shown.legs.iter().map(ends).collect();
                if mode == 1 {
                    legs.reverse();
                    for ends in &mut legs {
                        ends.reverse();
                    }
                }
                assert_eq!(legs, [["Home", "Far"], ["Far", ""]], "{context}");
                let routes = router
                    .compute_hex_routes_with_access(stop, mode, 540, window, access, 20, None)
                    .unwrap();
                assert_eq!(routes.routes[usize::from(routes.hex_routes[0])], shown.legs);
            }
        }
        // Nobody needs a train from a station by work, on any day.
        for (access, way) in [(1, "cycle"), (2, "cycle"), (3, "drive"), (4, "drive")] {
            let context = format!("{mode} {way}");
            let shown = router
                .compute_hex_explanation_with_access(
                    4, work, mode, 540, window, 5, 42, access, 20, None,
                )
                .unwrap();
            let times = [shown.scheduled_mins, shown.p50_mins, shown.p90_mins];
            assert_eq!(times, [3 + 4; 3], "{context}");
            assert_eq!(shown.access_mode.as_deref(), Some(way));
            let leave = [540 - 4 - 3, 540][usize::from(mode)];
            assert_eq!(shown.departure_mins, Some(leave), "{context}");
            let [walk] = &shown.legs[..] else {
                panic!("{context}: {:?}", shown.legs);
            };
            let mut names = [&walk.from_stop_name[..], &walk.to_stop_name];
            names.sort_unstable();
            assert_eq!((names, walk.duration_mins), (["", "Near"], 4), "{context}");
            let times = router
                .compute_isochrone_with_access(work, mode, 540, window, 5, 42, access, 20, None)
                .unwrap();
            let times = [times.scheduled_mins, times.p50_mins, times.p90_mins];
            assert_eq!(times.map(|mins| mins[4]), [3 + 4; 3], "{context}");
            let routes = router
                .compute_hex_routes_with_access(work, mode, 540, window, access, 20, None)
                .unwrap();
            assert_eq!(routes.routes[usize::from(routes.hex_routes[4])], shown.legs);
        }
        // The older calls take the same number.
        let times = router.compute_isochrone(work, mode, 540, window, 5, 42);
        assert_eq!(times.unwrap().scheduled_mins[0], 35);
        let shown = router.compute_hex_explanation(0, work, mode, 540, window, 5, 42);
        assert_eq!(shown.unwrap().scheduled_mins, 35);
    }

    // For another walking speed, match a new router with the same walks,
    // which also reach another area. Keep only the search from a stop.
    let map = |router: &WasmRouter, stop, access| {
        router
            .compute_isochrone_with_access(stop, 0, 540, window, 5, 42, access, 20, None)
            .unwrap()
    };
    router.searches.borrow_mut().clear();
    map(&router, near, 0);
    let at_work = map(&router, work, 0);
    let slower = table([&[(0, 15)], &[(1, 5), (3, 9)], &[(2, 3)], &[(1, 40)]]);
    let slower = slower.to_bytes().unwrap();
    router.load_walks_slice(&slower).unwrap();
    let kept: Vec<u16> = (router.searches.borrow().iter())
        .map(|(key, _)| key.target_stop_id)
        .collect();
    assert_eq!(kept, [near]);
    let fresh = load(&slower);
    // Search from the areas in another order, so that old numbers would
    // give the wrong workplace.
    for hex in [3, 2] {
        let stop = router.workplace_stop(hex).unwrap();
        assert_eq!(fresh.workplace_stop(hex), Some(stop));
        assert_eq!(router.stops_near(stop), fresh.stops_near(stop));
        for access in 0..7 {
            for stop in [near, stop] {
                assert_eq!(map(&router, stop, access), map(&fresh, stop, access));
            }
        }
        assert_ne!(map(&router, stop, 0), at_work);
    }
    // Refuse walks for other stops, and carry on with the ones before.
    let before = map(&router, near, 0);
    assert!(router.load_walks_slice(&slower[..20]).is_err());
    assert_eq!(map(&router, near, 0), before);
}
