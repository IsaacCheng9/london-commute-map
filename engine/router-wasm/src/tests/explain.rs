use router_core::fixtures::{TimetableBuilder, build_london_validation_fixture};
use router_core::raptor::UNREACHABLE;
use router_core::snapshot::{
    DelayTable, TransitMode, WINDOW_SATURDAY_LATE, WINDOW_WEEKDAY_AM, WINDOW_WEEKDAY_PM, WalkTable,
};

use crate::WasmRouter;

#[test]
fn closing_routes_changes_nothing_else() {
    let fx = build_london_validation_fixture();
    let router = WasmRouter::from_snapshot_slices(
        &fx.timetable.to_bytes().unwrap(),
        &fx.delays.to_bytes().unwrap(),
        &fx.walks.to_bytes().unwrap(),
    )
    .unwrap();
    let stop = fx.journeys[0].destination_stop;
    let map = || {
        router.compute_isochrone_with_access(stop, 0, 540, WINDOW_WEEKDAY_AM, 0, 42, 0, 30, None)
    };
    let explain = |hex, closed: &[u16]| {
        router.compute_hex_explanation_without_routes(
            hex,
            stop,
            0,
            540,
            WINDOW_WEEKDAY_AM,
            0,
            30,
            None,
            closed,
        )
    };
    let before = map().unwrap();
    let names = router.route_names();
    let mut lost = 0;
    for hex in 0..fx.walks.num_hexes() as u32 {
        let usual = explain(hex, &[]).unwrap();
        assert_eq!(usual.scheduled_mins, before.scheduled_mins[hex as usize]);
        for name in usual.legs.iter().filter_map(|leg| leg.route_name.as_ref()) {
            let is_closed = |route: &u16| &names[usize::from(*route)] == name;
            let closed: Vec<u16> = (0..names.len() as u16).filter(is_closed).collect();
            let backup = explain(hex, &closed).unwrap();
            let mut rides = backup.legs.iter();
            assert!(rides.all(|leg| leg.route_name.as_ref() != Some(name)));
            lost += usize::from(backup.scheduled_mins == UNREACHABLE);
        }
    }
    assert!(lost > 0);
    // Searches with closed routes are never kept, or the map could use one.
    assert_eq!(router.searches.borrow().len(), 1);
    assert_eq!(map().unwrap(), before);
    assert!(explain(fx.walks.num_hexes() as u32, &[]).is_err());
}

#[test]
fn wasm_router_times_a_ride() {
    let mut b = TimetableBuilder::new();
    let [home, hub, office, far_office] =
        ["Home", "Hub", "Office", "Far Office"].map(|name| b.add_stop(name));
    let mut add = |name, stops: &[u16], first: u16, ride: u16, every: usize| {
        for (window, start) in [(WINDOW_WEEKDAY_AM, 360), (WINDOW_WEEKDAY_PM, 960)] {
            let route = b.add_route(name, TransitMode::Tube, 1, stops.to_vec());
            for dep in (start + first..start + 240).step_by(every) {
                let times = vec![dep, dep + ride];
                b.add_trip(route, window, 0, times.clone(), times);
            }
        }
    };
    // Meet a half-hourly train with a Tube every 5 minutes.
    add("Train", &[home, hub], 0, 20, 30);
    add("Tube", &[hub, office], 2, 5, 5);
    // Run straight to an office further away, ten minutes later.
    add("Direct", &[home, far_office], 10, 25, 30);
    // Take less time but arrive later, so the first to arrive must win.
    add("Express", &[home, far_office], 28, 22, 30);
    add("Back", &[office, home], 0, 25, 20);
    let timetable = b.build().unwrap();
    let hexes = vec![0x8919_5da0_0000_0001u64, 0x8919_5da0_0000_0002u64];
    let walks = WalkTable {
        flags: 0,
        hex_h3_indices: hexes,
        station_edge_offsets: vec![0, 1, 1, 2, 2],
        edge_hex_ids: vec![0, 1],
        edge_walk_mins: vec![5, 5],
    };
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: vec![0],
        delay_quantiles_s: vec![0; 9],
    };
    let walks = walks.to_bytes().unwrap();
    let mut router = WasmRouter::from_snapshot_slices(
        &timetable.to_bytes().unwrap(),
        &delays.to_bytes().unwrap(),
        &walks,
    )
    .unwrap();
    router.load_cycles_slice(&walks).unwrap();
    router.load_drives_slice(&walks).unwrap();

    let morning =
        |[board, alight]: [u16; 2], arrival, window, changes, ends: &[u16], walks: &[u8]| {
            router.ride_timing(
                board, alight, 480, arrival, window, changes, ends, walks, None, 0, 30,
            )
        };
    let train = |arrival, changes, ends: &[u16], walks: &[u8]| {
        morning(
            [home, hub],
            arrival,
            WINDOW_WEEKDAY_AM,
            changes,
            ends,
            walks,
        )
        .unwrap()
    };
    // Leave at 08:00 and arrive at 08:31, or go half an hour later.
    assert_eq!(train(511, 3, &[office], &[4]), [30, 2, 30, 30]);
    // Take the direct train at 08:10 instead, despite its longer walk.
    let both = [office, far_office];
    assert_eq!(train(511, 3, &both, &[4, 12]), [16, 2, 30, 30]);
    // Lose nothing if that arrives before the journey shown.
    assert_eq!(train(530, 3, &both, &[4, 12]), [0, 2, 30, 30]);
    // Say so if no allowed route reaches the office at all.
    assert_eq!(train(511, 0, &[office], &[4]), [UNREACHABLE, 2, 30, 30]);

    // Go home to an area by any kind of access.
    for access_mode in 0..=6 {
        let evening = |hex, max_access| {
            router
                .ride_timing(
                    office,
                    home,
                    1040,
                    1070,
                    WINDOW_WEEKDAY_PM,
                    3,
                    &[],
                    &[],
                    Some(hex),
                    access_mode,
                    max_access,
                )
                .unwrap()
        };
        assert_eq!(evening(0, 20), [20, 3, 20, 20, 20, 20]);
        // Miss the area if its only station is too far away.
        assert_eq!(evening(0, 4)[0], UNREACHABLE);
        assert_eq!(evening(9, 20)[0], UNREACHABLE);
    }

    // Say nothing outside the hours that the timetable covers.
    for window in [WINDOW_SATURDAY_LATE, WINDOW_WEEKDAY_PM] {
        let result = morning([home, hub], 511, window, 3, &[office], &[4]);
        assert_eq!(result.unwrap(), [UNREACHABLE]);
    }
    for (ride, end) in [([4, hub], office), ([home, 4], office), ([home, hub], 4)] {
        let result = morning(ride, 511, WINDOW_WEEKDAY_AM, 3, &[end], &[4]);
        assert!(result.unwrap_err().contains("out of bounds"));
    }
}

