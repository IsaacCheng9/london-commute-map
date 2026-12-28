//! Flat `Vec`-indexed Forward-RAPTOR and Reverse-RAPTOR routing engine.
//!
//! Supports both Arrive-By (Reverse-RAPTOR) and Depart-After (Forward-RAPTOR)
//! queries, per-draw trip cancellations and delays (without assuming FIFO trip
//! order after perturbation), midnight rollover times, and parent-pointer
//! journey reconstruction.

use std::fmt;

use crate::snapshot::{DelayTable, NO_DELAY_PROFILE, NOT_SERVED, Timetable, TransitMode};

/// Sentinel duration or timestamp indicating a stop or hex is unreachable.
pub const UNREACHABLE: u16 = u16::MAX;
/// Sentinel in [`TripPerturbation`] indicating a trip is cancelled in a draw.
pub const TRIP_CANCELLED: u16 = u16::MAX;
/// Default maximum number of transit rounds (legs) explored by RAPTOR.
pub const DEFAULT_MAX_ROUNDS: u8 = 4;

/// Routing query direction.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub enum QueryMode {
    /// Reverse-RAPTOR: find the latest departure from every origin stop that
    /// reaches a target destination stop on or before `time_mins`.
    ArriveBy,
    /// Forward-RAPTOR: find the earliest arrival at every destination stop
    /// departing a target origin stop on or after `time_mins`.
    DepartAfter,
}

impl QueryMode {
    /// Converts a raw numeric mode (`0 = ArriveBy`, `1 = DepartAfter`).
    pub fn from_u8(value: u8) -> Result<Self, QueryError> {
        match value {
            0 => Ok(Self::ArriveBy),
            1 => Ok(Self::DepartAfter),
            other => Err(QueryError::InvalidQueryMode { mode: other }),
        }
    }
}

/// Errors returned when validating query inputs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QueryError {
    EmptyTargetStops,
    StopOutOfBounds { stop_id: u16, num_stops: usize },
    HexOutOfBounds { hex_index: usize, num_hexes: usize },
    InvalidQueryMode { mode: u8 },
    PinLengthMismatch { left_len: usize, right_len: usize },
    InvalidPerturbationLength { expected: usize, actual: usize },
}

impl fmt::Display for QueryError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyTargetStops => f.write_str("query must specify at least one target stop"),
            Self::StopOutOfBounds { stop_id, num_stops } => {
                write!(
                    f,
                    "target stop {stop_id} out of bounds (num_stops = {num_stops})"
                )
            }
            Self::HexOutOfBounds {
                hex_index,
                num_hexes,
            } => write!(
                f,
                "hex index {hex_index} out of bounds (num_hexes = {num_hexes})"
            ),
            Self::InvalidQueryMode { mode } => {
                write!(
                    f,
                    "invalid query mode {mode} (expected 0=ArriveBy or 1=DepartAfter)"
                )
            }
            Self::PinLengthMismatch {
                left_len,
                right_len,
            } => write!(
                f,
                "dual-pin hex array length mismatch: {left_len} != {right_len}"
            ),
            Self::InvalidPerturbationLength { expected, actual } => write!(
                f,
                "trip perturbation length mismatch: expected {expected}, got {actual}"
            ),
        }
    }
}

impl std::error::Error for QueryError {}

/// Parameters for a single RAPTOR query.
#[derive(Debug, Clone, Copy)]
pub struct RaptorQuery<'a> {
    pub target_stops: &'a [u16],
    pub mode: QueryMode,
    pub time_mins: u16,
    pub max_rounds: u8,
    pub window_mask: u8,
}

impl<'a> RaptorQuery<'a> {
    /// Creates an Arrive-By (Reverse-RAPTOR) query with default max rounds.
    pub const fn arrive_by(target_stops: &'a [u16], arrival_mins: u16, window_mask: u8) -> Self {
        Self {
            target_stops,
            mode: QueryMode::ArriveBy,
            time_mins: arrival_mins,
            max_rounds: DEFAULT_MAX_ROUNDS,
            window_mask,
        }
    }

