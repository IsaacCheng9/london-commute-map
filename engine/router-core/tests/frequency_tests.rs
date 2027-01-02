//! Check ride frequencies and missed departures against slow exact searches.

#![forbid(unsafe_code)]

use router_core::fixtures::TimetableBuilder;
use router_core::frequency::{RideFrequency, mins_lost, ride_frequency};
use router_core::monte_carlo::Xoshiro256StarStar;
use router_core::raptor::{QueryError, QueryMode, RaptorQuery, run_raptor_first_arrival};
use router_core::snapshot::{
    NO_DELAY_PROFILE, Timetable, TransitMode, WINDOW_SATURDAY_LATE, WINDOW_WEEKDAY_AM,
    WINDOW_WEEKDAY_PM,
};

const AM: u8 = WINDOW_WEEKDAY_AM;

fn lost(
    timetable: &Timetable,
    window: u8,
    board: u16,
    departure: u16,
    arrival: u16,
    ends: &[(u16, u8)],
    max_rounds: u8,
) -> Option<u16> {
    mins_lost(window, departure, arrival, |time_mins| {
        let query = RaptorQuery {
            target_stops: &[board],
            target_walks: &[],
            mode: QueryMode::DepartAfter,
            time_mins,
            max_rounds,
            window_mask: window,
            closed_routes: &[],
        };
        let found = run_raptor_first_arrival(timetable, &query)?;
        Ok::<_, QueryError>(
            ends.iter()
                .map(|&(stop, walk)| {
                    let stop = usize::from(stop);
                    found.departures[stop]
                        .saturating_add(found.durations[stop])
                        .saturating_add(walk.into())
                })
                .min()
                .unwrap(),
        )
    })
    .unwrap()
}

/// How the rider last moved, which sets how soon they can board.
#[derive(Clone, Copy, PartialEq)]
enum Moved {
    Started,
    Walked,
    Rode(TransitMode),
}

/// Try every ride and walk in turn, and return the earliest end.
fn try_everything(
    timetable: &Timetable,
    stop: u16,
    time: u16,
    moved: Moved,
    rides_left: u8,
    ends: &[(u16, u8)],
) -> u16 {
    let finish = |stop: u16, time: u16| {
        let ends = ends.iter().filter(|end| end.0 == stop);
        ends.map(|end| time + u16::from(end.1)).min()
    };
    let mut best = u16::MAX;
    if moved != Moved::Walked {
        best = finish(stop, time).unwrap_or(best);
        let routes = |stop: u16| timetable.routes_at_stop(stop.into()).iter();
        let is_bus = |&route: &u16| timetable.route_transit_mode(route.into()) == TransitMode::Bus;
        let has_buses = routes(stop).any(is_bus);
        let (stops, walks) = timetable.transfers_from(usize::from(stop));
        for (&to, &walk) in stops.iter().zip(walks) {
            let time = time + u16::from(walk);
            // People walk on to the office only through a station entrance,
            // which has no services, and not from a bus. They take some ride.
            let has_ridden = moved != Moved::Started;
            if has_ridden && routes(to).len() == 0 && !has_buses {
                best = best.min(finish(to, time).unwrap_or(best));
            }
            best = best.min(try_everything(
                timetable,
                to,
                time,
                Moved::Walked,
                rides_left,
                ends,
            ));
        }
    }
    if rides_left == 0 {
        return best;
    }
    for route in 0..timetable.num_routes() {
        let mode = timetable.route_transit_mode(route);
        let change = match moved {
            Moved::Started | Moved::Walked => 0,
            Moved::Rode(last) if last == TransitMode::Bus || mode == TransitMode::Bus => 3,
            Moved::Rode(_) => 1,
        };
        let stops = timetable.stops_of_route(route);
        for trip in timetable.trips_of_route(route) {
            let base = timetable.trip_stop_time_range(trip).start;
            for from in (0..stops.len()).filter(|&i| stops[i] == stop) {
                if timetable.departure_min(base + from) < time + change {
                    continue;
                }
                for (to, &dest) in stops.iter().enumerate().skip(from + 1) {
                    best = best.min(try_everything(
                        timetable,
                        dest,
                        timetable.arrival_min(base + to),
                        Moved::Rode(mode),
                        rides_left - 1,
                        ends,
                    ));
                }
            }
        }
    }
    best
}