#[test]
fn wasm_router_explains_tram_and_river_bus_routes() {
    let mut b = TimetableBuilder::new();
    let hub = b.add_stop("Canary Wharf Pier");
    let tram_stop = b.add_stop("East Croydon");
    let river_stop = b.add_stop("Westminster Pier");

    let tram = b.add_route(
        "Tram to Canary Wharf Pier",
        TransitMode::Tram,
        1,
        vec![tram_stop, hub],
    );
    b.add_trip(tram, WINDOW_WEEKDAY_AM, 0, vec![510, 530], vec![510, 530]);

    let river = b.add_route(
        "RB1 to Canary Wharf Pier",
        TransitMode::RiverBus,
        2,
        vec![river_stop, hub],
    );
    b.add_trip(river, WINDOW_WEEKDAY_AM, 0, vec![505, 530], vec![505, 530]);

    let timetable = b.build().expect("valid tram and river bus timetable");
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: vec![150],
        delay_quantiles_s: vec![0, 0, 60, 120, 180, 240, 300, 420, 540],
    };
    let tram_hex = 0x8919_5da0_0000_0010u64;
    let river_hex = 0x8919_5da0_0000_0020u64;
    let walks = WalkTable {
        flags: 0,
        hex_h3_indices: vec![tram_hex, river_hex],
        station_edge_offsets: vec![0, 0, 1, 2],
        edge_hex_ids: vec![0, 1],
        edge_walk_mins: vec![4, 3],
    };

    let router = WasmRouter::from_snapshot_slices(
        &timetable.to_bytes().unwrap(),
        &delays.to_bytes().unwrap(),
        &walks.to_bytes().unwrap(),
    )
    .expect("construct WasmRouter with Tram and RiverBus");

    let tram_exp = router
        .compute_hex_explanation(0, hub, 0, 540, WINDOW_WEEKDAY_AM, 20, 42)
        .expect("explain tram hex");
    assert_eq!(tram_exp.legs.len(), 1);
    assert_eq!(tram_exp.legs[0].mode, Some(TransitMode::Tram));
    assert_eq!(
        tram_exp.dominant_risk.as_ref().map(|r| r.mode),
        Some(TransitMode::Tram)
    );

    let river_exp = router
        .compute_hex_explanation(1, hub, 0, 540, WINDOW_WEEKDAY_AM, 20, 42)
        .expect("explain river bus hex");
    assert_eq!(river_exp.legs.len(), 1);
    assert_eq!(river_exp.legs[0].mode, Some(TransitMode::RiverBus));
    assert_eq!(
        river_exp.dominant_risk.as_ref().map(|r| r.mode),
        Some(TransitMode::RiverBus)
    );
}
