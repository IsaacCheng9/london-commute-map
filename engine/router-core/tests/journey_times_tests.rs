#![forbid(unsafe_code)]

//! Compare the engine with a slow search that tries every minute and train.

use router_core::fixtures::TimetableBuilder;
use router_core::monte_carlo::{
    AccessWay, HexExplanation, SharedHexes, Xoshiro256StarStar, collect_hex_routes, explain_hex,
    explain_hex_by_ways, plan_and_simulate,
};
use router_core::raptor::{
    CHOICE_MINS, DEFAULT_MAX_ROUNDS, JourneyLeg, LegKind, QueryMode, RaptorQuery,
    SAME_STOP_BUS_TRANSFER_MINS, SAME_STOP_RAIL_TRANSFER_MINS, TRIP_CANCELLED, UNREACHABLE,
    list_journeys, run_raptor, run_raptor_first_arrival, time_day,
};
use router_core::snapshot::{
    DelayTable, MAX_STOP_TIME_MINS, NO_DELAY_PROFILE, NOT_SERVED, Timetable, TransitMode,
    WINDOW_WEEKDAY_AM, WalkTable,
};

const NETWORKS: u16 = 60;
/// Check many more networks where that takes no slow search.
const DELAY_FREE_NETWORKS: u16 = 2_500;
const STOPS: u16 = 8;
/// Time by which to arrive, or from which to leave. Every trip that the slow
/// search tries runs close enough to it that no limit of the engine's changes an
/// answer.
const TIME: u16 = 500;

/// Build a small network with loops, skipped stops, and walks of 1 to 6 minutes.
/// With `has_far_trains`, start some up to four hours from the chosen time.
fn build_random_network(rng: &mut Xoshiro256StarStar, has_far_trains: bool) -> Timetable {
    let builder = add_random_network(rng, has_far_trains);
    builder.build().expect("valid random network")
}

fn add_random_network(rng: &mut Xoshiro256StarStar, has_far_trains: bool) -> TimetableBuilder {
    let mut builder = TimetableBuilder::new();
    for stop in 0..STOPS {
        builder.add_stop(format!("Stop {stop}"));
    }
    for _ in 0..rng.next_bounded_u16(8) {
        let (from, to) = (rng.next_bounded_u16(STOPS), rng.next_bounded_u16(STOPS));
        if from != to {
            builder.add_transfer(from, to, 1 + rng.next_bounded_u16(6) as u8);
        }
    }
    let modes = [
        TransitMode::Tube,
        TransitMode::NationalRail,
        TransitMode::Bus,
        TransitMode::RiverBus,
    ];
    for route in 0..4 + rng.next_bounded_u16(6) {
        let mut stops = vec![rng.next_bounded_u16(STOPS)];
        for _ in 0..=rng.next_bounded_u16(4) {
            let next = rng.next_bounded_u16(STOPS);
            if next != stops[stops.len() - 1] {
                stops.push(next);
            }
        }
        if stops.len() < 2 {
            continue;
        }
        let mode = modes[usize::from(rng.next_bounded_u16(4))];
        let id = builder.add_route(format!("Route {route}"), mode, route, stops.clone());
        for _ in 0..=rng.next_bounded_u16(5) {
            let mut at = if has_far_trains && rng.next_bounded_u16(3) == 0 {
                TIME - 240 + rng.next_bounded_u16(480)
            } else {
                TIME - 45 + rng.next_bounded_u16(58)
            };
            let (mut arrivals, mut departures) = (Vec::new(), Vec::new());
            for i in 0..stops.len() {
                if i > 0 && i + 1 < stops.len() && rng.next_bounded_u16(6) == 0 {
                    arrivals.push(NOT_SERVED);
                    departures.push(NOT_SERVED);
                    continue;
                }
                arrivals.push(at);
                at += rng.next_bounded_u16(2);
                departures.push(at);
                at += rng.next_bounded_u16(8);
            }
            builder.add_trip(
                id,
                WINDOW_WEEKDAY_AM,
                NO_DELAY_PROFILE,
                arrivals,
                departures,
            );
        }
    }
    builder
}

/// List every stop and minute that someone could arrive at after setting off
/// from `from`, with or without waiting for their first ride. People walk to or
/// from `home` as well, so they can only walk between it and another stop if it
/// has no services and the other has no buses. Nobody walks the whole way.
fn all_arrivals(
    tt: &Timetable,
    delays: &[u16],
    home: u16,
    from: u16,
    leave: u16,
    rides: u8,
    can_wait: bool,
) -> Vec<(u16, u16)> {
    let best = vec![UNREACHABLE; tt.num_stops()];
    // The first minute to board a train, and a bus or boat, at each stop.
    let mut ready = [best.clone(), best.clone()];
    let has_buses = |stop: u16| {
        let mut routes = tt.routes_at_stop(stop.into()).iter();
        routes.any(|&route| tt.route_transit_mode(route.into()) == TransitMode::Bus)
    };
    let is_entrance = tt.routes_at_stop(home.into()).is_empty();
    let can_walk_on = |stop: u16| is_entrance && !has_buses(stop);
    let reach = |stop: u16, at: u16, waits: [u16; 2], ready: &mut [Vec<u16>; 2]| {
        let (peers, walks) = tt.transfers_from(stop.into());
        let mut arrivals = vec![(stop, at)];
        for i in 0..2 {
            let ready = &mut ready[i][usize::from(stop)];
            *ready = (*ready).min(at + waits[i]);
        }
        for (&peer, &walk) in peers.iter().zip(walks) {
            let at = at + u16::from(walk);
            if peer != home || can_walk_on(stop) {
                arrivals.push((peer, at));
            }
            for ready in ready.iter_mut() {
                ready[usize::from(peer)] = ready[usize::from(peer)].min(at);
            }
        }
        arrivals
    };
    let mut found = reach(from, leave, [0, 0], &mut ready);
    found.truncate(1);
    if from == home {
        for stop in (0..STOPS).filter(|&stop| stop != home && !can_walk_on(stop)) {
            for ready in &mut ready {
                ready[usize::from(stop)] = UNREACHABLE;
            }
        }
    }
    let mut before = std::mem::replace(&mut ready, [best.clone(), best]);
    for ride in 0..rides {
        for route in 0..tt.num_routes() {
            let stops = tt.stops_of_route(route);
            let is_surface = matches!(
                tt.route_transit_mode(route),
                TransitMode::Bus | TransitMode::RiverBus
            );
            let to_bus = SAME_STOP_BUS_TRANSFER_MINS;
            let waits = if is_surface {
                [to_bus, to_bus]
            } else {
                [SAME_STOP_RAIL_TRANSFER_MINS, to_bus]
            };
            for trip in tt.trips_of_route(route) {
                if delays[trip] == TRIP_CANCELLED {
                    continue;
                }
                let base = tt.trip_stop_time_range(trip).start;
                let mut on_board = false;
                for (i, &stop) in stops.iter().enumerate() {
                    let (arrival, departure) = tt.stop_time(base + i);
                    if arrival == NOT_SERVED {
                        continue;
                    }
                    if on_board {
                        found.extend(reach(stop, arrival + delays[trip], waits, &mut ready));
                    }
                    let ready = before[usize::from(is_surface)][usize::from(stop)];
                    let departure = departure + delays[trip];
                    on_board |= ready == departure || ready < departure && (can_wait || ride > 0);
                }
            }
        }
        before.clone_from(&ready);
    }
    found
}