/// Build four stations of two platforms, with trains that overtake others.
fn random_timetable(rng: &mut Xoshiro256StarStar) -> Timetable {
    let mut b = TimetableBuilder::new();
    let stops: Vec<u16> = (0..8)
        .map(|i| b.add_stop(format!("Station {} ({})", i / 2, ["Fast", "Slow"][i % 2])))
        .collect();
    for pair in stops.chunks(2) {
        b.add_bidirectional_transfer(pair[0], pair[1], 1 + rng.next_bounded_u16(5) as u8);
    }
    b.add_bidirectional_transfer(stops[3], stops[4], 7);
    for id in 0..5 {
        let mut order = stops.clone();
        for i in (1..order.len()).rev() {
            order.swap(i, usize::from(rng.next_bounded_u16(i as u16 + 1)));
        }
        order.truncate(2 + usize::from(rng.next_bounded_u16(2)));
        let mode = [TransitMode::Tube, TransitMode::Bus][usize::from(id == 4)];
        let len = order.len();
        let route = b.add_route(format!("Line {id}"), mode, id, order);
        for _ in 0..3 {
            let mut time = 420 + rng.next_bounded_u16(110);
            let times: Vec<u16> = (0..len)
                .map(|_| {
                    time += 1 + rng.next_bounded_u16(25);
                    time
                })
                .collect();
            b.add_trip(route, AM, NO_DELAY_PROFILE, times.clone(), times);
        }
    }
    b.build().unwrap()
}

/// Ask at every minute which direct service arrives first. A departure is
/// useful if turning up a minute later means arriving later.
fn slow_departures(timetable: &Timetable, board: usize, alight: usize) -> Vec<u16> {
    let arrive = |time: u16| {
        (0..timetable.num_routes())
            .flat_map(|route| {
                let stops = timetable.stops_of_route(route);
                timetable.trips_of_route(route).flat_map(move |trip| {
                    let base = timetable.trip_stop_time_range(trip).start;
                    (0..stops.len()).flat_map(move |from| {
                        (from + 1..stops.len()).filter_map(move |to| {
                            (usize::from(stops[from]) / 2 == board
                                && usize::from(stops[to]) / 2 == alight
                                && timetable.departure_min(base + from) >= time)
                                .then_some(timetable.arrival_min(base + to))
                        })
                    })
                })
            })
            .min()
            .unwrap_or(u16::MAX)
    };
    (360..=600).filter(|&t| arrive(t) < arrive(t + 1)).collect()
}

#[test]
fn random_timetables_match_slow_exact_searches() {
    let mut rng = Xoshiro256StarStar::seed_from_u64(7);
    let (mut frequencies, mut delays) = (0, 0);
    for _ in 0..400 {
        let timetable = random_timetable(&mut rng);
        for board in 0..8u16 {
            let alight = (board + 2 + rng.next_bounded_u16(5)) % 8;
            let departure = 440 + rng.next_bounded_u16(100);

            let times =
                slow_departures(&timetable, usize::from(board) / 2, usize::from(alight) / 2);
            let before = times.iter().rposition(|&t| t + 30 <= departure);
            let after = times.iter().position(|&t| t >= departure + 30);
            let expected = before.zip(after).map(|(before, after)| RideFrequency {
                per_hour: times
                    .iter()
                    .filter(|&&t| t + 30 >= departure && t < departure + 30)
                    .count() as u16,
                gaps_mins: times[before..=after]
                    .windows(2)
                    .map(|w| w[1] - w[0])
                    .collect(),
            });
            assert_eq!(
                ride_frequency(&timetable, AM, board, alight, departure),
                expected
            );
            frequencies += usize::from(expected.is_some());

            let ends = [(alight, 4), ((alight + 1) % 8, 9)];
            let arrive = |time| try_everything(&timetable, board, time, Moved::Started, 3, &ends);
            // The journey shown can end later than the first one to arrive.
            let shown = arrive(departure).saturating_add(rng.next_bounded_u16(20));
            let missed = arrive(departure + 1);
            let expected = (missed <= 600).then(|| missed.saturating_sub(shown));
            assert_eq!(
                lost(&timetable, AM, board, departure, shown, &ends, 3),
                expected
            );
            delays += usize::from(expected.is_some_and(|mins| mins > 0));
        }
    }
    assert!(frequencies > 50 && delays > 30, "{frequencies} {delays}");
}

/// Run a train every half hour from 05:55, with a slow one that it overtakes.
fn half_hourly() -> (Timetable, [u16; 3]) {
    let mut b = TimetableBuilder::new();
    let a = b.add_stop("A (Fast)");
    let a_slow = b.add_stop("A (Slow)");
    let z = b.add_stop("Z");
    b.add_bidirectional_transfer(a, a_slow, 2);
    let fast = b.add_route("Fast", TransitMode::NationalRail, 0, vec![a, z]);
    let slow = b.add_route("Slow", TransitMode::NationalRail, 1, vec![a_slow, z]);
    for start in (355..=595).step_by(30) {
        let times = vec![start, start + 20];
        b.add_trip(fast, AM, NO_DELAY_PROFILE, times.clone(), times);
    }
    b.add_trip(slow, AM, NO_DELAY_PROFILE, vec![470, 540], vec![470, 540]);
    (b.build().unwrap(), [a, a_slow, z])
}

