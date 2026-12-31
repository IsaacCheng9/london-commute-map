//! Finds the shortest journey to work or home, and times it door to door.
//!
//! Of the journeys that reach work in the 30 minutes up to the chosen time,
//! people take the shortest, or the one that arrives last if two are equal.
//! They also take one that arrives sooner if it still saves time after waiting
//! at work for those minutes to start, or equals a journey that arrives exactly
//! then, though that wait counts for nothing.
//! With none of either, they take the last one to leave. Trips home mirror
//! this: the shortest that leaves work in the 30 minutes from the chosen time,
//! or later if it saves time, or else the first one home. On a simulated day
//! people set off when they planned to, then take whatever gets them there
//! first, so a delay counts in full.
//!
//! The time counts from leaving to arriving, which a search that keeps only the
//! latest departure from each stop cannot tell. So go through every train from
//! the last to the first, noting how soon each stop can reach the workplace
//! from that minute on. A trip home is the same search with the clock and every
//! train running backwards.
//!
//! Changing at a stop needs a minimum time ([`SAME_STOP_RAIL_TRANSFER_MINS`]
//! between rail or tram routes, [`SAME_STOP_BUS_TRANSFER_MINS`] when either
//! service is a `Bus` or `RiverBus`). Walks between stops, the start and the
//! end need no extra time, and one walk never follows another. That includes
//! the walk from home to a stop, which the caller adds: people can only walk on
//! from a stop without services, such as a station entrance, to a train or boat.

use std::fmt;
use std::ops::{BitAnd, BitOr, Not};

use crate::snapshot::{
    DelayTable, MAX_STOP_TIME_MINS, NOT_SERVED, SnapshotError, Timetable, TransitMode,
};

/// Sentinel duration or timestamp indicating a stop or hex is unreachable.
pub const UNREACHABLE: u16 = u16::MAX;
/// Sentinel delay indicating a trip is cancelled in a draw.
pub const TRIP_CANCELLED: u16 = u16::MAX;
/// Default and largest number of rides (rounds) in a journey.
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
    /// From every stop, find the best journey that reaches a target stop by
    /// `time_mins`.
    ArriveBy,
    /// To every stop, find the best journey that leaves a target stop from
    /// `time_mins` on.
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
            Self::IncompatibleSnapshots(err) => write!(f, "incompatible snapshots: {err}"),
        }
    }
}

impl std::error::Error for QueryError {}

/// Parameters for a single RAPTOR query.
#[derive(Debug, Clone, Copy)]
pub struct RaptorQuery<'a> {
    pub target_stops: &'a [u16],
    /// Minutes to walk between each target stop and the workplace, or none if
    /// people work at the stop.
    pub target_walks: &'a [u8],
    pub mode: QueryMode,
    pub time_mins: u16,
    pub max_rounds: u8,
    pub window_mask: u8,
    /// Routes to leave out, as if none of their trips ran that day.
    pub closed_routes: &'a [u16],
}

impl<'a> RaptorQuery<'a> {
    /// Creates an Arrive-By (Reverse-RAPTOR) query with default max rounds.
    pub const fn arrive_by(target_stops: &'a [u16], arrival_mins: u16, window_mask: u8) -> Self {
        Self {
            target_stops,
            target_walks: &[],
            mode: QueryMode::ArriveBy,
            time_mins: arrival_mins,
            max_rounds: DEFAULT_MAX_ROUNDS,
            window_mask,
            closed_routes: &[],
        }
    }

