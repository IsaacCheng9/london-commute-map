//! Flat `Vec`-indexed Forward-RAPTOR and Reverse-RAPTOR routing engine.
//!
//! Supports both Arrive-By (Reverse-RAPTOR) and Depart-After (Forward-RAPTOR)
//! queries, per-draw trip cancellations and delays (without assuming FIFO trip
//! order after perturbation), midnight rollover times, and parent-pointer
//! journey reconstruction.
//!
//! Trips and interchanges always use effective (delayed) times. Arrive-By
//! results additionally assume the traveller turns up for the scheduled
//! departure of their first trip, so a late first trip never shortens the
//! reported duration. Same-stop transit-to-transit interchanges enforce
//! minimum transfer buffers ([`SAME_STOP_RAIL_TRANSFER_MINS`] between
//! rail/tram routes, [`SAME_STOP_BUS_TRANSFER_MINS`] when either leg is a
//! surface-boarding mode such as `Bus` or `RiverBus`), whereas Round 0 target
//! seeding and explicit footpath transfers incur no extra buffer.

use std::fmt;

use crate::snapshot::{
    DelayTable, NO_DELAY_PROFILE, NOT_SERVED, SnapshotError, Timetable, TransitMode,
};

/// Sentinel duration or timestamp indicating a stop or hex is unreachable.
pub const UNREACHABLE: u16 = u16::MAX;
/// Sentinel in [`TripPerturbation`] indicating a trip is cancelled in a draw.
pub const TRIP_CANCELLED: u16 = u16::MAX;
/// Default maximum number of transit rounds (legs) explored by RAPTOR.
pub const DEFAULT_MAX_ROUNDS: u8 = 4;
/// Minimum same-stop transit-to-transit interchange buffer in minutes between
/// rail-like routes (`Tube`, `Elizabeth`, `Overground`, `Dlr`, `NationalRail`,
/// and `Tram`) sharing a stop.
pub const SAME_STOP_RAIL_TRANSFER_MINS: u16 = 1;
/// Minimum same-stop transit-to-transit interchange buffer in minutes when
/// either the arriving or connecting route uses surface/pier boarding (`Bus`
/// or `RiverBus`).
pub const SAME_STOP_BUS_TRANSFER_MINS: u16 = 3;

/// Returns whether `mode` uses the longer surface/pier boarding transfer
/// buffer ([`SAME_STOP_BUS_TRANSFER_MINS`], 3 min) rather than the rail/tram
/// buffer ([`SAME_STOP_RAIL_TRANSFER_MINS`], 1 min).
///
/// Buses and River Bus piers have boarding and queueing overhead at shared
/// stops, whereas Tube, Elizabeth line, Overground, DLR, National Rail, and
/// Tram use fixed-platform boarding.
#[inline]
const fn uses_surface_boarding_buffer(mode: TransitMode) -> bool {
    matches!(mode, TransitMode::Bus | TransitMode::RiverBus)
}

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

/// Errors returned when validating query inputs and buffers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QueryError {
    EmptyTargetStops,
    StopOutOfBounds { stop_id: u16, num_stops: usize },
    HexOutOfBounds { hex_index: usize, num_hexes: usize },
    InvalidQueryMode { mode: u8 },
    PinLengthMismatch { left_len: usize, right_len: usize },
    InvalidPerturbationLength { expected: usize, actual: usize },
    InvalidOutputLength { expected: usize, actual: usize },
    IncompatibleSnapshots(SnapshotError),
}

impl From<SnapshotError> for QueryError {
    fn from(err: SnapshotError) -> Self {
        Self::IncompatibleSnapshots(err)
    }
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
            Self::InvalidOutputLength { expected, actual } => write!(
                f,
                "output duration length mismatch: expected {expected}, got {actual}"
            ),
            Self::IncompatibleSnapshots(err) => write!(f, "incompatible snapshots: {err}"),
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

/// Channel through which a stop's label was reached, determining which
/// same-stop interchange buffer applies to a subsequent transit leg.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReachChannel {
    /// Round 0 target seed or explicit footpath transfer (0 min extra buffer).
    WalkOrSeed,
    /// Rail or tram transit leg (1 min buffer to rail/tram, 3 min to
    /// bus/river bus).
    RailTransit,
    /// Surface-boarding transit leg (`Bus` or `RiverBus`: 3 min buffer to
    /// any mode).
    BusTransit,
}