    /// Creates a Depart-After (Forward-RAPTOR) query with default max rounds.
    pub const fn depart_after(target_stops: &'a [u16], depart_mins: u16, window_mask: u8) -> Self {
        Self {
            target_stops,
            mode: QueryMode::DepartAfter,
            time_mins: depart_mins,
            max_rounds: DEFAULT_MAX_ROUNDS,
            window_mask,
        }
    }

    /// Validates target stops against `timetable`.
    pub fn validate(&self, timetable: &Timetable) -> Result<(), QueryError> {
        if self.target_stops.is_empty() {
            return Err(QueryError::EmptyTargetStops);
        }
        let num_stops = timetable.num_stops();
        for &stop_id in self.target_stops {
            if usize::from(stop_id) >= num_stops {
                return Err(QueryError::StopOutOfBounds { stop_id, num_stops });
            }
        }
        Ok(())
    }
}

/// Per-trip delay or cancellation state for a single Monte Carlo draw.
///
/// Each entry is either [`TRIP_CANCELLED`] or a non-negative delay in minutes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TripPerturbation {
    pub trip_delay_mins: Vec<u16>,
}

impl TripPerturbation {
    /// Creates an unperturbed (zero-delay, zero-cancellation) state for `num_trips`.
    pub fn unperturbed(num_trips: usize) -> Self {
        Self {
            trip_delay_mins: vec![0; num_trips],
        }
    }
}

/// Transit or seed parent pointer recorded during a single RAPTOR run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TransitParent {
    None,
    Seed,
    Transit {
        route_id: u16,
        trip_id: u32,
        board_stop: u16,
        alight_stop: u16,
        dep_mins: u16,
        arr_mins: u16,
    },
}

/// Footpath transfer parent recorded during same-round footpath relaxation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct TransferParent {
    pub(crate) peer_stop: u16,
    pub(crate) walk_mins: u8,
}

/// Leg type in a reconstructed journey.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub enum LegKind {
    Transit,
    Transfer,
}

/// Single leg of a reconstructed journey for explainability.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct JourneyLeg {
    pub kind: LegKind,
    pub route_name: Option<String>,
    pub mode: Option<TransitMode>,
    pub from_stop_id: u16,
    pub from_stop_name: String,
    pub to_stop_id: u16,
    pub to_stop_name: String,
    pub departure_mins: Option<u16>,
    pub arrival_mins: Option<u16>,
    pub duration_mins: u16,
    pub delay_profile_id: Option<u16>,
    pub p_cancel_bps: u16,
    pub p50_delay_s: i16,
    pub p90_delay_s: i16,
}

/// Full result of a RAPTOR run with parent pointers enabled.
#[derive(Debug, Clone)]
pub struct RaptorResult {
    pub mode: QueryMode,
    pub time_mins: u16,
    pub max_rounds: u8,
    /// Optimal arrival (Forward) or latest departure (Reverse) timestamp per stop.
    pub best_times: Vec<u16>,
    /// Optimal transit duration per stop (`UNREACHABLE` if unreachable).
    pub durations: Vec<u16>,
    best_round: Vec<u8>,
    transit_parents: Vec<TransitParent>,
    transfer_parents: Vec<Option<TransferParent>>,
    num_stops: usize,
}

