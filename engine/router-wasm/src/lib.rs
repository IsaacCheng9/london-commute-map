//! WebAssembly (`wasm-bindgen`) bindings for the London Commute Map RAPTOR engine.

#![forbid(unsafe_code)]

// The engine would still work without these instructions, but several times slower.
#[cfg(all(target_family = "wasm", not(target_feature = "simd128")))]
compile_error!(
    "Build with SIMD, as .cargo/config.toml asks. Cargo ignores it if RUSTFLAGS is set."
);

use std::cell::{OnceCell, RefCell};
use std::rc::Rc;

use router_core::frequency::{mins_lost, ride_frequency};
use router_core::monte_carlo::{
    AccessWay, HexExplanation, HexRoutes, MonteCarloHexResult, MonteCarloStationResult,
    SharedHexes, collect_hex_routes, combine_dual_hex_results, explain_hex, explain_hex_by_ways,
    plan_and_simulate, project_monte_carlo_by_ways, project_monte_carlo_to_hexes,
    project_to_hexes_by_ways, run_monte_carlo_sequential,
};
use router_core::raptor::{
    DEFAULT_MAX_ROUNDS, QueryError, QueryMode, RaptorQuery, RaptorResult, UNREACHABLE,
    list_journeys, run_raptor, run_raptor_first_arrival,
};
use router_core::snapshot::{DelayTable, MAX_STOP_TIME_MINS, MAX_WALK_MINS, Timetable, WalkTable};
use wasm_bindgen::prelude::*;

/// Fewest minutes that driving must save over the other ways allowed, as it
/// costs parking. Match `MIN_DRIVE_SAVING_MINS` in the web app.
const MIN_DRIVE_SAVING_MINS: u16 = 10;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Way {
    Walk,
    Cycle,
    Drive,
}

impl Way {
    /// Return the longest time to a station this way, which is where its data
    /// stops. Match `MAX_MINS_BY_WAY` in the web app.
    const fn max_mins(self) -> u8 {
        match self {
            Self::Walk => MAX_WALK_MINS,
            Self::Cycle => 30,
            Self::Drive => 20,
        }
    }
}

/// The ways that each `access_mode` number allows, with driving last because it
/// is compared with the others. Match `ACCESS_MODES` in the web app, and keep
/// 0 as walking for `scripts/map_times.mjs`, which uses the live engine.
const ACCESS_MODES: [&[Way]; 7] = [
    &[Way::Walk],
    &[Way::Cycle],
    &[Way::Walk, Way::Cycle],
    &[Way::Walk, Way::Drive],
    &[Way::Drive],
    &[Way::Cycle, Way::Drive],
    &[Way::Walk, Way::Cycle, Way::Drive],
];

/// The ways to reach stations that a call allows, and the hexes they cover.
struct Access<'a> {
    ways: Vec<AccessWay<'a>>,
    hex_h3_indices: &'a [u64],
}

/// Everything the time from each station depends on. Leave out how people reach
/// a station, so changing that needs no new search.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SearchKey {
    target_stop_id: u16,
    mode: u8,
    time_mins: u16,
    window_mask: u8,
    num_draws: u16,
    seed: u64,
    max_changes: Option<u8>,
}

impl SearchKey {
    fn query<'a>(&self, targets: &'a Targets) -> Result<RaptorQuery<'a>, String> {
        build_query(
            targets,
            self.mode,
            self.time_mins,
            self.window_mask,
            self.max_changes,
        )
    }
}

/// Stops to end a search at, and any walks from them to work.
type Targets = (Vec<u16>, Vec<u8>);

/// Longest walk between a station and a searched workplace. Those from a bus
/// stop are shorter in the walk table.
const WORKPLACE_MAX_WALK_MINS: u8 = 30;

/// Keep enough for two workplaces at all 13 times home, and for every quick
/// trip.
const MAX_KEPT_SEARCHES: usize = 46;

/// Let searches with delays take room from quick ones only up to this many,
/// enough for two workplaces at 5 times of day.
const MAX_DELAYED_SEARCHES: usize = 10;

/// The journeys planned from every station, and how long they take.
type SearchResult = (RaptorResult, MonteCarloStationResult);

/// Cached output of a station search.
///
/// Quick searches (`num_draws == 0`) store only per-station scheduled
/// durations, since P50 and P90 equal scheduled and quick isochrone queries
/// never read `RaptorResult`.
enum CachedSearch {
    Quick(Vec<u16>),
    Full(Box<SearchResult>),
}

/// Build station times for a zero-draw search where P50 and P90 equal
/// scheduled durations.
fn quick_station_result(durations: &[u16], seed: u64) -> MonteCarloStationResult {
    MonteCarloStationResult {
        scheduled_mins: durations.to_vec(),
        p50_mins: durations.to_vec(),
        p90_mins: durations.to_vec(),
        num_draws: 0,
        seed,
    }
}