    /// Creates a Depart-After (Forward-RAPTOR) query with default max rounds.
    pub const fn depart_after(target_stops: &'a [u16], depart_mins: u16, window_mask: u8) -> Self {
        Self {
            target_stops,
            target_walks: &[],
            mode: QueryMode::DepartAfter,
            time_mins: depart_mins,
            max_rounds: DEFAULT_MAX_ROUNDS,
            window_mask,
            closed_routes: &[],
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

/// Largest number of rides, as an array length.
const RIDES: usize = DEFAULT_MAX_ROUNDS as usize;
/// Look for the shortest journey among those that reach work in this many
/// minutes up to the chosen time, or leave it in this many minutes after. Half
/// an hour always holds a train on a line with two an hour.
pub const CHOICE_MINS: u16 = 30;
/// Look this much further for a journey without an avoidable wait. Trips home
/// look less far, as each minute that people leave work slows simulated days.
const EXTRA_TO_WORK_MINS: u16 = 30;
const EXTRA_HOME_MINS: u16 = 15;
/// Longest journey considered in the timetable.
const MAX_JOURNEY_MINS: u16 = 240;
/// How far back a list of journeys goes from the latest arrival, which reaches
/// the start of `timetable_late.bin` at 22:00.
const MAX_NIGHT_MINS: u16 = 360;
/// Latest arrival considered on a simulated day, in minutes after the chosen
/// time, or after the planned arrival at home. A journey that takes longer
/// counts as unreachable that day. Trips home need the longer limit, as
/// evening services run less often.
const MAX_LATE_TO_WORK_MINS: u16 = 45;
const MAX_LATE_HOME_MINS: u16 = 90;
/// Longest delay after which a missed train can still be caught. Leaving out
/// later ones saves time and moves almost no station's figures.
const MAX_CATCH_UP_MINS: u16 = 30;
/// Subtract a time from this to run the clock backwards.
const MIRROR: u16 = MINUTE;

/// Add this to arrivals before the minutes that the search looks at. Every
/// minute on the clock is smaller.
const EARLY: u16 = 1 << 13;
/// Stands for every arrival after the chosen time while planning.
const LATE: u16 = 1 << 14;
/// Stands for no arrival at all, which is later than any other.
const NEVER: u16 = LATE + 1;

/// Mark a call where people can get on, or off.
const BOARD: u16 = 1 << 15;
const ALIGHT: u16 = 1 << 14;
/// Mark a call to get off at that is within a walk of the workplace.
const FINISH: u16 = 1 << 13;
const MINUTE: u16 = FINISH - 1;

/// A trip stopping at `stop` in minute `at`, with flags in the top bits.
#[derive(Debug, Clone, Copy)]
struct Call {
    stop: u16,
    at: u16,
}

/// A trip whose calls start at `start` in the search's list, last stop first,
/// and run up to where the next trip starts.
#[derive(Debug, Clone, Copy)]
struct Run {
    trip: u32,
    start: u32,
    /// Whether this is a bus or boat, as an index.
    kind: u32,
}

/// The best arrival at the workplace from a trip or a stop, by the number of
/// rides left. The last entry allows the most. On simulated days the soonest is
/// best, while planning first prefers those that people choose from.
trait Labels: Copy + PartialEq {
    const NEVER: Self;
    /// Alight at `stop` and finish at minute `at`, which ranks as `end`, unless
    /// these labels arrive before that.
    fn finish(&mut self, at: u16, end: u16, stop: u16);
    /// Alight at `stop` to follow these labels from there, which takes a ride.
    fn alight(self, stop: u16) -> Self;
    /// The arrival with the most rides allowed.
    fn arrival(self) -> u16;
    /// Keep the sooner of each pair.
    fn lower(&mut self, other: Self);
    /// Lower labels for boarding to those of a trip, where `now` is no earlier
    /// than `open`. Return whether any fell, and whether one of those allows a
    /// change before it.
    fn board(
        &mut self,
        riding: Self,
        open: impl Fn() -> Self,
        now: u16,
        ride: impl Fn() -> Ride,
        rides: &mut Vec<Ride>,
    ) -> (bool, bool);
}

/// Labels for simulated days, which hold nothing but arrivals. They pack 16
/// bits for each number of rides into one integer, as comparing all of them at
/// once makes those days much faster.
trait DayLabels: Labels + Not<Output = Self> + BitAnd<Output = Self> + BitOr<Output = Self> {
    /// Set every entry to the same minute.
    fn all(at: u16) -> Self;
    /// Set each entry from the number of rides already taken.
    fn by_rides(entry: impl Fn(usize) -> u16) -> Self;
    /// Set the entries for fewer than `rides` rides taken to `at`.
    fn within(at: u16, rides: usize) -> Self {
        Self::by_rides(|taken| if taken < rides { at } else { NEVER })
    }
    /// Fill each entry with ones where `self` is no sooner than `other`.
    fn at_least(self, other: Self) -> Self;
    /// Take `other` where `mask` is ones.
    fn or(self, mask: Self, other: Self) -> Self;
    /// Whether any entry of a mask is set, and any that is for later rides.
    fn is_set(self) -> (bool, bool);
    /// Minutes from `at` to each entry, or 0 for those already past.
    fn since(self, at: u16) -> Self;
    /// Entries as many minutes after `at`.
    fn after(self, at: u16) -> Self;
    /// Entries after taking one more ride.
    fn ridden(self) -> Self;
}

macro_rules! day_labels {
    ($type:ty, $change:expr, $ridden:expr) => {
        impl Labels for $type {
            const NEVER: Self = <$type>::MAX / 0xffff * NEVER as $type;
            #[inline]
            fn finish(&mut self, _: u16, end: u16, _: u16) {
                self.lower(Self::all(end));
            }
            #[inline]
            fn alight(self, _: u16) -> Self {
                $change(self)
            }
            #[inline]
            fn arrival(self) -> u16 {
                (self >> (<$type>::BITS - 16)) as u16
            }
            #[inline]
            fn lower(&mut self, other: Self) {
                *self = self.or(self.at_least(other), other);
            }
            #[inline]
            fn board(
                &mut self,
                riding: Self,
                open: impl Fn() -> Self,
                now: u16,
                _: impl Fn() -> Ride,
                _: &mut Vec<Ride>,
            ) -> (bool, bool) {
                let is_sooner = !riding.at_least(*self);
                // Most calls change nothing, so look no further for those.
                if is_sooner == 0 {
                    return (false, false);
                }
                let is_sooner = is_sooner & Self::all(now).at_least(open());
                *self = self.or(is_sooner, riding);
                is_sooner.is_set()
            }
        }

        impl DayLabels for $type {
            #[inline]
            fn all(at: u16) -> Self {
                <$type>::MAX / 0xffff * at as $type
            }
            fn by_rides(entry: impl Fn(usize) -> u16) -> Self {
                (0..<$type>::BITS / 16).fold(0, |labels, taken| {
                    let shift = <$type>::BITS - 16 * (taken + 1);
                    labels | (entry(taken as usize) as $type) << shift
                })
            }
            #[inline]
            fn at_least(self, other: Self) -> Self {
                // Every entry is under 1 << 15, so set its top bit to borrow
                // from, and see whether the subtraction needed it.
                const TOP: $type = <$type>::MAX / 0xffff * 0x8000;
                let kept = ((self | TOP) - other) & TOP;
                kept | (kept - (kept >> 15))
            }
            #[inline]
            fn or(self, mask: Self, other: Self) -> Self {
                self ^ ((self ^ other) & mask)
            }
            #[inline]
            fn is_set(self) -> (bool, bool) {
                (self != 0, $change(self) & !$change(0) != 0)
            }
            #[inline]
            fn since(self, at: u16) -> Self {
                let at = Self::all(at);
                let mins = at.or(self.at_least(at), self) - at;
                mins.or(self.at_least(Self::NEVER), self)
            }
            #[inline]
            fn after(self, at: u16) -> Self {
                self + Self::all(at)
            }
            #[inline]
            fn ridden(self) -> Self {
                $ridden(self)
            }
        }
    };
}

// One entry stands for any number of rides.
day_labels!(u16, |labels: u16| labels, |labels: u16| labels);
// Entries allow 1 to 4 rides.
day_labels!(
    u64,
    |labels: u64| labels << 16 | u64::from(NEVER),
    |labels: u64| labels >> 16 | u64::from(NEVER) << 48
);

/// The arrival, the stop to alight at, and the ride to take next, from the top
/// bits down. One integer is quicker to copy than three.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Planned(u64);

impl Planned {
    const NEVER: Self = Self::new(NEVER, 0, NO_RIDE);

    #[inline]
    const fn new(arrive: u16, alight: u16, ride: u32) -> Self {
        Self((arrive as u64) << 48 | (alight as u64) << 32 | ride as u64)
    }
    #[inline]
    const fn arrive(self) -> u16 {
        (self.0 >> 48) as u16
    }
    #[inline]
    const fn alight(self) -> u16 {
        (self.0 >> 32) as u16
    }
    #[inline]
    const fn ride(self) -> u32 {
        self.0 as u32
    }
}

impl<const N: usize> Labels for [Planned; N] {
    const NEVER: Self = [Planned::NEVER; N];
    #[inline]
    fn finish(&mut self, at: u16, end: u16, stop: u16) {
        let mut fewer = Planned::NEVER;
        for label in self {
            // Nobody rides on just to arrive in the minutes that rank higher.
            // Riding on beats a longer walk that takes as long.
            let is_tie = label.arrive() == end && label.ride() == NO_RIDE;
            if !is_tie && (label.arrive() >= end || (at..EARLY).contains(&label.arrive())) {
                *label = Planned::new(end, stop, NO_RIDE);
            }
            // That can leave a journey with fewer rides ranked first, which
            // people allowed more rides can take too.
            if fewer.arrive() < label.arrive() {
                *label = fewer;
            }
            fewer = *label;
        }
    }
    #[inline]
    fn alight(self, stop: u16) -> Self {
        std::array::from_fn(|i| match i {
            0 => Planned::NEVER,
            _ => Planned(self[i - 1].0 | u64::from(stop) << 32),
        })
    }
    #[inline]
    fn arrival(self) -> u16 {
        self[N - 1].arrive()
    }
    #[inline]
    fn lower(&mut self, other: Self) {
        for (old, new) in self.iter_mut().zip(other) {
            // Store either way, as guessing which wins would take longer.
            *old = if new.arrive() < old.arrive() {
                new
            } else {
                *old
            };
        }
    }
    #[inline]
    fn board(
        &mut self,
        riding: Self,
        _: impl Fn() -> Self,
        _: u16,
        ride: impl Fn() -> Ride,
        rides: &mut Vec<Ride>,
    ) -> (bool, bool) {
        let mut falls = (false, false);
        for (i, (old, new)) in self.iter_mut().zip(riding).enumerate() {
            if new.arrive() < old.arrive() {
                // Leave out the stop, which alighting fills in.
                *old = Planned::new(new.arrive(), 0, rides.len() as u32);
                rides.push(Ride {
                    next: new.ride(),
                    alight: new.alight(),
                    ..ride()
                });
                falls = (true, falls.1 || i + 1 < N);
            }
        }
        falls
    }
}

const NO_RIDE: u32 = u32::MAX;
/// Marks a queued walk between rides, which is ready for a ride of either kind.
const WALK: u16 = 2;
/// Marks a queued walk that people can also start (or end) their journey with.
const FIRST_WALK: u16 = 3;

/// How soon a stop reaches the workplace in the current minute, by rail (0) or
/// by bus or boat (1).
#[derive(Debug, Clone, Copy)]
struct StopLabels<L> {
    /// By boarding here.
    board: [L; 2],
    /// After alighting here and waiting to change, or walking on.
    onward: [L; 2],
}

/// A call in the order that a pass goes through them, with the position of its
/// run and flags in the top bits of `run`.
#[derive(Debug, Clone, Copy, Default)]
struct Step {
    run: u32,
    stop: u16,
    at: u16,
}

const RUN_BOARD: u32 = 1 << 31;
const RUN_ALIGHT: u32 = 1 << 30;
const RUN_FINISH: u32 = 1 << 29;
const RUN_SURFACE: u32 = 1 << 28;
const RUN: u32 = RUN_SURFACE - 1;

/// Buffers for one pass over the trips, reused between simulated days.
#[derive(Debug, Clone)]
struct Pass<L> {
    stops: Vec<StopLabels<L>>,
    /// How soon each trip reaches the workplace for people already on it.
    riding: Vec<L>,
    /// Labels that start to apply in a later step, by minute. The longest walk
    /// or change sets its length, so that the minutes never overlap.
    due: Vec<Vec<(u16, u16, L)>>,
}

impl<L: Labels> Pass<L> {
    fn new(timetable: &Timetable) -> Self {
        let walks = timetable.transfer_walk_mins.iter().copied();
        let longest = u16::from(walks.max().unwrap_or(0)).max(SAME_STOP_BUS_TRANSFER_MINS);
        Self {
            stops: Vec::new(),
            riding: Vec::new(),
            due: vec![Vec::new(); usize::from(longest) + 1],
        }
    }
}

/// One ride of a planned journey, on the search's clock.
#[derive(Debug, Clone, Copy)]
struct Ride {
    trip: u32,
    next: u32,
    board: u16,
    alight: u16,
    leave: u16,
}

/// A journey chosen for one stop, on the search's clock.
#[derive(Debug, Clone, Copy)]
struct Choice {
    leave: u16,
    arrive: u16,
    /// Position of its number of rides in each set of labels.
    rides: u8,
    ride: u32,
}

/// Planned journeys, with the trips that matter on simulated days.
#[derive(Debug)]
pub(crate) struct Search<'a> {
    timetable: &'a Timetable,
    mode: QueryMode,
    /// First and last minutes that the search looks at.
    first: u16,
    limit: u16,
    /// Walk from each stop to the workplace, or to the nearest target stop.
    finish: Vec<u16>,
    /// Walk to the workplace from each target stop, for journeys without a
    /// ride. People may cycle or drive to a stop near work.
    no_ride: Vec<u16>,
    /// Whether each stop has rail trips, and buses or boats.
    kinds: Vec<[bool; 2]>,
    /// Walks that someone could take before boarding at each stop: where from,
    /// the kind of walk and its minutes. The first list says where each stop's
    /// start.
    walk_starts: Vec<u32>,
    walks: Vec<(u16, u16, u8)>,
    calls: Vec<Call>,
    runs: Vec<Run>,
    /// Planned minutes on the search's clock.
    leave: Vec<u16>,
    arrive: Vec<u16>,
    /// First minute that anyone could board at each stop on a simulated day.
    open: Open,
}

/// Minutes by the number of rides left, or for any number of them.
#[derive(Debug)]
enum Open {
    AnyRides(Vec<u16>),
    UpTo(Vec<u64>),
}

/// Buffers for timing simulated days.
#[derive(Debug, Clone)]
pub(crate) struct DayPass {
    steps: Vec<Step>,
    labels: AnyPass,
}

#[derive(Debug, Clone)]
enum AnyPass {
    AnyRides(Pass<u16>),
    UpTo(Pass<u64>),
}

impl<'a> Search<'a> {
    /// Plan the journey from (or to) every stop: the shortest within
    /// `choice_mins` of the chosen time, or without them the first to arrive
    /// (or the last to leave). Set `has_days` to time simulated days afterwards.
    pub(crate) fn plan(
        timetable: &'a Timetable,
        query: &RaptorQuery<'_>,
        choice_mins: Option<u16>,
        has_days: bool,
    ) -> (Self, RaptorResult) {
        match query.max_rounds {
            0 | 1 => Self::plan_rides::<1>(timetable, query, choice_mins, has_days),
            2 => Self::plan_rides::<2>(timetable, query, choice_mins, has_days),
            3 => Self::plan_rides::<3>(timetable, query, choice_mins, has_days),
            _ => Self::plan_rides::<RIDES>(timetable, query, choice_mins, has_days),
        }
    }

    /// Collect the trips between two minutes on the search's clock.
    fn new(timetable: &'a Timetable, query: &RaptorQuery<'_>, first: u16, limit: u16) -> Self {
        let num_stops = timetable.num_stops();
        let mut search = Self {
            timetable,
            mode: query.mode,
            first,
            limit,
            finish: vec![UNREACHABLE; num_stops],
            no_ride: vec![UNREACHABLE; num_stops],
            kinds: vec![[false; 2]; num_stops],
            walk_starts: Vec::new(),
            walks: Vec::new(),
            calls: Vec::new(),
            runs: Vec::new(),
            leave: vec![UNREACHABLE; num_stops],
            arrive: vec![0; num_stops],
            open: Open::AnyRides(Vec::new()),
        };
        for (i, &target) in query.target_stops.iter().enumerate() {
            let last = query.target_walks.get(i).copied();
            let last_mins = u16::from(last.unwrap_or(0));
            let finish = &mut search.finish[usize::from(target)];
            *finish = last_mins.min(*finish);
            search.no_ride[usize::from(target)] = last_mins;
            let (stops, walks) = search.walks_to(target);
            for (&stop, &walk) in stops.iter().zip(walks) {
                if last.is_none() || can_walk_on(timetable, target, stop) {
                    let finish = &mut search.finish[usize::from(stop)];
                    *finish = (last_mins + u16::from(walk)).min(*finish);
                }
            }
        }
        search.collect_calls(query);
        search.list_walks();
        search
    }

    /// Plan with up to `N` rides.
    fn plan_rides<const N: usize>(
        timetable: &'a Timetable,
        query: &RaptorQuery<'_>,
        choice_mins: Option<u16>,
        has_days: bool,
    ) -> (Self, RaptorResult) {
        let num_stops = timetable.num_stops();
        let to_work = query.mode == QueryMode::ArriveBy;
        let goal = if to_work {
            query.time_mins.min(MAX_STOP_TIME_MINS)
        } else {
            MIRROR.saturating_sub(query.time_mins)
        };
        // A train home due before people leave can still be late enough.
        let spare = match has_days {
            false => 0,
            true if to_work => MAX_LATE_TO_WORK_MINS,
            true => MAX_CATCH_UP_MINS,
        };
        let first = goal.saturating_sub(MAX_JOURNEY_MINS);
        let mut search = Self::new(timetable, query, first, goal + spare);
        let mut steps = Vec::new();
        search.sort_calls(None, &mut steps);
        let mut pass = Pass::<[Planned; N]>::new(timetable);
        let mut rides = Vec::new();
        let earliest = choice_mins.map_or(goal + 1, |mins| goal.saturating_sub(mins));
        // Put the shortest journey first. One that arrives before `earliest`
        // must save time even after a wait until then, or people who could
        // leave later would set off for the quickest train of the day. Count
        // one that arrives at `earliest` as early too, or it would beat a
        // quicker one that leaves with it.
        let rank = |c: &Choice| {
            let arrive = c.arrive % EARLY;
            let is_early = arrive <= earliest;
            let tie = if is_early { arrive } else { !arrive };
            (arrive.max(earliest) - c.leave, is_early, tie, c.rides)
        };
        let extra = if to_work {
            EXTRA_TO_WORK_MINS
        } else {
            EXTRA_HOME_MINS
        };
        let soonest = choice_mins.map_or(0, |_| earliest.saturating_sub(extra));
        // Rank arrivals before `soonest` behind the others, as nobody needs one
        // where a later arrival is possible. Rank those after the chosen time
        // last, which only show the trips that matter on simulated days.
        let rank_end = |at: u16| match at {
            _ if at < soonest => at + EARLY,
            _ if at > goal => LATE,
            _ => at,
        };
        let mut choices: Vec<Option<Choice>> = search
            .no_ride
            .iter()
            .map(|&walk| {
                Some(Choice {
                    leave: goal.checked_sub(walk)?,
                    arrive: rank_end(goal),
                    rides: 0,
                    ride: NO_RIDE,
                })
            })
            .collect();
        let ends: Vec<u16> = (0..=search.limit).map(rank_end).collect();
        // The last minute to leave each stop and arrive by the chosen time.
        let mut latest = vec![0; num_stops];
        search.offer_journeys(&steps, &mut pass, &mut rides, &ends, |stop, new| {
            let stop = usize::from(stop);
            latest[stop] = new.leave.max(latest[stop]);
            let old = &mut choices[stop];
            if old.as_ref().is_none_or(|old| rank(&new) < rank(old)) {
                *old = Some(new);
            }
        });

        let mut result = RaptorResult {
            mode: query.mode,
            durations: vec![UNREACHABLE; num_stops],
            departures: vec![UNREACHABLE; num_stops],
            target_stops: query.target_stops.to_vec(),
            target_walks: query.target_walks.to_vec(),
            first_rides: vec![NO_RIDE; num_stops],
            rides: Vec::new(),
        };
        let mut moved = vec![NO_RIDE; rides.len()];
        for (stop, choice) in choices.iter().enumerate() {
            let Some(choice) = choice else { continue };
            let arrive = choice.arrive % EARLY;
            search.leave[stop] = choice.leave;
            search.arrive[stop] = arrive;
            result.durations[stop] = arrive - choice.leave;
            result.departures[stop] = if to_work {
                choice.leave
            } else {
                MIRROR - arrive
            };
            result.first_rides[stop] = result.keep_rides(&rides, &mut moved, choice.ride);
        }
        result.rides.shrink_to_fit();
        if has_days {
            // Count walks from a stop too, or late trains to it are left out.
            for (stop, at) in latest.clone().into_iter().enumerate() {
                let (peers, walks) = search.walks_to(stop as u16);
                for (&peer, &walk) in peers.iter().zip(walks) {
                    let latest = &mut latest[usize::from(peer)];
                    *latest = at.saturating_sub(walk.into()).max(*latest);
                }
            }
            search.open = if N == RIDES {
                Open::AnyRides(search.keep_useful_calls(&steps, &pass, &latest))
            } else {
                Open::UpTo(search.keep_useful_calls(&steps, &pass, &latest))
            };
            search.list_walks();
            if !to_work {
                search.limit = goal;
            }
        }
        (search, result)
    }

    /// Pass every journey that could be the best one to `offer`, with the stop
    /// that it is for. See [`Self::sweep`] for `ends`.
    fn offer_journeys<const N: usize>(
        &self,
        steps: &[Step],
        pass: &mut Pass<[Planned; N]>,
        rides: &mut Vec<Ride>,
        ends: &[u16],
        mut offer: impl FnMut(u16, Choice),
    ) {
        let first = self.first;
        let open = |_| Labels::NEVER;
        self.sweep(
            steps,
            pass,
            ends,
            first,
            open,
            rides,
            |stop, now, labels| {
                let arrive = labels.arrival();
                if arrive == LATE {
                    return;
                }
                let fewest = labels
                    .iter()
                    .take_while(|label| label.arrive() > arrive)
                    .count();
                let journey = Choice {
                    leave: now,
                    arrive,
                    rides: fewest as u8,
                    ride: labels[fewest].ride(),
                };
                offer(stop, journey);
            },
        );
    }

    /// List the walks to each stop, leaving out those from a stop where nobody
    /// starts or gets off.
    fn list_walks(&mut self) {
        self.walks.clear();
        self.walk_starts = vec![0];
        for stop in 0..self.kinds.len() as u16 {
            let (peers, walks) = self.walks_to(stop);
            for (&peer, &walk) in peers.iter().zip(walks) {
                if can_walk_on(self.timetable, peer, stop) {
                    self.walks.push((peer, FIRST_WALK, walk));
                } else if self.kinds[usize::from(peer)] != [false; 2] {
                    self.walks.push((peer, WALK, walk));
                }
            }
            self.walk_starts.push(self.walks.len() as u32);
        }
    }

    /// Return the stops with a walk to `stop`, in the direction of the search.
    fn walks_to(&self, stop: u16) -> (&'a [u16], &'a [u8]) {
        match self.mode {
            QueryMode::ArriveBy => self.timetable.transfers_to(stop.into()),
            QueryMode::DepartAfter => self.timetable.transfers_from(stop.into()),
        }
    }

    /// Return the routes that lead to the workplace within `rides` rides,
    /// whatever the time.
    fn useful_routes(&self, rides: usize) -> Vec<usize> {
        let to_work = self.mode == QueryMode::ArriveBy;
        let mut can_finish: Vec<bool> = self.finish.iter().map(|&at| at != UNREACHABLE).collect();
        let mut boarded = vec![false; can_finish.len()];
        let mut is_useful = vec![false; self.timetable.num_routes()];
        for _ in 0..rides {
            let mut reached = can_finish.clone();
            for (route, is_useful) in is_useful.iter_mut().enumerate() {
                let stops = self.timetable.stops_of_route(route);
                let can_finish = |&stop: &u16| can_finish[usize::from(stop)];
                // Getting on is possible anywhere before the last useful stop.
                let boards = if to_work {
                    &stops[..stops.iter().rposition(can_finish).unwrap_or(0)]
                } else {
                    let first = stops.iter().position(can_finish);
                    &stops[first.map_or(stops.len(), |first| first + 1)..]
                };
                *is_useful |= !boards.is_empty();
                for &stop in boards {
                    if !boarded[usize::from(stop)] {
                        boarded[usize::from(stop)] = true;
                        reached[usize::from(stop)] = true;
                        for &peer in self.walks_to(stop).0 {
                            reached[usize::from(peer)] = true;
                        }
                    }
                }
            }
            can_finish = reached;
        }
        (0..is_useful.len())
            .filter(|&route| is_useful[route])
            .collect()
    }

    /// List the calls of every trip that could be part of a journey.
    fn collect_calls(&mut self, query: &RaptorQuery<'_>) {
        let to_work = self.mode == QueryMode::ArriveBy;
        let rides = query.max_rounds.clamp(1, DEFAULT_MAX_ROUNDS);
        for route in self.useful_routes(rides.into()) {
            if query.closed_routes.contains(&(route as u16)) {
                continue;
            }
            let stops = self.timetable.stops_of_route(route);
            let is_surface = uses_surface_boarding_buffer(self.timetable.route_transit_mode(route));
            for &stop in stops {
                self.kinds[usize::from(stop)][usize::from(is_surface)] = true;
            }
            for trip in self.timetable.trips_of_route(route) {
                if self.timetable.trip_window_mask[trip] & query.window_mask == 0 {
                    continue;
                }
                let start = self.calls.len() as u32;
                let (arrivals, departures) = self.timetable.trip_stop_times(trip);
                for i in 0..stops.len() {
                    let (pos, board, alight) = if to_work {
                        let pos = stops.len() - 1 - i;
                        (pos, departures[pos], arrivals[pos])
                    } else {
                        (i, arrivals[i], departures[i])
                    };
                    let mut push = |flags: u16, time_mins: u16| {
                        if time_mins == NOT_SERVED {
                            return;
                        }
                        let at = if to_work {
                            time_mins
                        } else {
                            MIRROR.saturating_sub(time_mins)
                        };
                        let finish = self.finish[usize::from(stops[pos])] != UNREACHABLE;
                        let finish = if finish { FINISH } else { 0 };
                        if (self.first..=self.limit).contains(&at) {
                            self.calls.push(Call {
                                stop: stops[pos],
                                at: at | flags | finish,
                            });
                        }
                    };
                    // Most calls last under a minute, so save a step on those.
                    if board == alight {
                        push(BOARD | ALIGHT, board);
                    } else {
                        push(BOARD, board);
                        push(ALIGHT, alight);
                    }
                }
                if self.calls.len() as u32 > start {
                    self.runs.push(Run {
                        trip: trip as u32,
                        start,
                        kind: is_surface.into(),
                    });
                }
            }
        }
    }

    /// Return where the calls of the trip at `index` end.
    #[inline]
    fn end_of(&self, index: usize) -> usize {
        let next = self.runs.get(index + 1);
        next.map_or(self.calls.len(), |run| run.start as usize)
    }

    /// Drop calls that nobody could use on a simulated day: those of trips that
    /// never lead to the workplace, and those too early or too late for
    /// everyone who sets off as planned. Return the first minute that anyone
    /// could board at each stop.
    fn keep_useful_calls<L: DayLabels, const N: usize>(
        &mut self,
        steps: &[Step],
        pass: &Pass<[Planned; N]>,
        latest: &[u16],
    ) -> Vec<L> {
        let to_work = self.mode == QueryMode::ArriveBy;
        let allowed = L::within(0, N);
        // Whether each trip reaches the workplace after each number of rides.
        let leads: Vec<L> = pass
            .riding
            .iter()
            .map(|riding| {
                L::by_rides(|taken| {
                    let can_ride = taken < N && riding[N - 1 - taken].arrive() != NEVER;
                    if can_ride { 0xffff } else { 0 }
                })
            })
            .collect();

        let mut open = vec![L::NEVER; self.leave.len()];
        for (stop, &leave) in self.leave.iter().enumerate() {
            if leave != UNREACHABLE {
                let can_walk = |peer| can_walk_on(self.timetable, stop as u16, peer);
                self.reach_from(&mut open, stop as u16, L::within(leave, 1), can_walk);
            }
        }
        if !to_work {
            // People can get home this late.
            for open in &mut open {
                *open = open.since(MAX_LATE_HOME_MINS);
            }
        }
        self.follow(steps, &mut open, &leads, allowed);
        let spare = if to_work { MAX_CATCH_UP_MINS } else { 0 };

        // Whether people can change after getting off a trip of each kind.
        let can_change = |stop: usize, kind: u32| {
            pass.stops[stop].onward[kind as usize].alight(0).arrival() != NEVER
        };
        let mut kept = 0;
        let mut runs = Vec::with_capacity(self.runs.len());
        self.kinds.fill([false; 2]);
        for (index, &leads) in leads.iter().enumerate() {
            if !leads.is_set().0 {
                continue;
            }
            let run = self.runs[index];
            let (start, mut end) = (kept, kept);
            for i in run.start as usize..self.end_of(index) {
                let Call { stop, at: flags } = self.calls[i];
                let (id, at) = (usize::from(stop), flags & MINUTE);
                let can_board = flags & BOARD != 0
                    && (to_work || at <= latest[id] + MAX_CATCH_UP_MINS)
                    && (L::all(at + spare).at_least(open[id]) & leads).is_set().0;
                let can_alight =
                    flags & ALIGHT != 0 && (flags & FINISH != 0 || can_change(id, run.kind));
                // A ride needs somewhere to get off, which comes first here.
                if !can_alight && (kept == start || !can_board) {
                    continue;
                }
                let flag = |is_set: bool, flag: u16| if is_set { flag } else { 0 };
                self.calls[kept] = Call {
                    stop,
                    at: at | flags & FINISH | flag(can_board, BOARD) | flag(can_alight, ALIGHT),
                };
                kept += 1;
                if can_board {
                    end = kept;
                }
            }
            kept = end;
            if kept > start {
                for call in self.calls[start..kept]
                    .iter()
                    .filter(|c| c.at & ALIGHT != 0)
                {
                    self.kinds[usize::from(call.stop)][run.kind as usize] = true;
                }
                runs.push(Run {
                    start: start as u32,
                    ..run
                });
            }
        }
        self.calls.truncate(kept);
        self.calls.shrink_to_fit();
        self.runs = runs;
        open
    }

    /// Lower the first minute that people could be at `stop`, and at each stop
    /// that they can walk on to.
    fn reach_from<L: DayLabels>(
        &self,
        open: &mut [L],
        stop: u16,
        at: L,
        can_walk: impl Fn(u16) -> bool,
    ) {
        let (peers, walks) = match self.mode {
            QueryMode::ArriveBy => self.timetable.transfers_from(stop.into()),
            QueryMode::DepartAfter => self.timetable.transfers_to(stop.into()),
        };
        open[usize::from(stop)].lower(at);
        for (&peer, &walk) in peers.iter().zip(walks) {
            if can_walk(peer) {
                open[usize::from(peer)].lower(at.after(walk.into()));
            }
        }
    }

    /// Lower `open` to the first minute that anyone could be at each stop by
    /// riding trips that lead to the workplace, up to [`MAX_CATCH_UP_MINS`]
    /// late.
    fn follow<L: DayLabels>(&self, steps: &[Step], open: &mut [L], leads: &[L], allowed: L) {
        // How late each trip must run for someone to be on it.
        let mut late = vec![L::NEVER; self.runs.len()];
        for step in steps.iter().rev() {
            let (run, stop) = ((step.run & RUN) as usize, usize::from(step.stop));
            if step.run & RUN_ALIGHT != 0 && late[run] != L::NEVER {
                // Go on even if someone could already be here sooner. They may
                // have walked, and one walk never follows another, so only
                // people getting off can walk on from here.
                let at = late[run].ridden().after(step.at) | allowed;
                self.reach_from(open, step.stop, at, |_| true);
            }
            if step.run & RUN_BOARD != 0 && leads[run].is_set().0 {
                let can_catch = L::all(step.at + MAX_CATCH_UP_MINS).at_least(open[stop]);
                let wait = open[stop].since(step.at);
                let is_sooner = !wait.at_least(late[run]);
                late[run] = late[run].or(can_catch & leads[run] & is_sooner, wait);
            }
        }
    }

    /// Return whether each trip matters on simulated days.
    pub(crate) fn used_trips(&self) -> Vec<bool> {
        let mut used = vec![false; self.timetable.num_trips()];
        self.runs
            .iter()
            .for_each(|run| used[run.trip as usize] = true);
        used
    }

    /// Create the buffers for [`Self::time_day`].
    pub(crate) fn day_pass(&self) -> DayPass {
        DayPass {
            steps: Vec::new(),
            labels: match self.open {
                Open::AnyRides(_) => AnyPass::AnyRides(Pass::new(self.timetable)),
                Open::UpTo(_) => AnyPass::UpTo(Pass::new(self.timetable)),
            },
        }
    }

    /// Time every planned journey on a day with these delays, into `durations`.
    ///
    /// Never count less than planned. A late express could beat the slower
    /// train someone chose, but a bad day should not look better for it.
    pub(crate) fn time_day(&self, pass: &mut DayPass, delays: &[u16], durations: &mut [u16]) {
        let DayPass { steps, labels } = pass;
        self.sort_calls(Some(delays), steps);
        match (labels, &self.open) {
            (AnyPass::AnyRides(pass), Open::AnyRides(open)) => {
                self.run_day(steps, pass, open, durations);
            }
            (AnyPass::UpTo(pass), Open::UpTo(open)) => self.run_day(steps, pass, open, durations),
            _ => unreachable!("the buffers belong to another search"),
        }
    }

    fn run_day<L: DayLabels>(
        &self,
        steps: &[Step],
        pass: &mut Pass<L>,
        open: &[L],
        found: &mut [u16],
    ) {
        let (leave, arrive) = (&self.leave[..], &self.arrive[..]);
        let open = |stop: usize| open[stop];
        let rides = &mut Vec::new();
        let last = leave.iter().copied().min().unwrap_or(0);
        let mut ends: Vec<u16> = (0..=self.limit).collect();
        if self.mode == QueryMode::ArriveBy {
            // Find when people who leave as planned arrive. Nobody planned to
            // arrive before the first of them, so don't tell sooner times apart.
            let planned = leave
                .iter()
                .zip(arrive)
                .filter(|(at, _)| **at != UNREACHABLE);
            let soonest = planned.map(|(_, &arrive)| arrive).min().unwrap_or(0);
            for end in &mut ends {
                *end = soonest.max(*end);
            }
            found.fill(UNREACHABLE);
            self.sweep(
                steps,
                pass,
                &ends,
                last,
                open,
                rides,
                |stop, now, labels| {
                    let stop = usize::from(stop);
                    if leave[stop] <= now {
                        found[stop] = found[stop].min(labels.arrival());
                    }
                },
            );
        } else {
            // On the mirrored clock, find the last minute to leave home and
            // still reach the workplace when people really left it. Only the
            // minutes when someone did matter.
            ends.fill(NEVER);
            for (&leave, &arrive) in leave.iter().zip(arrive) {
                if leave != UNREACHABLE {
                    ends[usize::from(arrive)] = arrive;
                }
            }
            for at in (1..ends.len()).rev() {
                ends[at - 1] = ends[at - 1].min(ends[at]);
            }
            found.fill(0);
            let last = last.saturating_sub(MAX_LATE_HOME_MINS);
            self.sweep(
                steps,
                pass,
                &ends,
                last,
                open,
                rides,
                |stop, now, labels| {
                    let stop = usize::from(stop);
                    if labels.arrival() <= arrive[stop] {
                        found[stop] = found[stop].max(now);
                    }
                },
            );
        }
        self.count_mins(found);
    }

    /// Turn the minute found for each stop on a simulated day into how long the
    /// planned journey takes. That is the arrival at work, or on the way back,
    /// the mirrored minute of getting home.
    fn count_mins(&self, found: &mut [u16]) {
        for (stop, found) in found.iter_mut().enumerate() {
            let (leave, arrive) = (self.leave[stop], self.arrive[stop]);
            // Someone by work can walk there instead of waiting for a train.
            let no_ride = self.no_ride[stop];
            *found = if leave == UNREACHABLE {
                UNREACHABLE
            } else if self.mode == QueryMode::ArriveBy {
                match leave.saturating_add(no_ride).min(*found) {
                    NEVER.. => UNREACHABLE,
                    at => at.max(arrive) - leave,
                }
            } else {
                match arrive.saturating_sub(no_ride).max(*found) {
                    at if at + MAX_LATE_HOME_MINS < leave => UNREACHABLE,
                    at => arrive - at.min(leave),
                }
            };
        }
    }

    /// Sort the calls that run on this day from the last to the first, keeping
    /// each trip's own calls in order within a minute.
    fn sort_calls(&self, delays: Option<&[u16]>, steps: &mut Vec<Step>) {
        // Minutes to add to each call of a trip, which wrap to move them
        // earlier. A train that is very late is no better than a cancelled one.
        let shift = |run: &Run| {
            let delay = delays.map_or(0, |delays| delays[run.trip as usize]);
            (delay <= MAX_JOURNEY_MINS).then_some(match self.mode {
                QueryMode::ArriveBy => delay,
                QueryMode::DepartAfter => delay.wrapping_neg(),
            })
        };
        let mut next = vec![0u32; (1 << 14) + 1];
        for (index, run) in self.runs.iter().enumerate() {
            let Some(shift) = shift(run) else { continue };
            for call in &self.calls[run.start as usize..self.end_of(index)] {
                next[usize::from((call.at & MINUTE).wrapping_add(shift) & MINUTE)] += 1;
            }
        }
        let mut total = 0;
        for next in next[..=usize::from(self.limit)].iter_mut().rev() {
            total += std::mem::replace(next, total);
        }
        steps.clear();
        steps.resize(total as usize, Step::default());
        for (index, run) in self.runs.iter().enumerate() {
            let Some(shift) = shift(run) else { continue };
            let surface = if run.kind == 1 { RUN_SURFACE } else { 0 };
            for call in &self.calls[run.start as usize..self.end_of(index)] {
                let at = (call.at & MINUTE).wrapping_add(shift);
                if at <= self.limit {
                    let flags = u32::from(call.at & !MINUTE) << 16;
                    let next = &mut next[usize::from(at)];
                    steps[*next as usize] = Step {
                        run: index as u32 | flags | surface,
                        stop: call.stop,
                        at,
                    };
                    *next += 1;
                }
            }
        }
    }

    /// Go through sorted calls from the last minute to the first, stopping
    /// after minute `last`. Reaching the workplace at minute `i` counts as
    /// `ends[i]`, or not at all when that is [`NEVER`] or missing.
    ///
    /// Pass the labels of a stop where people could leave this minute to
    /// `reached`. On a simulated day, `open` gives the first minute when
    /// boarding at a stop matters. Planning adds every ride to `rides`.
    #[inline]
    fn sweep<L: Labels>(
        &self,
        steps: &[Step],
        pass: &mut Pass<L>,
        ends: &[u16],
        last: u16,
        open: impl Fn(usize) -> L,
        rides: &mut Vec<Ride>,
        mut reached: impl FnMut(u16, u16, &L),
    ) {
        let Pass { stops, riding, due } = pass;
        let limit = ends.len() as u16 - 1;
        let never = StopLabels {
            board: [L::NEVER; 2],
            onward: [L::NEVER; 2],
        };
        stops.clear();
        stops.resize(self.finish.len(), never);
        riding.clear();
        riding.resize(self.runs.len(), L::NEVER);
        due.iter_mut().for_each(Vec::clear);

        let minutes = due.len() as u16;
        let start = steps.partition_point(|step| step.at > limit);
        let end = steps.partition_point(|step| step.at >= last);
        let mut now = limit + 1;
        for step in &steps[start..end] {
            while now > step.at {
                now -= 1;
                settle(
                    now,
                    &mut due[usize::from(now % minutes)],
                    stops,
                    &mut reached,
                );
            }
            let here = &mut stops[usize::from(step.stop)];
            let run = (step.run & RUN) as usize;
            let kind = usize::from(step.run & RUN_SURFACE != 0);
            let riding = &mut riding[run];
            if step.run & RUN_BOARD != 0 {
                let ride = || Ride {
                    trip: self.runs[run].trip,
                    next: NO_RIDE,
                    board: step.stop,
                    alight: 0,
                    leave: now,
                };
                let open = || open(usize::from(step.stop));
                let board = &mut here.board[kind];
                let (is_lower, spreads) = board.board(*riding, open, now, ride, rides);
                if is_lower {
                    let labels = *board;
                    reached(step.stop, now, &labels);
                    // This minute's list is done, so round up a walk of no
                    // minutes. The snapshots have none.
                    let mut offer = |to: u16, slot: u16, wait: u16| {
                        match now.checked_sub(wait.max(1)) {
                            Some(at) if at < last => {}
                            Some(at) if spreads => {
                                due[usize::from(at % minutes)].push((to, slot, labels));
                            }
                            // Nobody can change here, so only people who set
                            // off nearby can use it.
                            Some(at) if slot == FIRST_WALK => reached(to, at, &labels),
                            _ => {}
                        }
                    };
                    let start = self.walk_starts[usize::from(step.stop)] as usize;
                    let end = self.walk_starts[usize::from(step.stop) + 1] as usize;
                    for &(peer, slot, walk) in &self.walks[start..end] {
                        offer(peer, slot, walk.into());
                    }
                    if spreads {
                        let kinds = self.kinds[usize::from(step.stop)];
                        for (slot, _) in kinds.iter().enumerate().filter(|(_, has)| **has) {
                            offer(step.stop, slot as u16, change_mins(kind + slot == 0));
                        }
                    }
                }
            }
            if step.run & RUN_ALIGHT != 0 {
                riding.lower(here.onward[kind].alight(step.stop));
                if step.run & RUN_FINISH != 0 {
                    let done = now + self.finish[usize::from(step.stop)];
                    if let Some(&end) = ends.get(usize::from(done)) {
                        riding.finish(done, end, step.stop);
                    }
                }
            }
        }
        while now > last {
            now -= 1;
            settle(
                now,
                &mut due[usize::from(now % minutes)],
                stops,
                &mut reached,
            );
        }
    }
}

/// Apply the labels that start to hold at `now`.
#[inline]
fn settle<L: Labels>(
    now: u16,
    due: &mut Vec<(u16, u16, L)>,
    stops: &mut [StopLabels<L>],
    reached: &mut impl FnMut(u16, u16, &L),
) {
    for (stop, slot, labels) in due.drain(..) {
        let onward = &mut stops[usize::from(stop)].onward;
        if slot >= WALK {
            onward[0].lower(labels);
            onward[1].lower(labels);
            if slot == FIRST_WALK {
                reached(stop, now, &labels);
            }
        } else {
            onward[usize::from(slot)].lower(labels);
        }
    }
}

/// Return whether people can walk between `end`, where their journey starts or
/// ends, and `stop`, as well as between their home or work and `end`.
fn can_walk_on(timetable: &Timetable, end: u16, stop: u16) -> bool {
    let modes = |stop: u16| {
        let routes = timetable.routes_at_stop(stop.into()).iter();
        routes.map(|&route| timetable.route_transit_mode(route.into()))
    };
    modes(end).len() == 0 && modes(stop).all(|mode| mode != TransitMode::Bus)
}

/// Return the shortest time to change at one stop.
const fn change_mins(both_rail: bool) -> u16 {
    if both_rail {
        SAME_STOP_RAIL_TRANSFER_MINS
    } else {
        SAME_STOP_BUS_TRANSFER_MINS
    }
}

/// The journey planned from (or to) every stop.
#[derive(Debug, Clone)]
pub struct RaptorResult {
    mode: QueryMode,
    /// Minutes from leaving to arriving per stop, or [`UNREACHABLE`].
    pub durations: Vec<u16>,
    /// Minute each journey leaves its first stop, or [`UNREACHABLE`].
    pub departures: Vec<u16>,
    target_stops: Vec<u16>,
    target_walks: Vec<u8>,
    first_rides: Vec<u32>,
    rides: Vec<Ride>,
}

impl RaptorResult {
    /// Copy a ride and the ones after it from `found`, once each, and return
    /// its new position.
    fn keep_rides(&mut self, found: &[Ride], moved: &mut [u32], first: u32) -> u32 {
        if first == NO_RIDE {
            return NO_RIDE;
        }
        let index = first as usize;
        if moved[index] == NO_RIDE {
            let next = self.keep_rides(found, moved, found[index].next);
            moved[index] = self.rides.len() as u32;
            self.rides.push(Ride {
                next,
                ..found[index]
            });
        }
        moved[index]
    }

    /// Return the minute the journey planned for `stop_id` leaves home, or a
    /// target stop on the way back.
    pub fn departure_mins(&self, stop_id: u16, home_walk_mins: u8) -> Option<u16> {
        let departure = self.departures[usize::from(stop_id)];
        if departure == UNREACHABLE || self.mode == QueryMode::DepartAfter {
            return (departure != UNREACHABLE).then_some(departure);
        }
        departure.checked_sub(home_walk_mins.into())
    }

    /// Rank the journey planned for `stop_id` against others that take as long
    /// from door to door, with the last to reach work or the first home lowest.
    pub(crate) fn tie_rank(&self, stop_id: u16) -> u16 {
        let stop = usize::from(stop_id);
        match self.mode {
            QueryMode::ArriveBy => !self.departures[stop].wrapping_add(self.durations[stop]),
            QueryMode::DepartAfter => self.departures[stop],
        }
    }

    /// List the legs of the journey planned for `stop_id`, in the order people
    /// travel: towards a target stop for [`QueryMode::ArriveBy`], or from one
    /// for [`QueryMode::DepartAfter`]. A walk between a target stop and the
    /// workplace has no name at the workplace's end.
    pub fn reconstruct_legs(
        &self,
        stop_id: u16,
        timetable: &Timetable,
        delays: &DelayTable,
    ) -> Vec<JourneyLeg> {
        let to_work = self.mode == QueryMode::ArriveBy;
        let mut legs = Vec::new();
        let Some(&(mut ride)) = self.first_rides.get(usize::from(stop_id)) else {
            return legs;
        };
        if self.durations[usize::from(stop_id)] == UNREACHABLE {
            return legs;
        }
        let mut at = stop_id;
        while ride != NO_RIDE {
            let current = &self.rides[ride as usize];
            legs.extend(self.walk_leg(at, &[current.board], timetable));
            legs.push(self.ride_leg(current, timetable, delays));
            at = current.alight;
            ride = current.next;
        }
        if self.target_walks.is_empty() {
            legs.extend(self.walk_leg(at, &self.target_stops, timetable));
        } else {
            let targets = self.target_stops.iter().zip(&self.target_walks);
            let ends = targets.filter_map(|(&target, &last)| {
                if target == at {
                    return Some((last.into(), target, last));
                }
                // Without a ride, people walk straight there from their stop.
                if legs.is_empty() {
                    return None;
                }
                let (_, walk) = self.nearest(at, &[target], timetable)?;
                can_walk_on(timetable, target, at).then_some((
                    u16::from(walk) + u16::from(last),
                    target,
                    last,
                ))
            });
            let (_, target, last) = ends.min().expect("a journey ends near the workplace");
            legs.extend(self.walk_leg(at, &[target], timetable));
            let mut walk = self.describe_walk([target; 2], last, timetable);
            let workplace = if to_work {
                &mut walk.to_stop_name
            } else {
                &mut walk.from_stop_name
            };
            workplace.clear();
            legs.push(walk);
        }
        if !to_work {
            legs.reverse();
        }
        legs
    }

    /// Find the nearest of `ends` to walk to from `stop`, with its minutes.
    fn nearest(&self, stop: u16, ends: &[u16], timetable: &Timetable) -> Option<(u16, u8)> {
        let (peers, walks) = if self.mode == QueryMode::ArriveBy {
            timetable.transfers_from(stop.into())
        } else {
            timetable.transfers_to(stop.into())
        };
        let walks = peers.iter().copied().zip(walks.iter().copied());
        walks
            .filter(|(peer, _)| ends.contains(peer))
            .min_by_key(|&(_, walk)| walk)
    }

    /// Describe the shortest walk from `stop` to one of `ends`, if any.
    fn walk_leg(&self, stop: u16, ends: &[u16], timetable: &Timetable) -> Option<JourneyLeg> {
        if ends.contains(&stop) {
            return None;
        }
        let (end, walk) = self.nearest(stop, ends, timetable)?;
        Some(self.describe_walk([stop, end], walk, timetable))
    }

    fn describe_walk(&self, mut ends: [u16; 2], mins: u8, timetable: &Timetable) -> JourneyLeg {
        if self.mode == QueryMode::DepartAfter {
            ends.reverse();
        }
        let [from, to] = ends;
        JourneyLeg {
            kind: LegKind::Transfer,
            route_name: None,
            mode: None,
            from_stop_id: from,
            from_stop_name: timetable.stop_name(from.into()).to_owned(),
            to_stop_id: to,
            to_stop_name: timetable.stop_name(to.into()).to_owned(),
            departure_mins: None,
            arrival_mins: None,
            duration_mins: mins.into(),
            delay_profile_id: None,
            p_cancel_bps: 0,
            p50_delay_s: 0,
            p90_delay_s: 0,
        }
    }

    fn ride_leg(&self, ride: &Ride, timetable: &Timetable, delays: &DelayTable) -> JourneyLeg {
        let trip = ride.trip as usize;
        let route = timetable
            .route_trip_offsets
            .partition_point(|&start| start <= ride.trip)
            - 1;
        let stops = timetable.stops_of_route(route);
        let (arrivals, departures) = timetable.trip_stop_times(trip);
        // A looping trip can call at a stop twice, so match the time as well.
        let (from, to) = if self.mode == QueryMode::ArriveBy {
            let from = (0..stops.len())
                .find(|&i| stops[i] == ride.board && departures[i] == ride.leave)
                .expect("a ride starts at one of its trip's calls");
            let to = (from + 1..stops.len())
                .find(|&i| stops[i] == ride.alight && arrivals[i] != NOT_SERVED);
            (from, to.expect("a ride ends at a later call"))
        } else {
            let to = (0..stops.len())
                .rfind(|&i| stops[i] == ride.board && arrivals[i] == MIRROR - ride.leave)
                .expect("a ride ends at one of its trip's calls");
            let from = (0..to).rfind(|&i| stops[i] == ride.alight && departures[i] != NOT_SERVED);
            (from.expect("a ride starts at an earlier call"), to)
        };
        let profile = timetable.trip_delay_profile_id[trip];
        let known = (usize::from(profile) < delays.num_profiles()).then_some(usize::from(profile));
        JourneyLeg {
            kind: LegKind::Transit,
            route_name: Some(timetable.route_name(route).to_owned()),
            mode: Some(timetable.route_transit_mode(route)),
            from_stop_id: stops[from],
            from_stop_name: timetable.stop_name(stops[from].into()).to_owned(),
            to_stop_id: stops[to],
            to_stop_name: timetable.stop_name(stops[to].into()).to_owned(),
            departure_mins: Some(departures[from]),
            arrival_mins: Some(arrivals[to]),
            duration_mins: arrivals[to] - departures[from],
            delay_profile_id: known.map(|_| profile),
            p_cancel_bps: known.map_or(0, |id| delays.p_cancel_bps[id]),
            p50_delay_s: known.map_or(0, |id| delays.p50_delay_s(id)),
            p90_delay_s: known.map_or(0, |id| delays.p90_delay_s(id)),
        }
    }
}

/// Plan the journey from (or to) every stop by the timetable.
pub fn run_raptor(
    timetable: &Timetable,
    query: &RaptorQuery<'_>,
) -> Result<RaptorResult, QueryError> {
    query.validate(timetable)?;
    Ok(Search::plan(timetable, query, Some(CHOICE_MINS), false).1)
}

/// Plan the first journey to arrive at every stop after leaving a target stop
/// from the chosen time on, within four hours of it. With
/// [`QueryMode::ArriveBy`], plan the last one to leave in the four hours before
/// the chosen time that still arrives by then.
pub fn run_raptor_first_arrival(
    timetable: &Timetable,
    query: &RaptorQuery<'_>,
) -> Result<RaptorResult, QueryError> {
    query.validate(timetable)?;
    Ok(Search::plan(timetable, query, None, false).1)
}

/// List when to leave `from_stop` and when each journey reaches a target stop,
/// from the last to the first, leaving out any that a later one catches up.
/// Journeys leave within six hours of the query's time and arrive by it, so its
/// mode must be [`QueryMode::ArriveBy`].
pub fn list_journeys(
    timetable: &Timetable,
    query: &RaptorQuery<'_>,
    from_stop: u16,
) -> Result<Vec<(u16, u16)>, QueryError> {
    query.validate(timetable)?;
    let limit = query.time_mins.min(MAX_STOP_TIME_MINS);
    let first = limit.saturating_sub(MAX_NIGHT_MINS);
    let search = Search::new(timetable, query, first, limit);
    let mut steps = Vec::new();
    search.sort_calls(None, &mut steps);
    let ends: Vec<u16> = (0..=limit).collect();
    // Take the arrival for the number of rides allowed, out of 1 to 4.
    let shift = 16 * u32::from(query.max_rounds.clamp(1, DEFAULT_MAX_ROUNDS) - 1);
    // Some walks are offered before later ones, so sort them out afterwards.
    let mut soonest = vec![NEVER; ends.len()];
    search.sweep(
        &steps,
        &mut Pass::<u64>::new(timetable),
        &ends,
        first,
        |_| 0,
        &mut Vec::new(),
        |stop, now, labels| {
            if stop == from_stop {
                let soonest = &mut soonest[usize::from(now)];
                *soonest = (*soonest).min((labels >> shift) as u16);
            }
        },
    );
    let mut journeys: Vec<(u16, u16)> = Vec::new();
    for (leave, &arrive) in soonest.iter().enumerate().rev() {
        if arrive < journeys.last().map_or(NEVER, |last| last.1) {
            journeys.push((leave as u16, arrive));
        }
    }
    Ok(journeys)
}

/// Time every planned journey on one day, from each trip's delay in minutes or
/// [`TRIP_CANCELLED`].
pub fn time_day(
    timetable: &Timetable,
    query: &RaptorQuery<'_>,
    trip_delays: &[u16],
) -> Result<Vec<u16>, QueryError> {
    query.validate(timetable)?;
    if trip_delays.len() != timetable.num_trips() {
        return Err(QueryError::InvalidPerturbationLength {
            expected: timetable.num_trips(),
            actual: trip_delays.len(),
        });
    }
    let (search, _) = Search::plan(timetable, query, Some(CHOICE_MINS), true);
    let mut durations = vec![UNREACHABLE; timetable.num_stops()];
    search.time_day(&mut search.day_pass(), trip_delays, &mut durations);
    Ok(durations)
}
