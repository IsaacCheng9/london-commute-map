//! How often a ride leaves, and what missing it costs.
//!
//! Both answers follow the timetable alone. They are `None` where the snapshot
//! may lack trips, as it keeps only those running in a few time windows.

use crate::snapshot::{NOT_SERVED, Timetable, WINDOW_WEEKDAY_AM, WINDOW_WEEKDAY_PM};

/// Minutes looked at on each side of a departure.
const HALF_HOUR: u16 = 30;

/// Services around a departure that go from its station to where the rider
/// gets off, on any line, leaving out those that a later one overtakes.
#[derive(Debug, PartialEq, Eq)]
pub struct RideFrequency {
    /// Services from 30 minutes before the departure until 30 minutes after.
    pub per_hour: u16,
    /// Every gap between services that falls at least partly in that hour.
    pub gaps_mins: Vec<u16>,
}

/// Return the first and last minute when the snapshot has every departure.
///
/// Match `WINDOWS` in the pipeline's `timetable.py`. The upper four bits stand
/// for the same windows as the lower four, with more trains allowed.
const fn covered_mins(window_mask: u8) -> Option<(u16, u16)> {
    match window_mask & 0xF | window_mask >> 4 {
        WINDOW_WEEKDAY_AM => Some((6 * 60, 10 * 60)),
        WINDOW_WEEKDAY_PM => Some((16 * 60, 22 * 60 + 30)),
        _ => None,
    }
}

/// Drop the line that ends a platform's name, as in `Bank (Central)`.
fn station_name(timetable: &Timetable, stop: u16) -> &str {
    let name = timetable.stop_name(usize::from(stop));
    match name.rsplit_once(" (") {
        Some((station, _)) if name.ends_with(')') => station,
        _ => name,
    }
}

/// List a stop with the other platforms of its station.
///
/// Need a footpath as well as the name, because bus stops far apart can share
/// a name.
fn station_stops(timetable: &Timetable, stop: u16) -> Vec<u16> {
    let name = station_name(timetable, stop);
    let (nearby, _) = timetable.transfers_from(usize::from(stop));
    let platforms = nearby
        .iter()
        .copied()
        .filter(|&other| other != stop && station_name(timetable, other) == name);
    std::iter::once(stop).chain(platforms).collect()
}

/// Find how often a ride leaves around `departure_mins`.
///
/// Return `None` unless the whole hour is covered, with a service at or beyond
/// each end of it, as the gap there would otherwise be unknown.
pub fn ride_frequency(
    timetable: &Timetable,
    window_mask: u8,
    board_stop: u16,
    alight_stop: u16,
    departure_mins: u16,
) -> Option<RideFrequency> {
    let (first, last) = covered_mins(window_mask)?;
    let from = departure_mins.checked_sub(HALF_HOUR)?;
    let to = departure_mins + HALF_HOUR;
    let alight_stops = station_stops(timetable, alight_stop);
    let mut rides = Vec::new();
    for board in station_stops(timetable, board_stop) {
        for &route in timetable.routes_at_stop(usize::from(board)) {
            let route = usize::from(route);
            let stops = timetable.stops_of_route(route);
            for trip in timetable.trips_of_route(route) {
                if timetable.trip_window_mask[trip] & window_mask == 0 {
                    continue;
                }
                let base = timetable.trip_stop_time_range(trip).start;
                for (pos, &stop) in stops.iter().enumerate() {
                    if stop != board {
                        continue;
                    }
                    let dep = timetable.departure_min(base + pos);
                    if !(first..=last).contains(&dep) {
                        continue;
                    }
                    let arrival = (pos + 1..stops.len())
                        .filter(|&end| alight_stops.contains(&stops[end]))
                        .map(|end| timetable.arrival_min(base + end))
                        .filter(|&arrival| arrival != NOT_SERVED)
                        .min();
                    rides.extend(arrival.map(|arrival| (dep, arrival)));
                }
            }
        }
    }
    // Go back from the last, keeping only those that arrive before every later
    // one. Of those leaving together, look at the fastest first.
    rides.sort_unstable_by_key(|&(dep, arrival)| (std::cmp::Reverse(dep), arrival));
    let mut earliest = u16::MAX;
    rides.retain(|&(_, arrival)| {
        let useful = arrival < earliest;
        earliest = earliest.min(arrival);
        useful
    });
    let mut times: Vec<u16> = rides.into_iter().map(|(dep, _)| dep).collect();
    times.reverse();

    let start = times.iter().rposition(|&dep| dep <= from)?;
    let end = times.iter().position(|&dep| dep >= to)?;
    Some(RideFrequency {
        per_hour: times.iter().filter(|dep| (from..to).contains(dep)).count() as u16,
        gaps_mins: times[start..=end].windows(2).map(|w| w[1] - w[0]).collect(),
    })
}

/// Find how much later than `arrival_mins`, when the journey shown ends, a rider
/// who just misses one of its departures would arrive.
///
/// `arrive_from` finds the earliest end of the journey, by any route, for
/// someone on the platform at a time. Ask for a minute after the departure.
/// Return zero if another route still arrives by the time shown, as the
/// shortest journey isn't always the first to arrive.
///
/// Return `None` if the later end is after the covered time, because a trip
/// that the snapshot lacks could then be faster.
pub fn mins_lost<E>(
    window_mask: u8,
    departure_mins: u16,
    arrival_mins: u16,
    arrive_from: impl FnOnce(u16) -> Result<u16, E>,
) -> Result<Option<u16>, E> {
    let Some((first, last)) = covered_mins(window_mask) else {
        return Ok(None);
    };
    if departure_mins < first {
        return Ok(None);
    }
    let missed = arrive_from(departure_mins + 1)?;
    Ok((missed <= last).then(|| missed.saturating_sub(arrival_mins)))
}