/// Project scheduled-only station times onto hexes by the best of `ways`,
/// matching `project_monte_carlo_by_ways` when P50 and P90 equal scheduled.
///
/// Expects ways without a saving threshold (`min_saving_mins == 0`) before
/// ways with one, matching `ACCESS_MODES`.
fn project_scheduled_by_ways(
    scheduled_mins: &[u16],
    ways: &[AccessWay<'_>],
    num_hexes: usize,
) -> MonteCarloHexResult {
    let split = ways
        .iter()
        .position(|way| way.min_saving_mins > 0)
        .unwrap_or(ways.len());
    let (base_ways, threshold_ways) = ways.split_at(split);
    debug_assert!(
        threshold_ways.iter().all(|way| way.min_saving_mins > 0),
        "ways with min_saving_mins == 0 must precede threshold ways"
    );
    let mut times = if base_ways.is_empty() {
        vec![UNREACHABLE; num_hexes]
    } else {
        project_to_hexes_by_ways(scheduled_mins, base_ways, num_hexes)
    };
    for &way in threshold_ways {
        let projected = project_to_hexes_by_ways(scheduled_mins, &[way], num_hexes);
        for (slot, mins) in times.iter_mut().zip(projected) {
            if slot.saturating_sub(mins) >= way.min_saving_mins {
                *slot = mins;
            }
        }
    }
    MonteCarloHexResult {
        p50_mins: times.clone(),
        p90_mins: times.clone(),
        scheduled_mins: times,
        num_hexes,
    }
}

/// Convert an optional limit on changes into RAPTOR rounds, one per ride.
///
/// Reject limits above the engine's default, which would allow longer
/// journeys than having no limit at all.
fn resolve_max_rounds(max_changes: Option<u8>) -> Result<u8, String> {
    match max_changes {
        None => Ok(DEFAULT_MAX_ROUNDS),
        Some(changes) if changes < DEFAULT_MAX_ROUNDS => Ok(changes + 1),
        Some(changes) => Err(format!(
            "max_changes {changes} exceeds maximum {}",
            DEFAULT_MAX_ROUNDS - 1
        )),
    }
}

/// Build the scheduled query that every call for a workplace shares.
fn build_query(
    (target_stops, target_walks): &Targets,
    mode: u8,
    time_mins: u16,
    window_mask: u8,
    max_changes: Option<u8>,
) -> Result<RaptorQuery<'_>, String> {
    Ok(RaptorQuery {
        target_stops,
        target_walks,
        mode: QueryMode::from_u8(mode).map_err(|e| e.to_string())?,
        time_mins,
        max_rounds: resolve_max_rounds(max_changes)?,
        window_mask,
        closed_routes: &[],
    })
}

/// Stateful WebAssembly router holding decoded binary snapshots in linear memory.
#[wasm_bindgen]
pub struct WasmRouter {
    timetable: Timetable,
    delays: DelayTable,
    walks: WalkTable,
    cycles: Option<WalkTable>,
    drives: Option<WalkTable>,
    /// Hexes that each of `ACCESS_MODES` covers, worked out when first used.
    shared_hexes: [OnceCell<SharedHexes>; ACCESS_MODES.len()],
    /// Areas of searched workplaces, which are numbered after the last stop.
    workplaces: RefCell<Vec<(u64, Targets)>>,
    /// Recent searches, with the latest used last.
    searches: RefCell<Vec<(SearchKey, Rc<CachedSearch>)>>,
}

impl WasmRouter {
    /// Pure-Rust constructor used by both `wasm-bindgen` and native tests.
    pub fn from_snapshot_slices(
        timetable: &[u8],
        delays: &[u8],
        walks: &[u8],
    ) -> Result<Self, String> {
        let timetable = Timetable::from_bytes(timetable).map_err(|e| format!("timetable: {e}"))?;
        let delays = DelayTable::from_bytes(delays).map_err(|e| format!("delays: {e}"))?;
        let walks = WalkTable::from_bytes(walks).map_err(|e| format!("walks: {e}"))?;

        timetable
            .validate_against_delays(&delays)
            .map_err(|e| format!("timetable/delays mismatch: {e}"))?;
        walks
            .validate_against_timetable(&timetable)
            .map_err(|e| format!("walks/timetable mismatch: {e}"))?;

        Ok(Self {
            timetable,
            delays,
            walks,
            cycles: None,
            drives: None,
            shared_hexes: Default::default(),
            workplaces: RefCell::default(),
            searches: RefCell::default(),
        })
    }

    fn targets(&self, id: u16) -> Targets {
        let index = usize::from(id).checked_sub(self.timetable.num_stops());
        let workplaces = self.workplaces.borrow();
        let known = index.and_then(|i| workplaces.get(i));
        known.map_or_else(|| (vec![id], Vec::new()), |(_, targets)| targets.clone())
    }

    /// Drop one entry when the cache is full. Drop the oldest quick search
    /// first, as quick entries are roughly 10x cheaper to recompute than
    /// delayed ones, unless inserting the new search would exceed
    /// `MAX_DELAYED_SEARCHES` or no quick searches remain.
    fn evict_if_full(kept: &mut Vec<(SearchKey, Rc<CachedSearch>)>, incoming_delayed: bool) {
        if kept.len() == MAX_KEPT_SEARCHES {
            let is_delayed = |(key, _): &(SearchKey, _)| key.num_draws > 0;
            let delayed = kept.iter().filter(|search| is_delayed(search)).count();
            let drop_delayed = delayed == kept.len()
                || delayed + usize::from(incoming_delayed) > MAX_DELAYED_SEARCHES;
            let oldest = kept
                .iter()
                .position(|search| is_delayed(search) == drop_delayed);
            kept.remove(oldest.unwrap_or(0));
        }
    }

    /// Find the time from every station, unless a recent search did. To make
    /// room, drop the oldest quick search, as it is both soon redone and far
    /// cheaper to recompute than one with delays. Drop a delayed entry only
    /// when keeping the new search would exceed `MAX_DELAYED_SEARCHES`, or
    /// when no quick entries remain.
    fn search(&self, key: SearchKey) -> Result<Rc<CachedSearch>, String> {
        let mut kept = self.searches.borrow_mut();
        let entry = if let Some(found) = kept.iter().position(|(other, _)| *other == key) {
            kept.remove(found)
        } else {
            let targets = self.targets(key.target_stop_id);
            let query = key.query(&targets)?;
            let cached = if key.num_draws == 0 {
                let plan = run_raptor(&self.timetable, &query).map_err(|e| e.to_string())?;
                CachedSearch::Quick(plan.durations)
            } else {
                let result = plan_and_simulate(
                    &self.timetable,
                    &self.delays,
                    &query,
                    key.num_draws,
                    key.seed,
                )
                .map_err(|e| e.to_string())?;
                CachedSearch::Full(Box::new(result))
            };
            Self::evict_if_full(&mut kept, key.num_draws > 0);
            (key, Rc::new(cached))
        };
        let result = Rc::clone(&entry.1);
        kept.push(entry);
        Ok(result)
    }