/// Return the first arrival at the end of a trip after leaving its start.
fn first_arrival(
    tt: &Timetable,
    delays: &[u16],
    home: u16,
    [from, to]: [u16; 2],
    leave: u16,
    rides: u8,
) -> u16 {
    let arrivals = all_arrivals(tt, delays, home, from, leave, rides, true);
    let at_end = arrivals.iter().filter(|&&(stop, _)| stop == to);
    at_end.map(|&(_, at)| at).min().unwrap_or(UNREACHABLE)
}

/// Return when the journey between `from` and `to` should leave and arrive,
/// with and without choosing the shortest one near the chosen time.
fn plan_slowly(
    tt: &Timetable,
    mode: QueryMode,
    [from, to]: [u16; 2],
    rides: u8,
) -> [Option<(u16, u16)>; 2] {
    let on_time = vec![0; tt.num_trips()];
    let home = if mode == QueryMode::ArriveBy {
        from
    } else {
        to
    };
    let mut journeys = Vec::new();
    for leave in TIME - 90..=TIME + 90 {
        for (stop, at) in all_arrivals(tt, &on_time, home, from, leave, rides, false) {
            let is_in_time = match mode {
                QueryMode::ArriveBy => at <= TIME,
                QueryMode::DepartAfter => leave >= TIME,
            };
            if stop == to && is_in_time {
                journeys.push((leave, at));
            }
        }
    }
    let to_work = mode == QueryMode::ArriveBy;
    // Take the shortest, then the latest to work or the first one home. Count
    // the wait for the half hour to start when comparing one that is outside.
    let shortest = journeys.iter().copied().min_by_key(|&(leave, at)| {
        if to_work {
            let start = TIME - CHOICE_MINS;
            let tie = if at <= start { at } else { !at };
            (at.max(start) - leave, at <= start, tie)
        } else {
            let end = TIME + CHOICE_MINS;
            let tie = if leave >= end { !leave } else { leave };
            (at - leave.min(end), leave >= end, tie)
        }
    });
    let first =
        journeys.iter().copied().min_by_key(
            |&(leave, at)| {
                if to_work { (!leave, at) } else { (at, !leave) }
            },
        );
    [shortest, first]
}

#[test]
fn journeys_match_a_slow_exact_search() {
    let mut rng = Xoshiro256StarStar::seed_from_u64(7);
    let (mut reached, mut delayed, mut missed) = (0, 0, 0);
    for _ in 0..NETWORKS {
        let tt = build_random_network(&mut rng, false);
        let work = rng.next_bounded_u16(STOPS);
        let delays: Vec<u16> = (0..tt.num_trips())
            .map(|_| match rng.next_bounded_u16(10) {
                0 => TRIP_CANCELLED,
                1..=4 => rng.next_bounded_u16(15),
                _ => 0,
            })
            .collect();
        for mode in [QueryMode::ArriveBy, QueryMode::DepartAfter] {
            for max_rounds in 1..=DEFAULT_MAX_ROUNDS {
                let query = RaptorQuery {
                    target_stops: &[work],
                    target_walks: &[],
                    mode,
                    time_mins: TIME,
                    max_rounds,
                    window_mask: WINDOW_WEEKDAY_AM,
                    closed_routes: &[],
                };
                let planned = run_raptor(&tt, &query).unwrap();
                let first = run_raptor_first_arrival(&tt, &query).unwrap();
                let day = time_day(&tt, &query, &delays).unwrap();
                // Someone delayed may change as often as it takes, unless they
                // set a limit.
                let rides = if max_rounds == DEFAULT_MAX_ROUNDS {
                    9
                } else {
                    max_rounds
                };
                for home in 0..STOPS {
                    let (from, to) = match mode {
                        QueryMode::ArriveBy => (home, work),
                        QueryMode::DepartAfter => (work, home),
                    };
                    let index = usize::from(home);
                    let [chosen, soonest] = plan_slowly(&tt, mode, [from, to], max_rounds);
                    let found = (first.departures[index], first.durations[index]);
                    let expected = soonest.map_or((UNREACHABLE, UNREACHABLE), |(leave, at)| {
                        (leave, at - leave)
                    });
                    assert_eq!(found, expected, "first {mode:?} {from} to {to}");
                    let Some((leave, arrive)) = chosen else {
                        assert_eq!(planned.durations[index], UNREACHABLE);
                        assert_eq!(day[index], UNREACHABLE);
                        continue;
                    };
                    assert_eq!(
                        (planned.departures[index], planned.durations[index]),
                        (leave, arrive - leave),
                        "{mode:?} {from} to {to} with {max_rounds} rides"
                    );
                    let late = first_arrival(&tt, &delays, home, [from, to], leave, rides);
                    // Never better than planned, even by a late express.
                    let expected = match late {
                        UNREACHABLE => UNREACHABLE,
                        late => late.max(arrive) - leave,
                    };
                    assert!(
                        day[index] >= expected,
                        "{mode:?} {from} to {to} with {max_rounds} rides on a late day"
                    );
                    missed += usize::from(day[index] > expected);
                    reached += usize::from(from != to);
                    delayed += usize::from(late != UNREACHABLE && late > arrive);
                }
            }
        }
    }
    assert!(reached > 1_000 && delayed > 200, "{reached} {delayed}");
    // The engine leaves out trains that nobody could catch as planned. Someone
    // on a late one can end up where a train left out would help.
    assert!(missed * 300 < reached, "{missed} of {reached} late days");
}

