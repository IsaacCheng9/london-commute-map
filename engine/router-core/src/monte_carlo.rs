//! Seeded Monte Carlo reliability simulation, H3 hex projection, dual-pin
//! overlap, and journey explainability.

#[cfg(feature = "parallel")]
use rayon::prelude::*;

use crate::raptor::{
    CHOICE_MINS, JourneyLeg, LegKind, QueryError, RaptorQuery, RaptorResult, Search,
    TRIP_CANCELLED, UNREACHABLE, run_raptor,
};
use crate::snapshot::{
    DelayTable, MAX_CANCEL_BPS, MAX_WALK_MINS, RentTable, Timetable, TransitMode, WalkTable,
};

/// Default number of simulated days. The map uses the same for rail alone.
pub const DEFAULT_NUM_DRAWS: u16 = 100;

/// Correlation coefficient (`rho`) coupling trips that share a `profile_id` in
/// each Monte Carlo draw via a one-factor Gaussian copula.
///
/// Each draw samples one shared disruption factor `Z_p ~ N(0, 1)` per delay
/// profile and combines it with an independent per-trip shock `eps ~ N(0, 1)`
/// as `x = sqrt(rho) * Z_p + sqrt(1 - rho) * eps`, then maps `x` through the
/// standard normal CDF to `Uniform(0, 1)` before looking up `delays.bin`.
/// Because `x ~ N(0, 1)`, every single-trip marginal quantile distribution is
/// preserved without bias while trips on the same line or bus profile suffer
/// correlated disruptions and trips on different profiles remain independent.
pub const DELAY_PROFILE_CORRELATION: f64 = 0.75;

/// Quantile probability knots corresponding to the 9 stored delay quantiles.
const QUANTILE_PROBS: [f64; 9] = [0.10, 0.25, 0.50, 0.60, 0.70, 0.80, 0.90, 0.95, 0.99];

/// `SplitMix64` mixing function used to derive independent seeds for each line
/// and trip.
#[inline]
pub const fn splitmix64(mut x: u64) -> u64 {
    x = x.wrapping_add(0x9e37_79b9_7f4a_7c15);
    let mut z = x;
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^ (z >> 31)
}

/// Deterministic, zero-dependency `xoshiro256**` PRNG.
///
/// Produces identical sequences across native architectures and `wasm32`.
#[derive(Debug, Clone)]
pub struct Xoshiro256StarStar {
    state: [u64; 4],
}

impl Xoshiro256StarStar {
    /// Seeds a generator from a single 64-bit seed via `SplitMix64`.
    pub const fn seed_from_u64(seed: u64) -> Self {
        let s0 = splitmix64(seed);
        let s1 = splitmix64(s0);
        let s2 = splitmix64(s1);
        let s3 = splitmix64(s2);
        Self {
            state: [s0, s1, s2, s3],
        }
    }

    /// Generates the next uniform `u64`.
    #[inline]
    pub const fn next_u64(&mut self) -> u64 {
        let result = self.state[1].wrapping_mul(5).rotate_left(7).wrapping_mul(9);
        let t = self.state[1] << 17;

        self.state[2] ^= self.state[0];
        self.state[3] ^= self.state[1];
        self.state[1] ^= self.state[2];
        self.state[0] ^= self.state[3];

        self.state[2] ^= t;
        self.state[3] = self.state[3].rotate_left(45);

        result
    }

    /// Generates a uniform `f64` in `[0.0, 1.0)` with 53 bits of precision.
    #[inline]
    pub fn next_f64(&mut self) -> f64 {
        // Use the top 53 bits for exact IEEE-754 mantissa resolution.
        ((self.next_u64() >> 11) as f64) * (1.0 / ((1u64 << 53) as f64))
    }

    /// Generates a uniform integer in `0..bound` (non-zero bound).
    #[inline]
    pub fn next_bounded_u16(&mut self, bound: u16) -> u16 {
        // Lemire-style multiply-high reduction on 32 bits for fast unbiased range.
        let r = self.next_u64() >> 32;
        ((r * u64::from(bound)) >> 32) as u16
    }
}

/// Samples a non-negative delay in minutes from a 9-quantile profile.
#[inline]
pub fn sample_delay_mins(quantiles_s: &[i16], u: f64) -> u16 {
    debug_assert_eq!(quantiles_s.len(), 9);
    let delay_s = if u <= QUANTILE_PROBS[0] {
        f64::from(quantiles_s[0])
    } else if u >= QUANTILE_PROBS[8] {
        f64::from(quantiles_s[8])
    } else {
        let mut interpolated = f64::from(quantiles_s[8]);
        for i in 0..8 {
            if u <= QUANTILE_PROBS[i + 1] {
                let frac = (u - QUANTILE_PROBS[i]) / (QUANTILE_PROBS[i + 1] - QUANTILE_PROBS[i]);
                let q0 = f64::from(quantiles_s[i]);
                let q1 = f64::from(quantiles_s[i + 1]);
                interpolated = q0 + frac * (q1 - q0);
                break;
            }
        }
        interpolated
    };

    if delay_s <= 0.0 {
        0
    } else {
        (delay_s / 60.0).round().min(f64::from(UNREACHABLE - 1)) as u16
    }
}

/// Approximate the standard normal CDF `Phi(x)` via Abramowitz and Stegun
/// formula 7.1.26 for `erfc` (max error `7.5e-8`), clamped to `[0.0, 1.0]`.
#[inline]
fn normal_cdf(x: f64) -> f64 {
    const P: f64 = 0.327_591_1;
    const A1: f64 = 0.254_829_592;
    const A2: f64 = -0.284_496_736;
    const A3: f64 = 1.421_413_741;
    const A4: f64 = -1.453_152_027;
    const A5: f64 = 1.061_405_429;

    let z = x.abs() * std::f64::consts::FRAC_1_SQRT_2;
    let t = 1.0 / (1.0 + P * z);
    let poly = t * (A1 + t * (A2 + t * (A3 + t * (A4 + t * A5))));
    let half_erfc = 0.5 * poly * (-z * z).exp();
    let cdf = if x >= 0.0 { 1.0 - half_erfc } else { half_erfc };
    cdf.clamp(0.0, 1.0)
}