    fn decode_access_table(&mut self, name: &str, bytes: &[u8]) -> Result<WalkTable, String> {
        let table = WalkTable::from_bytes(bytes).map_err(|e| format!("{name}: {e}"))?;
        table
            .validate_against_timetable(&self.timetable)
            .map_err(|e| format!("{name}/timetable mismatch: {e}"))?;
        self.shared_hexes = Default::default();
        Ok(table)
    }

    /// Replace the walks, for another walking speed. Keep the searches from
    /// stops, which don't depend on them, but not those from searched
    /// workplaces, whose nearby stops do.
    pub fn load_walks_slice(&mut self, walks_bytes: &[u8]) -> Result<(), String> {
        self.walks = self.decode_access_table("walks", walks_bytes)?;
        self.workplaces.get_mut().clear();
        let num_stops = self.timetable.num_stops();
        self.searches
            .get_mut()
            .retain(|(key, _)| usize::from(key.target_stop_id) < num_stops);
        Ok(())
    }

    /// Load an optional `h3_cycles.bin` table.
    pub fn load_cycles_slice(&mut self, cycles_bytes: &[u8]) -> Result<(), String> {
        self.cycles = Some(self.decode_access_table("cycles", cycles_bytes)?);
        Ok(())
    }

    /// Load an optional `h3_drives.bin` table.
    pub fn load_drives_slice(&mut self, drives_bytes: &[u8]) -> Result<(), String> {
        self.drives = Some(self.decode_access_table("drives", drives_bytes)?);
        Ok(())
    }