/// Plan trips between two stops, with trains leaving and arriving at `times`.
/// Return when one leaves, its minutes, and those on a day with `delays`.
fn time_line(
    times: &[[u16; 2]],
    delays: &[u16],
    mode: QueryMode,
    time_mins: u16,
) -> (u16, u16, u16) {
    let mut builder = TimetableBuilder::new();
    let (home, office) = (builder.add_stop("Home"), builder.add_stop("Office"));
    let ends = match mode {
        QueryMode::ArriveBy => vec![home, office],
        QueryMode::DepartAfter => vec![office, home],
    };
    // Faster trains overtake slower ones, so give each a route of its own.
    for &[leave, arrive] in times {
        let line = builder.add_route("Line", TransitMode::NationalRail, 1, ends.clone());
        let times = vec![leave, arrive];
        let profile = NO_DELAY_PROFILE;
        builder.add_trip(line, WINDOW_WEEKDAY_AM, profile, times.clone(), times);
    }
    let tt = builder.build().unwrap();
    let query = RaptorQuery {
        target_stops: &[office],
        target_walks: &[],
        mode,
        time_mins,
        max_rounds: DEFAULT_MAX_ROUNDS,
        window_mask: WINDOW_WEEKDAY_AM,
        closed_routes: &[],
    };
    let planned = run_raptor(&tt, &query).unwrap();
    let home = usize::from(home);
    let delays: Vec<u16> = (0..times.len())
        .map(|i| delays.get(i).copied().unwrap_or(0))
        .collect();
    let day = time_day(&tt, &query, &delays).unwrap()[home];
    (planned.departures[home], planned.durations[home], day)
}

/// Plan trips by 09:00 to work, or from 09:00 home.
fn plan_line(times: &[[u16; 2]], mode: QueryMode) -> (u16, u16) {
    let (leave, mins, _) = time_line(times, &[], mode, 540);
    (leave, mins)
}

#[test]
fn people_take_the_shortest_journey_within_half_an_hour() {
    let to_work = |times: &[[u16; 2]]| plan_line(times, QueryMode::ArriveBy);
    // The 08:06 from Hatfield takes 38 minutes and the 08:09 takes 51.
    assert_eq!(to_work(&[[486, 524], [489, 540]]), (486, 38));
    // Arriving before 08:30 counts as a journey until then, so 08:00 to 08:10
    // beats a train that takes 31 minutes and loses to one that takes 30.
    assert_eq!(to_work(&[[480, 490], [509, 540]]), (480, 10));
    assert_eq!(to_work(&[[480, 490], [510, 540]]), (510, 30));
    // Of two that leave together, arriving at 08:30 doesn't beat arriving sooner.
    assert_eq!(to_work(&[[480, 510], [480, 500]]), (480, 20));
    // Of two equal journeys, take the one that arrives last.
    assert_eq!(to_work(&[[480, 520], [490, 530]]), (490, 40));
    // When all arrive too early, take the last to leave.
    assert_eq!(to_work(&[[440, 460], [450, 500]]), (450, 50));

    let to_home = |times: &[[u16; 2]]| plan_line(times, QueryMode::DepartAfter);
    // Leaving after 09:30 counts as a journey from then on.
    assert_eq!(to_home(&[[540, 601], [580, 630]]), (580, 50));
    assert_eq!(to_home(&[[540, 600], [580, 630]]), (540, 60));
    // Of two that arrive together, leaving at 09:30 doesn't beat leaving later.
    assert_eq!(to_home(&[[570, 600], [580, 600]]), (580, 20));
    // Of two equal journeys, take the one that leaves first.
    assert_eq!(to_home(&[[545, 585], [560, 600]]), (545, 40));
    // When all leave too late, take the first one home.
    assert_eq!(to_home(&[[580, 640], [600, 630]]), (600, 30));
}

/// Plan with `lines` of one train each, in the order they run to work, then
/// swap every line and its clock for the trip home. Return the times and rides
/// from (or to) the first stop.
fn plan_both_ways(lines: &[(u16, u16, [u16; 2])]) -> [(u16, u16, usize); 2] {
    [QueryMode::ArriveBy, QueryMode::DepartAfter].map(|mode| {
        let mut builder = TimetableBuilder::new();
        let stops = ["Home", "Office", "Beyond"].map(|name| builder.add_stop(name));
        for &(from, to, [leave, arrive]) in lines {
            let (ends, times) = match mode {
                QueryMode::ArriveBy => (vec![from, to], vec![leave, arrive]),
                QueryMode::DepartAfter => (vec![to, from], vec![1080 - arrive, 1080 - leave]),
            };
            let line = builder.add_route("Line", TransitMode::Tube, 1, ends);
            let profile = NO_DELAY_PROFILE;
            builder.add_trip(line, WINDOW_WEEKDAY_AM, profile, times.clone(), times);
        }
        let tt = builder.build().unwrap();
        let target = [stops[1]];
        let query = RaptorQuery {
            mode,
            ..RaptorQuery::arrive_by(&target, 540, WINDOW_WEEKDAY_AM)
        };
        let planned = run_raptor(&tt, &query).unwrap();
        let delays = DelayTable {
            flags: 0,
            p_cancel_bps: vec![],
            delay_quantiles_s: vec![],
        };
        let rides = planned.reconstruct_legs(stops[0], &tt, &delays).len();
        (planned.departures[0], planned.durations[0], rides)
    })
}

#[test]
fn journeys_stop_counting_just_past_each_limit() {
    let (to_work, home) = (QueryMode::ArriveBy, QueryMode::DepartAfter);
    let gone = TRIP_CANCELLED;
    for (limit, mode, trains, delays, inside, outside) in [
        // One train runs late, and the last minute here is the delay.
        (
            "late to work",
            to_work,
            [[510, 540], [0, 1]],
            [45, gone],
            75,
            46,
        ),
        ("late home", home, [[540, 570], [0, 1]], [90, gone], 120, 91),
    ] {
        assert_eq!(time_line(&trains, &delays, mode, 540).2, inside, "{limit}");
        let delays = [outside, gone];
        assert_eq!(
            time_line(&trains, &delays, mode, 540).2,
            UNREACHABLE,
            "{limit}"
        );
    }
    // The planned train is cancelled, and one due earlier runs late enough to
    // catch when it was due up to 30 minutes before people get there.
    for (mode, planned, earlier) in [(to_work, [510, 530], 480), (home, [540, 560], 510)] {
        let day = |due: u16| {
            let trains = [planned, [due, due + 25]];
            time_line(&trains, &[gone, 35], mode, 540).2
        };
        assert_eq!(day(earlier), 30, "catching up, {mode:?}");
        assert_eq!(day(earlier - 1), UNREACHABLE, "catching up, {mode:?}");
    }
    // The timetable is searched for four hours.
    assert_eq!(plan_line(&[[300, 540]], to_work), (300, 240));
    assert_eq!(plan_line(&[[299, 540]], to_work).1, UNREACHABLE);
    assert_eq!(plan_line(&[[540, 780]], home), (540, 240));
    assert_eq!(plan_line(&[[540, 781]], home).1, UNREACHABLE);
}