/// Invert [`normal_cdf`] by halving the range, as only a few values need it.
fn normal_quantile(share: f64) -> f64 {
    let (mut low, mut high) = (-8.0, 8.0);
    for _ in 0..50 {
        let middle = f64::midpoint(low, high);
        if normal_cdf(middle) < share {
            low = middle;
        } else {
            high = middle;
        }
    }
    low
}

/// Steps in a table of delays by normal value, from -4 to 4.
const DELAY_STEPS: usize = 1024;

/// Delays of the trips that matter, spread evenly over the simulated days.
///
/// Give each line and each trip its own shuffled copy of the same evenly
/// spaced normal values, one a day. Independent draws would leave some lines
/// with too many bad days and others with too few, and need more days for the
/// same accuracy.
struct SpreadDelays {
    trips: Vec<usize>,
    /// Minutes late by trip, then by day.
    delays: Vec<u16>,
    num_days: usize,
}

impl SpreadDelays {
    /// Sample `num_days` days for the trips marked in `used`.
    ///
    /// Each trip has its own seed, so its delays are the same in every search.
    fn new(
        timetable: &Timetable,
        delays: &DelayTable,
        used: &[bool],
        num_days: u16,
        seed: u64,
    ) -> Self {
        let days = usize::from(num_days);
        let normals: Vec<f64> = (0..days)
            .map(|day| normal_quantile((day as f64 + 0.5) / days as f64))
            .collect();
        let mut order: Vec<u16> = Vec::with_capacity(days);
        let mut shuffle = |rng: &mut Xoshiro256StarStar, weight: f64, out: &mut Vec<f64>| {
            order.clear();
            order.extend(0..num_days);
            for i in (1..days).rev() {
                order.swap(i, rng.next_bounded_u16(i as u16 + 1).into());
            }
            out.clear();
            out.extend(order.iter().map(|&i| weight * normals[usize::from(i)]));
        };
        // The tables take a tenth of a rail search, which may need no days.
        let num_lines = if days == 0 { 0 } else { delays.num_profiles() };
        let lines: Vec<(Vec<f64>, Vec<u16>)> = (0..num_lines)
            .map(|line| {
                let mut rng = Xoshiro256StarStar::seed_from_u64(splitmix64(!seed) ^ line as u64);
                let mut shared = Vec::new();
                shuffle(&mut rng, DELAY_PROFILE_CORRELATION.sqrt(), &mut shared);
                let delay_at = |step: usize| {
                    let x = (step as f64 + 0.5) * 8.0 / DELAY_STEPS as f64 - 4.0;
                    sample_delay_mins(delays.quantiles(line), normal_cdf(x))
                };
                (shared, (0..DELAY_STEPS).map(delay_at).collect())
            })
            .collect();

        let trips: Vec<usize> = (0..used.len()).filter(|&trip| used[trip]).collect();
        let mut sampled = vec![0; trips.len() * days];
        let mut own = Vec::new();
        for (&trip, sampled) in trips.iter().zip(sampled.chunks_mut(days.max(1))) {
            // Trips without a known profile always run on time.
            let line = usize::from(timetable.trip_delay_profile_id[trip]);
            let Some((shared, delay_at)) = lines.get(line) else {
                continue;
            };
            let mut rng = Xoshiro256StarStar::seed_from_u64(splitmix64(seed) ^ trip as u64);
            shuffle(&mut rng, (1.0 - DELAY_PROFILE_CORRELATION).sqrt(), &mut own);
            for ((mins, shared), own) in sampled.iter_mut().zip(shared).zip(&own) {
                let step = (shared + own + 4.0) * (DELAY_STEPS as f64 / 8.0);
                *mins = delay_at[(step as usize).min(DELAY_STEPS - 1)];
            }
            // Cancel as many days as expected, rounded up or down at random.
            // Choose them for each trip, so a line never loses every train.
            let share = f64::from(delays.p_cancel_bps[line]) / f64::from(MAX_CANCEL_BPS);
            let mut left = (share * days as f64 + rng.next_f64()) as usize;
            while left > 0 {
                let mins = &mut sampled[usize::from(rng.next_bounded_u16(num_days))];
                left -= usize::from(*mins != TRIP_CANCELLED);
                *mins = TRIP_CANCELLED;
            }
        }
        Self {
            trips,
            delays: sampled,
            num_days: days,
        }
    }

    /// Copy one day's delays into a list of every trip.
    fn copy_day(&self, day: usize, trip_delays: &mut [u16]) {
        for (&trip, mins) in self.trips.iter().zip(self.delays.chunks(self.num_days)) {
            trip_delays[trip] = mins[day];
        }
    }
}

/// Per-station output of the Monte Carlo reliability engine.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct MonteCarloStationResult {
    pub scheduled_mins: Vec<u16>,
    pub p50_mins: Vec<u16>,
    pub p90_mins: Vec<u16>,
    pub num_draws: u16,
    pub seed: u64,
}

/// Per-hex door-to-door output after projecting station times through `WalkTable`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct MonteCarloHexResult {
    pub scheduled_mins: Vec<u16>,
    pub p50_mins: Vec<u16>,
    pub p90_mins: Vec<u16>,
    pub num_hexes: usize,
}

/// Dominant reliability risk driver on an explained journey.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct ReliabilityRisk {
    pub route_name: String,
    pub mode: TransitMode,
    pub from_stop_name: String,
    pub to_stop_name: String,
    pub p_cancel_bps: u16,
    pub p50_delay_s: i16,
    pub p90_delay_s: i16,
    pub summary: String,
}

/// One way to reach stations, such as cycling.
///
/// Where several are allowed, list any that must save time after the others.
#[derive(Debug, Clone, Copy)]
pub struct AccessWay<'a> {
    pub name: &'static str,
    pub table: &'a WalkTable,
    /// Position of each of the table's hexes in [`SharedHexes`], or `None` when
    /// this is the only way.
    pub hex_remap: Option<&'a [usize]>,
    pub max_mins: u8,
    /// Fewest scheduled minutes to save over the ways before it. If there are
    /// any, use this way for typical and bad days too where it saves enough,
    /// because people can't tell in the morning which it will be.
    pub min_saving_mins: u16,
}