impl RaptorResult {
    /// Reconstructs the chronological sequence of legs for `stop_id`.
    ///
    /// - For [`QueryMode::ArriveBy`], `stop_id` is the origin stop and legs run
    ///   from `stop_id` to the reached target destination stop.
    /// - For [`QueryMode::DepartAfter`], `stop_id` is the destination stop and
    ///   legs run from the target origin stop to `stop_id`.
    pub fn reconstruct_legs(
        &self,
        stop_id: u16,
        timetable: &Timetable,
        delays: &DelayTable,
    ) -> Vec<JourneyLeg> {
        let stop_idx = usize::from(stop_id);
        if stop_idx >= self.num_stops || self.durations[stop_idx] == UNREACHABLE {
            return Vec::new();
        }

        let mut legs = Vec::new();
        let mut round = usize::from(self.best_round[stop_idx]);
        let mut current = stop_id;
        let max_steps = usize::from(self.max_rounds) + 1;

        for _ in 0..max_steps {
            let slot = round * self.num_stops + usize::from(current);
            if let Some(TransferParent {
                peer_stop,
                walk_mins,
            }) = self.transfer_parents[slot]
            {
                let (from_stop, to_stop) = match self.mode {
                    QueryMode::ArriveBy => (current, peer_stop),
                    QueryMode::DepartAfter => (peer_stop, current),
                };
                legs.push(JourneyLeg {
                    kind: LegKind::Transfer,
                    route_name: None,
                    mode: None,
                    from_stop_id: from_stop,
                    from_stop_name: timetable.stop_name(usize::from(from_stop)).to_owned(),
                    to_stop_id: to_stop,
                    to_stop_name: timetable.stop_name(usize::from(to_stop)).to_owned(),
                    departure_mins: None,
                    arrival_mins: None,
                    duration_mins: u16::from(walk_mins),
                    delay_profile_id: None,
                    p_cancel_bps: 0,
                    p50_delay_s: 0,
                    p90_delay_s: 0,
                });
                current = peer_stop;
            }

            // Always resolve `current` strictly from `transit_parents` after
            // any same-round transfer so footpaths never chain within a round.
            let transit_slot = round * self.num_stops + usize::from(current);
            match self.transit_parents[transit_slot] {
                TransitParent::None | TransitParent::Seed => break,
                TransitParent::Transit {
                    route_id,
                    trip_id,
                    board_stop,
                    alight_stop,
                    dep_mins,
                    arr_mins,
                } => {
                    let profile_raw = timetable.trip_delay_profile_id[trip_id as usize];
                    let (delay_profile_id, p_cancel_bps, p50_delay_s, p90_delay_s) = if profile_raw
                        == NO_DELAY_PROFILE
                        || usize::from(profile_raw) >= delays.num_profiles()
                    {
                        (None, 0, 0, 0)
                    } else {
                        let pid = usize::from(profile_raw);
                        (
                            Some(profile_raw),
                            delays.p_cancel_bps[pid],
                            delays.p50_delay_s(pid),
                            delays.p90_delay_s(pid),
                        )
                    };
                    legs.push(JourneyLeg {
                        kind: LegKind::Transit,
                        route_name: Some(timetable.route_name(usize::from(route_id)).to_owned()),
                        mode: Some(timetable.route_transit_mode(usize::from(route_id))),
                        from_stop_id: board_stop,
                        from_stop_name: timetable.stop_name(usize::from(board_stop)).to_owned(),
                        to_stop_id: alight_stop,
                        to_stop_name: timetable.stop_name(usize::from(alight_stop)).to_owned(),
                        departure_mins: Some(dep_mins),
                        arrival_mins: Some(arr_mins),
                        duration_mins: arr_mins.saturating_sub(dep_mins),
                        delay_profile_id,
                        p_cancel_bps,
                        p50_delay_s,
                        p90_delay_s,
                    });
                    if round == 0 {
                        break;
                    }
                    let next_stop = match self.mode {
                        QueryMode::ArriveBy => alight_stop,
                        QueryMode::DepartAfter => board_stop,
                    };
                    // Jump to the latest prior round where `next_stop` was improved.
                    let mut next_round = None;
                    for r in (0..round).rev() {
                        let prior_slot = r * self.num_stops + usize::from(next_stop);
                        if self.transfer_parents[prior_slot].is_some()
                            || !matches!(self.transit_parents[prior_slot], TransitParent::None)
                        {
                            next_round = Some(r);
                            break;
                        }
                    }
                    let Some(r) = next_round else {
                        break;
                    };
                    round = r;
                    current = next_stop;
                }
            }
        }

        if self.mode == QueryMode::DepartAfter {
            legs.reverse();
        }
        legs
    }
}