#[test]
fn journeys_can_start_at_the_first_and_last_minutes() {
    let trains = [[0, 5]];
    assert_eq!(
        time_line(&trains, &[], QueryMode::DepartAfter, 0),
        (0, 5, 5)
    );
    assert_eq!(time_line(&trains, &[], QueryMode::ArriveBy, 5), (0, 5, 5));
    let last = [[MAX_STOP_TIME_MINS - 5, MAX_STOP_TIME_MINS]];
    for time_mins in [MAX_STOP_TIME_MINS, u16::MAX] {
        let (_, mins, day) = time_line(&last, &[], QueryMode::ArriveBy, time_mins);
        assert_eq!((mins, day), (5, 5));
    }
    let (_, mins, _) = time_line(&last, &[], QueryMode::DepartAfter, u16::MAX);
    assert_eq!(mins, UNREACHABLE);
}

/// Allow walking and cycling to stations for up to 30 minutes.
fn walk_or_cycle<'a>(tables: [&'a WalkTable; 2], shared: &'a SharedHexes) -> [AccessWay<'a>; 2] {
    [0, 1].map(|way| AccessWay {
        name: ["walk", "cycle"][way],
        table: tables[way],
        hex_remap: Some(&shared.remaps[way]),
        max_mins: 30,
        min_saving_mins: 0,
    })
}

/// Explain the scheduled journey from one hex.
fn explain_by_ways(
    hex: usize,
    shared: &SharedHexes,
    tt: &Timetable,
    delays: &DelayTable,
    ways: &[AccessWay<'_>],
    query: &RaptorQuery<'_>,
) -> HexExplanation {
    let (run, times) = plan_and_simulate(tt, delays, query, 0, 1).unwrap();
    let h3 = shared.hex_h3_indices[hex];
    explain_hex_by_ways(hex, h3, tt, delays, ways, None, &run, &times, None)
}

#[test]
fn equal_journeys_from_two_stations_follow_the_same_rule_as_trains() {
    let table = |edges: [&[(u16, u8)]; 3]| WalkTable {
        flags: 0,
        hex_h3_indices: vec![1, 2, 3],
        station_edge_offsets: edges
            .iter()
            .scan(0, |end, edges| {
                Some(std::mem::replace(end, *end + edges.len() as u32))
            })
            .chain([edges.iter().map(|edges| edges.len() as u32).sum()])
            .collect(),
        edge_hex_ids: edges.concat().iter().map(|edge| edge.0).collect(),
        edge_walk_mins: edges.concat().iter().map(|edge| edge.1).collect(),
    };
    // Reach the first area on foot from either station, the next on foot from
    // one or by bike from the other, and the last both ways from one station.
    let walks = table([&[(0, 5), (1, 5)], &[(0, 5), (2, 5)], &[]]);
    let cycles = table([&[], &[(1, 5), (2, 5)], &[]]);
    let shared = SharedHexes::build(&[&walks, &cycles]);
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: vec![],
        delay_quantiles_s: vec![],
    };
    for (mode, times) in [
        (QueryMode::ArriveBy, [[500, 520], [510, 530]]),
        (QueryMode::DepartAfter, [[560, 580], [550, 570]]),
    ] {
        let mut builder = TimetableBuilder::new();
        let [other, best, office] = ["Other", "Best", "Office"].map(|name| builder.add_stop(name));
        for (stop, times) in [other, best].into_iter().zip(times) {
            let ends = match mode {
                QueryMode::ArriveBy => vec![stop, office],
                QueryMode::DepartAfter => vec![office, stop],
            };
            let line = builder.add_route("Line", TransitMode::Tube, 1, ends);
            let times = times.to_vec();
            let profile = NO_DELAY_PROFILE;
            builder.add_trip(line, WINDOW_WEEKDAY_AM, profile, times.clone(), times);
        }
        let tt = builder.build().unwrap();
        let target = [office];
        let query = RaptorQuery {
            mode,
            ..RaptorQuery::arrive_by(&target, 540, WINDOW_WEEKDAY_AM)
        };
        let ways = walk_or_cycle([&walks, &cycles], &shared);
        let routes = collect_hex_routes(&tt, &delays, &ways, 3, &query).unwrap();
        for (hex, access) in ["walk", "cycle", "walk"].into_iter().enumerate() {
            let shown = explain_by_ways(hex, &shared, &tt, &delays, &ways, &query);
            assert_eq!(shown.best_station_id, Some(best), "{mode:?} area {hex}");
            assert_eq!(shown.access_mode.as_deref(), Some(access));
            assert_eq!(ways[usize::from(routes.hex_ways[hex])].name, access);
            let route = usize::from(routes.hex_routes[hex]);
            assert_eq!(routes.routes[route], shown.legs);
        }
    }
}

#[test]
fn nobody_waits_or_rides_on_to_arrive_within_the_half_hour() {
    // Reach the office at 08:20, or stay on until 08:35 by riding away and
    // back.
    let away = [(1, 2, [502, 505]), (2, 1, [507, 515])];
    let mut lines = vec![(0, 1, [480, 500])];
    lines.extend(away);
    assert_eq!(plan_both_ways(&lines), [(480, 20, 1), (580, 20, 1)]);
    // Do the same however early the office is within reach.
    lines[0] = (0, 1, [440, 460]);
    assert_eq!(plan_both_ways(&lines), [(440, 20, 1), (620, 20, 1)]);
    // Change for the 08:15 at Beyond, not the 08:25.
    let lines = [(0, 2, [480, 490]), (2, 1, [495, 500]), (2, 1, [505, 515])];
    assert_eq!(plan_both_ways(&lines), [(480, 20, 2), (580, 20, 2)]);
}

#[test]
fn closed_routes_match_a_timetable_without_their_trips() {
    let mut rng = Xoshiro256StarStar::seed_from_u64(11);
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: Vec::new(),
        delay_quantiles_s: Vec::new(),
    };
    let (mut slower, mut lost) = (0, 0);
    for _ in 0..DELAY_FREE_NETWORKS {
        let tt = build_random_network(&mut rng, true);
        let closed: Vec<u16> = (0..tt.num_routes() as u16)
            .filter(|_| rng.next_bounded_u16(3) == 0)
            .collect();
        let mut without = tt.clone();
        for &route in &closed {
            for trip in tt.trips_of_route(route.into()) {
                without.trip_window_mask[trip] = 0;
            }
        }
        let target = [rng.next_bounded_u16(STOPS)];
        for mode in [QueryMode::ArriveBy, QueryMode::DepartAfter] {
            let open = RaptorQuery {
                mode,
                max_rounds: 1 + rng.next_bounded_u16(4) as u8,
                ..RaptorQuery::arrive_by(&target, TIME, WINDOW_WEEKDAY_AM)
            };
            let query = RaptorQuery {
                closed_routes: &closed,
                ..open
            };
            let usual = run_raptor(&tt, &open).unwrap();
            let found = run_raptor(&tt, &query).unwrap();
            let expected = run_raptor(&without, &open).unwrap();
            assert_eq!(found.durations, expected.durations);
            assert_eq!(found.departures, expected.departures);
            for stop in 0..STOPS {
                let legs = found.reconstruct_legs(stop, &tt, &delays);
                assert_eq!(legs, expected.reconstruct_legs(stop, &without, &delays));
                let stop = usize::from(stop);
                if usual.durations[stop] != UNREACHABLE {
                    lost += usize::from(found.durations[stop] == UNREACHABLE);
                    slower += usize::from(found.durations[stop] > usual.durations[stop]);
                }
            }
        }
    }
    assert!(lost > 0 && slower > lost);
}