/// Transit-or-seed source at a transfer peer stop within the same round.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TransitSource {
    None,
    Seed,
    Rail,
    Bus,
}

/// Round and channel that supplied an effective connection limit at a stop.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ConnectSource {
    round: u8,
    channel: ReachChannel,
}

impl ConnectSource {
    const NONE: Self = Self {
        round: 0,
        channel: ReachChannel::WalkOrSeed,
    };
}

/// Parent of the best transit arrival or departure on one mode channel at a
/// stop in one round.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TransitParent {
    None,
    Transit {
        route_id: u16,
        trip_id: u32,
        board_stop: u16,
        alight_stop: u16,
        dep_mins: u16,
        arr_mins: u16,
        prev_round: u8,
        prev_channel: ReachChannel,
    },
}

/// Parent of the best `WalkOrSeed` time at a stop in one round.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WalkOrSeedParent {
    /// The `WalkOrSeed` channel did not improve in this round.
    None,
    /// Round 0 target stop seed.
    Seed,
    /// Walk to or from `peer_stop`, then follow `peer_source` at `peer_stop`
    /// in the same round so that footpaths never chain.
    Transfer {
        peer_stop: u16,
        walk_mins: u8,
        peer_source: TransitSource,
    },
}

/// Parent pointers for one set of [`Labels`], indexed by round then stop.
#[derive(Debug, Clone)]
struct ParentTables {
    walk_or_seed: Vec<WalkOrSeedParent>,
    rail_transit: Vec<TransitParent>,
    bus_transit: Vec<TransitParent>,
    best_round: Vec<u8>,
    best_channel: Vec<ReachChannel>,
    transit_source: Vec<TransitSource>,
}

impl ParentTables {
    fn new(num_stops: usize, max_rounds: u8) -> Self {
        let slots = (usize::from(max_rounds) + 1) * num_stops;
        Self {
            walk_or_seed: vec![WalkOrSeedParent::None; slots],
            rail_transit: vec![TransitParent::None; slots],
            bus_transit: vec![TransitParent::None; slots],
            best_round: vec![0; num_stops],
            best_channel: vec![ReachChannel::WalkOrSeed; num_stops],
            transit_source: vec![TransitSource::None; num_stops],
        }
    }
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
    /// Earliest effective arrival (Forward) or latest scheduled departure
    /// (Reverse) timestamp per stop.
    pub best_times: Vec<u16>,
    /// Optimal transit duration per stop (`UNREACHABLE` if unreachable).
    pub durations: Vec<u16>,
    routing_parents: ParentTables,
    /// Parents for the first leg of Arrive-By journeys, whose reported time
    /// uses the scheduled rather than the effective departure.
    reported_parents: Option<ParentTables>,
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
        let mut parents = self
            .reported_parents
            .as_ref()
            .unwrap_or(&self.routing_parents);
        let mut round = usize::from(parents.best_round[stop_idx]);
        let mut channel = parents.best_channel[stop_idx];
        let mut current = stop_id;
        let max_steps = usize::from(self.max_rounds) + 1;