/// Reusable scratch buffers for zero-allocation RAPTOR execution across Monte Carlo draws.
#[derive(Debug, Clone)]
pub struct RaptorScratch {
    best: Vec<u16>,
    prev_round: Vec<u16>,
    curr_round: Vec<u16>,
    marked_stops: Vec<u16>,
    next_marked: Vec<u16>,
    transit_updates: Vec<(u16, u16)>,
    prev_stop_mark_gen: Vec<u32>,
    curr_stop_mark_gen: Vec<u32>,
    route_touch_gen: Vec<u32>,
    touched_routes: Vec<u16>,
    gen_counter: u32,
}

impl RaptorScratch {
    /// Allocates scratch buffers sized for `timetable`.
    pub fn new(timetable: &Timetable) -> Self {
        let num_stops = timetable.num_stops();
        let num_routes = timetable.num_routes();
        Self {
            best: vec![UNREACHABLE; num_stops],
            prev_round: vec![UNREACHABLE; num_stops],
            curr_round: vec![UNREACHABLE; num_stops],
            marked_stops: Vec::with_capacity(num_stops),
            next_marked: Vec::with_capacity(num_stops),
            transit_updates: Vec::with_capacity(num_stops),
            prev_stop_mark_gen: vec![0; num_stops],
            curr_stop_mark_gen: vec![0; num_stops],
            route_touch_gen: vec![0; num_routes],
            touched_routes: Vec::with_capacity(num_routes),
            gen_counter: 0,
        }
    }

    fn ensure_capacity(&mut self, num_stops: usize, num_routes: usize) {
        if self.best.len() != num_stops {
            self.best.resize(num_stops, UNREACHABLE);
            self.prev_round.resize(num_stops, UNREACHABLE);
            self.curr_round.resize(num_stops, UNREACHABLE);
            self.prev_stop_mark_gen.resize(num_stops, 0);
            self.curr_stop_mark_gen.resize(num_stops, 0);
        }
        if self.route_touch_gen.len() != num_routes {
            self.route_touch_gen.resize(num_routes, 0);
        }
    }

    fn reset_generations_if_needed(&mut self, max_rounds: u8) {
        // Reserve 1 generation for round 0 plus 2 per transit round so
        // `gen_counter` cannot wrap while `prev_stop_mark_gen` is live.
        let needed = 1u32 + 2u32 * u32::from(max_rounds);
        if self.gen_counter > u32::MAX - needed {
            self.prev_stop_mark_gen.fill(0);
            self.curr_stop_mark_gen.fill(0);
            self.route_touch_gen.fill(0);
            self.gen_counter = 0;
        }
    }

    fn next_generation(&mut self) -> u32 {
        self.gen_counter = self.gen_counter.wrapping_add(1);
        if self.gen_counter == 0 {
            self.prev_stop_mark_gen.fill(0);
            self.curr_stop_mark_gen.fill(0);
            self.route_touch_gen.fill(0);
            self.gen_counter = 1;
        }
        self.gen_counter
    }
}

struct ParentTracker<'a> {
    transit_parents: &'a mut [TransitParent],
    transfer_parents: &'a mut [Option<TransferParent>],
    best_round: &'a mut [u8],
}