#[test]
fn allowing_more_rides_never_mixes_two_journeys() {
    let mut builder = TimetableBuilder::new();
    let [work, near, home] = ["Work", "Near", "Home"].map(|name| builder.add_stop(name));
    builder.add_transfer(work, near, 6);
    for (stops, times) in [
        (vec![work, near], vec![550, 553]),
        (vec![work, near, home], vec![600, 602, 620]),
    ] {
        let line = builder.add_route("Line", TransitMode::Bus, 1, stops);
        let profile = NO_DELAY_PROFILE;
        builder.add_trip(line, WINDOW_WEEKDAY_AM, profile, times.clone(), times);
    }
    let tt = builder.build().unwrap();
    let target = [work];
    for max_rounds in 1..=DEFAULT_MAX_ROUNDS {
        // Walking to Near would mean leaving at 596, to board the same bus.
        let query = RaptorQuery {
            max_rounds,
            ..RaptorQuery::depart_after(&target, 540, WINDOW_WEEKDAY_AM)
        };
        let planned = run_raptor(&tt, &query).unwrap();
        let home = usize::from(home);
        assert_eq!(
            (planned.departures[home], planned.durations[home]),
            (600, 20),
            "{max_rounds} rides"
        );
    }
}

#[test]
fn a_journey_that_arrives_early_does_not_count_the_wait() {
    // Trains reach the office at 08:43 and 09:13, like a half-hourly line.
    let mut builder = TimetableBuilder::new();
    let home = builder.add_stop("Home");
    let office = builder.add_stop("Office");
    let line = builder.add_route("Line", TransitMode::NationalRail, 1, vec![home, office]);
    for departure in [463, 493, 523] {
        let times = vec![departure, departure + 30];
        builder.add_trip(line, WINDOW_WEEKDAY_AM, 0, times.clone(), times);
    }
    let tt = builder.build().unwrap();
    let target = [office];
    let query = RaptorQuery::arrive_by(&target, 540, WINDOW_WEEKDAY_AM);
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: vec![0],
        delay_quantiles_s: vec![0, 0, 0, 0, 0, 1200, 1200, 1200, 1200],
    };
    let (planned, times) = plan_and_simulate(&tt, &delays, &query, 200, 1).unwrap();
    let index = usize::from(home);
    assert_eq!(planned.departure_mins(home, 5), Some(488));
    assert_eq!(
        (times.scheduled_mins[index], times.p50_mins[index]),
        (30, 30)
    );
    // The train is 20 minutes late, so it arrives after 09:00 and counts in full.
    assert_eq!(times.p90_mins[index], 50);
}

#[test]
fn a_late_journey_can_use_a_stop_that_nobody_could_start_from() {
    let mut builder = TimetableBuilder::new();
    let home = builder.add_stop("Home");
    let change = builder.add_stop("Change");
    let detour = builder.add_stop("Detour");
    let office = builder.add_stop("Office");
    // The last train from Detour arrives after 08:50, so it has no journey.
    for (from, to, times) in [
        (home, change, [480, 500]),
        (change, office, [502, 520]),
        (change, detour, [512, 520]),
        (detour, office, [528, 545]),
    ] {
        let line = builder.add_route("Line", TransitMode::Tube, 1, vec![from, to]);
        let times = times.to_vec();
        builder.add_trip(
            line,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            times.clone(),
            times,
        );
    }
    let tt = builder.build().unwrap();
    let target = [office];
    let query = RaptorQuery::arrive_by(&target, 530, WINDOW_WEEKDAY_AM);
    let planned = run_raptor(&tt, &query).unwrap();
    assert_eq!(planned.durations[usize::from(home)], 40);
    assert_eq!(planned.durations[usize::from(detour)], UNREACHABLE);
    let late = time_day(&tt, &query, &[10, 0, 0, 0]).unwrap();
    assert_eq!(late[usize::from(home)], 65);
}

#[test]
fn delays_count_in_full_when_arrivals_are_hours_apart() {
    let mut builder = TimetableBuilder::new();
    let [early, late, office] = ["Early", "Late", "Office"].map(|name| builder.add_stop(name));
    // The only train from one stop reaches work almost four hours before noon.
    for (from, times) in [(early, vec![484, 494]), (late, vec![700, 716])] {
        let line = builder.add_route("Line", TransitMode::Tube, 1, vec![from, office]);
        let profile = NO_DELAY_PROFILE;
        builder.add_trip(line, WINDOW_WEEKDAY_AM, profile, times.clone(), times);
    }
    let tt = builder.build().unwrap();
    let target = [office];
    let query = RaptorQuery::arrive_by(&target, 720, WINDOW_WEEKDAY_AM);
    let times = |delays: [u16; 2]| {
        let day = time_day(&tt, &query, &delays).unwrap();
        [early, late].map(|stop| day[usize::from(stop)])
    };
    assert_eq!(times([0, 0]), [10, 16]);
    assert_eq!(times([7, 49]), [17, 65]);
    // Nobody waits for a train that arrives more than 45 minutes after noon.
    assert_eq!(times([30, 50]), [40, UNREACHABLE]);
}

#[test]
fn a_late_train_home_can_lead_to_a_stop_that_people_planned_to_walk_from() {
    let mut builder = TimetableBuilder::new();
    let [office, change, platform, home] =
        ["Office", "Change", "Platform", "Home"].map(|name| builder.add_stop(name));
    builder.add_transfer(change, platform, 4);
    // The first train leaves before 09:00, so nobody plans to take it.
    for (from, to, times) in [
        (office, platform, vec![535, 545]),
        (office, change, vec![545, 550]),
        (platform, home, vec![560, 570]),
    ] {
        let line = builder.add_route("Line", TransitMode::Tube, 1, vec![from, to]);
        let profile = NO_DELAY_PROFILE;
        builder.add_trip(line, WINDOW_WEEKDAY_AM, profile, times.clone(), times);
    }
    let tt = builder.build().unwrap();
    let target = [office];
    let query = RaptorQuery::depart_after(&target, 540, WINDOW_WEEKDAY_AM);
    let day = time_day(&tt, &query, &[10, TRIP_CANCELLED, 0]).unwrap();
    assert_eq!(day[usize::from(home)], 25);
}