    /// Find the ways that `access_mode` allows, each up to `max_access_mins` or
    /// the end of its own data.
    fn resolve_access(&self, access_mode: u8, max_access_mins: u8) -> Result<Access<'_>, String> {
        let index = usize::from(access_mode);
        let ways = *ACCESS_MODES.get(index).ok_or_else(|| {
            format!(
                "invalid access_mode {access_mode} (expected 0=walk, 1=cycle, 2=walk or cycle, \
                 3=walk or drive, 4=drive, 5=cycle or drive, 6=walk, cycle or drive)"
            )
        })?;
        let limit = ways.iter().map(|way| way.max_mins()).max().unwrap_or(0);
        if max_access_mins > limit {
            return Err(format!(
                "max_access_mins {max_access_mins} exceeds maximum {limit}"
            ));
        }
        let find = |way: &Way| {
            let (name, table, file) = match way {
                Way::Walk => ("walk", Some(&self.walks), "walks"),
                Way::Cycle => ("cycle", self.cycles.as_ref(), "cycles"),
                Way::Drive => ("drive", self.drives.as_ref(), "drives"),
            };
            Ok(AccessWay {
                name,
                table: table
                    .ok_or_else(|| format!("{file} table not loaded; call load_{file}() first"))?,
                hex_remap: None,
                max_mins: max_access_mins.min(way.max_mins()),
                min_saving_mins: if *way == Way::Drive {
                    MIN_DRIVE_SAVING_MINS
                } else {
                    0
                },
            })
        };
        let mut ways = ways.iter().map(find).collect::<Result<Vec<_>, String>>()?;
        if let [only] = ways[..] {
            return Ok(Access {
                hex_h3_indices: &only.table.hex_h3_indices,
                ways,
            });
        }
        let shared = self.shared_hexes[index].get_or_init(|| {
            SharedHexes::build(&ways.iter().map(|way| way.table).collect::<Vec<_>>())
        });
        for (way, remap) in ways.iter_mut().zip(&shared.remaps) {
            way.hex_remap = Some(remap);
        }
        Ok(Access {
            ways,
            hex_h3_indices: &shared.hex_h3_indices,
        })
    }

    /// Return the number of H3 hexes for the requested access mode.
    pub fn compute_num_hexes_for_access(&self, access_mode: u8) -> Result<usize, String> {
        Ok(self.resolve_access(access_mode, 0)?.hex_h3_indices.len())
    }

    /// Return the sorted H3 cell indices for the requested access mode.
    pub fn compute_hex_h3_indices_for_access(&self, access_mode: u8) -> Result<Vec<u64>, String> {
        Ok(self.resolve_access(access_mode, 0)?.hex_h3_indices.to_vec())
    }

    /// Run a single-pin Monte Carlo isochrone query with custom access mode,
    /// maximum access-time cutoff, and optional limit on changes.
    pub fn compute_isochrone_with_access(
        &self,
        target_stop_id: u16,
        mode: u8,
        time_mins: u16,
        window_mask: u8,
        num_draws: u16,
        seed: u64,
        access_mode: u8,
        max_access_mins: u8,
        max_changes: Option<u8>,
    ) -> Result<MonteCarloHexResult, String> {
        let access = self.resolve_access(access_mode, max_access_mins)?;
        let search = self.search(SearchKey {
            target_stop_id,
            mode,
            time_mins,
            window_mask,
            num_draws,
            seed,
            max_changes,
        })?;
        let num_hexes = access.hex_h3_indices.len();
        Ok(match search.as_ref() {
            CachedSearch::Quick(scheduled_mins) => {
                project_scheduled_by_ways(scheduled_mins, &access.ways, num_hexes)
            }
            CachedSearch::Full(full) => {
                project_monte_carlo_by_ways(&full.1, &access.ways, num_hexes)
            }
        })
    }

    /// Run a dual-pin couple overlap query (`max(pin_a, pin_b)` per hex) with
    /// custom access mode, maximum access-time cutoff, and optional limit on
    /// the changes in each commute.
    pub fn compute_dual_isochrone_with_access(
        &self,
        target_stop_a: u16,
        target_stop_b: u16,
        mode: u8,
        time_mins: u16,
        window_mask: u8,
        num_draws: u16,
        seed: u64,
        access_mode: u8,
        max_access_mins: u8,
        max_changes: Option<u8>,
    ) -> Result<MonteCarloHexResult, String> {
        let pin_a = self.compute_isochrone_with_access(
            target_stop_a,
            mode,
            time_mins,
            window_mask,
            num_draws,
            seed,
            access_mode,
            max_access_mins,
            max_changes,
        )?;
        let pin_b = self.compute_isochrone_with_access(
            target_stop_b,
            mode,
            time_mins,
            window_mask,
            num_draws,
            seed,
            access_mode,
            max_access_mins,
            max_changes,
        )?;
        combine_dual_hex_results(&pin_a, &pin_b).map_err(|e| e.to_string())
    }

    /// Explain a single hex under the requested access mode, maximum access
    /// time, and optional limit on changes, indexing into
    /// `compute_hex_h3_indices_for_access(access_mode)`.
    pub fn compute_hex_explanation_with_access(
        &self,
        hex_index: u32,
        target_stop_id: u16,
        mode: u8,
        time_mins: u16,
        window_mask: u8,
        num_draws: u16,
        seed: u64,
        access_mode: u8,
        max_access_mins: u8,
        max_changes: Option<u8>,
    ) -> Result<HexExplanation, String> {
        let key = SearchKey {
            target_stop_id,
            mode,
            time_mins,
            window_mask,
            num_draws,
            seed,
            max_changes,
        };
        self.explain_key(key, hex_index, access_mode, max_access_mins, None)
    }

    /// Explain a single hex by its quickest journey from a station outside
    /// `left_out`, choosing by `view` (`0` scheduled, `1` P50, `2` P90).
    pub fn compute_hex_explanation_by_other_station(
        &self,
        hex_index: u32,
        target_stop_id: u16,
        mode: u8,
        time_mins: u16,
        window_mask: u8,
        num_draws: u16,
        seed: u64,
        access_mode: u8,
        max_access_mins: u8,
        max_changes: Option<u8>,
        left_out: &[u16],
        view: u8,
    ) -> Result<HexExplanation, String> {
        let key = SearchKey {
            target_stop_id,
            mode,
            time_mins,
            window_mask,
            num_draws,
            seed,
            max_changes,
        };
        self.explain_key(
            key,
            hex_index,
            access_mode,
            max_access_mins,
            Some((left_out, view)),
        )
    }

    /// Explain a single hex by the timetable, as if no trips ran on
    /// `closed_routes`.
    pub fn compute_hex_explanation_without_routes(
        &self,
        hex_index: u32,
        target_stop_id: u16,
        mode: u8,
        time_mins: u16,
        window_mask: u8,
        access_mode: u8,
        max_access_mins: u8,
        max_changes: Option<u8>,
        closed_routes: &[u16],
    ) -> Result<HexExplanation, String> {
        let targets = self.targets(target_stop_id);
        let query = RaptorQuery {
            closed_routes,
            ..build_query(&targets, mode, time_mins, window_mask, max_changes)?
        };
        // Don't keep this search, as the map must never use it.
        let plan = run_raptor(&self.timetable, &query).map_err(|e| e.to_string())?;
        let times = quick_station_result(&plan.durations, 0);
        self.explain_search(hex_index, access_mode, max_access_mins, &plan, &times, None)
    }

    /// Explain a single hex for `key`, recomputing the scheduled plan on demand
    /// when `num_draws == 0` so quick cache entries stay compact.
    fn explain_key(
        &self,
        key: SearchKey,
        hex_index: u32,
        access_mode: u8,
        max_access_mins: u8,
        other: Option<(&[u16], u8)>,
    ) -> Result<HexExplanation, String> {
        if key.num_draws == 0 {
            let targets = self.targets(key.target_stop_id);
            let query = key.query(&targets)?;
            let plan = run_raptor(&self.timetable, &query).map_err(|e| e.to_string())?;
            {
                let mut kept = self.searches.borrow_mut();
                let entry = if let Some(found) = kept.iter().position(|(other, _)| *other == key) {
                    kept.remove(found)
                } else {
                    Self::evict_if_full(&mut kept, false);
                    (key, Rc::new(CachedSearch::Quick(plan.durations.clone())))
                };
                kept.push(entry);
            }
            let times = quick_station_result(&plan.durations, key.seed);
            return self.explain_search(
                hex_index,
                access_mode,
                max_access_mins,
                &plan,
                &times,
                other,
            );
        }
        let search = self.search(key)?;
        let CachedSearch::Full(full) = search.as_ref() else {
            unreachable!("searches with num_draws > 0 always cache full results");
        };
        self.explain_search(
            hex_index,
            access_mode,
            max_access_mins,
            &full.0,
            &full.1,
            other,
        )
    }

    /// Explain a single hex from a search. With `other`, leave out some
    /// stations, and go by one kind of day.
    fn explain_search(
        &self,
        hex_index: u32,
        access_mode: u8,
        max_access_mins: u8,
        plan: &RaptorResult,
        times: &MonteCarloStationResult,
        other: Option<(&[u16], u8)>,
    ) -> Result<HexExplanation, String> {
        let access = self.resolve_access(access_mode, max_access_mins)?;
        let hex_index = hex_index as usize;
        let &h3_index = access.hex_h3_indices.get(hex_index).ok_or_else(|| {
            let num_hexes = access.hex_h3_indices.len();
            QueryError::HexOutOfBounds {
                hex_index,
                num_hexes,
            }
            .to_string()
        })?;
        Ok(explain_hex_by_ways(
            hex_index,
            h3_index,
            &self.timetable,
            &self.delays,
            &access.ways,
            None,
            plan,
            times,
            other,
        ))
    }

    /// Collect the scheduled legs behind every hex in one run, matching what
    /// `compute_hex_explanation_with_access` returns for each.
    pub fn compute_hex_routes_with_access(
        &self,
        target_stop_id: u16,
        mode: u8,
        time_mins: u16,
        window_mask: u8,
        access_mode: u8,
        max_access_mins: u8,
        max_changes: Option<u8>,
    ) -> Result<HexRoutes, String> {
        let access = self.resolve_access(access_mode, max_access_mins)?;
        let targets = self.targets(target_stop_id);
        let query = build_query(&targets, mode, time_mins, window_mask, max_changes)?;
        let num_hexes = access.hex_h3_indices.len();
        collect_hex_routes(
            &self.timetable,
            &self.delays,
            &access.ways,
            num_hexes,
            &query,
        )
        .map_err(|e| e.to_string())
    }

    /// Runs a single-pin Monte Carlo isochrone query and projects results to H3 hexes.
    pub fn compute_isochrone(
        &self,
        target_stop_id: u16,
        mode: u8,
        time_mins: u16,
        window_mask: u8,
        num_draws: u16,
        seed: u64,
    ) -> Result<MonteCarloHexResult, String> {
        let targets = self.targets(target_stop_id);
        let query = build_query(&targets, mode, time_mins, window_mask, None)?;
        let station_res =
            run_monte_carlo_sequential(&self.timetable, &self.delays, &query, num_draws, seed)
                .map_err(|e| e.to_string())?;
        Ok(project_monte_carlo_to_hexes(&station_res, &self.walks))
    }

    /// Runs a dual-pin couple overlap query (`max(pin_a, pin_b)` per hex).
    pub fn compute_dual_isochrone(
        &self,
        target_stop_a: u16,
        target_stop_b: u16,
        mode: u8,
        time_mins: u16,
        window_mask: u8,
        num_draws: u16,
        seed: u64,
    ) -> Result<MonteCarloHexResult, String> {
        let pin_a =
            self.compute_isochrone(target_stop_a, mode, time_mins, window_mask, num_draws, seed)?;
        let pin_b =
            self.compute_isochrone(target_stop_b, mode, time_mins, window_mask, num_draws, seed)?;
        combine_dual_hex_results(&pin_a, &pin_b).map_err(|e| e.to_string())
    }

    /// Explains a single hex's best station, walk time, legs, and reliability driver.
    pub fn compute_hex_explanation(
        &self,
        hex_index: u32,
        target_stop_id: u16,
        mode: u8,
        time_mins: u16,
        window_mask: u8,
        num_draws: u16,
        seed: u64,
    ) -> Result<HexExplanation, String> {
        let targets = self.targets(target_stop_id);
        let query = build_query(&targets, mode, time_mins, window_mask, None)?;
        explain_hex(
            hex_index as usize,
            &self.timetable,
            &self.delays,
            &self.walks,
            None,
            &query,
            num_draws,
            seed,
        )
        .map_err(|e| e.to_string())
    }
}

