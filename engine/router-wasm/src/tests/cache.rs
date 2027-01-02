use std::rc::Rc;

use router_core::fixtures::build_london_validation_fixture;
use router_core::snapshot::{WINDOW_WEEKDAY_AM, WalkTable};

use crate::WasmRouter;
use crate::cache::{CachedSearch, MAX_DELAYED_SEARCHES, MAX_KEPT_SEARCHES, SearchKey};

#[test]
fn kept_searches_match_fresh_ones() {
    let fx = build_london_validation_fixture();
    let load = || {
        WasmRouter::from_snapshot_slices(
            &fx.timetable.to_bytes().unwrap(),
            &fx.delays.to_bytes().unwrap(),
            &fx.walks.to_bytes().unwrap(),
        )
        .unwrap()
    };
    let router = load();
    let [kgx, pad] = [0, 8].map(|i| fx.journeys[i].destination_stop);
    let map = |router: &WasmRouter, stop, time, walk| {
        router
            .compute_isochrone_with_access(stop, 0, time, WINDOW_WEEKDAY_AM, 20, 42, 0, walk, None)
            .unwrap()
    };
    let explain = |router: &WasmRouter, hex, stop, changes| {
        router.compute_hex_explanation_with_access(
            hex,
            stop,
            0,
            540,
            WINDOW_WEEKDAY_AM,
            20,
            42,
            0,
            30,
            changes,
        )
    };

    // Change one setting at a time, going back to each after the others.
    for _ in 0..2 {
        for (stop, time, walk) in [
            (kgx, 540, 30),
            (kgx, 540, 4),
            (pad, 540, 30),
            (kgx, 510, 30),
        ] {
            assert_eq!(
                map(&router, stop, time, walk),
                map(&load(), stop, time, walk)
            );
        }
        for hex in 0..fx.walks.num_hexes() as u32 {
            for (stop, changes) in [(kgx, None), (pad, None), (kgx, Some(0))] {
                assert_eq!(
                    explain(&router, hex, stop, changes),
                    explain(&load(), hex, stop, changes)
                );
            }
        }
    }
    // A new walking limit needs no search, so only these four are kept.
    assert_eq!(router.searches.borrow().len(), 4);

    // Fit two workplaces at every time, and quick trips to 7 places with
    // two stops each, beside these four.
    const { assert!(MAX_KEPT_SEARCHES >= 4 + 2 * 13 + 7 * 2) };

    // Drop the quick searches first, so an area's own stay ready.
    let (slow, _) = router.searches.borrow()[0];
    let quick_at = |time_mins| SearchKey {
        time_mins,
        num_draws: 0,
        ..slow
    };
    let kept_keys = || -> Vec<SearchKey> {
        let kept = router.searches.borrow();
        kept.iter().map(|(key, _)| *key).collect()
    };
    let count_delayed = || kept_keys().iter().filter(|key| key.num_draws > 0).count();
    for time_mins in 541..541 + MAX_KEPT_SEARCHES as u16 {
        router.search(quick_at(time_mins)).unwrap();
    }
    assert_eq!(kept_keys().len(), MAX_KEPT_SEARCHES);
    assert_eq!(count_delayed(), 4);

    // Try 8 times of day with two workplaces, then repeat a chart that
    // was ready before. Nothing it needs may have gone.
    let chart: Vec<SearchKey> = (0..2 * 13).map(|i| quick_at(700 + i)).collect();
    for key in &chart {
        router.search(*key).unwrap();
    }
    for time in 541..541 + 8 * 2 {
        map(&router, kgx, time, 30);
    }
    assert_eq!(kept_keys().len(), MAX_KEPT_SEARCHES);
    assert_eq!(count_delayed(), MAX_DELAYED_SEARCHES);
    assert!(chart.iter().all(|key| kept_keys().contains(key)));
    // Keep the latest with delays, as the map is showing them.
    assert!((553..557).all(|time_mins| kept_keys().contains(&SearchKey { time_mins, ..slow })));
    assert!(explain(&router, fx.walks.num_hexes() as u32, kgx, None).is_err());
}