impl AccessWay<'_> {
    /// Compare this way with the best before it, each as its scheduled minutes
    /// and then its order between equal journeys. Prefer the earlier way to the
    /// same journey. With no earlier route, any is worth it.
    fn is_better(&self, new: (u16, u16), best: (u16, u16)) -> bool {
        if self.min_saving_mins == 0 {
            new < best
        } else {
            best.0.saturating_sub(new.0) >= self.min_saving_mins
        }
    }

    /// Lower `hex_mins` to any quicker time this way.
    fn project_into(&self, station_mins: &[u16], hex_mins: &mut [u16]) {
        project_table_into(
            station_mins,
            self.table,
            self.max_mins,
            self.hex_remap,
            hex_mins,
            None,
        );
    }
}

/// Hexes that several access tables cover between them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedHexes {
    /// Strictly ascending unique H3 Resolution-9 indices across the tables.
    pub hex_h3_indices: Vec<u64>,
    /// For each table, the position of each of its hexes in `hex_h3_indices`.
    pub remaps: Vec<Vec<usize>>,
}

impl SharedHexes {
    pub fn build(tables: &[&WalkTable]) -> Self {
        let hexes = tables.iter().flat_map(|table| &table.hex_h3_indices);
        let mut hex_h3_indices: Vec<u64> = hexes.copied().collect();
        hex_h3_indices.sort_unstable();
        hex_h3_indices.dedup();
        let remap = |table: &&WalkTable| {
            let hexes = table.hex_h3_indices.iter();
            // Every hex is there, so its place is the number of hexes before it.
            hexes
                .map(|hex| hex_h3_indices.partition_point(|other| other < hex))
                .collect()
        };
        let remaps = tables.iter().map(remap).collect();
        Self {
            hex_h3_indices,
            remaps,
        }
    }
}

/// Full door-to-door explanation for a single H3 hex.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct HexExplanation {
    pub hex_index: usize,
    pub h3_index: u64,
    pub best_station_id: Option<u16>,
    pub best_station_name: Option<String>,
    /// Station access time in minutes, by whichever way `access_mode` says. A
    /// drive includes the time to park.
    pub walk_mins: Option<u8>,
    /// Minute the scheduled journey leaves home, or on the way back, the
    /// target station or the workplace near it.
    pub departure_mins: Option<u16>,
    /// Selected access mode (`"walk"`, `"cycle"` or `"drive"`) for access-aware
    /// queries, or `None` for legacy queries and unreachable hexes.
    #[cfg_attr(
        feature = "serde",
        serde(default, skip_serializing_if = "Option::is_none")
    )]
    pub access_mode: Option<String>,
    pub scheduled_mins: u16,
    pub p50_mins: u16,
    pub p90_mins: u16,
    pub median_rent_gbp: Option<u16>,
    pub median_rent_1bed_gbp: Option<u16>,
    pub median_rent_2bed_gbp: Option<u16>,
    pub median_rent_3bed_gbp: Option<u16>,
    pub median_price_k_gbp: Option<u16>,
    pub price_sales_count: Option<u16>,
    pub last_sold_days: Option<u16>,
    pub legs: Vec<JourneyLeg>,
    pub dominant_risk: Option<ReliabilityRisk>,
}

/// Returns the nearest-rank percentile (`1..=100`) from an already-sorted slice.
#[inline]
fn percentile_sorted(sorted: &[u16], pct: usize) -> u16 {
    let n = sorted.len();
    if n == 0 {
        return UNREACHABLE;
    }
    let rank = (n * pct).div_ceil(100);
    let idx = rank.saturating_sub(1).min(n - 1);
    sorted[idx]
}

fn aggregate_draws(
    num_stops: usize,
    scheduled_mins: Vec<u16>,
    draw_matrix: &[u16],
    num_draws: u16,
    seed: u64,
) -> MonteCarloStationResult {
    let draws = usize::from(num_draws);
    if draws == 0 {
        return MonteCarloStationResult {
            p50_mins: scheduled_mins.clone(),
            p90_mins: scheduled_mins.clone(),
            scheduled_mins,
            num_draws,
            seed,
        };
    }

    let mut p50_mins = vec![UNREACHABLE; num_stops];
    let mut p90_mins = vec![UNREACHABLE; num_stops];
    let mut scratch = vec![0u16; draws];

    for stop in 0..num_stops {
        for d in 0..draws {
            scratch[d] = draw_matrix[d * num_stops + stop];
        }
        scratch.sort_unstable();
        p50_mins[stop] = percentile_sorted(&scratch, 50);
        p90_mins[stop] = percentile_sorted(&scratch, 90);
    }

    MonteCarloStationResult {
        scheduled_mins,
        p50_mins,
        p90_mins,
        num_draws,
        seed,
    }
}

/// Runs sequential (single-threaded, WASM-equivalent) Monte Carlo RAPTOR.
pub fn run_monte_carlo_sequential(
    timetable: &Timetable,
    delays: &DelayTable,
    query: &RaptorQuery<'_>,
    num_draws: u16,
    seed: u64,
) -> Result<MonteCarloStationResult, QueryError> {
    plan_and_simulate(timetable, delays, query, num_draws, seed).map(|(_, times)| times)
}

/// Plan every journey, then time it on `num_draws` simulated days.
pub fn plan_and_simulate(
    timetable: &Timetable,
    delays: &DelayTable,
    query: &RaptorQuery<'_>,
    num_draws: u16,
    seed: u64,
) -> Result<(RaptorResult, MonteCarloStationResult), QueryError> {
    query.validate(timetable)?;
    timetable.validate_against_delays(delays)?;

    let num_stops = timetable.num_stops();
    let (search, plan) = Search::plan(timetable, query, Some(CHOICE_MINS), num_draws > 0);
    let spread = SpreadDelays::new(timetable, delays, &search.used_trips(), num_draws, seed);
    let mut draw_matrix = vec![UNREACHABLE; usize::from(num_draws) * num_stops];
    let mut pass = search.day_pass();
    let mut trip_delays = vec![0u16; timetable.num_trips()];
    for (day, row) in draw_matrix.chunks_mut(num_stops).enumerate() {
        spread.copy_day(day, &mut trip_delays);
        search.time_day(&mut pass, &trip_delays, row);
    }
    let scheduled_mins = plan.durations.clone();
    let times = aggregate_draws(num_stops, scheduled_mins, &draw_matrix, num_draws, seed);
    Ok((plan, times))
}