/// Convert a hex isochrone result into a JS object whose minute arrays are
/// `Uint16Array` instances. `Uint16Array` crosses the WASM boundary in a bulk
/// typed-array copy without per-element JS boxing.
fn isochrone_to_js(result: &MonteCarloHexResult) -> Result<JsValue, JsValue> {
    let obj = js_sys::Object::new();
    let set = |key: &str, value: JsValue| -> Result<(), JsValue> {
        js_sys::Reflect::set(&obj, &JsValue::from_str(key), &value)?;
        Ok(())
    };
    set(
        "scheduled_mins",
        js_sys::Uint16Array::from(result.scheduled_mins.as_slice()).into(),
    )?;
    set(
        "p50_mins",
        js_sys::Uint16Array::from(result.p50_mins.as_slice()).into(),
    )?;
    set(
        "p90_mins",
        js_sys::Uint16Array::from(result.p90_mins.as_slice()).into(),
    )?;
    set("num_hexes", JsValue::from(result.num_hexes))?;
    Ok(obj.into())
}

#[wasm_bindgen]
impl WasmRouter {
    /// Decodes timetable, delay, and walk snapshot buffers into a reusable `WasmRouter`.
    #[wasm_bindgen]
    pub fn from_snapshots(timetable: &[u8], delays: &[u8], walks: &[u8]) -> Result<Self, JsValue> {
        Self::from_snapshot_slices(timetable, delays, walks).map_err(|err| JsValue::from_str(&err))
    }

    /// Returns the number of transit stops loaded in the timetable.
    #[wasm_bindgen]
    pub fn num_stops(&self) -> usize {
        self.timetable.num_stops()
    }

    /// Returns the number of H3 hexes loaded in the walk table.
    #[wasm_bindgen]
    pub fn num_hexes(&self) -> usize {
        self.walks.num_hexes()
    }

    /// Returns the UTF-8 display name for `stop_id`, or `None` if out of bounds.
    #[wasm_bindgen]
    pub fn stop_name(&self, stop_id: u16) -> Option<String> {
        let idx = usize::from(stop_id);
        (idx < self.timetable.num_stops()).then(|| self.timetable.stop_name(idx).to_owned())
    }