/// Return when the legs of a journey leave its first stop and reach its last,
/// after checking that each ride leaves once people can be there.
fn leg_times(legs: &[JourneyLeg]) -> (u16, u16) {
    let mut leave = None;
    let (mut now, mut walked) = (0, 0);
    for leg in legs {
        if let (Some(departure), Some(arrival)) = (leg.departure_mins, leg.arrival_mins) {
            leave = leave.or(Some(departure - walked));
            assert!(
                now + walked <= departure && departure <= arrival,
                "{legs:?}"
            );
            (now, walked) = (arrival, 0);
        } else {
            walked += leg.duration_mins;
        }
    }
    (leave.expect("a ride"), now + walked)
}

#[test]
fn a_day_without_delays_goes_as_planned() {
    let mut rng = Xoshiro256StarStar::seed_from_u64(11);
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: vec![],
        delay_quantiles_s: vec![],
    };
    for network in 0..DELAY_FREE_NETWORKS {
        let tt = build_random_network(&mut rng, network % 2 == 1);
        let target = [rng.next_bounded_u16(STOPS)];
        for mode in [QueryMode::ArriveBy, QueryMode::DepartAfter] {
            for max_rounds in 1..=DEFAULT_MAX_ROUNDS {
                let query = RaptorQuery {
                    target_stops: &target,
                    target_walks: &[],
                    mode,
                    time_mins: TIME,
                    max_rounds,
                    window_mask: WINDOW_WEEKDAY_AM,
                    closed_routes: &[],
                };
                let planned = run_raptor(&tt, &query).unwrap();
                let day = time_day(&tt, &query, &vec![0; tt.num_trips()]).unwrap();
                let context = format!("network {network}, {mode:?}, {max_rounds} rides");
                assert_eq!(day, planned.durations, "{context}");
                for stop in 0..STOPS {
                    let legs = planned.reconstruct_legs(stop, &tt, &delays);
                    if legs.iter().any(|leg| leg.kind == LegKind::Transit) {
                        let leave = planned.departures[usize::from(stop)];
                        let arrive = leave + planned.durations[usize::from(stop)];
                        assert_eq!(leg_times(&legs), (leave, arrive), "{context}");
                    }
                }
            }
        }
    }
}

#[test]
fn a_ride_can_lead_to_a_walk_from_a_stop_that_others_walk_to() {
    let mut builder = TimetableBuilder::new();
    let [far, home, change, platform, office] =
        ["Far", "Home", "Change", "Platform", "Office"].map(|name| builder.add_stop(name));
    builder.add_transfer(change, platform, 2);
    builder.add_transfer(office, change, 1);
    for (mode, from, to, times) in [
        (TransitMode::Bus, far, office, vec![503, 511]),
        (TransitMode::Bus, home, change, vec![522, 527]),
        (TransitMode::Tube, platform, office, vec![534, 534]),
    ] {
        let line = builder.add_route("Line", mode, 1, vec![from, to]);
        let profile = NO_DELAY_PROFILE;
        builder.add_trip(line, WINDOW_WEEKDAY_AM, profile, times.clone(), times);
    }
    let tt = builder.build().unwrap();
    let target = [office];
    let query = RaptorQuery {
        max_rounds: 2,
        ..RaptorQuery::arrive_by(&target, 540, WINDOW_WEEKDAY_AM)
    };
    // People from Far can walk to Change before the bus from Home gets there,
    // but only those from Home can walk on to Platform.
    let day = time_day(&tt, &query, &[0; 3]).unwrap();
    assert_eq!(day[usize::from(home)], 12);
}

#[test]
fn the_first_arrival_can_beat_a_walk() {
    let mut builder = TimetableBuilder::new();
    let (platform, office) = (builder.add_stop("Platform"), builder.add_stop("Office"));
    builder.add_transfer(platform, office, 10);
    let line = builder.add_route("Line", TransitMode::Tube, 1, vec![platform, office]);
    let times = vec![543, 547];
    let profile = NO_DELAY_PROFILE;
    builder.add_trip(line, WINDOW_WEEKDAY_AM, profile, times.clone(), times);
    let tt = builder.build().unwrap();
    let target = [platform];
    let query = RaptorQuery::depart_after(&target, 540, WINDOW_WEEKDAY_AM);
    let first = run_raptor_first_arrival(&tt, &query).unwrap();
    let office = usize::from(office);
    assert_eq!(
        (first.departures[office], first.durations[office]),
        (543, 4)
    );
}

#[test]
fn listed_journeys_match_a_slow_exact_search() {
    let mut rng = Xoshiro256StarStar::seed_from_u64(11);
    let mut listed = 0;
    for _ in 0..NETWORKS {
        let tt = build_random_network(&mut rng, false);
        let home = rng.next_bounded_u16(STOPS);
        let on_time = vec![0; tt.num_trips()];
        for max_rounds in 1..=DEFAULT_MAX_ROUNDS {
            let target = [home];
            let query = RaptorQuery {
                max_rounds,
                ..RaptorQuery::arrive_by(&target, TIME, WINDOW_WEEKDAY_AM)
            };
            for work in 0..STOPS {
                // The list leaves out walking all the way, which the slow
                // search would count at every minute.
                if work == home || tt.transfers_from(work.into()).0.contains(&home) {
                    continue;
                }
                let found = list_journeys(&tt, &query, work).unwrap();
                let mut expected: Vec<(u16, u16)> = Vec::new();
                for leave in (TIME - 90..=TIME).rev() {
                    let at = all_arrivals(&tt, &on_time, work, work, leave, max_rounds, false)
                        .into_iter()
                        .filter(|&(stop, at)| stop == home && at <= TIME)
                        .map(|(_, at)| at)
                        .min();
                    if let Some(at) = at
                        && expected.last().is_none_or(|last| at < last.1)
                    {
                        expected.push((leave, at));
                    }
                }
                assert_eq!(found, expected, "{work} to {home} with {max_rounds} rides");
                listed += found.len();
            }
        }
    }
    assert!(listed > 1_000, "{listed}");
}