/// Runs parallel (`rayon`) Monte Carlo RAPTOR with bit-for-bit identical results
/// to [`run_monte_carlo_sequential`].
#[cfg(feature = "parallel")]
pub fn run_monte_carlo_parallel(
    timetable: &Timetable,
    delays: &DelayTable,
    query: &RaptorQuery<'_>,
    num_draws: u16,
    seed: u64,
) -> Result<MonteCarloStationResult, QueryError> {
    query.validate(timetable)?;
    timetable.validate_against_delays(delays)?;

    let num_stops = timetable.num_stops();
    let (search, plan) = Search::plan(timetable, query, Some(CHOICE_MINS), true);
    let spread = SpreadDelays::new(timetable, delays, &search.used_trips(), num_draws, seed);
    let mut draw_matrix = vec![UNREACHABLE; usize::from(num_draws) * num_stops];
    draw_matrix
        .par_chunks_mut(num_stops)
        .enumerate()
        .for_each_init(
            || (search.day_pass(), vec![0u16; timetable.num_trips()]),
            |(pass, trip_delays), (day, row)| {
                spread.copy_day(day, trip_delays);
                search.time_day(pass, trip_delays, row);
            },
        );
    Ok(aggregate_draws(
        num_stops,
        plan.durations,
        &draw_matrix,
        num_draws,
        seed,
    ))
}

/// Runs Monte Carlo RAPTOR using parallel execution when the `parallel` feature
/// is enabled, or sequential execution otherwise.
pub fn run_monte_carlo(
    timetable: &Timetable,
    delays: &DelayTable,
    query: &RaptorQuery<'_>,
    num_draws: u16,
    seed: u64,
) -> Result<MonteCarloStationResult, QueryError> {
    #[cfg(feature = "parallel")]
    {
        run_monte_carlo_parallel(timetable, delays, query, num_draws, seed)
    }
    #[cfg(not(feature = "parallel"))]
    {
        run_monte_carlo_sequential(timetable, delays, query, num_draws, seed)
    }
}

/// Rank a journey by its real minutes from door to door. Unlike the search,
/// leave out any wait before the 30 minutes that people choose from. Between
/// equal ones, prefer the nearer station, then the last to reach work or the
/// first to leave it.
fn rank_journey(mins: u16, access: u8, station_id: u16, run: &RaptorResult) -> (u16, u8, u16) {
    (mins, access, run.tie_rank(station_id))
}

fn project_table_into(
    station_mins: &[u16],
    table: &WalkTable,
    max_access_mins: u8,
    hex_remap: Option<&[usize]>,
    out_hex_mins: &mut [u16],
    mut out_stations: Option<(&mut [Option<u16>], &RaptorResult)>,
) {
    let station_count = table.num_stations().min(station_mins.len());
    let mut nearest = vec![0; out_stations.as_ref().map_or(0, |_| out_hex_mins.len())];

    for (station_id, &transit_mins) in station_mins[..station_count].iter().enumerate() {
        if transit_mins == UNREACHABLE {
            continue;
        }
        let (hex_ids, access_mins) = table.station_edges(station_id);
        for (&hex_id, &access) in hex_ids.iter().zip(access_mins.iter()) {
            if access > max_access_mins {
                continue;
            }
            let total = transit_mins
                .saturating_add(u16::from(access))
                .min(UNREACHABLE - 1);
            let dst_idx = match hex_remap {
                Some(map) => map[usize::from(hex_id)],
                None => usize::from(hex_id),
            };
            let slot = &mut out_hex_mins[dst_idx];
            if let Some((stations, run)) = &mut out_stations {
                let station = &mut stations[dst_idx];
                let new = station_id as u16;
                let nearest = &mut nearest[dst_idx];
                let is_better = |old| {
                    rank_journey(total, access, new, run) < rank_journey(*slot, *nearest, old, run)
                };
                if station.is_none_or(is_better) {
                    *station = Some(new);
                    *nearest = access;
                }
            }
            *slot = total.min(*slot);
        }
    }
}

/// Project per-station transit times onto H3 hexes in a single CSR pass,
/// skipping any access edge exceeding `max_walk_mins`:
/// `hex_time[h] = min_{(s, w) -> h, w <= max_walk_mins} (station_mins[s] + w)`.
pub fn project_to_hexes_with_max_walk(
    station_mins: &[u16],
    walks: &WalkTable,
    max_walk_mins: u8,
) -> Vec<u16> {
    let mut hex_mins = vec![UNREACHABLE; walks.num_hexes()];
    project_table_into(
        station_mins,
        walks,
        max_walk_mins,
        None,
        &mut hex_mins,
        None,
    );
    hex_mins
}

/// Project per-station transit times onto H3 hexes in a single CSR pass:
/// `hex_time[h] = min_{(s, w) -> h} (station_mins[s] + w)`.
pub fn project_to_hexes(station_mins: &[u16], walks: &WalkTable) -> Vec<u16> {
    project_to_hexes_with_max_walk(station_mins, walks, MAX_WALK_MINS)
}

/// Project scheduled, P50, and P90 station times onto H3 hexes, filtering
/// out access edges exceeding `max_walk_mins`.
pub fn project_monte_carlo_to_hexes_with_max_walk(
    station_result: &MonteCarloStationResult,
    walks: &WalkTable,
    max_walk_mins: u8,
) -> MonteCarloHexResult {
    MonteCarloHexResult {
        scheduled_mins: project_to_hexes_with_max_walk(
            &station_result.scheduled_mins,
            walks,
            max_walk_mins,
        ),
        p50_mins: project_to_hexes_with_max_walk(&station_result.p50_mins, walks, max_walk_mins),
        p90_mins: project_to_hexes_with_max_walk(&station_result.p90_mins, walks, max_walk_mins),
        num_hexes: walks.num_hexes(),
    }
}