    /// Return each route's name, such as `Victoria line to Brixton`, in the
    /// order that `closed_routes` numbers them.
    #[wasm_bindgen]
    pub fn route_names(&self) -> Vec<String> {
        (0..self.timetable.num_routes())
            .map(|route| self.timetable.route_name(route).to_owned())
            .collect()
    }

    /// Return the number to pass as a target stop for a workplace in this area,
    /// or `None` if no stop is near it. The search then chooses the best of the
    /// stops that are, and counts the walk.
    #[wasm_bindgen]
    pub fn workplace_stop(&self, h3_index: u64) -> Option<u16> {
        let area = self.walks.find_hex_index(h3_index)? as u16;
        let mut workplaces = self.workplaces.borrow_mut();
        let known = workplaces.iter().position(|(other, _)| *other == h3_index);
        let index = known.or_else(|| {
            let walks_here = (0..self.walks.num_stations()).filter_map(|stop| {
                let (areas, walks) = self.walks.station_edges(stop);
                let walk = walks[areas.binary_search(&area).ok()?];
                (walk <= WORKPLACE_MAX_WALK_MINS).then_some((stop as u16, walk))
            });
            let targets: Targets = walks_here.unzip();
            (!targets.0.is_empty()).then(|| workplaces.push((h3_index, targets)))?;
            Some(workplaces.len() - 1)
        })?;
        u16::try_from(self.timetable.num_stops() + index).ok()
    }

    /// List each stop near a workplace that `workplace_stop` numbered, followed
    /// by the minutes to walk there.
    #[wasm_bindgen]
    pub fn stops_near(&self, workplace_stop: u16) -> Vec<u16> {
        let (stops, walks) = self.targets(workplace_stop);
        let pairs = stops.into_iter().zip(walks);
        pairs.flat_map(|(stop, walk)| [stop, walk.into()]).collect()
    }

    /// Runs a single-pin Monte Carlo isochrone query and returns `{ scheduled_mins, p50_mins, p90_mins, num_hexes }`.
    ///
    /// `mode`: `0` = Arrive-By (Reverse-RAPTOR), `1` = Depart-After (Forward-RAPTOR).
    #[wasm_bindgen]
    pub fn query_isochrone(
        &self,
        target_stop_id: u16,
        mode: u8,
        time_mins: u16,
        window_mask: u8,
        num_draws: u16,
        seed: u64,
    ) -> Result<JsValue, JsValue> {
        let result = self
            .compute_isochrone(
                target_stop_id,
                mode,
                time_mins,
                window_mask,
                num_draws,
                seed,
            )
            .map_err(|err| JsValue::from_str(&err))?;
        isochrone_to_js(&result)
    }

    /// Runs a dual-pin couple overlap query (`max(a, b)` per hex).
    #[wasm_bindgen]
    pub fn query_dual_isochrone(
        &self,
        target_stop_a: u16,
        target_stop_b: u16,
        mode: u8,
        time_mins: u16,
        window_mask: u8,
        num_draws: u16,
        seed: u64,
    ) -> Result<JsValue, JsValue> {
        let result = self
            .compute_dual_isochrone(
                target_stop_a,
                target_stop_b,
                mode,
                time_mins,
                window_mask,
                num_draws,
                seed,
            )
            .map_err(|err| JsValue::from_str(&err))?;
        isochrone_to_js(&result)
    }

    /// Explain the best station, walk time, legs, and dominant reliability driver.
    ///
    /// Return both `h3_index` and `hex_index` as JavaScript `BigInt` values so
    /// the 64-bit H3 cell ID survives the round trip without rounding.
    #[wasm_bindgen]
    pub fn explain_hex(
        &self,
        hex_index: u32,
        target_stop_id: u16,
        mode: u8,
        time_mins: u16,
        window_mask: u8,
        num_draws: u16,
        seed: u64,
    ) -> Result<JsValue, JsValue> {
        let result = self
            .compute_hex_explanation(
                hex_index,
                target_stop_id,
                mode,
                time_mins,
                window_mask,
                num_draws,
                seed,
            )
            .map_err(|err| JsValue::from_str(&err))?;
        let serializer =
            serde_wasm_bindgen::Serializer::new().serialize_large_number_types_as_bigints(true);
        serde::Serialize::serialize(&result, &serializer)
            .map_err(|err| JsValue::from_str(&err.to_string()))
    }

    /// Replace the walks with another `LCMW` v1 table, for a new walking speed.
    #[wasm_bindgen]
    pub fn load_walks(&mut self, walks_bytes: &[u8]) -> Result<(), JsValue> {
        self.load_walks_slice(walks_bytes)
            .map_err(|err| JsValue::from_str(&err))
    }

    /// Decode and load an optional `h3_cycles.bin` (`LCMW` v1) access table.
    #[wasm_bindgen]
    pub fn load_cycles(&mut self, cycles_bytes: &[u8]) -> Result<(), JsValue> {
        self.load_cycles_slice(cycles_bytes)
            .map_err(|err| JsValue::from_str(&err))
    }

    /// Decode and load an optional `h3_drives.bin` (`LCMW` v1) access table,
    /// whose times include parking.
    #[wasm_bindgen]
    pub fn load_drives(&mut self, drives_bytes: &[u8]) -> Result<(), JsValue> {
        self.load_drives_slice(drives_bytes)
            .map_err(|err| JsValue::from_str(&err))
    }

    /// Return `true` when an optional cycling access table has been loaded.
    #[wasm_bindgen]
    pub fn has_cycles(&self) -> bool {
        self.cycles.is_some()
    }

    /// Return the H3 hex count for `access_mode`: 0 to walk, 1 to cycle, 2 to
    /// walk or cycle, 3 to walk or drive, 4 to drive, 5 to cycle or drive, and
    /// 6 for any of the three.
    #[wasm_bindgen]
    pub fn num_hexes_for_access(&self, access_mode: u8) -> Result<usize, JsValue> {
        self.compute_num_hexes_for_access(access_mode)
            .map_err(|err| JsValue::from_str(&err))
    }