#[test]
fn nobody_walks_between_a_stop_and_another_as_well_as_from_home() {
    // Take a bus from Far, then walk to the train at Platform. Buses leave from
    // Stop and Quick too, and only Entrance has no services.
    for mode in [QueryMode::ArriveBy, QueryMode::DepartAfter] {
        let to_work = mode == QueryMode::ArriveBy;
        let mut builder = TimetableBuilder::new();
        let [far, platform, stop, entrance, quick, office, by_office] = [
            "Far",
            "Platform",
            "Stop",
            "Entrance",
            "Quick",
            "Office",
            "By Office",
        ]
        .map(|name| builder.add_stop(name));
        for (from, to, walk) in [
            (stop, platform, 4),
            (entrance, platform, 2),
            (entrance, quick, 1),
            (by_office, office, 5),
        ] {
            builder.add_transfer(from, to, walk);
            builder.add_transfer(to, from, walk);
        }
        for (transit, from, to, [leave, arrive]) in [
            (TransitMode::Bus, far, stop, [490, 500]),
            (TransitMode::Bus, stop, by_office, [490, 535]),
            (TransitMode::Bus, quick, office, [510, 520]),
            (TransitMode::Tube, platform, office, [505, 520]),
        ] {
            let (ends, times) = if to_work {
                (vec![from, to], vec![leave, arrive])
            } else {
                (vec![to, from], vec![1080 - arrive, 1080 - leave])
            };
            let line = builder.add_route("Line", transit, 1, ends);
            let profile = NO_DELAY_PROFILE;
            builder.add_trip(line, WINDOW_WEEKDAY_AM, profile, times.clone(), times);
        }
        let tt = builder.build().unwrap();
        let target = [office];
        let query = RaptorQuery {
            mode,
            ..RaptorQuery::arrive_by(&target, 540, WINDOW_WEEKDAY_AM)
        };
        let planned = run_raptor(&tt, &query).unwrap();
        let mins = |stop: u16| planned.durations[usize::from(stop)];
        // People can walk between two rides, and between an entrance and a
        // platform, but not between an entrance and a bus.
        assert_eq!((mins(far), mins(entrance)), (30, 17), "{mode:?}");
        // From Stop, take its own bus and walk at the other end, rather than
        // walk to the train.
        assert_eq!(mins(stop), 50, "{mode:?}");
        // Don't walk to By Office just to walk on.
        assert_eq!(mins(by_office), UNREACHABLE, "{mode:?}");
        // The same holds when Stop's own bus doesn't run.
        let day = time_day(&tt, &query, &[0, TRIP_CANCELLED, 0, 0]).unwrap();
        let mins = |stop: u16| day[usize::from(stop)];
        assert_eq!((mins(far), mins(entrance)), (30, 17), "{mode:?}");
        assert_eq!(mins(stop), UNREACHABLE, "{mode:?}");
    }
}

#[test]
fn equal_journeys_name_the_nearer_stop() {
    // Far is a minute closer than Near by bus, but a minute farther on foot.
    // Another bus from Far takes as long, and arrives later or leaves sooner.
    for mode in [QueryMode::ArriveBy, QueryMode::DepartAfter] {
        let to_work = mode == QueryMode::ArriveBy;
        let mut builder = TimetableBuilder::new();
        let [far, near, office] = ["Far", "Near", "Office"].map(|name| builder.add_stop(name));
        let (stops, times) = if to_work {
            (vec![near, far, office], vec![510, 511, 530])
        } else {
            (vec![office, far, near], vec![550, 569, 570])
        };
        let (express, express_times) = if to_work {
            (vec![far, office], vec![515, 534])
        } else {
            (vec![office, far], vec![546, 565])
        };
        for (stops, times) in [(stops, times), (express, express_times)] {
            let line = builder.add_route("Line", TransitMode::Bus, 1, stops);
            let profile = NO_DELAY_PROFILE;
            builder.add_trip(line, WINDOW_WEEKDAY_AM, profile, times.clone(), times);
        }
        let tt = builder.build().unwrap();
        let table = |[far, near]: [u8; 2]| WalkTable {
            flags: 0,
            hex_h3_indices: vec![1],
            station_edge_offsets: vec![0, 1, 2, 2],
            edge_hex_ids: vec![0, 0],
            edge_walk_mins: vec![far, near],
        };
        let walks = table([5, 4]);
        let delays = DelayTable {
            flags: 0,
            p_cancel_bps: vec![],
            delay_quantiles_s: vec![],
        };
        let target = [office];
        let query = RaptorQuery {
            mode,
            ..RaptorQuery::arrive_by(&target, 540, WINDOW_WEEKDAY_AM)
        };
        let shown = explain_hex(0, &tt, &delays, &walks, None, &query, 0, 1).unwrap();
        assert_eq!(shown.best_station_id, Some(near), "{mode:?}");
        let on_foot = AccessWay {
            name: "walk",
            table: &walks,
            hex_remap: None,
            max_mins: 30,
            min_saving_mins: 0,
        };
        let routes = collect_hex_routes(&tt, &delays, &[on_foot], 1, &query).unwrap();
        assert_eq!(routes.routes, [shown.legs], "{mode:?}");
        // Cycle to Near only if that beats walking to Far. Neither access table
        // reaches the other stop within 30 minutes.
        for (ride, station, access) in [(4, far, "walk"), (3, near, "cycle")] {
            let (walks, cycles) = (table([5, 99]), table([99, ride]));
            let shared = SharedHexes::build(&[&walks, &cycles]);
            let ways = walk_or_cycle([&walks, &cycles], &shared);
            let shown = explain_by_ways(0, &shared, &tt, &delays, &ways, &query);
            assert_eq!(shown.best_station_id, Some(station), "{mode:?}");
            assert_eq!(shown.access_mode.as_deref(), Some(access));
            let routes = collect_hex_routes(&tt, &delays, &ways, 1, &query).unwrap();
            assert_eq!(routes.routes, [shown.legs], "{mode:?}");
            assert_eq!(ways[usize::from(routes.hex_ways[0])].name, access);
        }
    }
}