#[test]
fn quick_searches_evict_before_delayed_ones() {
    let fx = build_london_validation_fixture();
    let router = WasmRouter::from_snapshot_slices(
        &fx.timetable.to_bytes().unwrap(),
        &fx.delays.to_bytes().unwrap(),
        &fx.walks.to_bytes().unwrap(),
    )
    .unwrap();
    let base = SearchKey {
        target_stop_id: fx.journeys[0].destination_stop,
        mode: 0,
        time_mins: 540,
        window_mask: WINDOW_WEEKDAY_AM,
        num_draws: 0,
        seed: 42,
        max_changes: None,
    };
    let quick = router.search(base).unwrap();
    let delayed = router
        .search(SearchKey {
            num_draws: 20,
            ..base
        })
        .unwrap();
    let kept_keys = || -> Vec<SearchKey> {
        let kept = router.searches.borrow();
        kept.iter().map(|(key, _)| *key).collect()
    };
    let count_delayed = || kept_keys().iter().filter(|key| key.num_draws > 0).count();
    let delayed_at = |time_mins| SearchKey {
        time_mins,
        num_draws: 20,
        ..base
    };
    let quick_at = |time_mins| SearchKey { time_mins, ..base };

    // Below the delayed cap, quick misses evict the oldest quick entries
    // and leave delayed entries intact.
    let below_cap = (MAX_DELAYED_SEARCHES - 2) as u16;
    {
        let mut kept = router.searches.borrow_mut();
        kept.clear();
        for time in 0..below_cap {
            kept.push((delayed_at(300 + time), Rc::clone(&delayed)));
        }
        for time in 0..MAX_KEPT_SEARCHES as u16 - below_cap {
            kept.push((quick_at(400 + time), Rc::clone(&quick)));
        }
    }
    for time in 0..20 {
        router.search(quick_at(700 + time)).unwrap();
    }
    let keys = kept_keys();
    assert_eq!(keys.len(), MAX_KEPT_SEARCHES);
    assert_eq!(count_delayed(), usize::from(below_cap));
    assert!(!keys.contains(&quick_at(400)));
    assert!(keys.contains(&quick_at(420)));
    assert!(keys.contains(&quick_at(719)));
    assert!(keys.contains(&delayed_at(300)));

    // Re-querying an older quick entry promotes it past the eviction edge.
    router.search(quick_at(420)).unwrap();
    router.search(quick_at(720)).unwrap();
    let keys = kept_keys();
    assert!(keys.contains(&quick_at(420)));
    assert!(!keys.contains(&quick_at(421)));

    // At the delayed cap, a quick miss still evicts a quick entry rather
    // than dropping a delayed search below the cap.
    {
        let mut kept = router.searches.borrow_mut();
        kept.clear();
        for time in 0..MAX_DELAYED_SEARCHES as u16 {
            kept.push((delayed_at(300 + time), Rc::clone(&delayed)));
        }
        for time in 0..(MAX_KEPT_SEARCHES - MAX_DELAYED_SEARCHES) as u16 {
            kept.push((quick_at(400 + time), Rc::clone(&quick)));
        }
    }
    router.search(quick_at(799)).unwrap();
    let keys = kept_keys();
    assert_eq!(keys.len(), MAX_KEPT_SEARCHES);
    assert_eq!(count_delayed(), MAX_DELAYED_SEARCHES);
    assert!(keys.contains(&delayed_at(300)));
    assert!(!keys.contains(&quick_at(400)));
    assert!(keys.contains(&quick_at(799)));

    // A quick explanation miss at the delayed cap also evicts a quick
    // entry rather than dropping a delayed search below the cap.
    router
        .compute_hex_explanation_with_access(
            0,
            base.target_stop_id,
            base.mode,
            800,
            base.window_mask,
            0,
            base.seed,
            0,
            30,
            base.max_changes,
        )
        .unwrap();
    let keys = kept_keys();
    assert_eq!(keys.len(), MAX_KEPT_SEARCHES);
    assert_eq!(count_delayed(), MAX_DELAYED_SEARCHES);
    assert!(keys.contains(&delayed_at(300)));
    assert!(!keys.contains(&quick_at(401)));
    assert!(keys.contains(&quick_at(800)));

    // Above the delayed cap, a quick miss reclaims the oldest delayed slot
    // so quick charts can still recover their reserved share.
    {
        let mut kept = router.searches.borrow_mut();
        kept.clear();
        for time in 0..=MAX_DELAYED_SEARCHES as u16 {
            kept.push((delayed_at(300 + time), Rc::clone(&delayed)));
        }
        for time in 0..(MAX_KEPT_SEARCHES - MAX_DELAYED_SEARCHES - 1) as u16 {
            kept.push((quick_at(400 + time), Rc::clone(&quick)));
        }
    }
    router.search(quick_at(798)).unwrap();
    let keys = kept_keys();
    assert_eq!(keys.len(), MAX_KEPT_SEARCHES);
    assert_eq!(count_delayed(), MAX_DELAYED_SEARCHES);
    assert!(!keys.contains(&delayed_at(300)));
    assert!(keys.contains(&delayed_at(301)));
    assert!(keys.contains(&quick_at(400)));
    assert!(keys.contains(&quick_at(798)));

    // At the delayed cap, a delayed miss evicts the oldest delayed search
    // rather than stealing a quick slot.
    {
        let mut kept = router.searches.borrow_mut();
        kept.clear();
        for time in 0..MAX_DELAYED_SEARCHES as u16 {
            kept.push((delayed_at(300 + time), Rc::clone(&delayed)));
        }
        for time in 0..(MAX_KEPT_SEARCHES - MAX_DELAYED_SEARCHES) as u16 {
            kept.push((quick_at(400 + time), Rc::clone(&quick)));
        }
    }
    router
        .search(delayed_at(300 + MAX_DELAYED_SEARCHES as u16))
        .unwrap();
    let keys = kept_keys();
    assert_eq!(keys.len(), MAX_KEPT_SEARCHES);
    assert_eq!(count_delayed(), MAX_DELAYED_SEARCHES);
    assert!(!keys.contains(&delayed_at(300)));
    assert!(keys.contains(&delayed_at(301)));
    assert!(keys.contains(&delayed_at(300 + MAX_DELAYED_SEARCHES as u16)));
    assert!(keys.contains(&quick_at(400)));

    // When no quick searches remain, a delayed miss evicts the oldest
    // delayed search and keeps the latest one.
    {
        let mut kept = router.searches.borrow_mut();
        kept.clear();
        for time in 0..MAX_KEPT_SEARCHES as u16 {
            kept.push((delayed_at(300 + time), Rc::clone(&delayed)));
        }
    }
    router
        .search(delayed_at(300 + MAX_KEPT_SEARCHES as u16))
        .unwrap();
    let keys = kept_keys();
    assert_eq!(keys.len(), MAX_KEPT_SEARCHES);
    assert!(!keys.contains(&delayed_at(300)));
    assert!(keys.contains(&delayed_at(301)));
    assert!(keys.contains(&delayed_at(300 + MAX_KEPT_SEARCHES as u16)));
}