/// Runs a full RAPTOR query with parent tracking enabled (for scheduled baseline
/// and journey explainability).
pub fn run_raptor(
    timetable: &Timetable,
    query: &RaptorQuery<'_>,
    perturbation: Option<&[u16]>,
) -> Result<RaptorResult, QueryError> {
    query.validate(timetable)?;
    if let Some(delays) = perturbation
        && delays.len() != timetable.num_trips()
    {
        return Err(QueryError::InvalidPerturbationLength {
            expected: timetable.num_trips(),
            actual: delays.len(),
        });
    }

    let num_stops = timetable.num_stops();
    let rounds_total = usize::from(query.max_rounds) + 1;
    let mut scratch = RaptorScratch::new(timetable);
    let mut transit_parents = vec![TransitParent::None; rounds_total * num_stops];
    let mut transfer_parents = vec![None; rounds_total * num_stops];
    let mut best_round = vec![0u8; num_stops];
    let mut durations = vec![UNREACHABLE; num_stops];

    let mut tracker = ParentTracker {
        transit_parents: &mut transit_parents,
        transfer_parents: &mut transfer_parents,
        best_round: &mut best_round,
    };
    run_raptor_core(
        timetable,
        query,
        perturbation,
        &mut scratch,
        Some(&mut tracker),
        &mut durations,
    );

    Ok(RaptorResult {
        mode: query.mode,
        time_mins: query.time_mins,
        max_rounds: query.max_rounds,
        best_times: scratch.best,
        durations,
        best_round,
        transit_parents,
        transfer_parents,
        num_stops,
    })
}

/// Runs a fast, zero-allocation RAPTOR pass writing per-stop durations into `out_durations`.
pub fn run_raptor_durations_into(
    timetable: &Timetable,
    query: &RaptorQuery<'_>,
    perturbation: Option<&[u16]>,
    scratch: &mut RaptorScratch,
    out_durations: &mut [u16],
) -> Result<(), QueryError> {
    query.validate(timetable)?;
    if let Some(delays) = perturbation
        && delays.len() != timetable.num_trips()
    {
        return Err(QueryError::InvalidPerturbationLength {
            expected: timetable.num_trips(),
            actual: delays.len(),
        });
    }
    debug_assert_eq!(out_durations.len(), timetable.num_stops());
    run_raptor_core(timetable, query, perturbation, scratch, None, out_durations);
    Ok(())
}