#[test]
fn a_slow_train_does_not_make_a_half_hourly_one_look_frequent() {
    let (timetable, [a, a_slow, z]) = half_hourly();
    for board in [a, a_slow] {
        assert_eq!(
            ride_frequency(&timetable, AM, board, z, 475),
            Some(RideFrequency {
                per_hour: 2,
                gaps_mins: vec![30, 30],
            })
        );
    }
    assert_eq!(lost(&timetable, AM, a, 475, 498, &[(z, 3)], 4), Some(30));
}

#[test]
fn nothing_is_said_where_the_snapshot_may_lack_trips() {
    let (timetable, [a, _, z]) = half_hourly();
    // The hour must be from 06:00 to 10:00, with a service at both ends.
    assert_eq!(ride_frequency(&timetable, AM, a, z, 385), None);
    assert_eq!(ride_frequency(&timetable, AM, a, z, 389), None);
    assert!(ride_frequency(&timetable, AM, a, z, 415).is_some());
    assert!(ride_frequency(&timetable, AM, a, z, 565).is_some());
    assert_eq!(ride_frequency(&timetable, AM, a, z, 571), None);
    // Missing the 09:25 means arriving at 10:15, and missing the 08:55 at
    // 09:45, plus the walk.
    assert_eq!(lost(&timetable, AM, a, 565, 585, &[(z, 0)], 4), None);
    assert_eq!(lost(&timetable, AM, a, 535, 570, &[(z, 15)], 4), Some(30));
    assert_eq!(lost(&timetable, AM, a, 535, 571, &[(z, 16)], 4), None);
    assert_eq!(lost(&timetable, AM, a, 355, 375, &[(z, 0)], 4), None);
    // Late on Saturday, the figures would not be for a commute.
    let late = WINDOW_SATURDAY_LATE;
    assert_eq!(ride_frequency(&timetable, late, a, z, 475), None);
    assert_eq!(lost(&timetable, late, a, 475, 495, &[(z, 0)], 4), None);
}

#[test]
fn searches_that_allow_more_trains_cover_the_same_hours() {
    for (window, start, end) in [
        (WINDOW_WEEKDAY_AM, 360, 600),
        (WINDOW_WEEKDAY_PM, 960, 1350),
    ] {
        let more = window << 4;
        let mut b = TimetableBuilder::new();
        let [a, z] = ["A", "Z"].map(|name| b.add_stop(name));
        let route = b.add_route("Line", TransitMode::NationalRail, 0, vec![a, z]);
        // Let only the wider search use every other train.
        for (i, dep) in (start..=end + 60).step_by(15).enumerate() {
            let windows = if i % 2 == 0 { window | more } else { more };
            let times = vec![dep, dep + 10];
            b.add_trip(route, windows, NO_DELAY_PROFILE, times.clone(), times);
        }
        let timetable = b.build().unwrap();
        for (mask, gap) in [(window, 30), (more, 15)] {
            let found = ride_frequency(&timetable, mask, a, z, start + 120).unwrap();
            assert!(found.gaps_mins.iter().all(|&mins| mins == gap), "{found:?}");
            for departure in [start + 120, end - 60] {
                let shown = departure + 10;
                let missed = lost(&timetable, mask, a, departure, shown, &[(z, 0)], 4);
                assert_eq!(missed, Some(gap));
            }
            let is_known = |mins| ride_frequency(&timetable, mask, a, z, mins).is_some();
            assert!(!is_known(start + 5) && is_known(end - 30) && !is_known(end - 25));
            let after_end = lost(&timetable, mask, a, end - 10, end, &[(z, 0)], 4);
            assert_eq!(after_end, None);
        }
    }
}

#[test]
fn stops_that_share_a_name_need_a_footpath_to_be_one_station() {
    let mut b = TimetableBuilder::new();
    let near = b.add_stop("High Street (Bus)");
    let far = b.add_stop("High Street (Bus)");
    let z = b.add_stop("Z (Bus)");
    for (id, stop, offset) in [(0, near, 0), (1, far, 10)] {
        let route = b.add_route(format!("{id}"), TransitMode::Bus, id, vec![stop, z]);
        for start in (400..=560).step_by(20) {
            let times = vec![start + offset, start + offset + 5];
            b.add_trip(route, AM, NO_DELAY_PROFILE, times.clone(), times);
        }
    }
    let gaps = ride_frequency(&b.build().unwrap(), AM, near, z, 480)
        .unwrap()
        .gaps_mins;
    assert!(gaps.iter().all(|&gap| gap == 20), "{gaps:?}");
}