#[test]
fn compact_quick_cache_matches_fresh_across_endpoints() {
    let fx = build_london_validation_fixture();
    let timetable_bytes = fx.timetable.to_bytes().unwrap();
    let delays_bytes = fx.delays.to_bytes().unwrap();
    let walks_bytes = fx.walks.to_bytes().unwrap();

    let hat_stop = usize::from(fx.journeys[0].origin_stop);
    let hat_hex = fx.walks.hex_h3_indices[fx.journeys[0].origin_hex_index];
    let alt_stop = usize::from(fx.journeys[1].origin_stop);
    let alt_hex = fx.walks.hex_h3_indices[fx.journeys[1].origin_hex_index];
    let outer_hex = fx.walks.hex_h3_indices.iter().copied().max().unwrap() + 1;

    let build_table = |edges_by_stop: &[(usize, &[(u16, u8)])], hexes: Vec<u64>| {
        let num_stops = fx.timetable.num_stops();
        let mut offsets = Vec::with_capacity(num_stops + 1);
        let mut edge_hex_ids = Vec::new();
        let mut edge_walk_mins = Vec::new();
        offsets.push(0u32);
        for stop in 0..num_stops {
            if let Some((_, edges)) = edges_by_stop.iter().find(|&&(s, _)| s == stop) {
                let mut sorted = edges.to_vec();
                sorted.sort_unstable_by_key(|&(id, _)| id);
                for (id, mins) in sorted {
                    edge_hex_ids.push(id);
                    edge_walk_mins.push(mins);
                }
            }
            offsets.push(edge_hex_ids.len() as u32);
        }
        WalkTable {
            flags: 0,
            hex_h3_indices: hexes,
            station_edge_offsets: offsets,
            edge_hex_ids,
            edge_walk_mins,
        }
        .to_bytes()
        .unwrap()
    };

    let mut extra_hexes = vec![hat_hex, alt_hex, outer_hex];
    extra_hexes.sort_unstable();
    let hat_id = extra_hexes.binary_search(&hat_hex).unwrap() as u16;
    let alt_id = extra_hexes.binary_search(&alt_hex).unwrap() as u16;
    let outer_id = extra_hexes.binary_search(&outer_hex).unwrap() as u16;
    let cycles_bytes = build_table(
        &[
            (hat_stop, &[(hat_id, 2), (outer_id, 8)]),
            (alt_stop, &[(alt_id, 3)]),
        ],
        extra_hexes.clone(),
    );
    let drives_bytes = build_table(
        &[
            (hat_stop, &[(hat_id, 1), (outer_id, 4)]),
            (alt_stop, &[(alt_id, 2)]),
        ],
        extra_hexes,
    );

    let load = || {
        let mut router =
            WasmRouter::from_snapshot_slices(&timetable_bytes, &delays_bytes, &walks_bytes)
                .unwrap();
        router.load_cycles_slice(&cycles_bytes).unwrap();
        router.load_drives_slice(&drives_bytes).unwrap();
        router
    };

    let router = load();
    let [kgx, pad] = [0, 8].map(|i| fx.journeys[i].destination_stop);

    // Verify all access modes (including Drive saving threshold), directions,
    // max_changes, and both num_draws == 0 and num_draws > 0.
    for num_draws in [0u16, 20u16] {
        for (mode, time) in [(0u8, 540u16), (1u8, 480u16)] {
            for max_changes in [None, Some(0)] {
                let oracle_router = load();
                let oracle_targets = oracle_router.targets(kgx);
                let oracle_query =
                    crate::build_query(&oracle_targets, mode, time, WINDOW_WEEKDAY_AM, max_changes)
                        .unwrap();
                let (oracle_plan, oracle_mc) = router_core::monte_carlo::plan_and_simulate(
                    &oracle_router.timetable,
                    &oracle_router.delays,
                    &oracle_query,
                    num_draws,
                    42,
                )
                .unwrap();

                for access_mode in 0u8..=6u8 {
                    for max_access in [4u8, 20u8] {
                        let oracle_access = oracle_router
                            .resolve_access(access_mode, max_access)
                            .unwrap();
                        let cached_iso = router
                            .compute_isochrone_with_access(
                                kgx,
                                mode,
                                time,
                                WINDOW_WEEKDAY_AM,
                                num_draws,
                                42,
                                access_mode,
                                max_access,
                                max_changes,
                            )
                            .unwrap();
                        // Compare against both a fresh router and the direct MC oracle.
                        let fresh = load();
                        let fresh_iso = fresh
                            .compute_isochrone_with_access(
                                kgx,
                                mode,
                                time,
                                WINDOW_WEEKDAY_AM,
                                num_draws,
                                42,
                                access_mode,
                                max_access,
                                max_changes,
                            )
                            .unwrap();
                        assert_eq!(cached_iso, fresh_iso);
                        let ref_iso = router_core::monte_carlo::project_monte_carlo_by_ways(
                            &oracle_mc,
                            &oracle_access.ways,
                            oracle_access.hex_h3_indices.len(),
                        );
                        assert_eq!(cached_iso, ref_iso);

                        let cached_dual = router
                            .compute_dual_isochrone_with_access(
                                kgx,
                                pad,
                                mode,
                                time,
                                WINDOW_WEEKDAY_AM,
                                num_draws,
                                42,
                                access_mode,
                                max_access,
                                max_changes,
                            )
                            .unwrap();
                        let fresh_dual = load()
                            .compute_dual_isochrone_with_access(
                                kgx,
                                pad,
                                mode,
                                time,
                                WINDOW_WEEKDAY_AM,
                                num_draws,
                                42,
                                access_mode,
                                max_access,
                                max_changes,
                            )
                            .unwrap();
                        assert_eq!(cached_dual, fresh_dual);

                        let hex_count = router.compute_num_hexes_for_access(access_mode).unwrap();
                        for hex in [0u32, (hex_count - 1) as u32] {
                            let hex_idx = hex as usize;
                            // Explain after quick/full cache entry is already present.
                            let cached_exp = router
                                .compute_hex_explanation_with_access(
                                    hex,
                                    kgx,
                                    mode,
                                    time,
                                    WINDOW_WEEKDAY_AM,
                                    num_draws,
                                    42,
                                    access_mode,
                                    max_access,
                                    max_changes,
                                )
                                .unwrap();
                            let fresh_exp = load()
                                .compute_hex_explanation_with_access(
                                    hex,
                                    kgx,
                                    mode,
                                    time,
                                    WINDOW_WEEKDAY_AM,
                                    num_draws,
                                    42,
                                    access_mode,
                                    max_access,
                                    max_changes,
                                )
                                .unwrap();
                            assert_eq!(cached_exp, fresh_exp);
                            let ref_exp = router_core::monte_carlo::explain_hex_by_ways(
                                hex_idx,
                                oracle_access.hex_h3_indices[hex_idx],
                                &oracle_router.timetable,
                                &oracle_router.delays,
                                &oracle_access.ways,
                                None,
                                &oracle_plan,
                                &oracle_mc,
                                None,
                            );
                            assert_eq!(cached_exp, ref_exp);

                            for view in 0u8..=2u8 {
                                let left_out = [fx.journeys[0].origin_stop];
                                let cached_other = router
                                    .compute_hex_explanation_by_other_station(
                                        hex,
                                        kgx,
                                        mode,
                                        time,
                                        WINDOW_WEEKDAY_AM,
                                        num_draws,
                                        42,
                                        access_mode,
                                        max_access,
                                        max_changes,
                                        &left_out,
                                        view,
                                    )
                                    .unwrap();
                                let fresh_other = load()
                                    .compute_hex_explanation_by_other_station(
                                        hex,
                                        kgx,
                                        mode,
                                        time,
                                        WINDOW_WEEKDAY_AM,
                                        num_draws,
                                        42,
                                        access_mode,
                                        max_access,
                                        max_changes,
                                        &left_out,
                                        view,
                                    )
                                    .unwrap();
                                assert_eq!(cached_other, fresh_other);
                                let ref_other = router_core::monte_carlo::explain_hex_by_ways(
                                    hex_idx,
                                    oracle_access.hex_h3_indices[hex_idx],
                                    &oracle_router.timetable,
                                    &oracle_router.delays,
                                    &oracle_access.ways,
                                    None,
                                    &oracle_plan,
                                    &oracle_mc,
                                    Some((&left_out, view)),
                                );
                                assert_eq!(cached_other, ref_other);
                            }
                        }
                    }
                }
            }
        }
    }

    // Verify cache representation invariants: every num_draws == 0 entry is
    // stored as CachedSearch::Quick with exact num_stops length, and every
    // num_draws > 0 entry is stored as CachedSearch::Full.
    {
        let kept = router.searches.borrow();
        assert!(!kept.is_empty());
        for (key, entry) in kept.iter() {
            match (key.num_draws == 0, entry.as_ref()) {
                (true, CachedSearch::Quick(scheduled)) => {
                    assert_eq!(scheduled.len(), router.num_stops());
                    assert_eq!(scheduled.capacity(), router.num_stops());
                }
                (false, CachedSearch::Full(_)) => {}
                _ => panic!("mismatched cache variant for num_draws={}", key.num_draws),
            }
        }
    }

    // Verify uncached endpoints (without_routes, hex_routes, ride_timing)
    // match fresh runs and leave the cache untouched.
    let before_len = router.searches.borrow().len();
    let no_routes = router
        .compute_hex_explanation_without_routes(
            0,
            kgx,
            0,
            540,
            WINDOW_WEEKDAY_AM,
            0,
            20,
            None,
            &[0],
        )
        .unwrap();
    let fresh_nr = load();
    let fresh_no_routes = fresh_nr
        .compute_hex_explanation_without_routes(
            0,
            kgx,
            0,
            540,
            WINDOW_WEEKDAY_AM,
            0,
            20,
            None,
            &[0],
        )
        .unwrap();
    assert_eq!(no_routes, fresh_no_routes);
    let nr_access = fresh_nr.resolve_access(0, 20).unwrap();
    let nr_targets = fresh_nr.targets(kgx);
    let nr_query = router_core::raptor::RaptorQuery {
        closed_routes: &[0],
        ..crate::build_query(&nr_targets, 0, 540, WINDOW_WEEKDAY_AM, None).unwrap()
    };
    let (nr_plan, nr_mc) = router_core::monte_carlo::plan_and_simulate(
        &fresh_nr.timetable,
        &fresh_nr.delays,
        &nr_query,
        0,
        0,
    )
    .unwrap();
    let ref_no_routes = router_core::monte_carlo::explain_hex_by_ways(
        0,
        nr_access.hex_h3_indices[0],
        &fresh_nr.timetable,
        &fresh_nr.delays,
        &nr_access.ways,
        None,
        &nr_plan,
        &nr_mc,
        None,
    );
    assert_eq!(no_routes, ref_no_routes);

    let routes = router
        .compute_hex_routes_with_access(kgx, 0, 540, WINDOW_WEEKDAY_AM, 2, 20, None)
        .unwrap();
    let fresh_routes = load()
        .compute_hex_routes_with_access(kgx, 0, 540, WINDOW_WEEKDAY_AM, 2, 20, None)
        .unwrap();
    assert_eq!(routes, fresh_routes);

    let timing = router
        .ride_timing(
            fx.journeys[0].origin_stop,
            kgx,
            480,
            530,
            WINDOW_WEEKDAY_AM,
            3,
            &[kgx],
            &[0],
            None,
            0,
            20,
        )
        .unwrap();
    let fresh_timing = load()
        .ride_timing(
            fx.journeys[0].origin_stop,
            kgx,
            480,
            530,
            WINDOW_WEEKDAY_AM,
            3,
            &[kgx],
            &[0],
            None,
            0,
            20,
        )
        .unwrap();
    assert_eq!(timing, fresh_timing);
    assert_eq!(router.searches.borrow().len(), before_len);
}