#[test]
fn walks_to_the_workplace_match_a_stop_without_services_there() {
    let mut rng = Xoshiro256StarStar::seed_from_u64(23);
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: vec![],
        delay_quantiles_s: vec![],
    };
    let (mut trips, mut walked_on) = (0, 0);
    let (mut walks_only, mut saved_late) = ([0, 0], 0);
    for network in 0..DELAY_FREE_NETWORKS {
        let same_rng = rng.clone();
        let tt = build_random_network(&mut rng, network % 2 == 1);
        let ends: Vec<(u16, u8)> = (0..STOPS)
            .map(|stop| (stop, rng.next_bounded_u16(27) as u8))
            .filter(|&(_, walk)| (1..10).contains(&walk))
            .collect();
        let (targets, walks): (Vec<_>, Vec<_>) = ends.iter().copied().unzip();
        let day_delays: Vec<u16> = (0..tt.num_trips())
            .map(|_| rng.next_bounded_u16(4) * rng.next_bounded_u16(4))
            .collect();
        for mode in [QueryMode::ArriveBy, QueryMode::DepartAfter] {
            // Link the workplace to the stops in reach, and through a station
            // entrance, which has no services, to its platforms.
            let mut builder = add_random_network(&mut same_rng.clone(), network % 2 == 1);
            let work = builder.add_stop("");
            let mut link = |stop: u16, walk: u8| match mode {
                QueryMode::ArriveBy => builder.add_transfer(stop, work, walk),
                QueryMode::DepartAfter => builder.add_transfer(work, stop, walk),
            };
            for &(end, last) in &ends {
                link(end, last);
                let (peers, walks) = match mode {
                    QueryMode::ArriveBy => tt.transfers_to(end.into()),
                    QueryMode::DepartAfter => tt.transfers_from(end.into()),
                };
                for (&stop, &walk) in peers.iter().zip(walks) {
                    let mut routes = tt.routes_at_stop(stop.into()).iter();
                    let has_buses = routes
                        .any(|&route| tt.route_transit_mode(route.into()) == TransitMode::Bus);
                    if tt.routes_at_stop(end.into()).is_empty() && !has_buses {
                        link(stop, walk + last);
                    }
                }
            }
            let linked = builder.build().unwrap();
            let target = [work];
            for max_rounds in [2, DEFAULT_MAX_ROUNDS] {
                let query = RaptorQuery {
                    target_stops: &targets,
                    target_walks: &walks,
                    mode,
                    time_mins: TIME,
                    max_rounds,
                    window_mask: WINDOW_WEEKDAY_AM,
                    closed_routes: &[],
                };
                let linked_query = RaptorQuery {
                    target_stops: &target,
                    target_walks: &[],
                    ..query
                };
                let context = format!("network {network}, {mode:?}, {max_rounds} rides");
                if targets.is_empty() {
                    continue;
                }
                let planned = run_raptor(&tt, &query).unwrap();
                let expected = run_raptor(&linked, &linked_query).unwrap();
                let day = time_day(&tt, &query, &day_delays).unwrap();
                let expected_day = time_day(&linked, &linked_query, &day_delays).unwrap();
                for stop in 0..STOPS {
                    let index = usize::from(stop);
                    let context = format!("{context}, stop {stop}");
                    let (depart, mins) = (expected.departures[index], expected.durations[index]);
                    let mut plan = (depart, mins, expected_day[index]);
                    // Nobody in the other network walks the whole way, but
                    // people who cycle or drive to a stop by work can.
                    let last = ends.iter().find(|&&(end, _)| end == stop);
                    let last = last.map(|&(_, walk)| u16::from(walk));
                    if let Some(last) = last {
                        // Count the wait for the half hour to start or end.
                        let wait = match mode {
                            _ if mins == UNREACHABLE => 0,
                            QueryMode::ArriveBy => {
                                (TIME - CHOICE_MINS).saturating_sub(depart + mins)
                            }
                            QueryMode::DepartAfter => depart.saturating_sub(TIME + CHOICE_MINS),
                        };
                        plan = match mode {
                            _ if mins.saturating_add(wait) < last => {
                                (depart, mins, plan.2.min(last))
                            }
                            QueryMode::ArriveBy => (TIME - last, last, last),
                            QueryMode::DepartAfter => (TIME, last, last),
                        };
                        walks_only[usize::from(mode == QueryMode::ArriveBy)] +=
                            usize::from(plan.1 == last && plan.1 < mins);
                        saved_late += usize::from(plan.2 < expected_day[index] && mins < last);
                    }
                    let found = (
                        planned.departures[index],
                        planned.durations[index],
                        day[index],
                    );
                    assert_eq!(found, plan, "{context}");

                    let legs = planned.reconstruct_legs(stop, &tt, &delays);
                    let expected = expected.reconstruct_legs(stop, &linked, &delays);
                    if found.1 == UNREACHABLE {
                        assert!(legs.is_empty(), "{context}");
                        continue;
                    }
                    if !legs.iter().any(|leg| leg.kind == LegKind::Transit) {
                        let [walk] = &legs[..] else {
                            panic!("one walk to the workplace, {context}: {legs:?}");
                        };
                        let mut names = [&walk.from_stop_name[..], &walk.to_stop_name];
                        if mode == QueryMode::DepartAfter {
                            names.reverse();
                        }
                        assert_eq!(names, [&format!("Stop {stop}")[..], ""], "{context}");
                        assert_eq!(Some(walk.duration_mins), last, "{context}");
                        continue;
                    }
                    assert_eq!(leg_times(&legs), leg_times(&expected), "{context}");
                    let rides = |legs: &[JourneyLeg]| -> Vec<JourneyLeg> {
                        let is_ride = |leg: &&JourneyLeg| leg.kind == LegKind::Transit;
                        legs.iter().filter(is_ride).cloned().collect()
                    };
                    assert_eq!(rides(&legs), rides(&expected), "{context}");
                    // Name the stop that people walk from, but not the workplace.
                    let is_last = |leg: &JourneyLeg| match mode {
                        QueryMode::ArriveBy => leg.to_stop_name.is_empty(),
                        QueryMode::DepartAfter => leg.from_stop_name.is_empty(),
                    };
                    let last = legs.iter().filter(|leg| is_last(leg)).collect::<Vec<_>>();
                    let [last] = last[..] else {
                        panic!("one walk to the workplace, {context}: {legs:?}");
                    };
                    assert!(
                        ends.iter().any(|&(end, walk)| last.from_stop_id == end
                            && last.duration_mins == u16::from(walk)
                            && [&last.from_stop_name, &last.to_stop_name]
                                .contains(&&format!("Stop {end}"))),
                        "{context}: {last:?}"
                    );
                    trips += 1;
                    walked_on += usize::from(legs.len() > expected.len());
                }
            }
        }
    }
    assert!(trips > 10_000 && walked_on > 100, "{trips} {walked_on}");
    // Late days when walking from the stop beats waiting for the train.
    assert!(walks_only.iter().all(|&n| n > 1_000), "{walks_only:?}");
    assert!(saved_late > 100, "{saved_late}");
}

#[test]
fn riding_on_beats_a_longer_walk_that_takes_as_long() {
    for mode in [QueryMode::ArriveBy, QueryMode::DepartAfter] {
        let mut builder = TimetableBuilder::new();
        let [home, far, near] = ["Home", "Far", "Near"].map(|name| builder.add_stop(name));
        let (stops, times) = if mode == QueryMode::ArriveBy {
            (vec![home, far, near], vec![510, 525, 530])
        } else {
            (vec![near, far, home], vec![550, 555, 570])
        };
        let line = builder.add_route("Line", TransitMode::Tube, 1, stops);
        let profile = NO_DELAY_PROFILE;
        builder.add_trip(line, WINDOW_WEEKDAY_AM, profile, times.clone(), times);
        let tt = builder.build().unwrap();
        let query = RaptorQuery {
            target_walks: &[10, 5],
            mode,
            ..RaptorQuery::arrive_by(&[1, 2], 540, WINDOW_WEEKDAY_AM)
        };
        let planned = run_raptor(&tt, &query).unwrap();
        assert_eq!(planned.durations[usize::from(home)], 25, "{mode:?}");
        let delays = DelayTable {
            flags: 0,
            p_cancel_bps: vec![],
            delay_quantiles_s: vec![],
        };
        let legs = planned.reconstruct_legs(home, &tt, &delays);
        let walk = legs.iter().find(|leg| leg.kind == LegKind::Transfer);
        assert_eq!(walk.unwrap().duration_mins, 5, "{mode:?}");
    }
}