/// Project scheduled, P50, and P90 station times onto H3 hexes.
pub fn project_monte_carlo_to_hexes(
    station_result: &MonteCarloStationResult,
    walks: &WalkTable,
) -> MonteCarloHexResult {
    project_monte_carlo_to_hexes_with_max_walk(station_result, walks, MAX_WALK_MINS)
}

/// Project one set of station times onto hexes, by the quickest of `ways`
/// however little it saves.
pub fn project_to_hexes_by_ways(
    station_mins: &[u16],
    ways: &[AccessWay<'_>],
    num_hexes: usize,
) -> Vec<u16> {
    let mut hex_mins = vec![UNREACHABLE; num_hexes];
    for way in ways {
        way.project_into(station_mins, &mut hex_mins);
    }
    hex_mins
}

/// Project scheduled, P50, and P90 station times onto hexes by the best of
/// `ways`, as [`AccessWay`] describes.
pub fn project_monte_carlo_by_ways(
    station_result: &MonteCarloStationResult,
    ways: &[AccessWay<'_>],
    num_hexes: usize,
) -> MonteCarloHexResult {
    let views = [
        &station_result.scheduled_mins,
        &station_result.p50_mins,
        &station_result.p90_mins,
    ];
    let mut times = views.map(|_| vec![UNREACHABLE; num_hexes]);
    for way in ways {
        if way.min_saving_mins == 0 {
            for (station_mins, mins) in views.iter().zip(&mut times) {
                way.project_into(station_mins, mins);
            }
            continue;
        }
        let new = views.map(|mins| project_to_hexes_by_ways(mins, &[*way], num_hexes));
        for hex in 0..num_hexes {
            if way.is_better((new[0][hex], 0), (times[0][hex], 0)) {
                for (mins, new) in times.iter_mut().zip(&new) {
                    mins[hex] = new[hex];
                }
            }
        }
    }
    let [scheduled_mins, p50_mins, p90_mins] = times;
    MonteCarloHexResult {
        scheduled_mins,
        p50_mins,
        p90_mins,
        num_hexes,
    }
}

/// Combines two pin hex duration arrays via elementwise `max(a, b)` with
/// automatic `UNREACHABLE` (`u16::MAX`) propagation.
pub fn combine_dual_pins(pin_a: &[u16], pin_b: &[u16]) -> Result<Vec<u16>, QueryError> {
    if pin_a.len() != pin_b.len() {
        return Err(QueryError::PinLengthMismatch {
            left_len: pin_a.len(),
            right_len: pin_b.len(),
        });
    }
    Ok(pin_a
        .iter()
        .zip(pin_b.iter())
        .map(|(&a, &b)| a.max(b))
        .collect())
}

/// Combines scheduled, P50, and P90 hex results for a dual-pin couple query.
pub fn combine_dual_hex_results(
    pin_a: &MonteCarloHexResult,
    pin_b: &MonteCarloHexResult,
) -> Result<MonteCarloHexResult, QueryError> {
    Ok(MonteCarloHexResult {
        scheduled_mins: combine_dual_pins(&pin_a.scheduled_mins, &pin_b.scheduled_mins)?,
        p50_mins: combine_dual_pins(&pin_a.p50_mins, &pin_b.p50_mins)?,
        p90_mins: combine_dual_pins(&pin_a.p90_mins, &pin_b.p90_mins)?,
        num_hexes: pin_a.num_hexes,
    })
}

/// Identifies the dominant reliability risk leg from a reconstructed journey.
pub fn identify_dominant_risk(legs: &[JourneyLeg]) -> Option<ReliabilityRisk> {
    let mut best: Option<(&JourneyLeg, i64)> = None;

    for leg in legs {
        if leg.kind != LegKind::Transit {
            continue;
        }
        let p90_pos = i64::from(leg.p90_delay_s.max(0));
        let cancel_weight = i64::from(leg.p_cancel_bps) * 2;
        let score = cancel_weight + p90_pos;
        if score <= 0 {
            continue;
        }
        if best.is_none_or(|(_, best_score)| score > best_score) {
            best = Some((leg, score));
        }
    }

    let (leg, _) = best?;
    let route_name = leg
        .route_name
        .clone()
        .unwrap_or_else(|| "Unknown route".to_owned());
    let mode = leg.mode.unwrap_or(TransitMode::Tube);
    let cancel_pct = f64::from(leg.p_cancel_bps) / 100.0;
    let p90_mins = (f64::from(leg.p90_delay_s.max(0)) / 60.0).round() as i32;
    let summary = format!(
        "{route_name} ({} -> {}): {cancel_pct:.1}% cancel, P90 +{p90_mins}m delay",
        leg.from_stop_name, leg.to_stop_name
    );

    Some(ReliabilityRisk {
        route_name,
        mode,
        from_stop_name: leg.from_stop_name.clone(),
        to_stop_name: leg.to_stop_name.clone(),
        p_cancel_bps: leg.p_cancel_bps,
        p50_delay_s: leg.p50_delay_s,
        p90_delay_s: leg.p90_delay_s,
        summary,
    })
}

#[derive(Debug, Clone, Copy)]
struct HexAccessBest {
    best_station: Option<(u16, u8)>,
    /// Scheduled minutes, then the order between equal ones.
    rank: (u16, u8, u16),
    p50_mins: u16,
    p90_mins: u16,
}

impl HexAccessBest {
    const UNREACHABLE: Self = Self {
        best_station: None,
        rank: (UNREACHABLE, 0, 0),
        p50_mins: UNREACHABLE,
        p90_mins: UNREACHABLE,
    };
}

/// Add the time to a station to a journey from it, if there is one.
fn add_access(mins: u16, access: u8) -> u16 {
    match mins {
        UNREACHABLE => UNREACHABLE,
        mins => mins.saturating_add(access.into()).min(UNREACHABLE - 1),
    }
}

fn best_access_for_hex(
    target_hex: u16,
    table: &WalkTable,
    run: &RaptorResult,
    mc: &MonteCarloStationResult,
    max_access_mins: u8,
) -> HexAccessBest {
    let station_count = table.num_stations().min(mc.scheduled_mins.len());
    let mut best = HexAccessBest::UNREACHABLE;
    for station_id in 0..station_count {
        let (hex_ids, access_mins) = table.station_edges(station_id);
        for (&hid, &access) in hex_ids.iter().zip(access_mins.iter()) {
            if hid != target_hex || access > max_access_mins {
                continue;
            }
            let total = |mins: &[u16]| add_access(mins[station_id], access);
            let mins = total(&mc.scheduled_mins);
            let rank = rank_journey(mins, access, station_id as u16, run);
            if rank < best.rank {
                best.rank = rank;
                best.best_station = Some((station_id as u16, access));
            }
            best.p50_mins = best.p50_mins.min(total(&mc.p50_mins));
            best.p90_mins = best.p90_mins.min(total(&mc.p90_mins));
        }
    }
    best
}

fn build_hex_explanation(
    hex_index: usize,
    h3_index: u64,
    best_station: Option<(u16, u8)>,
    access_mode: Option<String>,
    scheduled_mins: u16,
    p50_mins: u16,
    p90_mins: u16,
    timetable: &Timetable,
    delays: &DelayTable,
    rents: Option<&RentTable>,
    scheduled_run: &RaptorResult,
) -> HexExplanation {
    let rent_record = rents.and_then(|r| r.lookup_bands(h3_index));
    let median_rent_gbp = rent_record.and_then(|r| r.median_rent_gbp);
    let median_rent_1bed_gbp = rent_record.and_then(|r| r.median_rent_1bed_gbp);
    let median_rent_2bed_gbp = rent_record.and_then(|r| r.median_rent_2bed_gbp);
    let median_rent_3bed_gbp = rent_record.and_then(|r| r.median_rent_3bed_gbp);
    let median_price_k_gbp = rent_record.and_then(|r| r.median_price_k_gbp);
    let price_sales_count = rent_record.and_then(|r| r.price_sales_count);
    let last_sold_days = rent_record.and_then(|r| r.last_sold_days);

    let (best_station_id, best_station_name, walk_mins, departure_mins, legs) = match best_station {
        Some((station_id, walk)) => {
            let legs = scheduled_run.reconstruct_legs(station_id, timetable, delays);
            (
                Some(station_id),
                Some(timetable.stop_name(usize::from(station_id)).to_owned()),
                Some(walk),
                scheduled_run.departure_mins(station_id, walk),
                legs,
            )
        }
        None => (None, None, None, None, Vec::new()),
    };

    let dominant_risk = identify_dominant_risk(&legs);

    HexExplanation {
        hex_index,
        h3_index,
        best_station_id,
        best_station_name,
        walk_mins,
        departure_mins,
        access_mode,
        scheduled_mins,
        p50_mins,
        p90_mins,
        median_rent_gbp,
        median_rent_1bed_gbp,
        median_rent_2bed_gbp,
        median_rent_3bed_gbp,
        median_price_k_gbp,
        price_sales_count,
        last_sold_days,
        legs,
        dominant_risk,
    }
}

/// Explain the best route, walk time, scheduled/P50/P90 breakdown, legs, and
/// dominant reliability risk for a single hex index, ignoring access edges
/// exceeding `max_walk_mins`.
pub fn explain_hex_with_max_walk(
    hex_index: usize,
    timetable: &Timetable,
    delays: &DelayTable,
    walks: &WalkTable,
    rents: Option<&RentTable>,
    query: &RaptorQuery<'_>,
    num_draws: u16,
    seed: u64,
    max_walk_mins: u8,
) -> Result<HexExplanation, QueryError> {
    if hex_index >= walks.num_hexes() {
        return Err(QueryError::HexOutOfBounds {
            hex_index,
            num_hexes: walks.num_hexes(),
        });
    }

    let (scheduled_run, mc) = plan_and_simulate(timetable, delays, query, num_draws, seed)?;
    Ok(explain_hex_from_results_with_max_walk(
        hex_index,
        timetable,
        delays,
        walks,
        rents,
        &scheduled_run,
        &mc,
        max_walk_mins,
    ))
}

/// Explain the best route, walk time, scheduled/P50/P90 breakdown, legs, and
/// dominant reliability risk for a single hex index.
pub fn explain_hex(
    hex_index: usize,
    timetable: &Timetable,
    delays: &DelayTable,
    walks: &WalkTable,
    rents: Option<&RentTable>,
    query: &RaptorQuery<'_>,
    num_draws: u16,
    seed: u64,
) -> Result<HexExplanation, QueryError> {
    explain_hex_with_max_walk(
        hex_index,
        timetable,
        delays,
        walks,
        rents,
        query,
        num_draws,
        seed,
        MAX_WALK_MINS,
    )
}

/// Explain a single hex using precomputed scheduled RAPTOR and Monte Carlo
/// results, ignoring access edges exceeding `max_walk_mins`.
pub fn explain_hex_from_results_with_max_walk(
    hex_index: usize,
    timetable: &Timetable,
    delays: &DelayTable,
    walks: &WalkTable,
    rents: Option<&RentTable>,
    scheduled_run: &RaptorResult,
    mc: &MonteCarloStationResult,
    max_walk_mins: u8,
) -> HexExplanation {
    let h3_index = walks.hex_h3_indices[hex_index];
    let best = best_access_for_hex(hex_index as u16, walks, scheduled_run, mc, max_walk_mins);
    build_hex_explanation(
        hex_index,
        h3_index,
        best.best_station,
        None,
        best.rank.0,
        best.p50_mins,
        best.p90_mins,
        timetable,
        delays,
        rents,
        scheduled_run,
    )
}

/// Explain a single hex using precomputed scheduled RAPTOR and Monte Carlo results.
pub fn explain_hex_from_results(
    hex_index: usize,
    timetable: &Timetable,
    delays: &DelayTable,
    walks: &WalkTable,
    rents: Option<&RentTable>,
    scheduled_run: &RaptorResult,
    mc: &MonteCarloStationResult,
) -> HexExplanation {
    explain_hex_from_results_with_max_walk(
        hex_index,
        timetable,
        delays,
        walks,
        rents,
        scheduled_run,
        mc,
        MAX_WALK_MINS,
    )
}

/// Find a hex's quickest journey from (or to) a station outside `left_out`, and
/// its way there, on one kind of day: scheduled if `view` is 0, P50 if 1, or
/// else P90. Give that station's own times on the others.
///
/// Allow only drives that [`explain_hex_by_ways`] could suggest, so each has to
/// save enough over the best without driving, from any station at all.
fn best_other_station(
    h3_index: u64,
    ways: &[AccessWay<'_>],
    run: &RaptorResult,
    mc: &MonteCarloStationResult,
    left_out: &[u16],
    view: u8,
) -> (HexAccessBest, Option<&'static str>) {
    let mut without_drive_mins = UNREACHABLE;
    let mut best_rank = (UNREACHABLE, 0, 0);
    let mut best = (HexAccessBest::UNREACHABLE, None);
    for way in ways {
        let Some(id) = way.table.find_hex_index(h3_index) else {
            continue;
        };
        for station_id in 0..way.table.num_stations().min(mc.scheduled_mins.len()) {
            let (hex_ids, access_mins) = way.table.station_edges(station_id);
            let Ok(edge) = hex_ids.binary_search(&(id as u16)) else {
                continue;
            };
            let access = access_mins[edge];
            if access > way.max_mins {
                continue;
            }
            let times = [&mc.scheduled_mins, &mc.p50_mins, &mc.p90_mins]
                .map(|mins| add_access(mins[station_id], access));
            if way.min_saving_mins == 0 {
                without_drive_mins = without_drive_mins.min(times[0]);
            } else if !way.is_better((times[0], 0), (without_drive_mins, 0)) {
                continue;
            }
            let station_id = station_id as u16;
            let rank = |mins| rank_journey(mins, access, station_id, run);
            let new_rank = rank(times[usize::from(view.min(2))]);
            if new_rank < best_rank && !left_out.contains(&station_id) {
                best_rank = new_rank;
                let new = HexAccessBest {
                    best_station: Some((station_id, access)),
                    rank: rank(times[0]),
                    p50_mins: times[1],
                    p90_mins: times[2],
                };
                best = (new, Some(way.name));
            }
        }
    }
    best
}

/// Explain a single hex by the best of `ways`, using precomputed scheduled
/// RAPTOR and Monte Carlo results, and say which in `access_mode`. Match
/// [`project_monte_carlo_by_ways`], unless `other` asks for the best journey by
/// another station, as the stops to leave out and the kind of day.
pub fn explain_hex_by_ways(
    hex_index: usize,
    h3_index: u64,
    timetable: &Timetable,
    delays: &DelayTable,
    ways: &[AccessWay<'_>],
    rents: Option<&RentTable>,
    scheduled_run: &RaptorResult,
    mc: &MonteCarloStationResult,
    other: Option<(&[u16], u8)>,
) -> HexExplanation {
    let mut best = HexAccessBest::UNREACHABLE;
    let mut access_mode = None;
    if let Some((left_out, view)) = other {
        (best, access_mode) = best_other_station(h3_index, ways, scheduled_run, mc, left_out, view);
    } else {
        for way in ways {
            let Some(id) = way.table.find_hex_index(h3_index) else {
                continue;
            };
            let new = best_access_for_hex(id as u16, way.table, scheduled_run, mc, way.max_mins);
            let old = best;
            // Go by the journey alone here, as a short drive isn't a short walk.
            let journey = |best: &HexAccessBest| (best.rank.0, best.rank.2);
            if way.is_better(journey(&new), journey(&old)) {
                best = new;
                access_mode = Some(way.name);
            }
            if way.min_saving_mins == 0 {
                best.p50_mins = new.p50_mins.min(old.p50_mins);
                best.p90_mins = new.p90_mins.min(old.p90_mins);
            }
        }
    }

    build_hex_explanation(
        hex_index,
        h3_index,
        best.best_station,
        access_mode.map(str::to_owned),
        best.rank.0,
        best.p50_mins,
        best.p90_mins,
        timetable,
        delays,
        rents,
        scheduled_run,
    )
}

/// Scheduled legs behind every hex, stored once per home station.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct HexRoutes {
    /// Index into `routes` for each hex, or [`NO_ROUTE`] without a station.
    pub hex_routes: Vec<u16>,
    /// Position in `ways` of the one each hex uses, or 0 without a station.
    pub hex_ways: Vec<u8>,
    pub routes: Vec<Vec<JourneyLeg>>,
}

/// Marks a hex with no reachable station in [`HexRoutes`].
pub const NO_ROUTE: u16 = u16::MAX;

/// Collect the legs that [`explain_hex_by_ways`] would return for every hex,
/// from one scheduled run.
pub fn collect_hex_routes(
    timetable: &Timetable,
    delays: &DelayTable,
    ways: &[AccessWay<'_>],
    num_hexes: usize,
    query: &RaptorQuery<'_>,
) -> Result<HexRoutes, QueryError> {
    let run = run_raptor(timetable, query)?;
    let mut hex_mins = vec![UNREACHABLE; num_hexes];
    let mut stations = vec![None; num_hexes];
    let mut hex_ways = vec![0; num_hexes];
    for (index, way) in ways.iter().enumerate() {
        let mut new_mins = vec![UNREACHABLE; num_hexes];
        let mut new_stations = vec![None; num_hexes];
        project_table_into(
            &run.durations,
            way.table,
            way.max_mins,
            way.hex_remap,
            &mut new_mins,
            Some((&mut new_stations, &run)),
        );
        let journey = |station: Option<u16>, mins| (mins, station.map_or(0, |id| run.tie_rank(id)));
        for (hex, new) in new_stations.into_iter().enumerate() {
            let old = journey(stations[hex], hex_mins[hex]);
            if way.is_better(journey(new, new_mins[hex]), old) {
                stations[hex] = new;
                hex_mins[hex] = new_mins[hex];
                hex_ways[hex] = index as u8;
            }
        }
    }

    let mut route_of_station = vec![NO_ROUTE; timetable.num_stops()];
    let mut routes = Vec::new();
    let hex_routes = stations
        .into_iter()
        .map(|station| {
            let Some(station_id) = station else {
                return NO_ROUTE;
            };
            let route = &mut route_of_station[usize::from(station_id)];
            if *route == NO_ROUTE {
                *route = routes.len() as u16;
                routes.push(run.reconstruct_legs(station_id, timetable, delays));
            }
            *route
        })
        .collect();
    Ok(HexRoutes {
        hex_routes,
        hex_ways,
        routes,
    })
}

#[cfg(test)]
mod tests {
    use super::{SpreadDelays, normal_cdf};
    use crate::fixtures::build_london_validation_fixture;
    use crate::raptor::TRIP_CANCELLED;

    #[test]
    fn a_trip_has_the_same_delays_whichever_other_trips_matter() {
        let fixture = build_london_validation_fixture();
        let (timetable, delays) = (&fixture.timetable, &fixture.delays);
        let sample = |is_used: fn(usize) -> bool| {
            let used: Vec<bool> = (0..timetable.num_trips()).map(is_used).collect();
            let mut out = vec![0; timetable.num_trips()];
            SpreadDelays::new(timetable, delays, &used, 20, 3).copy_day(7, &mut out);
            out
        };
        let (every, some) = (sample(|_| true), sample(|trip| trip % 3 == 0));
        assert!(every.iter().step_by(3).any(|&delay| delay > 0));
        assert!(every.iter().step_by(3).eq(some.iter().step_by(3)));
    }

    #[test]
    fn every_trip_gets_its_fair_share_of_bad_days() {
        // Left to chance, some trips would be over 2 minutes later on average.
        let fixture = build_london_validation_fixture();
        let timetable = &fixture.timetable;
        let mut delays = fixture.delays.clone();
        delays.p_cancel_bps.fill(0);
        for line in delays.delay_quantiles_s.chunks_mut(9) {
            // Go up in step with the normal value, from 0 to 60 minutes.
            line.copy_from_slice(&[1031, 1395, 1800, 1952, 2115, 2305, 2569, 2787, 3196]);
        }
        let used = vec![true; timetable.num_trips()];
        let spread = SpreadDelays::new(timetable, &delays, &used, 100, 42);
        let totals: Vec<u32> = (spread.delays.chunks(100))
            .map(|days| days.iter().copied().map(u32::from).sum())
            .collect();
        let (least, most) = (totals.iter().min().unwrap(), totals.iter().max().unwrap());
        assert!(most - least < 120, "{least} to {most} minutes in 100 days");
    }

    #[test]
    fn a_line_has_its_bad_days_on_other_days_with_another_seed() {
        let fixture = build_london_validation_fixture();
        let timetable = &fixture.timetable;
        let mut delays = fixture.delays.clone();
        delays.p_cancel_bps.fill(0);
        for line in delays.delay_quantiles_s.chunks_mut(9) {
            line.copy_from_slice(&[1031, 1395, 1800, 1952, 2115, 2305, 2569, 2787, 3196]);
        }
        let lines = &timetable.trip_delay_profile_id;
        let used: Vec<bool> = lines.iter().map(|&line| line == lines[0]).collect();
        assert!(used.iter().filter(|&&used| used).count() >= 10);
        let worst_days = |seed| {
            let spread = SpreadDelays::new(timetable, &delays, &used, 100, seed);
            let total = |day| spread.delays.iter().skip(day).step_by(100).sum::<u16>();
            let mut days: Vec<usize> = (0..100).collect();
            days.sort_by_key(|&day| std::cmp::Reverse(total(day)));
            days.truncate(10);
            days
        };
        // The trips' own delays move a few of these days, but not most.
        let (one, other) = (worst_days(42), worst_days(43));
        let shared = one.iter().filter(|day| other.contains(day)).count();
        assert!(shared < 5, "{shared} of the 10 worst days are the same");
    }

    #[test]
    fn trips_are_cancelled_as_often_as_expected_when_days_do_not_divide() {
        // 1.5% of 50 days is 0.75 days, so most trips lose a day and some none.
        let fixture = build_london_validation_fixture();
        let timetable = &fixture.timetable;
        let mut delays = fixture.delays.clone();
        delays.p_cancel_bps.fill(150);
        let used = vec![true; timetable.num_trips()];
        let cancelled = |seed| {
            let spread = SpreadDelays::new(timetable, &delays, &used, 50, seed);
            let days = spread.delays.iter().map(|&mins| mins == TRIP_CANCELLED);
            days.collect::<Vec<_>>()
        };
        let days = cancelled(42);
        let total = days.iter().filter(|&&lost| lost).count();
        let average = total as f64 / timetable.num_trips() as f64;
        assert!((average - 0.75).abs() < 0.1, "{average} days a trip");
        // Trips follow the seed too, not only the lines they run on.
        assert_ne!(days, cancelled(43));
    }

    #[test]
    fn normal_cdf_matches_reference_quantiles_and_extremes() {
        // Known standard normal reference quantiles (tolerance 1e-6 > 7.5e-8).
        let cases = [
            (0.0, 0.5),
            (0.674_489_750_196_081_7, 0.75),
            (1.281_551_565_544_600_4, 0.90),
            (1.644_853_626_951_472_2, 0.95),
            (1.959_963_984_540_054, 0.975),
            (2.326_347_874_040_840_8, 0.99),
        ];

        for (x, expected) in cases {
            let pos = normal_cdf(x);
            let neg = normal_cdf(-x);
            assert!(
                (pos - expected).abs() < 1e-6,
                "normal_cdf({x}) = {pos}, expected {expected}"
            );
            assert!(
                (neg - (1.0 - expected)).abs() < 1e-6,
                "normal_cdf({}) = {neg}, expected {}",
                -x,
                1.0 - expected
            );
            if x > 0.0 {
                assert!((pos + neg - 1.0).abs() < 1e-12);
            }
        }

        assert_eq!(normal_cdf(100.0), 1.0);
        assert_eq!(normal_cdf(-100.0), 0.0);
    }
}