fn run_raptor_core(
    timetable: &Timetable,
    query: &RaptorQuery<'_>,
    perturbation: Option<&[u16]>,
    scratch: &mut RaptorScratch,
    mut parent_state: Option<&mut ParentTracker<'_>>,
    out_durations: &mut [u16],
) {
    let num_stops = timetable.num_stops();
    let num_routes = timetable.num_routes();
    scratch.ensure_capacity(num_stops, num_routes);
    scratch.reset_generations_if_needed(query.max_rounds);

    scratch.best.fill(UNREACHABLE);
    scratch.prev_round.fill(UNREACHABLE);
    scratch.curr_round.fill(UNREACHABLE);
    scratch.marked_stops.clear();
    scratch.next_marked.clear();
    scratch.transit_updates.clear();

    // Round 0: seed target stops and relax initial footpaths.
    let mut prev_mark_gen = scratch.next_generation();
    for &stop_id in query.target_stops {
        let s = usize::from(stop_id);
        scratch.best[s] = query.time_mins;
        scratch.curr_round[s] = query.time_mins;
        if scratch.prev_stop_mark_gen[s] != prev_mark_gen {
            scratch.prev_stop_mark_gen[s] = prev_mark_gen;
            scratch.marked_stops.push(stop_id);
            scratch.transit_updates.push((stop_id, query.time_mins));
        }
        if let Some(tracker) = parent_state.as_deref_mut() {
            tracker.transit_parents[s] = TransitParent::Seed;
            tracker.transfer_parents[s] = None;
            tracker.best_round[s] = 0;
        }
    }

    relax_footpaths(
        timetable,
        query.mode,
        0,
        prev_mark_gen,
        &scratch.transit_updates,
        &mut scratch.best,
        &mut scratch.curr_round,
        &mut scratch.prev_stop_mark_gen,
        &mut scratch.marked_stops,
        parent_state.as_deref_mut(),
    );

    scratch.prev_round.copy_from_slice(&scratch.curr_round);

    // Transit rounds 1..=max_rounds.
    for round in 1..=query.max_rounds {
        if scratch.marked_stops.is_empty() {
            break;
        }

        // Collect all routes serving any stop marked in the previous round.
        let route_gen = scratch.next_generation();
        scratch.touched_routes.clear();
        for &stop_id in &scratch.marked_stops {
            for &route_id in timetable.routes_at_stop(usize::from(stop_id)) {
                let r = usize::from(route_id);
                if scratch.route_touch_gen[r] != route_gen {
                    scratch.route_touch_gen[r] = route_gen;
                    scratch.touched_routes.push(route_id);
                }
            }
        }

        let curr_mark_gen = scratch.next_generation();
        scratch.next_marked.clear();
        let round_offset = usize::from(round) * num_stops;

        for route_idx in 0..scratch.touched_routes.len() {
            let route_id = scratch.touched_routes[route_idx];
            let r = usize::from(route_id);
            let route_stops = timetable.stops_of_route(r);
            if route_stops.len() < 2 {
                continue;
            }

            match query.mode {
                QueryMode::ArriveBy => {
                    // Find the latest stop position on this route marked in the previous round.
                    let Some(latest_pos) = route_stops.iter().rposition(|&s| {
                        scratch.prev_stop_mark_gen[usize::from(s)] == prev_mark_gen
                    }) else {
                        continue;
                    };
                    if latest_pos == 0 {
                        continue;
                    }

                    // Scan every active trip independently so delay-induced trip
                    // reordering never misses an optimal journey.
                    for trip_id in timetable.trips_of_route(r) {
                        if (timetable.trip_window_mask[trip_id] & query.window_mask) == 0 {
                            continue;
                        }
                        let delay = perturbation.map_or(0, |d| d[trip_id]);
                        if delay == TRIP_CANCELLED {
                            continue;
                        }
                        let (arrs, deps) = timetable.trip_stop_times(trip_id);
                        let mut alight_pos: Option<usize> = None;
                        let mut alight_arr: u16 = 0;

                        for pos in (0..=latest_pos).rev() {
                            let stop_u16 = route_stops[pos];
                            let stop = usize::from(stop_u16);

                            if let Some(ap) = alight_pos {
                                let sched_dep = deps[pos];
                                if sched_dep != NOT_SERVED && sched_dep <= query.time_mins {
                                    let current_best = scratch.best[stop];
                                    if current_best == UNREACHABLE || sched_dep > current_best {
                                        scratch.best[stop] = sched_dep;
                                        scratch.curr_round[stop] = sched_dep;
                                        if scratch.curr_stop_mark_gen[stop] != curr_mark_gen {
                                            scratch.curr_stop_mark_gen[stop] = curr_mark_gen;
                                            scratch.next_marked.push(stop_u16);
                                        }
                                        if let Some(tracker) = parent_state.as_deref_mut() {
                                            tracker.transit_parents[round_offset + stop] =
                                                TransitParent::Transit {
                                                    route_id,
                                                    trip_id: trip_id as u32,
                                                    board_stop: stop_u16,
                                                    alight_stop: route_stops[ap],
                                                    dep_mins: sched_dep,
                                                    arr_mins: alight_arr,
                                                };
                                            tracker.transfer_parents[round_offset + stop] = None;
                                            tracker.best_round[stop] = round;
                                        }
                                    }
                                }
                            }

                            if alight_pos.is_none() {
                                let limit = scratch.prev_round[stop];
                                let raw_arr = arrs[pos];
                                if limit != UNREACHABLE && raw_arr != NOT_SERVED {
                                    let eff_arr = raw_arr.saturating_add(delay);
                                    if eff_arr < UNREACHABLE && eff_arr <= limit {
                                        alight_pos = Some(pos);
                                        alight_arr = eff_arr;
                                    }
                                }
                            }
                        }
                    }
                }
                QueryMode::DepartAfter => {
                    // Find the earliest stop position on this route marked in the previous round.
                    let Some(earliest_pos) = route_stops
                        .iter()
                        .position(|&s| scratch.prev_stop_mark_gen[usize::from(s)] == prev_mark_gen)
                    else {
                        continue;
                    };
                    if earliest_pos + 1 >= route_stops.len() {
                        continue;
                    }

                    // Scan every active trip independently so delay-induced trip
                    // reordering never misses an optimal journey.
                    for trip_id in timetable.trips_of_route(r) {
                        if (timetable.trip_window_mask[trip_id] & query.window_mask) == 0 {
                            continue;
                        }
                        let delay = perturbation.map_or(0, |d| d[trip_id]);
                        if delay == TRIP_CANCELLED {
                            continue;
                        }
                        let (arrs, deps) = timetable.trip_stop_times(trip_id);
                        let mut board_pos: Option<usize> = None;
                        let mut board_dep: u16 = 0;

                        for pos in earliest_pos..route_stops.len() {
                            let stop_u16 = route_stops[pos];
                            let stop = usize::from(stop_u16);

                            if let Some(bp) = board_pos {
                                let raw_arr = arrs[pos];
                                if raw_arr != NOT_SERVED {
                                    let eff_arr = raw_arr.saturating_add(delay);
                                    if eff_arr < UNREACHABLE {
                                        let current_best = scratch.best[stop];
                                        if current_best == UNREACHABLE || eff_arr < current_best {
                                            scratch.best[stop] = eff_arr;
                                            scratch.curr_round[stop] = eff_arr;
                                            if scratch.curr_stop_mark_gen[stop] != curr_mark_gen {
                                                scratch.curr_stop_mark_gen[stop] = curr_mark_gen;
                                                scratch.next_marked.push(stop_u16);
                                            }
                                            if let Some(tracker) = parent_state.as_deref_mut() {
                                                tracker.transit_parents[round_offset + stop] =
                                                    TransitParent::Transit {
                                                        route_id,
                                                        trip_id: trip_id as u32,
                                                        board_stop: route_stops[bp],
                                                        alight_stop: stop_u16,
                                                        dep_mins: board_dep,
                                                        arr_mins: eff_arr,
                                                    };
                                                tracker.transfer_parents[round_offset + stop] =
                                                    None;
                                                tracker.best_round[stop] = round;
                                            }
                                        }
                                    }
                                }
                            }

                            if board_pos.is_none() {
                                let avail = scratch.prev_round[stop];
                                let raw_dep = deps[pos];
                                if avail != UNREACHABLE && raw_dep != NOT_SERVED {
                                    let eff_dep = raw_dep.saturating_add(delay);
                                    if eff_dep < UNREACHABLE && avail <= eff_dep {
                                        board_pos = Some(pos);
                                        board_dep = eff_dep;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        // Snapshot post-transit improvements so footpath relaxation cannot chain.
        scratch.transit_updates.clear();
        for &stop_id in &scratch.next_marked {
            scratch
                .transit_updates
                .push((stop_id, scratch.curr_round[usize::from(stop_id)]));
        }

        relax_footpaths(
            timetable,
            query.mode,
            round,
            curr_mark_gen,
            &scratch.transit_updates,
            &mut scratch.best,
            &mut scratch.curr_round,
            &mut scratch.curr_stop_mark_gen,
            &mut scratch.next_marked,
            parent_state.as_deref_mut(),
        );

        scratch.prev_round.copy_from_slice(&scratch.curr_round);
        std::mem::swap(&mut scratch.marked_stops, &mut scratch.next_marked);
        std::mem::swap(
            &mut scratch.prev_stop_mark_gen,
            &mut scratch.curr_stop_mark_gen,
        );
        prev_mark_gen = curr_mark_gen;
    }

    // Convert optimal timestamps to durations relative to query.time_mins.
    match query.mode {
        QueryMode::ArriveBy => {
            for (dst, &best_dep) in out_durations.iter_mut().zip(scratch.best.iter()) {
                *dst = if best_dep == UNREACHABLE || best_dep > query.time_mins {
                    UNREACHABLE
                } else {
                    query.time_mins - best_dep
                };
            }
        }
        QueryMode::DepartAfter => {
            for (dst, &best_arr) in out_durations.iter_mut().zip(scratch.best.iter()) {
                *dst = if best_arr == UNREACHABLE || best_arr < query.time_mins {
                    UNREACHABLE
                } else {
                    best_arr - query.time_mins
                };
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn relax_footpaths(
    timetable: &Timetable,
    mode: QueryMode,
    round: u8,
    mark_gen: u32,
    transit_updates: &[(u16, u16)],
    best: &mut [u16],
    curr_round: &mut [u16],
    stop_mark_gen: &mut [u32],
    marked_list: &mut Vec<u16>,
    mut parent_state: Option<&mut ParentTracker<'_>>,
) {
    let num_stops = timetable.num_stops();
    let round_offset = usize::from(round) * num_stops;

    match mode {
        QueryMode::ArriveBy => {
            for &(to_stop, arr_limit) in transit_updates {
                let (from_stops, walks) = timetable.transfers_to(usize::from(to_stop));
                for (&from_stop, &walk_mins) in from_stops.iter().zip(walks.iter()) {
                    let walk = u16::from(walk_mins);
                    if arr_limit < walk {
                        continue;
                    }
                    let cand = arr_limit - walk;
                    let f = usize::from(from_stop);
                    if best[f] == UNREACHABLE || cand > best[f] {
                        best[f] = cand;
                        curr_round[f] = cand;
                        if stop_mark_gen[f] != mark_gen {
                            stop_mark_gen[f] = mark_gen;
                            marked_list.push(from_stop);
                        }
                        if let Some(tracker) = parent_state.as_deref_mut() {
                            tracker.transfer_parents[round_offset + f] = Some(TransferParent {
                                peer_stop: to_stop,
                                walk_mins,
                            });
                            tracker.best_round[f] = round;
                        }
                    }
                }
            }
        }
        QueryMode::DepartAfter => {
            for &(from_stop, dep_time) in transit_updates {
                let (to_stops, walks) = timetable.transfers_from(usize::from(from_stop));
                for (&to_stop, &walk_mins) in to_stops.iter().zip(walks.iter()) {
                    let cand = dep_time.saturating_add(u16::from(walk_mins));
                    if cand == UNREACHABLE {
                        continue;
                    }
                    let t = usize::from(to_stop);
                    if best[t] == UNREACHABLE || cand < best[t] {
                        best[t] = cand;
                        curr_round[t] = cand;
                        if stop_mark_gen[t] != mark_gen {
                            stop_mark_gen[t] = mark_gen;
                            marked_list.push(to_stop);
                        }
                        if let Some(tracker) = parent_state.as_deref_mut() {
                            tracker.transfer_parents[round_offset + t] = Some(TransferParent {
                                peer_stop: from_stop,
                                walk_mins,
                            });
                            tracker.best_round[t] = round;
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fixtures::TimetableBuilder;
    use crate::snapshot::WINDOW_WEEKDAY_AM;

    #[test]
    fn scratch_generation_wraparound_stays_synchronized() {
        let mut b = TimetableBuilder::new();
        let a = b.add_stop("A");
        let b_stop = b.add_stop("B");
        let c = b.add_stop("C");
        let r1 = b.add_route("R1", TransitMode::Tube, 1, vec![a, b_stop]);
        b.add_trip(
            r1,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![480, 490],
            vec![480, 490],
        );
        let r2 = b.add_route("R2", TransitMode::Tube, 2, vec![b_stop, c]);
        b.add_trip(
            r2,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            vec![495, 505],
            vec![495, 505],
        );
        let tt = b.build().unwrap();

        let mut scratch = RaptorScratch::new(&tt);
        scratch.gen_counter = u32::MAX - 2;
        let mut durations = vec![UNREACHABLE; tt.num_stops()];
        let target = [a];
        let query = RaptorQuery::depart_after(&target, 480, WINDOW_WEEKDAY_AM);

        run_raptor_durations_into(&tt, &query, None, &mut scratch, &mut durations).unwrap();
        assert_eq!(durations[usize::from(a)], 0);
        assert_eq!(durations[usize::from(b_stop)], 10);
        assert_eq!(durations[usize::from(c)], 25);
    }
}