#[test]
fn compact_quick_cache_preserves_lru_and_eviction_on_explain() {
    let fx = build_london_validation_fixture();
    let router = WasmRouter::from_snapshot_slices(
        &fx.timetable.to_bytes().unwrap(),
        &fx.delays.to_bytes().unwrap(),
        &fx.walks.to_bytes().unwrap(),
    )
    .unwrap();
    let kgx = fx.journeys[0].destination_stop;
    let delayed_count = 4usize;
    let quick_count = MAX_KEPT_SEARCHES - delayed_count;

    // Fill cache with 4 delayed entries (< MAX_DELAYED_SEARCHES) and quick_count quick entries.
    for i in 0..delayed_count as u16 {
        router
            .compute_isochrone_with_access(kgx, 0, 500 + i, WINDOW_WEEKDAY_AM, 10, 42, 0, 20, None)
            .unwrap();
    }
    for i in 0..quick_count as u16 {
        router
            .compute_isochrone_with_access(kgx, 0, 600 + i, WINDOW_WEEKDAY_AM, 0, 42, 0, 20, None)
            .unwrap();
    }
    assert_eq!(router.searches.borrow().len(), MAX_KEPT_SEARCHES);

    // Explaining the oldest quick entry (600) must promote it to MRU and keep it compact.
    router
        .compute_hex_explanation_with_access(0, kgx, 0, 600, WINDOW_WEEKDAY_AM, 0, 42, 0, 20, None)
        .unwrap();
    {
        let kept = router.searches.borrow();
        assert_eq!(kept.len(), MAX_KEPT_SEARCHES);
        let (last_key, last_val) = kept.last().unwrap();
        assert_eq!(last_key.time_mins, 600);
        assert_eq!(last_key.num_draws, 0);
        assert!(matches!(last_val.as_ref(), CachedSearch::Quick(_)));
    }

    // Explaining a brand-new quick key (700) via other_station must evict the next-oldest
    // quick entry (601), keeping promoted 600 and all delayed entries.
    router
        .compute_hex_explanation_by_other_station(
            0,
            kgx,
            0,
            700,
            WINDOW_WEEKDAY_AM,
            0,
            42,
            0,
            20,
            None,
            &[],
            0,
        )
        .unwrap();
    {
        let kept = router.searches.borrow();
        assert_eq!(kept.len(), MAX_KEPT_SEARCHES);
        let times: Vec<(u16, u16)> = kept
            .iter()
            .map(|(k, _)| (k.num_draws, k.time_mins))
            .collect();
        assert!(times.contains(&(0, 600)));
        assert!(!times.contains(&(0, 601)));
        assert_eq!(times.last(), Some(&(0, 700)));
        assert_eq!(
            times.iter().filter(|&&(draws, _)| draws > 0).count(),
            delayed_count
        );
        assert!(matches!(
            kept.last().unwrap().1.as_ref(),
            CachedSearch::Quick(_)
        ));
    }

    // Invalid quick explain queries must fail without modifying the cache.
    let snapshot: Vec<SearchKey> = router.searches.borrow().iter().map(|(k, _)| *k).collect();
    assert!(
        router
            .compute_hex_explanation_with_access(
                0,
                9999,
                0,
                701,
                WINDOW_WEEKDAY_AM,
                0,
                42,
                0,
                20,
                None
            )
            .is_err()
    );
    assert!(
        router
            .compute_hex_explanation_by_other_station(
                0,
                kgx,
                9,
                702,
                WINDOW_WEEKDAY_AM,
                0,
                42,
                0,
                20,
                None,
                &[],
                0,
            )
            .is_err()
    );
    let after: Vec<SearchKey> = router.searches.borrow().iter().map(|(k, _)| *k).collect();
    assert_eq!(after, snapshot);
}