    /// Return sorted H3 Resolution-9 cell IDs as a JS `BigUint64Array` for `access_mode`.
    #[wasm_bindgen]
    pub fn hex_h3_indices_for_access(&self, access_mode: u8) -> Result<Vec<u64>, JsValue> {
        self.compute_hex_h3_indices_for_access(access_mode)
            .map_err(|err| JsValue::from_str(&err))
    }

    /// Run a single-pin Monte Carlo isochrone query with custom access mode and
    /// maximum access time in minutes, up to 45 for walking, 30 for cycling
    /// and 20 for driving. With several, shorter ones stop at their own end.
    ///
    /// Omit `max_changes` for no limit, or pass `0..=3` to use only journeys
    /// with that many changes or fewer.
    #[wasm_bindgen]
    pub fn query_isochrone_with_access(
        &self,
        target_stop_id: u16,
        mode: u8,
        time_mins: u16,
        window_mask: u8,
        num_draws: u16,
        seed: u64,
        access_mode: u8,
        max_access_mins: u8,
        max_changes: Option<u8>,
    ) -> Result<JsValue, JsValue> {
        let result = self
            .compute_isochrone_with_access(
                target_stop_id,
                mode,
                time_mins,
                window_mask,
                num_draws,
                seed,
                access_mode,
                max_access_mins,
                max_changes,
            )
            .map_err(|err| JsValue::from_str(&err))?;
        isochrone_to_js(&result)
    }

    /// Run a dual-pin couple overlap query (`max(a, b)` per hex) with custom
    /// access mode and maximum access time in minutes, applying any
    /// `max_changes` to each commute.
    #[wasm_bindgen]
    pub fn query_dual_isochrone_with_access(
        &self,
        target_stop_a: u16,
        target_stop_b: u16,
        mode: u8,
        time_mins: u16,
        window_mask: u8,
        num_draws: u16,
        seed: u64,
        access_mode: u8,
        max_access_mins: u8,
        max_changes: Option<u8>,
    ) -> Result<JsValue, JsValue> {
        let result = self
            .compute_dual_isochrone_with_access(
                target_stop_a,
                target_stop_b,
                mode,
                time_mins,
                window_mask,
                num_draws,
                seed,
                access_mode,
                max_access_mins,
                max_changes,
            )
            .map_err(|err| JsValue::from_str(&err))?;
        isochrone_to_js(&result)
    }

    /// Explain a single hex under `access_mode`, `max_access_mins`, and any
    /// `max_changes`, where `hex_index` indexes into
    /// `hex_h3_indices_for_access(access_mode)`.
    #[wasm_bindgen]
    pub fn explain_hex_with_access(
        &self,
        hex_index: u32,
        target_stop_id: u16,
        mode: u8,
        time_mins: u16,
        window_mask: u8,
        num_draws: u16,
        seed: u64,
        access_mode: u8,
        max_access_mins: u8,
        max_changes: Option<u8>,
    ) -> Result<JsValue, JsValue> {
        let result = self
            .compute_hex_explanation_with_access(
                hex_index,
                target_stop_id,
                mode,
                time_mins,
                window_mask,
                num_draws,
                seed,
                access_mode,
                max_access_mins,
                max_changes,
            )
            .map_err(|err| JsValue::from_str(&err))?;
        let serializer =
            serde_wasm_bindgen::Serializer::new().serialize_large_number_types_as_bigints(true);
        serde::Serialize::serialize(&result, &serializer)
            .map_err(|err| JsValue::from_str(&err.to_string()))
    }

    /// Explain a single hex by the timetable, as `explain_hex_with_access` does
    /// without simulated days, but as if no trips ran on `closed_routes`.
    #[wasm_bindgen]
    pub fn explain_hex_without_routes(
        &self,
        hex_index: u32,
        target_stop_id: u16,
        mode: u8,
        time_mins: u16,
        window_mask: u8,
        access_mode: u8,
        max_access_mins: u8,
        max_changes: Option<u8>,
        closed_routes: &[u16],
    ) -> Result<JsValue, JsValue> {
        let result = self
            .compute_hex_explanation_without_routes(
                hex_index,
                target_stop_id,
                mode,
                time_mins,
                window_mask,
                access_mode,
                max_access_mins,
                max_changes,
                closed_routes,
            )
            .map_err(|err| JsValue::from_str(&err))?;
        let serializer =
            serde_wasm_bindgen::Serializer::new().serialize_large_number_types_as_bigints(true);
        serde::Serialize::serialize(&result, &serializer)
            .map_err(|err| JsValue::from_str(&err.to_string()))
    }

    /// Explain a single hex as `explain_hex_with_access` does, by its quickest
    /// journey from a station outside `left_out`. `view` says which times to
    /// go by: scheduled `0`, P50 `1` or P90 `2`.
    #[wasm_bindgen]
    pub fn explain_hex_by_other_station(
        &self,
        hex_index: u32,
        target_stop_id: u16,
        mode: u8,
        time_mins: u16,
        window_mask: u8,
        num_draws: u16,
        seed: u64,
        access_mode: u8,
        max_access_mins: u8,
        max_changes: Option<u8>,
        left_out: &[u16],
        view: u8,
    ) -> Result<JsValue, JsValue> {
        let result = self
            .compute_hex_explanation_by_other_station(
                hex_index,
                target_stop_id,
                mode,
                time_mins,
                window_mask,
                num_draws,
                seed,
                access_mode,
                max_access_mins,
                max_changes,
                left_out,
                view,
            )
            .map_err(|err| JsValue::from_str(&err))?;
        let serializer =
            serde_wasm_bindgen::Serializer::new().serialize_large_number_types_as_bigints(true);
        serde::Serialize::serialize(&result, &serializer)
            .map_err(|err| JsValue::from_str(&err.to_string()))
    }

