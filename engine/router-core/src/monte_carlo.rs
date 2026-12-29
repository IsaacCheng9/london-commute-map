//! Seeded Monte Carlo reliability simulation, H3 hex projection, dual-pin
//! overlap, and journey explainability.

#[cfg(feature = "parallel")]
use rayon::prelude::*;

use crate::raptor::{
    JourneyLeg, LegKind, QueryError, RaptorQuery, RaptorResult, RaptorScratch, TRIP_CANCELLED,
    UNREACHABLE, run_raptor, run_raptor_durations_into,
};
use crate::snapshot::{
    DelayTable, MAX_CANCEL_BPS, NO_DELAY_PROFILE, RentTable, Timetable, TransitMode, WalkTable,
};

/// Default number of Monte Carlo perturbation draws.
pub const DEFAULT_NUM_DRAWS: u16 = 50;

/// Quantile probability knots corresponding to the 9 stored delay quantiles.
const QUANTILE_PROBS: [f64; 9] = [0.10, 0.25, 0.50, 0.60, 0.70, 0.80, 0.90, 0.95, 0.99];

/// `SplitMix64` mixing function used to derive independent per-draw seeds.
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

/// Fills `out_delays` with sampled trip perturbations for one Monte Carlo draw.
pub fn sample_trip_perturbation(
    timetable: &Timetable,
    delays: &DelayTable,
    window_mask: u8,
    rng: &mut Xoshiro256StarStar,
    out_delays: &mut [u16],
) {
    let num_profiles = delays.num_profiles();
    debug_assert_eq!(out_delays.len(), timetable.num_trips());

    for (trip_id, slot) in out_delays.iter_mut().enumerate() {
        if (timetable.trip_window_mask[trip_id] & window_mask) == 0 {
            *slot = 0;
            continue;
        }
        let profile_raw = timetable.trip_delay_profile_id[trip_id];
        if profile_raw == NO_DELAY_PROFILE {
            *slot = 0;
            continue;
        }
        let profile_id = usize::from(profile_raw);
        if profile_id >= num_profiles {
            *slot = 0;
            continue;
        }
        let p_cancel = delays.p_cancel_bps[profile_id];
        if p_cancel > 0 && rng.next_bounded_u16(MAX_CANCEL_BPS) < p_cancel {
            *slot = TRIP_CANCELLED;
            continue;
        }
        let u = rng.next_f64();
        *slot = sample_delay_mins(delays.quantiles(profile_id), u);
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

/// Full door-to-door explanation for a single H3 hex.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct HexExplanation {
    pub hex_index: usize,
    pub h3_index: u64,
    pub best_station_id: Option<u16>,
    pub best_station_name: Option<String>,
    pub walk_mins: Option<u8>,
    pub scheduled_mins: u16,
    pub p50_mins: u16,
    pub p90_mins: u16,
    pub median_rent_gbp: Option<u16>,
    pub median_rent_1bed_gbp: Option<u16>,
    pub median_rent_2bed_gbp: Option<u16>,
    pub median_rent_3bed_gbp: Option<u16>,
    pub median_price_k_gbp: Option<u16>,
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
    query.validate(timetable)?;
    timetable.validate_against_delays(delays)?;

    let num_stops = timetable.num_stops();
    let num_trips = timetable.num_trips();
    let draws = usize::from(num_draws);

    let mut scratch = RaptorScratch::new(timetable);
    let mut scheduled_mins = vec![UNREACHABLE; num_stops];
    run_raptor_durations_into(timetable, query, None, &mut scratch, &mut scheduled_mins)?;

    if draws == 0 {
        return Ok(aggregate_draws(num_stops, scheduled_mins, &[], 0, seed));
    }

    let mut draw_matrix = vec![UNREACHABLE; draws * num_stops];
    let mut trip_delays = vec![0u16; num_trips];

    for draw_idx in 0..draws {
        let draw_seed = splitmix64(seed.wrapping_add(draw_idx as u64));
        let mut rng = Xoshiro256StarStar::seed_from_u64(draw_seed);
        sample_trip_perturbation(
            timetable,
            delays,
            query.window_mask,
            &mut rng,
            &mut trip_delays,
        );
        let row = &mut draw_matrix[draw_idx * num_stops..(draw_idx + 1) * num_stops];
        run_raptor_durations_into(timetable, query, Some(&trip_delays), &mut scratch, row)?;
    }

    Ok(aggregate_draws(
        num_stops,
        scheduled_mins,
        &draw_matrix,
        num_draws,
        seed,
    ))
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
    let num_trips = timetable.num_trips();
    let draws = usize::from(num_draws);

    let mut scheduled_scratch = RaptorScratch::new(timetable);
    let mut scheduled_mins = vec![UNREACHABLE; num_stops];
    run_raptor_durations_into(
        timetable,
        query,
        None,
        &mut scheduled_scratch,
        &mut scheduled_mins,
    )?;

    if draws == 0 {
        return Ok(aggregate_draws(num_stops, scheduled_mins, &[], 0, seed));
    }

    let mut draw_matrix = vec![UNREACHABLE; draws * num_stops];

    draw_matrix
        .par_chunks_mut(num_stops)
        .enumerate()
        .try_for_each_init(
            || (RaptorScratch::new(timetable), vec![0u16; num_trips]),
            |(scratch, trip_delays), (draw_idx, row)| {
                let draw_seed = splitmix64(seed.wrapping_add(draw_idx as u64));
                let mut rng = Xoshiro256StarStar::seed_from_u64(draw_seed);
                sample_trip_perturbation(
                    timetable,
                    delays,
                    query.window_mask,
                    &mut rng,
                    trip_delays,
                );
                run_raptor_durations_into(timetable, query, Some(trip_delays), scratch, row)
            },
        )?;

    Ok(aggregate_draws(
        num_stops,
        scheduled_mins,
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

/// Projects per-station transit times onto H3 hexes in a single CSR pass:
/// `hex_time[h] = min_{(s, w) -> h} (station_mins[s] + w)`.
pub fn project_to_hexes(station_mins: &[u16], walks: &WalkTable) -> Vec<u16> {
    let mut hex_mins = vec![UNREACHABLE; walks.num_hexes()];
    let station_count = walks.num_stations().min(station_mins.len());

    for (station_id, &transit_mins) in station_mins[..station_count].iter().enumerate() {
        if transit_mins == UNREACHABLE {
            continue;
        }
        let (hex_ids, walk_mins) = walks.station_edges(station_id);
        for (&hex_id, &walk) in hex_ids.iter().zip(walk_mins.iter()) {
            let total = transit_mins
                .saturating_add(u16::from(walk))
                .min(UNREACHABLE - 1);
            let slot = &mut hex_mins[usize::from(hex_id)];
            if total < *slot {
                *slot = total;
            }
        }
    }

    hex_mins
}

/// Projects scheduled, P50, and P90 station times onto H3 hexes.
pub fn project_monte_carlo_to_hexes(
    station_result: &MonteCarloStationResult,
    walks: &WalkTable,
) -> MonteCarloHexResult {
    MonteCarloHexResult {
        scheduled_mins: project_to_hexes(&station_result.scheduled_mins, walks),
        p50_mins: project_to_hexes(&station_result.p50_mins, walks),
        p90_mins: project_to_hexes(&station_result.p90_mins, walks),
        num_hexes: walks.num_hexes(),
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

/// Explains the best route, walk time, scheduled/P50/P90 breakdown, legs, and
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
    if hex_index >= walks.num_hexes() {
        return Err(QueryError::HexOutOfBounds {
            hex_index,
            num_hexes: walks.num_hexes(),
        });
    }

    let scheduled_run = run_raptor(timetable, query, None)?;
    let mc = run_monte_carlo(timetable, delays, query, num_draws, seed)?;
    Ok(explain_hex_from_results(
        hex_index,
        timetable,
        delays,
        walks,
        rents,
        &scheduled_run,
        &mc,
    ))
}

/// Explains a single hex using precomputed scheduled RAPTOR and Monte Carlo results.
pub fn explain_hex_from_results(
    hex_index: usize,
    timetable: &Timetable,
    delays: &DelayTable,
    walks: &WalkTable,
    rents: Option<&RentTable>,
    scheduled_run: &RaptorResult,
    mc: &MonteCarloStationResult,
) -> HexExplanation {
    let h3_index = walks.hex_h3_indices[hex_index];
    let target_hex = hex_index as u16;
    let station_count = walks.num_stations().min(mc.scheduled_mins.len());

    let mut best_station: Option<(u16, u8)> = None;
    let mut best_sched_total = UNREACHABLE;
    let mut best_p50_total = UNREACHABLE;
    let mut best_p90_total = UNREACHABLE;

    for station_id in 0..station_count {
        let (hex_ids, walk_mins) = walks.station_edges(station_id);
        for (&hid, &walk) in hex_ids.iter().zip(walk_mins.iter()) {
            if hid != target_hex {
                continue;
            }
            let w = u16::from(walk);
            let s_total = if mc.scheduled_mins[station_id] == UNREACHABLE {
                UNREACHABLE
            } else {
                mc.scheduled_mins[station_id]
                    .saturating_add(w)
                    .min(UNREACHABLE - 1)
            };
            let p50_total = if mc.p50_mins[station_id] == UNREACHABLE {
                UNREACHABLE
            } else {
                mc.p50_mins[station_id]
                    .saturating_add(w)
                    .min(UNREACHABLE - 1)
            };
            let p90_total = if mc.p90_mins[station_id] == UNREACHABLE {
                UNREACHABLE
            } else {
                mc.p90_mins[station_id]
                    .saturating_add(w)
                    .min(UNREACHABLE - 1)
            };

            if p50_total < best_p50_total {
                best_p50_total = p50_total;
            }
            if p90_total < best_p90_total {
                best_p90_total = p90_total;
            }
            if s_total < best_sched_total {
                best_sched_total = s_total;
                best_station = Some((station_id as u16, walk));
            }
        }
    }

    let rent_record = rents.and_then(|r| r.lookup_bands(h3_index));
    let median_rent_gbp = rent_record.and_then(|r| r.median_rent_gbp);
    let median_rent_1bed_gbp = rent_record.and_then(|r| r.median_rent_1bed_gbp);
    let median_rent_2bed_gbp = rent_record.and_then(|r| r.median_rent_2bed_gbp);
    let median_rent_3bed_gbp = rent_record.and_then(|r| r.median_rent_3bed_gbp);
    let median_price_k_gbp = rent_record.and_then(|r| r.median_price_k_gbp);

    let (best_station_id, best_station_name, walk_mins, legs) = match best_station {
        Some((station_id, walk)) => {
            let legs = scheduled_run.reconstruct_legs(station_id, timetable, delays);
            (
                Some(station_id),
                Some(timetable.stop_name(usize::from(station_id)).to_owned()),
                Some(walk),
                legs,
            )
        }
        None => (None, None, None, Vec::new()),
    };

    let dominant_risk = identify_dominant_risk(&legs);

    HexExplanation {
        hex_index,
        h3_index,
        best_station_id,
        best_station_name,
        walk_mins,
        scheduled_mins: best_sched_total,
        p50_mins: best_p50_total,
        p90_mins: best_p90_total,
        median_rent_gbp,
        median_rent_1bed_gbp,
        median_rent_2bed_gbp,
        median_rent_3bed_gbp,
        median_price_k_gbp,
        legs,
        dominant_risk,
    }
}