        for _ in 0..max_steps {
            let transit_parent = match channel {
                ReachChannel::WalkOrSeed => {
                    let slot = round * self.num_stops + usize::from(current);
                    match parents.walk_or_seed[slot] {
                        WalkOrSeedParent::None | WalkOrSeedParent::Seed => break,
                        WalkOrSeedParent::Transfer {
                            peer_stop,
                            walk_mins,
                            peer_source,
                        } => {
                            let (from_stop, to_stop) = match self.mode {
                                QueryMode::ArriveBy => (current, peer_stop),
                                QueryMode::DepartAfter => (peer_stop, current),
                            };
                            legs.push(JourneyLeg {
                                kind: LegKind::Transfer,
                                route_name: None,
                                mode: None,
                                from_stop_id: from_stop,
                                from_stop_name: timetable
                                    .stop_name(usize::from(from_stop))
                                    .to_owned(),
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
                            // Resolve `current` strictly from its same-round transit
                            // parent so footpaths never chain within a round.
                            let peer_slot = round * self.num_stops + usize::from(current);
                            match peer_source {
                                TransitSource::None | TransitSource::Seed => break,
                                TransitSource::Rail => parents.rail_transit[peer_slot],
                                TransitSource::Bus => parents.bus_transit[peer_slot],
                            }
                        }
                    }
                }
                ReachChannel::RailTransit => {
                    let slot = round * self.num_stops + usize::from(current);
                    parents.rail_transit[slot]
                }
                ReachChannel::BusTransit => {
                    let slot = round * self.num_stops + usize::from(current);
                    parents.bus_transit[slot]
                }
            };

            match transit_parent {
                TransitParent::None => break,
                TransitParent::Transit {
                    route_id,
                    trip_id,
                    board_stop,
                    alight_stop,
                    dep_mins,
                    arr_mins,
                    prev_round,
                    prev_channel,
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
                    // Only the first leg can follow the scheduled departure. The
                    // rest follow the exact routing round and channel that
                    // satisfied the interchange buffer.
                    parents = &self.routing_parents;
                    round = usize::from(prev_round);
                    channel = prev_channel;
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

/// Return whether `candidate` beats `current` in the direction of `mode`.
///
/// Callers must ensure `candidate != UNREACHABLE`.
#[inline]
fn improves(mode: QueryMode, candidate: u16, current: u16) -> bool {
    current == UNREACHABLE
        || match mode {
            QueryMode::ArriveBy => candidate > current,
            QueryMode::DepartAfter => candidate < current,
        }
}

/// Return whether `candidate` is reachable and beats `current` in the
/// direction of `mode`.
#[inline]
fn improves_reachable(mode: QueryMode, candidate: u16, current: u16) -> bool {
    candidate != UNREACHABLE && improves(mode, candidate, current)
}

/// Shift `time_mins` by `buffer` minutes away from the connection point
/// (earlier for `ArriveBy`, later for `DepartAfter`), returning `UNREACHABLE`
/// on underflow, overflow, or `UNREACHABLE` input.
#[inline]
fn apply_buffer(mode: QueryMode, time_mins: u16, buffer: u16) -> u16 {
    if time_mins == UNREACHABLE {
        return UNREACHABLE;
    }
    match mode {
        QueryMode::ArriveBy => time_mins.checked_sub(buffer).unwrap_or(UNREACHABLE),
        QueryMode::DepartAfter => time_mins
            .checked_add(buffer)
            .filter(|&t| t < UNREACHABLE)
            .unwrap_or(UNREACHABLE),
    }
}

/// Best known times per stop, separating unbuffered walks/seeds from rail and
/// bus transit channels so same-stop interchange buffers never introduce
/// dominance errors.
///
/// A walk may only follow a trip or a target stop, never another walk. A
/// faster walk to a stop must therefore not hide the slower trip there that
/// can still precede an onward walk. Similarly, a faster buffered transit
/// arrival must not hide a slightly slower unbuffered footpath transfer (or a
/// rail arrival with a 1-min buffer must not be hidden by a bus arrival with a
/// 3-min buffer).
#[derive(Debug, Clone)]
struct Labels {
    best: Vec<u16>,
    walk_or_seed: Vec<u16>,
    rail_transit: Vec<u16>,
    bus_transit: Vec<u16>,
    transit: Vec<u16>,
    /// Round tag of the last `transit` improvement, used to queue each stop once.
    transit_round: Vec<u16>,
    transit_updates: Vec<u16>,
    /// Round tag of the last channel improvement, used to recompute limits once.
    channel_round: Vec<u16>,
    channel_updates: Vec<u16>,
    parents: Option<ParentTables>,
}

impl Labels {
    fn new(num_stops: usize) -> Self {
        Self {
            best: vec![UNREACHABLE; num_stops],
            walk_or_seed: vec![UNREACHABLE; num_stops],
            rail_transit: vec![UNREACHABLE; num_stops],
            bus_transit: vec![UNREACHABLE; num_stops],
            transit: vec![UNREACHABLE; num_stops],
            transit_round: vec![u16::MAX; num_stops],
            transit_updates: Vec::with_capacity(num_stops),
            channel_round: vec![u16::MAX; num_stops],
            channel_updates: Vec::with_capacity(num_stops),
            parents: None,
        }
    }

    /// Clear all times, then seed `target_stops` at `time_mins` in round 0.
    fn seed(&mut self, target_stops: &[u16], time_mins: u16) {
        self.best.fill(UNREACHABLE);
        self.walk_or_seed.fill(UNREACHABLE);
        self.rail_transit.fill(UNREACHABLE);
        self.bus_transit.fill(UNREACHABLE);
        self.transit.fill(UNREACHABLE);
        self.transit_round.fill(u16::MAX);
        self.channel_round.fill(u16::MAX);
        self.transit_updates.clear();
        self.channel_updates.clear();
        for &stop_id in target_stops {
            let stop = usize::from(stop_id);
            self.best[stop] = time_mins;
            self.walk_or_seed[stop] = time_mins;
            self.transit[stop] = time_mins;
            if self.transit_round[stop] != 0 {
                self.transit_round[stop] = 0;
                self.transit_updates.push(stop_id);
            }
            if self.channel_round[stop] != 0 {
                self.channel_round[stop] = 0;
                self.channel_updates.push(stop_id);
            }
            if let Some(parents) = &mut self.parents {
                parents.walk_or_seed[stop] = WalkOrSeedParent::Seed;
                parents.best_round[stop] = 0;
                parents.best_channel[stop] = ReachChannel::WalkOrSeed;
                parents.transit_source[stop] = TransitSource::Seed;
            }
        }
    }

    /// Record a trip reaching `stop_id` on either the rail/tram or
    /// surface-boarding (`Bus` / `RiverBus`) channel.
    #[inline]
    fn offer_transit(
        &mut self,
        mode: QueryMode,
        round: u8,
        stop_id: u16,
        is_surface_boarding: bool,
        time_mins: u16,
        parent: impl FnOnce() -> TransitParent,
    ) {
        let stop = usize::from(stop_id);
        let channel_best = if is_surface_boarding {
            &mut self.bus_transit[stop]
        } else {
            &mut self.rail_transit[stop]
        };
        if !improves(mode, time_mins, *channel_best) {
            return;
        }
        *channel_best = time_mins;

        let r_tag = u16::from(round);
        if self.channel_round[stop] != r_tag {
            self.channel_round[stop] = r_tag;
            self.channel_updates.push(stop_id);
        }

        let transit_improved = improves(mode, time_mins, self.transit[stop]);
        if transit_improved {
            self.transit[stop] = time_mins;
            if self.transit_round[stop] != r_tag {
                self.transit_round[stop] = r_tag;
                self.transit_updates.push(stop_id);
            }
        }

        let best_improved = improves(mode, time_mins, self.best[stop]);
        if best_improved {
            self.best[stop] = time_mins;
        }

        if let Some(parents) = &mut self.parents {
            let slot = usize::from(round) * self.best.len() + stop;
            let (reach_channel, transit_source) = if is_surface_boarding {
                parents.bus_transit[slot] = parent();
                (ReachChannel::BusTransit, TransitSource::Bus)
            } else {
                parents.rail_transit[slot] = parent();
                (ReachChannel::RailTransit, TransitSource::Rail)
            };
            if transit_improved {
                parents.transit_source[stop] = transit_source;
            }
            if best_improved {
                parents.best_round[stop] = round;
                parents.best_channel[stop] = reach_channel;
            }
        }
    }

    /// Relax footpaths from the transit-only times improved in `round`.
    fn relax_footpaths(&mut self, timetable: &Timetable, mode: QueryMode, round: u8) {
        let round_offset = usize::from(round) * self.best.len();
        let r_tag = u16::from(round);
        for &peer_stop in &self.transit_updates {
            let peer = usize::from(peer_stop);
            let peer_time = self.transit[peer];
            let peer_source = self
                .parents
                .as_ref()
                .map_or(TransitSource::None, |p| p.transit_source[peer]);
            let (stops, walks) = match mode {
                QueryMode::ArriveBy => timetable.transfers_to(peer),
                QueryMode::DepartAfter => timetable.transfers_from(peer),
            };
            for (&stop_id, &walk_mins) in stops.iter().zip(walks) {
                let walk = u16::from(walk_mins);
                let candidate = match mode {
                    QueryMode::ArriveBy => peer_time.checked_sub(walk),
                    QueryMode::DepartAfter => peer_time.checked_add(walk),
                };
                let Some(time_mins) = candidate.filter(|&time| time != UNREACHABLE) else {
                    continue;
                };
                let stop = usize::from(stop_id);
                if !improves(mode, time_mins, self.walk_or_seed[stop]) {
                    continue;
                }
                self.walk_or_seed[stop] = time_mins;
                if self.channel_round[stop] != r_tag {
                    self.channel_round[stop] = r_tag;
                    self.channel_updates.push(stop_id);
                }
                let best_improved = improves(mode, time_mins, self.best[stop]);
                if best_improved {
                    self.best[stop] = time_mins;
                }
                if let Some(parents) = &mut self.parents {
                    parents.walk_or_seed[round_offset + stop] = WalkOrSeedParent::Transfer {
                        peer_stop,
                        walk_mins,
                        peer_source,
                    };
                    if best_improved {
                        parents.best_round[stop] = round;
                        parents.best_channel[stop] = ReachChannel::WalkOrSeed;
                    }
                }
            }
        }
        self.transit_updates.clear();
    }
}

/// Reusable scratch buffers for zero-allocation RAPTOR execution across Monte Carlo draws.
#[derive(Debug, Clone)]
pub struct RaptorScratch {
    /// Times that decide which trips and interchanges are feasible.
    routing: Labels,
    /// Arrive-By only: times reported to the traveller, which use the
    /// scheduled departure of the first trip and never affect feasibility.
    reported: Labels,
    /// Effective connection limit at each stop for a connecting rail/tram
    /// route (modes where `uses_surface_boarding_buffer` is false).
    prev_rail_limit: Vec<u16>,
    /// Effective connection limit at each stop for a connecting
    /// surface-boarding route (`Bus` or `RiverBus`).
    prev_bus_limit: Vec<u16>,
    /// Parent source for `prev_rail_limit` (used only when parents are tracked).
    prev_rail_source: Vec<ConnectSource>,
    /// Parent source for `prev_bus_limit` (used only when parents are tracked).
    prev_bus_source: Vec<ConnectSource>,
    marked_stops: Vec<u16>,
    next_marked: Vec<u16>,
    prev_stop_mark_gen: Vec<u32>,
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
            routing: Labels::new(num_stops),
            reported: Labels::new(num_stops),
            prev_rail_limit: vec![UNREACHABLE; num_stops],
            prev_bus_limit: vec![UNREACHABLE; num_stops],
            prev_rail_source: Vec::new(),
            prev_bus_source: Vec::new(),
            marked_stops: Vec::with_capacity(num_stops),
            next_marked: Vec::with_capacity(num_stops),
            prev_stop_mark_gen: vec![0; num_stops],
            route_touch_gen: vec![0; num_routes],
            touched_routes: Vec::with_capacity(num_routes),
            gen_counter: 0,
        }
    }

    fn ensure_capacity(&mut self, num_stops: usize, num_routes: usize) {
        if self.prev_rail_limit.len() != num_stops {
            self.routing = Labels::new(num_stops);
            self.reported = Labels::new(num_stops);
            self.prev_rail_limit.resize(num_stops, UNREACHABLE);
            self.prev_bus_limit.resize(num_stops, UNREACHABLE);
            self.prev_stop_mark_gen.resize(num_stops, 0);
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
            self.route_touch_gen.fill(0);
            self.gen_counter = 0;
        }
    }

    fn next_generation(&mut self) -> u32 {
        self.gen_counter = self.gen_counter.wrapping_add(1);
        if self.gen_counter == 0 {
            self.prev_stop_mark_gen.fill(0);
            self.route_touch_gen.fill(0);
            self.gen_counter = 1;
        }
        self.gen_counter
    }

    /// Recompute buffered rail and bus connection limits for stops whose
    /// channels changed in `round`, marking every stop whose effective rail
    /// or bus limit improved for the next round.
    fn commit_round_limits(&mut self, mode: QueryMode, round: u8, mark_gen: u32) {
        self.next_marked.clear();
        let track_parents = self.routing.parents.is_some();
        for &stop_id in &self.routing.channel_updates {
            let stop = usize::from(stop_id);
            let w = self.routing.walk_or_seed[stop];
            let rt = self.routing.rail_transit[stop];
            let bt = self.routing.bus_transit[stop];

            let rt_rail = apply_buffer(mode, rt, SAME_STOP_RAIL_TRANSFER_MINS);
            let rt_bus = apply_buffer(mode, rt, SAME_STOP_BUS_TRANSFER_MINS);
            let bt_any = apply_buffer(mode, bt, SAME_STOP_BUS_TRANSFER_MINS);

            let mut rail_lim = w;
            let mut rail_ch = ReachChannel::WalkOrSeed;
            if improves_reachable(mode, rt_rail, rail_lim) {
                rail_lim = rt_rail;
                rail_ch = ReachChannel::RailTransit;
            }
            if improves_reachable(mode, bt_any, rail_lim) {
                rail_lim = bt_any;
                rail_ch = ReachChannel::BusTransit;
            }

            let mut bus_lim = w;
            let mut bus_ch = ReachChannel::WalkOrSeed;
            if improves_reachable(mode, rt_bus, bus_lim) {
                bus_lim = rt_bus;
                bus_ch = ReachChannel::RailTransit;
            }
            if improves_reachable(mode, bt_any, bus_lim) {
                bus_lim = bt_any;
                bus_ch = ReachChannel::BusTransit;
            }

            let rail_improved = improves_reachable(mode, rail_lim, self.prev_rail_limit[stop]);
            let bus_improved = improves_reachable(mode, bus_lim, self.prev_bus_limit[stop]);
            // Earlier channel values were already folded into prev_*_limit, so
            // any strict improvement must come from a channel written in `round`.
            if rail_improved {
                self.prev_rail_limit[stop] = rail_lim;
                if track_parents {
                    self.prev_rail_source[stop] = ConnectSource {
                        round,
                        channel: rail_ch,
                    };
                }
            }
            if bus_improved {
                self.prev_bus_limit[stop] = bus_lim;
                if track_parents {
                    self.prev_bus_source[stop] = ConnectSource {
                        round,
                        channel: bus_ch,
                    };
                }
            }
            if rail_improved || bus_improved {
                self.prev_stop_mark_gen[stop] = mark_gen;
                self.next_marked.push(stop_id);
            }
        }
        self.routing.channel_updates.clear();
        std::mem::swap(&mut self.marked_stops, &mut self.next_marked);
    }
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
    let mut scratch = RaptorScratch::new(timetable);
    scratch.routing.parents = Some(ParentTables::new(num_stops, query.max_rounds));
    if query.mode == QueryMode::ArriveBy {
        scratch.reported.parents = Some(ParentTables::new(num_stops, query.max_rounds));
    }
    let mut durations = vec![UNREACHABLE; num_stops];
    run_raptor_core(timetable, query, perturbation, &mut scratch, &mut durations);

    let RaptorScratch {
        routing, reported, ..
    } = scratch;
    Ok(RaptorResult {
        mode: query.mode,
        time_mins: query.time_mins,
        max_rounds: query.max_rounds,
        best_times: match query.mode {
            QueryMode::ArriveBy => reported.best,
            QueryMode::DepartAfter => routing.best,
        },
        durations,
        routing_parents: routing.parents.expect("parents were enabled above"),
        reported_parents: reported.parents,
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
    if out_durations.len() != timetable.num_stops() {
        return Err(QueryError::InvalidOutputLength {
            expected: timetable.num_stops(),
            actual: out_durations.len(),
        });
    }
    run_raptor_core(timetable, query, perturbation, scratch, out_durations);
    Ok(())
}

fn run_raptor_core(
    timetable: &Timetable,
    query: &RaptorQuery<'_>,
    perturbation: Option<&[u16]>,
    scratch: &mut RaptorScratch,
    out_durations: &mut [u16],
) {
    let num_stops = timetable.num_stops();
    let num_routes = timetable.num_routes();
    scratch.ensure_capacity(num_stops, num_routes);
    scratch.reset_generations_if_needed(query.max_rounds);

    scratch.prev_rail_limit.fill(UNREACHABLE);
    scratch.prev_bus_limit.fill(UNREACHABLE);
    let track_parents = scratch.routing.parents.is_some();
    if track_parents {
        scratch
            .prev_rail_source
            .resize(num_stops, ConnectSource::NONE);
        scratch
            .prev_bus_source
            .resize(num_stops, ConnectSource::NONE);
        scratch.prev_rail_source.fill(ConnectSource::NONE);
        scratch.prev_bus_source.fill(ConnectSource::NONE);
    }

    scratch.marked_stops.clear();
    scratch.next_marked.clear();

    // Round 0: seed target stops and relax initial footpaths.
    let mut prev_mark_gen = scratch.next_generation();
    scratch.routing.seed(query.target_stops, query.time_mins);
    scratch.routing.relax_footpaths(timetable, query.mode, 0);
    if query.mode == QueryMode::ArriveBy {
        scratch.reported.seed(query.target_stops, query.time_mins);
        scratch.reported.relax_footpaths(timetable, query.mode, 0);
        scratch.reported.channel_updates.clear();
    }
    scratch.commit_round_limits(query.mode, 0, prev_mark_gen);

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

        for route_idx in 0..scratch.touched_routes.len() {
            let route_id = scratch.touched_routes[route_idx];
            let r = usize::from(route_id);
            let route_stops = timetable.stops_of_route(r);
            if route_stops.len() < 2 {
                continue;
            }
            let is_surface_boarding = uses_surface_boarding_buffer(timetable.route_transit_mode(r));
            let (prev_limits, prev_sources) = if is_surface_boarding {
                (&scratch.prev_bus_limit, &scratch.prev_bus_source)
            } else {
                (&scratch.prev_rail_limit, &scratch.prev_rail_source)
            };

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
                        let mut alight_source = ConnectSource::NONE;

                        for pos in (0..=latest_pos).rev() {
                            let stop_u16 = route_stops[pos];
                            let stop = usize::from(stop_u16);

                            if let Some(ap) = alight_pos
                                && deps[pos] != NOT_SERVED
                            {
                                let sched_dep = deps[pos];
                                let eff_dep = sched_dep.saturating_add(delay);
                                if eff_dep < UNREACHABLE && eff_dep <= query.time_mins {
                                    let parent = |dep_mins| TransitParent::Transit {
                                        route_id,
                                        trip_id: trip_id as u32,
                                        board_stop: stop_u16,
                                        alight_stop: route_stops[ap],
                                        dep_mins,
                                        arr_mins: alight_arr,
                                        prev_round: alight_source.round,
                                        prev_channel: alight_source.channel,
                                    };
                                    scratch.reported.offer_transit(
                                        query.mode,
                                        round,
                                        stop_u16,
                                        is_surface_boarding,
                                        sched_dep,
                                        || parent(sched_dep),
                                    );
                                    scratch.routing.offer_transit(
                                        query.mode,
                                        round,
                                        stop_u16,
                                        is_surface_boarding,
                                        eff_dep,
                                        || parent(eff_dep),
                                    );
                                }
                            }

                            if alight_pos.is_none() {
                                let limit = prev_limits[stop];
                                let raw_arr = arrs[pos];
                                if limit != UNREACHABLE && raw_arr != NOT_SERVED {
                                    let eff_arr = raw_arr.saturating_add(delay);
                                    if eff_arr < UNREACHABLE && eff_arr <= limit {
                                        alight_pos = Some(pos);
                                        alight_arr = eff_arr;
                                        if track_parents {
                                            alight_source = prev_sources[stop];
                                        }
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
                        let mut board_source = ConnectSource::NONE;

                        for pos in earliest_pos..route_stops.len() {
                            let stop_u16 = route_stops[pos];
                            let stop = usize::from(stop_u16);

                            if let Some(bp) = board_pos
                                && arrs[pos] != NOT_SERVED
                            {
                                let eff_arr = arrs[pos].saturating_add(delay);
                                if eff_arr < UNREACHABLE {
                                    scratch.routing.offer_transit(
                                        query.mode,
                                        round,
                                        stop_u16,
                                        is_surface_boarding,
                                        eff_arr,
                                        || TransitParent::Transit {
                                            route_id,
                                            trip_id: trip_id as u32,
                                            board_stop: route_stops[bp],
                                            alight_stop: stop_u16,
                                            dep_mins: board_dep,
                                            arr_mins: eff_arr,
                                            prev_round: board_source.round,
                                            prev_channel: board_source.channel,
                                        },
                                    );
                                }
                            }

                            if board_pos.is_none() {
                                let avail = prev_limits[stop];
                                let raw_dep = deps[pos];
                                if avail != UNREACHABLE && raw_dep != NOT_SERVED {
                                    let eff_dep = raw_dep.saturating_add(delay);
                                    if eff_dep < UNREACHABLE && avail <= eff_dep {
                                        board_pos = Some(pos);
                                        board_dep = eff_dep;
                                        if track_parents {
                                            board_source = prev_sources[stop];
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        scratch
            .routing
            .relax_footpaths(timetable, query.mode, round);
        if query.mode == QueryMode::ArriveBy {
            scratch
                .reported
                .relax_footpaths(timetable, query.mode, round);
            scratch.reported.channel_updates.clear();
        }

        let curr_mark_gen = scratch.next_generation();
        scratch.commit_round_limits(query.mode, round, curr_mark_gen);
        prev_mark_gen = curr_mark_gen;
    }

    // Convert optimal timestamps to durations relative to query.time_mins.
    match query.mode {
        QueryMode::ArriveBy => {
            for (dst, &best_dep) in out_durations.iter_mut().zip(&scratch.reported.best) {
                *dst = if best_dep == UNREACHABLE || best_dep > query.time_mins {
                    UNREACHABLE
                } else {
                    query.time_mins - best_dep
                };
            }
        }
        QueryMode::DepartAfter => {
            for (dst, &best_arr) in out_durations.iter_mut().zip(&scratch.routing.best) {
                *dst = if best_arr == UNREACHABLE || best_arr < query.time_mins {
                    UNREACHABLE
                } else {
                    best_arr - query.time_mins
                };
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

    #[test]
    fn apply_buffer_handles_underflow_overflow_and_unreachable() {
        // ArriveBy underflow bounds.
        assert_eq!(
            apply_buffer(QueryMode::ArriveBy, UNREACHABLE, 0),
            UNREACHABLE
        );
        assert_eq!(
            apply_buffer(QueryMode::ArriveBy, UNREACHABLE, 1),
            UNREACHABLE
        );
        assert_eq!(apply_buffer(QueryMode::ArriveBy, 0, 0), 0);
        assert_eq!(apply_buffer(QueryMode::ArriveBy, 0, 1), UNREACHABLE);
        assert_eq!(apply_buffer(QueryMode::ArriveBy, 1, 1), 0);
        assert_eq!(apply_buffer(QueryMode::ArriveBy, 2, 3), UNREACHABLE);
        assert_eq!(apply_buffer(QueryMode::ArriveBy, 3, 3), 0);

        // DepartAfter overflow and UNREACHABLE sentinel bounds.
        assert_eq!(
            apply_buffer(QueryMode::DepartAfter, UNREACHABLE, 0),
            UNREACHABLE
        );
        assert_eq!(
            apply_buffer(QueryMode::DepartAfter, UNREACHABLE - 1, 0),
            UNREACHABLE - 1
        );
        assert_eq!(
            apply_buffer(QueryMode::DepartAfter, UNREACHABLE - 1, 1),
            UNREACHABLE
        );
        assert_eq!(
            apply_buffer(QueryMode::DepartAfter, UNREACHABLE - 2, 1),
            UNREACHABLE - 1
        );
        assert_eq!(
            apply_buffer(QueryMode::DepartAfter, UNREACHABLE - 3, 3),
            UNREACHABLE
        );
        assert_eq!(
            apply_buffer(QueryMode::DepartAfter, UNREACHABLE - 2, 3),
            UNREACHABLE
        );
        assert_eq!(
            apply_buffer(QueryMode::DepartAfter, UNREACHABLE - 4, 3),
            UNREACHABLE - 1
        );
    }
}