    /// Time one ride of a scheduled journey, given where it boards and alights.
    ///
    /// Return the minutes lost by missing it, services an hour, then each gap
    /// between services, as in `router_core::frequency`. The first is 65535,
    /// and there are no gaps, where the snapshot can't tell.
    ///
    /// The journey ends at `arrival_mins`, at the best of `office_stops`, each
    /// with its walk, or in `home_hex` when going home. Allow `max_changes`
    /// after this ride.
    #[wasm_bindgen]
    pub fn ride_timing(
        &self,
        board_stop: u16,
        alight_stop: u16,
        departure_mins: u16,
        arrival_mins: u16,
        window_mask: u8,
        max_changes: u8,
        office_stops: &[u16],
        office_walks: &[u8],
        home_hex: Option<u32>,
        access_mode: u8,
        max_access_mins: u8,
    ) -> Result<Vec<u16>, String> {
        let num_stops = self.timetable.num_stops();
        if let Some(&stop_id) = office_stops
            .iter()
            .chain([&board_stop, &alight_stop])
            .find(|&&stop| usize::from(stop) >= num_stops)
        {
            return Err(QueryError::StopOutOfBounds { stop_id, num_stops }.to_string());
        }
        let access = self.resolve_access(access_mode, max_access_mins)?;
        let targets = (vec![board_stop], Vec::new());
        let lost = mins_lost(window_mask, departure_mins, arrival_mins, |time_mins| {
            let query = build_query(
                &targets,
                QueryMode::DepartAfter as u8,
                time_mins,
                window_mask,
                Some(max_changes),
            )?;
            let found =
                run_raptor_first_arrival(&self.timetable, &query).map_err(|e| e.to_string())?;
            let arrivals: Vec<u16> = found
                .departures
                .iter()
                .zip(&found.durations)
                .map(|(&departure, &mins)| departure.saturating_add(mins))
                .collect();
            let end = match home_hex {
                None => office_stops
                    .iter()
                    .zip(office_walks)
                    .map(|(&stop, &walk)| arrivals[usize::from(stop)].saturating_add(walk.into()))
                    .min(),
                Some(hex) => {
                    let num_hexes = access.hex_h3_indices.len();
                    project_to_hexes_by_ways(&arrivals, &access.ways, num_hexes)
                        .get(hex as usize)
                        .copied()
                }
            };
            Ok::<_, String>(end.unwrap_or(UNREACHABLE))
        })?;
        let mut result = vec![lost.unwrap_or(UNREACHABLE)];
        if let Some(frequency) = ride_frequency(
            &self.timetable,
            window_mask,
            board_stop,
            alight_stop,
            departure_mins,
        ) {
            result.push(frequency.per_hour);
            result.extend(frequency.gaps_mins);
        }
        Ok(result)
    }

    /// Return the scheduled legs behind every hex, once per home station, as
    /// `{ hex_routes, hex_ways, routes }`. `hex_routes` follows
    /// `hex_h3_indices_for_access(access_mode)`, with 65535 for no station.
    /// `hex_ways` gives the way to the station that each hexagon uses, as its
    /// position among those that `access_mode` allows.
    /// Omit `max_changes` for no limit, as in `explain_hex_with_access`.
    #[wasm_bindgen]
    pub fn hex_routes_with_access(
        &self,
        target_stop_id: u16,
        mode: u8,
        time_mins: u16,
        window_mask: u8,
        access_mode: u8,
        max_access_mins: u8,
        max_changes: Option<u8>,
    ) -> Result<JsValue, JsValue> {
        let result = self
            .compute_hex_routes_with_access(
                target_stop_id,
                mode,
                time_mins,
                window_mask,
                access_mode,
                max_access_mins,
                max_changes,
            )
            .map_err(|err| JsValue::from_str(&err))?;
        serde_wasm_bindgen::to_value(&result).map_err(|err| JsValue::from_str(&err.to_string()))
    }
}

/// The last trains home on a weeknight or a Saturday, which
/// `timetable_late.bin` keeps out of the first download.
#[wasm_bindgen]
pub struct LateTrains {
    timetable: Timetable,
}

#[wasm_bindgen]
impl LateTrains {
    /// Decode and validate `timetable_late.bin`.
    #[wasm_bindgen(constructor)]
    pub fn new(timetable: &[u8]) -> Result<LateTrains, JsValue> {
        let timetable = Timetable::from_bytes(timetable)
            .map_err(|e| JsValue::from_str(&format!("late timetable: {e}")))?;
        Ok(Self { timetable })
    }

    /// List when to leave a workplace's station and when each journey reaches
    /// one of the home stations, as pairs of minutes, from the last to the
    /// first.
    pub fn journeys_home(
        &self,
        home_stops: &[u16],
        from_stop: u16,
        window_mask: u8,
        max_changes: Option<u8>,
    ) -> Result<Vec<u16>, JsValue> {
        let mode = QueryMode::ArriveBy as u8;
        build_query(
            &(home_stops.to_vec(), Vec::new()),
            mode,
            MAX_STOP_TIME_MINS,
            window_mask,
            max_changes,
        )
        .and_then(|query| {
            list_journeys(&self.timetable, &query, from_stop).map_err(|e| e.to_string())
        })
        .map(|journeys| journeys.into_iter().flat_map(<[u16; 2]>::from).collect())
        .map_err(|e| JsValue::from_str(&e))
    }
}

#[cfg(test)]
mod tests;
