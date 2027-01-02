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
mod tests {
    use std::fmt;

    use router_core::fixtures::{TimetableBuilder, build_london_validation_fixture};
    use router_core::monte_carlo::NO_ROUTE;
    use router_core::raptor::{JourneyLeg, UNREACHABLE};
    use router_core::snapshot::{
        DelayTable, TransitMode, WINDOW_SATURDAY_LATE, WINDOW_WEEKDAY_AM, WINDOW_WEEKDAY_PM,
        WalkTable,
    };

    use super::{CachedSearch, MAX_DELAYED_SEARCHES, MAX_KEPT_SEARCHES, Rc, SearchKey, WasmRouter};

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
                .compute_isochrone_with_access(
                    stop,
                    0,
                    time,
                    WINDOW_WEEKDAY_AM,
                    20,
                    42,
                    0,
                    walk,
                    None,
                )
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
    fn closing_routes_changes_nothing_else() {
        let fx = build_london_validation_fixture();
        let router = WasmRouter::from_snapshot_slices(
            &fx.timetable.to_bytes().unwrap(),
            &fx.delays.to_bytes().unwrap(),
            &fx.walks.to_bytes().unwrap(),
        )
        .unwrap();
        let stop = fx.journeys[0].destination_stop;
        let map = || {
            router.compute_isochrone_with_access(
                stop,
                0,
                540,
                WINDOW_WEEKDAY_AM,
                0,
                42,
                0,
                30,
                None,
            )
        };
        let explain = |hex, closed: &[u16]| {
            router.compute_hex_explanation_without_routes(
                hex,
                stop,
                0,
                540,
                WINDOW_WEEKDAY_AM,
                0,
                30,
                None,
                closed,
            )
        };
        let before = map().unwrap();
        let names = router.route_names();
        let mut lost = 0;
        for hex in 0..fx.walks.num_hexes() as u32 {
            let usual = explain(hex, &[]).unwrap();
            assert_eq!(usual.scheduled_mins, before.scheduled_mins[hex as usize]);
            for name in usual.legs.iter().filter_map(|leg| leg.route_name.as_ref()) {
                let is_closed = |route: &u16| &names[usize::from(*route)] == name;
                let closed: Vec<u16> = (0..names.len() as u16).filter(is_closed).collect();
                let backup = explain(hex, &closed).unwrap();
                let mut rides = backup.legs.iter();
                assert!(rides.all(|leg| leg.route_name.as_ref() != Some(name)));
                lost += usize::from(backup.scheduled_mins == UNREACHABLE);
            }
        }
        assert!(lost > 0);
        // Searches with closed routes are never kept, or the map could use one.
        assert_eq!(router.searches.borrow().len(), 1);
        assert_eq!(map().unwrap(), before);
        assert!(explain(fx.walks.num_hexes() as u32, &[]).is_err());
    }

    #[test]
    fn wasm_router_loads_snapshots_and_queries() {
        let fx = build_london_validation_fixture();
        let router = WasmRouter::from_snapshot_slices(
            &fx.timetable.to_bytes().unwrap(),
            &fx.delays.to_bytes().unwrap(),
            &fx.walks.to_bytes().unwrap(),
        )
        .expect("construct WasmRouter");

        assert_eq!(router.num_stops(), fx.timetable.num_stops());
        assert_eq!(router.num_hexes(), fx.walks.num_hexes());
        assert_eq!(
            router.stop_name(0).as_deref(),
            Some("King's Cross St. Pancras")
        );

        let kgx = fx.journeys[0].destination_stop;
        let pad = fx.journeys[8].destination_stop;
        let iso = router
            .compute_isochrone(kgx, 0, 540, WINDOW_WEEKDAY_AM, 50, 42)
            .unwrap();
        assert_eq!(iso.num_hexes, fx.walks.num_hexes());
        assert!(iso.p90_mins[fx.journeys[0].origin_hex_index] < UNREACHABLE);

        let dual = router
            .compute_dual_isochrone(kgx, pad, 0, 540, WINDOW_WEEKDAY_AM, 50, 42)
            .unwrap();
        assert_eq!(dual.num_hexes, fx.walks.num_hexes());
        let pad_iso = router
            .compute_isochrone(pad, 0, 540, WINDOW_WEEKDAY_AM, 50, 42)
            .unwrap();
        for (combined, a, b) in [
            (
                &dual.scheduled_mins,
                &iso.scheduled_mins,
                &pad_iso.scheduled_mins,
            ),
            (&dual.p50_mins, &iso.p50_mins, &pad_iso.p50_mins),
            (&dual.p90_mins, &iso.p90_mins, &pad_iso.p90_mins),
        ] {
            let expected: Vec<u16> = a.iter().zip(b).map(|(&a, &b)| a.max(b)).collect();
            assert_ne!(a, &expected, "pin A alone must not give the overlap");
            assert_ne!(b, &expected, "pin B alone must not give the overlap");
            assert_eq!(combined, &expected);
        }

        let exp = router
            .compute_hex_explanation(
                fx.journeys[0].origin_hex_index as u32,
                kgx,
                0,
                540,
                WINDOW_WEEKDAY_AM,
                50,
                42,
            )
            .unwrap();
        assert_eq!(exp.best_station_name.as_deref(), Some("Hatfield"));
        assert_eq!(exp.access_mode, None);
        assert_eq!(exp.median_rent_gbp, None);
        assert!(exp.dominant_risk.is_some());
    }

    #[test]
    fn wasm_router_access_modes_and_max_access_filtering() {
        let fx = build_london_validation_fixture();
        let mut router = WasmRouter::from_snapshot_slices(
            &fx.timetable.to_bytes().unwrap(),
            &fx.delays.to_bytes().unwrap(),
            &fx.walks.to_bytes().unwrap(),
        )
        .expect("construct WasmRouter");

        let kgx = fx.journeys[0].destination_stop;
        let pad = fx.journeys[8].destination_stop;
        let hat_stop = usize::from(fx.journeys[0].origin_stop);
        let hat_walk_hex_idx = fx.journeys[0].origin_hex_index;
        let hat_h3 = fx.walks.hex_h3_indices[hat_walk_hex_idx];

        assert!(!router.has_cycles());
        assert_eq!(
            router.compute_num_hexes_for_access(0).unwrap(),
            fx.walks.num_hexes()
        );
        assert_eq!(
            router.compute_hex_h3_indices_for_access(0).unwrap(),
            fx.walks.hex_h3_indices
        );

        // Cycle modes fail cleanly before load_cycles is called.
        for bad_mode in [1u8, 2u8] {
            assert!(
                router
                    .compute_num_hexes_for_access(bad_mode)
                    .unwrap_err()
                    .contains("cycles table not loaded")
            );
            assert!(
                router
                    .compute_hex_h3_indices_for_access(bad_mode)
                    .unwrap_err()
                    .contains("cycles table not loaded")
            );
            assert!(
                router
                    .compute_isochrone_with_access(
                        kgx,
                        0,
                        540,
                        WINDOW_WEEKDAY_AM,
                        10,
                        42,
                        bad_mode,
                        15,
                        None
                    )
                    .unwrap_err()
                    .contains("cycles table not loaded")
            );
            assert!(
                router
                    .compute_hex_explanation_with_access(
                        hat_walk_hex_idx as u32,
                        kgx,
                        0,
                        540,
                        WINDOW_WEEKDAY_AM,
                        10,
                        42,
                        bad_mode,
                        15,
                        None
                    )
                    .unwrap_err()
                    .contains("cycles table not loaded")
            );
        }

        assert!(router.resolve_access(0, 45).is_ok());
        for (mode, mins) in [
            (0, 46),
            (1, 31),
            (2, 46),
            (3, 46),
            (4, 21),
            (5, 31),
            (6, 46),
        ] {
            assert!(matches!(
                router.resolve_access(mode, mins),
                Err(message) if message.contains("max_access_mins")
            ));
        }
        // Reject invalid modes and walks longer than 45 minutes.
        assert!(
            router
                .compute_num_hexes_for_access(7)
                .unwrap_err()
                .contains("invalid access_mode")
        );
        assert!(
            router
                .compute_hex_h3_indices_for_access(7)
                .unwrap_err()
                .contains("invalid access_mode")
        );
        assert!(
            router
                .compute_isochrone_with_access(kgx, 0, 540, WINDOW_WEEKDAY_AM, 10, 42, 7, 15, None)
                .unwrap_err()
                .contains("invalid access_mode")
        );
        assert!(
            router
                .compute_isochrone_with_access(kgx, 0, 540, WINDOW_WEEKDAY_AM, 10, 42, 0, 46, None)
                .unwrap_err()
                .contains("max_access_mins")
        );
        assert!(
            router
                .compute_hex_explanation_with_access(
                    hat_walk_hex_idx as u32,
                    kgx,
                    0,
                    540,
                    WINDOW_WEEKDAY_AM,
                    10,
                    42,
                    7,
                    15,
                    None
                )
                .unwrap_err()
                .contains("invalid access_mode")
        );
        assert!(
            router
                .compute_hex_explanation_with_access(
                    hat_walk_hex_idx as u32,
                    kgx,
                    0,
                    540,
                    WINDOW_WEEKDAY_AM,
                    10,
                    42,
                    0,
                    46,
                    None
                )
                .unwrap_err()
                .contains("max_access_mins")
        );

        // Reject malformed cycles bytes and station count overflow.
        assert!(router.load_cycles_slice(b"BAD").is_err());
        let too_many_stations = WalkTable {
            flags: 0,
            hex_h3_indices: vec![hat_h3],
            station_edge_offsets: vec![0; fx.timetable.num_stops() + 2],
            edge_hex_ids: Vec::new(),
            edge_walk_mins: Vec::new(),
        };
        assert!(
            router
                .load_cycles_slice(&too_many_stations.to_bytes().unwrap())
                .unwrap_err()
                .contains("cycles/timetable mismatch")
        );

        // Max-walk filtering on Walk mode (Hatfield walk edge is 5m).
        let walk_30 = router
            .compute_isochrone_with_access(kgx, 0, 540, WINDOW_WEEKDAY_AM, 20, 42, 0, 30, None)
            .unwrap();
        let legacy = router
            .compute_isochrone(kgx, 0, 540, WINDOW_WEEKDAY_AM, 20, 42)
            .unwrap();
        assert_eq!(walk_30, legacy);
        let walk_30_exp = router
            .compute_hex_explanation_with_access(
                hat_walk_hex_idx as u32,
                kgx,
                0,
                540,
                WINDOW_WEEKDAY_AM,
                20,
                42,
                0,
                30,
                None,
            )
            .unwrap();
        assert_eq!(walk_30_exp.access_mode.as_deref(), Some("walk"));
        assert_eq!(walk_30_exp.walk_mins, Some(5));
        assert_eq!(
            walk_30_exp.scheduled_mins,
            walk_30.scheduled_mins[hat_walk_hex_idx]
        );
        assert_eq!(walk_30_exp.p50_mins, walk_30.p50_mins[hat_walk_hex_idx]);
        assert_eq!(walk_30_exp.p90_mins, walk_30.p90_mins[hat_walk_hex_idx]);

        let walk_4 = router
            .compute_isochrone_with_access(kgx, 0, 540, WINDOW_WEEKDAY_AM, 20, 42, 0, 4, None)
            .unwrap();
        assert_eq!(walk_4.scheduled_mins[hat_walk_hex_idx], UNREACHABLE);
        let walk_4_exp = router
            .compute_hex_explanation_with_access(
                hat_walk_hex_idx as u32,
                kgx,
                0,
                540,
                WINDOW_WEEKDAY_AM,
                20,
                42,
                0,
                4,
                None,
            )
            .unwrap();
        assert_eq!(walk_4_exp.scheduled_mins, UNREACHABLE);
        assert_eq!(walk_4_exp.access_mode, None);

        // Build a synthetic cycling table with:
        // - hat_h3 at 2m cycle (faster than 5m walk)
        // - second_h3 (another fixture hex) at 12m cycle (slower than walk)
        // - outer_h3 (cycle-only hex not in walks) at 8m cycle from Hatfield.
        let second_walk_idx = fx.journeys[1].origin_hex_index;
        let second_stop = usize::from(fx.journeys[1].origin_stop);
        let second_h3 = fx.walks.hex_h3_indices[second_walk_idx];
        let outer_h3 = fx.walks.hex_h3_indices.iter().copied().max().unwrap() + 1;

        let mut cycle_hexes = vec![hat_h3, second_h3, outer_h3];
        cycle_hexes.sort_unstable();
        let hat_c_id = cycle_hexes.binary_search(&hat_h3).unwrap() as u16;
        let second_c_id = cycle_hexes.binary_search(&second_h3).unwrap() as u16;
        let outer_c_id = cycle_hexes.binary_search(&outer_h3).unwrap() as u16;

        let num_stations = fx.timetable.num_stops();
        let mut offsets = Vec::with_capacity(num_stations + 1);
        let mut edge_hex_ids = Vec::new();
        let mut edge_walk_mins = Vec::new();
        offsets.push(0u32);
        for st in 0..num_stations {
            let mut edges: Vec<(u16, u8)> = Vec::new();
            if st == hat_stop {
                edges.push((hat_c_id, 2));
                edges.push((outer_c_id, 8));
            }
            if st == second_stop {
                edges.push((second_c_id, 12));
            }
            edges.sort_unstable_by_key(|&(id, _)| id);
            for (id, mins) in edges {
                edge_hex_ids.push(id);
                edge_walk_mins.push(mins);
            }
            offsets.push(edge_hex_ids.len() as u32);
        }

        let cycles = WalkTable {
            flags: 0,
            hex_h3_indices: cycle_hexes.clone(),
            station_edge_offsets: offsets,
            edge_hex_ids,
            edge_walk_mins,
        };
        router
            .load_cycles_slice(&cycles.to_bytes().unwrap())
            .expect("load valid cycles table");
        assert!(router.has_cycles());

        assert_eq!(router.compute_num_hexes_for_access(1).unwrap(), 3);
        assert_eq!(
            router.compute_hex_h3_indices_for_access(1).unwrap(),
            cycle_hexes
        );
        let union_hexes = router.compute_hex_h3_indices_for_access(2).unwrap();
        assert_eq!(union_hexes.len(), fx.walks.num_hexes() + 1);
        assert_eq!(
            router.compute_num_hexes_for_access(2).unwrap(),
            union_hexes.len()
        );
        assert!(union_hexes.is_sorted_by(|a, b| a < b));

        // Cycle mode (1) queries and explains Hatfield at 2m cycle access.
        let cycle_iso = router
            .compute_isochrone_with_access(kgx, 0, 540, WINDOW_WEEKDAY_AM, 20, 42, 1, 15, None)
            .unwrap();
        assert_eq!(cycle_iso.num_hexes, 3);
        assert_eq!(
            cycle_iso.scheduled_mins[usize::from(hat_c_id)],
            walk_30.scheduled_mins[hat_walk_hex_idx] - 3
        );
        assert_eq!(
            cycle_iso.scheduled_mins[usize::from(outer_c_id)],
            walk_30.scheduled_mins[hat_walk_hex_idx] + 3
        );
        let cycle_exp = router
            .compute_hex_explanation_with_access(
                u32::from(hat_c_id),
                kgx,
                0,
                540,
                WINDOW_WEEKDAY_AM,
                20,
                42,
                1,
                15,
                None,
            )
            .unwrap();
        assert_eq!(cycle_exp.access_mode.as_deref(), Some("cycle"));
        assert_eq!(cycle_exp.walk_mins, Some(2));
        assert_eq!(
            cycle_exp.scheduled_mins,
            cycle_iso.scheduled_mins[usize::from(hat_c_id)]
        );
        // Unreachable Cycle hex (outer_h3 has 8m cycle edge, pruned at max 5m) clears access_mode.
        let cycle_unreach_exp = router
            .compute_hex_explanation_with_access(
                u32::from(outer_c_id),
                kgx,
                0,
                540,
                WINDOW_WEEKDAY_AM,
                20,
                42,
                1,
                5,
                None,
            )
            .unwrap();
        assert_eq!(cycle_unreach_exp.best_station_id, None);
        assert_eq!(cycle_unreach_exp.scheduled_mins, UNREACHABLE);
        assert_eq!(cycle_unreach_exp.access_mode, None);

        // WalkOrCycle mode (2) picks cycle where faster, walk where faster, and reaches outer_h3.
        let union_iso = router
            .compute_isochrone_with_access(kgx, 0, 540, WINDOW_WEEKDAY_AM, 20, 42, 2, 15, None)
            .unwrap();
        assert_eq!(union_iso.num_hexes, union_hexes.len());

        let hat_union_idx = union_hexes.binary_search(&hat_h3).unwrap();
        let second_union_idx = union_hexes.binary_search(&second_h3).unwrap();
        let outer_union_idx = union_hexes.binary_search(&outer_h3).unwrap();

        let hat_union_exp = router
            .compute_hex_explanation_with_access(
                hat_union_idx as u32,
                kgx,
                0,
                540,
                WINDOW_WEEKDAY_AM,
                20,
                42,
                2,
                15,
                None,
            )
            .unwrap();
        assert_eq!(hat_union_exp.access_mode.as_deref(), Some("cycle"));
        assert_eq!(hat_union_exp.walk_mins, Some(2));
        assert_eq!(
            hat_union_exp.scheduled_mins,
            union_iso.scheduled_mins[hat_union_idx]
        );

        let second_union_exp = router
            .compute_hex_explanation_with_access(
                second_union_idx as u32,
                kgx,
                0,
                540,
                WINDOW_WEEKDAY_AM,
                20,
                42,
                2,
                15,
                None,
            )
            .unwrap();
        assert_eq!(second_union_exp.access_mode.as_deref(), Some("walk"));
        assert_eq!(
            second_union_exp.scheduled_mins,
            union_iso.scheduled_mins[second_union_idx]
        );

        let outer_union_exp = router
            .compute_hex_explanation_with_access(
                outer_union_idx as u32,
                kgx,
                0,
                540,
                WINDOW_WEEKDAY_AM,
                20,
                42,
                2,
                15,
                None,
            )
            .unwrap();
        assert_eq!(outer_union_exp.access_mode.as_deref(), Some("cycle"));
        assert_eq!(outer_union_exp.walk_mins, Some(8));
        assert_eq!(
            outer_union_exp.scheduled_mins,
            union_iso.scheduled_mins[outer_union_idx]
        );

        // Dual isochrone across all three access modes matches elementwise max(pin_a, pin_b).
        for access_mode in [0u8, 1u8, 2u8] {
            let a = router
                .compute_isochrone_with_access(
                    kgx,
                    0,
                    540,
                    WINDOW_WEEKDAY_AM,
                    10,
                    42,
                    access_mode,
                    15,
                    None,
                )
                .unwrap();
            let b = router
                .compute_isochrone_with_access(
                    pad,
                    0,
                    540,
                    WINDOW_WEEKDAY_AM,
                    10,
                    42,
                    access_mode,
                    15,
                    None,
                )
                .unwrap();
            let dual = router
                .compute_dual_isochrone_with_access(
                    kgx,
                    pad,
                    0,
                    540,
                    WINDOW_WEEKDAY_AM,
                    10,
                    42,
                    access_mode,
                    15,
                    None,
                )
                .unwrap();
            assert_eq!(dual.num_hexes, a.num_hexes);
            for (combined, lhs, rhs) in [
                (&dual.scheduled_mins, &a.scheduled_mins, &b.scheduled_mins),
                (&dual.p50_mins, &a.p50_mins, &b.p50_mins),
                (&dual.p90_mins, &a.p90_mins, &b.p90_mins),
            ] {
                let expected: Vec<u16> = lhs.iter().zip(rhs).map(|(&x, &y)| x.max(y)).collect();
                assert_eq!(combined, &expected);
            }
        }

        // The batched routes match a separate explanation of every hex, and
        // hexes that share a station share its legs.
        for access_mode in [0u8, 1u8, 2u8] {
            for (direction, time) in [(0u8, 540u16), (1u8, 480u16)] {
                for max_access in [4u8, 15u8, 30u8] {
                    let batch = router
                        .compute_hex_routes_with_access(
                            kgx,
                            direction,
                            time,
                            WINDOW_WEEKDAY_AM,
                            access_mode,
                            max_access,
                            None,
                        )
                        .unwrap();
                    assert_eq!(
                        batch.hex_routes.len(),
                        router.compute_num_hexes_for_access(access_mode).unwrap()
                    );
                    let mut stations = std::collections::BTreeSet::new();
                    for (hex, &route) in batch.hex_routes.iter().enumerate() {
                        let exp = router
                            .compute_hex_explanation_with_access(
                                hex as u32,
                                kgx,
                                direction,
                                time,
                                WINDOW_WEEKDAY_AM,
                                0,
                                42,
                                access_mode,
                                max_access,
                                None,
                            )
                            .unwrap();
                        assert_eq!(route == NO_ROUTE, exp.best_station_id.is_none());
                        if let Some(station) = exp.best_station_id {
                            stations.insert(station);
                            assert_eq!(batch.routes[usize::from(route)], exp.legs);
                        }
                    }
                    assert_eq!(batch.routes.len(), stations.len());
                }
            }
        }
        assert!(
            router
                .compute_hex_routes_with_access(kgx, 0, 540, WINDOW_WEEKDAY_AM, 1, 31, None)
                .unwrap_err()
                .contains("max_access_mins")
        );
    }

    #[test]
    fn wasm_router_limits_changes() {
        let mut b = TimetableBuilder::new();
        let home = b.add_stop("Home");
        let hub = b.add_stop("Hub");
        let junction = b.add_stop("Junction");
        let mut add = |name, mode, stops: Vec<u16>, times: Vec<u16>| {
            let route = b.add_route(name, mode, 1, stops);
            b.add_trip(route, WINDOW_WEEKDAY_AM, 0, times.clone(), times);
        };
        // Offer a slow bus, or a faster pair of trains with one change.
        add("Bus", TransitMode::Bus, vec![home, hub], vec![480, 535]);
        add(
            "First",
            TransitMode::Tube,
            vec![home, junction],
            vec![510, 518],
        );
        add(
            "Second",
            TransitMode::Tube,
            vec![junction, hub],
            vec![520, 535],
        );
        let timetable = b.build().unwrap();
        let hexes = vec![0x8919_5da0_0000_0001u64, 0x8919_5da0_0000_0002u64];
        // Serve one hex from home and the other only from the hub itself.
        let walks = WalkTable {
            flags: 0,
            hex_h3_indices: hexes,
            station_edge_offsets: vec![0, 1, 2, 2],
            edge_hex_ids: vec![0, 1],
            edge_walk_mins: vec![5, 5],
        };
        let delays = DelayTable {
            flags: 0,
            p_cancel_bps: vec![0],
            delay_quantiles_s: vec![0; 9],
        };
        let router = WasmRouter::from_snapshot_slices(
            &timetable.to_bytes().unwrap(),
            &delays.to_bytes().unwrap(),
            &walks.to_bytes().unwrap(),
        )
        .unwrap();

        for (max_changes, mins, rides) in [(None, 30, 2), (Some(1), 30, 2), (Some(0), 60, 1)] {
            let iso = router
                .compute_isochrone_with_access(
                    hub,
                    0,
                    540,
                    WINDOW_WEEKDAY_AM,
                    5,
                    42,
                    0,
                    30,
                    max_changes,
                )
                .unwrap();
            let exp = router
                .compute_hex_explanation_with_access(
                    0,
                    hub,
                    0,
                    540,
                    WINDOW_WEEKDAY_AM,
                    5,
                    42,
                    0,
                    30,
                    max_changes,
                )
                .unwrap();
            // Slow the area down to its direct route instead of hiding it.
            assert_eq!((iso.scheduled_mins[0], iso.p90_mins[0]), (mins, mins));
            assert_eq!((exp.scheduled_mins, exp.p90_mins), (mins, mins));
            assert_eq!(exp.legs.len(), rides);
            // Batch the same limited route that the explanation shows.
            let batch = router
                .compute_hex_routes_with_access(hub, 0, 540, WINDOW_WEEKDAY_AM, 0, 30, max_changes)
                .unwrap();
            assert_eq!(batch.routes[usize::from(batch.hex_routes[0])], exp.legs);
            // Always allow a journey without a ride.
            assert_eq!(iso.scheduled_mins[1], 5);

            // Limit both commutes, whichever workplace takes longer.
            let near = router
                .compute_isochrone_with_access(
                    home,
                    0,
                    540,
                    WINDOW_WEEKDAY_AM,
                    5,
                    42,
                    0,
                    30,
                    max_changes,
                )
                .unwrap();
            assert!(near.scheduled_mins[0] < mins);
            for (first, second) in [(home, hub), (hub, home)] {
                let dual = router
                    .compute_dual_isochrone_with_access(
                        first,
                        second,
                        0,
                        540,
                        WINDOW_WEEKDAY_AM,
                        5,
                        42,
                        0,
                        30,
                        max_changes,
                    )
                    .unwrap();
                assert_eq!((dual.scheduled_mins[0], dual.p90_mins[0]), (mins, mins));
                for hex in 0..dual.num_hexes {
                    assert_eq!(
                        dual.scheduled_mins[hex],
                        iso.scheduled_mins[hex].max(near.scheduled_mins[hex])
                    );
                    assert_eq!(
                        dual.p90_mins[hex],
                        iso.p90_mins[hex].max(near.p90_mins[hex])
                    );
                }
            }
        }

        // Reject a limit looser than having no limit.
        let too_many = router.compute_dual_isochrone_with_access(
            hub,
            hub,
            0,
            540,
            WINDOW_WEEKDAY_AM,
            5,
            42,
            0,
            30,
            Some(4),
        );
        assert!(too_many.unwrap_err().contains("max_changes"));
    }

    #[test]
    fn wasm_router_times_a_ride() {
        let mut b = TimetableBuilder::new();
        let [home, hub, office, far_office] =
            ["Home", "Hub", "Office", "Far Office"].map(|name| b.add_stop(name));
        let mut add = |name, stops: &[u16], first: u16, ride: u16, every: usize| {
            for (window, start) in [(WINDOW_WEEKDAY_AM, 360), (WINDOW_WEEKDAY_PM, 960)] {
                let route = b.add_route(name, TransitMode::Tube, 1, stops.to_vec());
                for dep in (start + first..start + 240).step_by(every) {
                    let times = vec![dep, dep + ride];
                    b.add_trip(route, window, 0, times.clone(), times);
                }
            }
        };
        // Meet a half-hourly train with a Tube every 5 minutes.
        add("Train", &[home, hub], 0, 20, 30);
        add("Tube", &[hub, office], 2, 5, 5);
        // Run straight to an office further away, ten minutes later.
        add("Direct", &[home, far_office], 10, 25, 30);
        // Take less time but arrive later, so the first to arrive must win.
        add("Express", &[home, far_office], 28, 22, 30);
        add("Back", &[office, home], 0, 25, 20);
        let timetable = b.build().unwrap();
        let hexes = vec![0x8919_5da0_0000_0001u64, 0x8919_5da0_0000_0002u64];
        let walks = WalkTable {
            flags: 0,
            hex_h3_indices: hexes,
            station_edge_offsets: vec![0, 1, 1, 2, 2],
            edge_hex_ids: vec![0, 1],
            edge_walk_mins: vec![5, 5],
        };
        let delays = DelayTable {
            flags: 0,
            p_cancel_bps: vec![0],
            delay_quantiles_s: vec![0; 9],
        };
        let walks = walks.to_bytes().unwrap();
        let mut router = WasmRouter::from_snapshot_slices(
            &timetable.to_bytes().unwrap(),
            &delays.to_bytes().unwrap(),
            &walks,
        )
        .unwrap();
        router.load_cycles_slice(&walks).unwrap();
        router.load_drives_slice(&walks).unwrap();

        let morning =
            |[board, alight]: [u16; 2], arrival, window, changes, ends: &[u16], walks: &[u8]| {
                router.ride_timing(
                    board, alight, 480, arrival, window, changes, ends, walks, None, 0, 30,
                )
            };
        let train = |arrival, changes, ends: &[u16], walks: &[u8]| {
            morning(
                [home, hub],
                arrival,
                WINDOW_WEEKDAY_AM,
                changes,
                ends,
                walks,
            )
            .unwrap()
        };
        // Leave at 08:00 and arrive at 08:31, or go half an hour later.
        assert_eq!(train(511, 3, &[office], &[4]), [30, 2, 30, 30]);
        // Take the direct train at 08:10 instead, despite its longer walk.
        let both = [office, far_office];
        assert_eq!(train(511, 3, &both, &[4, 12]), [16, 2, 30, 30]);
        // Lose nothing if that arrives before the journey shown.
        assert_eq!(train(530, 3, &both, &[4, 12]), [0, 2, 30, 30]);
        // Say so if no allowed route reaches the office at all.
        assert_eq!(train(511, 0, &[office], &[4]), [UNREACHABLE, 2, 30, 30]);

        // Go home to an area by any kind of access.
        for access_mode in 0..=6 {
            let evening = |hex, max_access| {
                router
                    .ride_timing(
                        office,
                        home,
                        1040,
                        1070,
                        WINDOW_WEEKDAY_PM,
                        3,
                        &[],
                        &[],
                        Some(hex),
                        access_mode,
                        max_access,
                    )
                    .unwrap()
            };
            assert_eq!(evening(0, 20), [20, 3, 20, 20, 20, 20]);
            // Miss the area if its only station is too far away.
            assert_eq!(evening(0, 4)[0], UNREACHABLE);
            assert_eq!(evening(9, 20)[0], UNREACHABLE);
        }

        // Say nothing outside the hours that the timetable covers.
        for window in [WINDOW_SATURDAY_LATE, WINDOW_WEEKDAY_PM] {
            let result = morning([home, hub], 511, window, 3, &[office], &[4]);
            assert_eq!(result.unwrap(), [UNREACHABLE]);
        }
        for (ride, end) in [([4, hub], office), ([home, 4], office), ([home, hub], 4)] {
            let result = morning(ride, 511, WINDOW_WEEKDAY_AM, 3, &[end], &[4]);
            assert!(result.unwrap_err().contains("out of bounds"));
        }
    }

    /// Display a mode through its serde unit-variant name.
    struct SerdeName(TransitMode);

    impl fmt::Display for SerdeName {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            serde::Serialize::serialize(&self.0, f)
        }
    }

    #[test]
    fn wasm_router_supports_bus_mode_serialization_and_smaller_cycles_table() {
        // Confirm serde emits exact enum variant names across all modes.
        for (mode, expected_variant) in [
            (TransitMode::Tube, "Tube"),
            (TransitMode::Elizabeth, "Elizabeth"),
            (TransitMode::Overground, "Overground"),
            (TransitMode::Dlr, "Dlr"),
            (TransitMode::NationalRail, "NationalRail"),
            (TransitMode::Bus, "Bus"),
            (TransitMode::Tram, "Tram"),
            (TransitMode::RiverBus, "RiverBus"),
        ] {
            assert_eq!(SerdeName(mode).to_string(), expected_variant);
        }

        // Build a bus-enabled timetable with 2 rail stops (0..=1) and 1 appended bus stop (2).
        let mut b = TimetableBuilder::new();
        let hub = b.add_stop("Victoria Station");
        let rail_stop = b.add_stop("Brixton Underground");
        let bus_stop = b.add_stop("Battersea Park Bus");

        let tube = b.add_route("Victoria Line", TransitMode::Tube, 1, vec![rail_stop, hub]);
        b.add_trip(tube, WINDOW_WEEKDAY_AM, 0, vec![520, 530], vec![520, 530]);

        let bus = b.add_route("Route 44", TransitMode::Bus, 44, vec![bus_stop, hub]);
        b.add_trip(bus, WINDOW_WEEKDAY_AM, 0, vec![512, 530], vec![512, 530]);

        let timetable = b.build().expect("valid bus-enabled timetable");
        assert_eq!(timetable.num_stops(), 3);

        let delays = DelayTable {
            flags: 0,
            p_cancel_bps: vec![150],
            delay_quantiles_s: vec![0, 0, 60, 120, 180, 240, 300, 420, 540],
        };

        let rail_hex = 0x8919_5da0_0000_0001u64;
        let bus_hex = 0x8919_5da0_0000_0002u64;

        // Walk table covers all 3 stops (including the bus stop at index 2).
        let walks = WalkTable {
            flags: 0,
            hex_h3_indices: vec![rail_hex, bus_hex],
            station_edge_offsets: vec![0, 0, 1, 2],
            edge_hex_ids: vec![0, 1],
            edge_walk_mins: vec![5, 3],
        };

        let mut router = WasmRouter::from_snapshot_slices(
            &timetable.to_bytes().unwrap(),
            &delays.to_bytes().unwrap(),
            &walks.to_bytes().unwrap(),
        )
        .expect("construct bus-enabled WasmRouter");

        // Cycling table only covers rail stops (2 < 3 timetable stops).
        let cycles = WalkTable {
            flags: 0,
            hex_h3_indices: vec![rail_hex],
            station_edge_offsets: vec![0, 0, 1],
            edge_hex_ids: vec![0],
            edge_walk_mins: vec![2],
        };
        assert!(cycles.num_stations() < timetable.num_stops());
        router
            .load_cycles_slice(&cycles.to_bytes().unwrap())
            .expect("smaller h3_cycles.bin must load cleanly against bus-enabled timetable");
        assert!(router.has_cycles());

        // Explain the bus-served hex via Walk and verify the Bus mode fields.
        let walk_exp = router
            .compute_hex_explanation(1, hub, 0, 540, WINDOW_WEEKDAY_AM, 20, 42)
            .expect("explain bus hex");
        assert_eq!(
            walk_exp.best_station_name.as_deref(),
            Some("Battersea Park Bus")
        );
        assert_eq!(walk_exp.legs.len(), 1);
        assert_eq!(walk_exp.legs[0].mode, Some(TransitMode::Bus));
        assert_eq!(
            walk_exp.dominant_risk.as_ref().map(|r| r.mode),
            Some(TransitMode::Bus)
        );

        // Cycle-only mode still serves rail_hex while WalkOrCycle serves both rail and bus hexes.
        let cycle_iso = router
            .compute_isochrone_with_access(hub, 0, 540, WINDOW_WEEKDAY_AM, 20, 42, 1, 15, None)
            .expect("cycle isochrone");
        assert_eq!(cycle_iso.num_hexes, 1);
        assert!(cycle_iso.scheduled_mins[0] < UNREACHABLE);

        let union_iso = router
            .compute_isochrone_with_access(hub, 0, 540, WINDOW_WEEKDAY_AM, 20, 42, 2, 15, None)
            .expect("union isochrone");
        assert_eq!(union_iso.num_hexes, 2);
        assert_ne!(union_iso.scheduled_mins[0], UNREACHABLE);
        assert_ne!(union_iso.scheduled_mins[1], UNREACHABLE);

        let union_rail_exp = router
            .compute_hex_explanation_with_access(
                0,
                hub,
                0,
                540,
                WINDOW_WEEKDAY_AM,
                20,
                42,
                2,
                15,
                None,
            )
            .expect("union explain rail hex");
        assert_eq!(union_rail_exp.access_mode.as_deref(), Some("cycle"));
        assert_eq!(union_rail_exp.walk_mins, Some(2));

        let union_exp = router
            .compute_hex_explanation_with_access(
                1,
                hub,
                0,
                540,
                WINDOW_WEEKDAY_AM,
                20,
                42,
                2,
                15,
                None,
            )
            .expect("union explain bus hex");
        assert_eq!(union_exp.access_mode.as_deref(), Some("walk"));
        assert_eq!(union_exp.legs.len(), 1);
        assert_eq!(union_exp.legs[0].mode, Some(TransitMode::Bus));

        // Add driving beside cycling: 4 minutes where walking takes 5, and 12
        // minutes to an area that nobody can walk or cycle from.
        let map = |router: &WasmRouter, access, limit| {
            router.compute_isochrone_with_access(
                hub,
                0,
                540,
                WINDOW_WEEKDAY_AM,
                20,
                42,
                access,
                limit,
                None,
            )
        };
        let others = |router: &WasmRouter| [0, 1, 2].map(|access| map(router, access, 15));
        let before = others(&router);
        assert!(
            map(&router, 3, 15)
                .unwrap_err()
                .contains("drives table not loaded")
        );
        let drives = WalkTable {
            flags: 0,
            hex_h3_indices: vec![rail_hex, rail_hex + 2],
            station_edge_offsets: vec![0, 0, 2],
            edge_hex_ids: vec![0, 1],
            edge_walk_mins: vec![4, 12],
        };
        assert!(router.load_drives_slice(b"BAD").is_err());
        router
            .load_drives_slice(&drives.to_bytes().unwrap())
            .expect("load drives");
        assert_eq!(others(&router), before);

        // Give the way to the station and its minutes for each area. A drive that
        // saves a minute isn't worth it unless the walk is over the limit.
        let walk = |mins| Some(("walk", mins));
        let drive = |mins| Some(("drive", mins));
        for (limit, expected) in [
            (12, [walk(5), walk(3), drive(12)]),
            (11, [walk(5), walk(3), None]),
            (4, [drive(4), walk(3), None]),
            (2, [None; 3]),
        ] {
            let times = map(&router, 3, limit).unwrap();
            let routes = router
                .compute_hex_routes_with_access(hub, 0, 540, WINDOW_WEEKDAY_AM, 3, limit, None)
                .unwrap();
            for (hex, access) in expected.into_iter().enumerate() {
                let exp = router
                    .compute_hex_explanation_with_access(
                        hex as u32,
                        hub,
                        0,
                        540,
                        WINDOW_WEEKDAY_AM,
                        20,
                        42,
                        3,
                        limit,
                        None,
                    )
                    .unwrap();
                assert_eq!(exp.access_mode.as_deref().zip(exp.walk_mins), access);
                assert_eq!(exp.scheduled_mins, times.scheduled_mins[hex]);
                assert_eq!(routes.hex_routes[hex] == NO_ROUTE, access.is_none());
                let is_drive = access.is_some_and(|(mode, _)| mode == "drive");
                assert_eq!(routes.hex_ways[hex], u8::from(is_drive));
            }
        }
    }

    #[test]
    fn drives_must_save_ten_minutes_by_the_timetable_both_ways() {
        // Two trains each from a station that people walk to and one that they
        // drive to. The later one is slower, and going home runs the clock back.
        // The walkers' trains always run 20 minutes late.
        let near = [[486, 524], [489, 540]];
        let far = [[500, 530], [505, 539]];
        let table = |hexes: &[u64], edges: [&[(u16, u8)]; 2]| WalkTable {
            flags: 0,
            hex_h3_indices: hexes.to_vec(),
            station_edge_offsets: vec![
                0,
                edges[0].len() as u32,
                edges.concat().len() as u32,
                edges.concat().len() as u32,
            ],
            edge_hex_ids: edges.concat().iter().map(|edge| edge.0).collect(),
            edge_walk_mins: edges.concat().iter().map(|edge| edge.1).collect(),
        };
        let walks = table(&[1, 2, 3], [&[(0, 14), (1, 13), (2, 10)], &[]]);
        let drives = table(
            &[1, 2, 3, 4],
            [&[(2, 10)], &[(0, 12), (1, 12), (2, 19), (3, 20)]],
        );
        let delays = DelayTable {
            flags: 0,
            p_cancel_bps: vec![0; 2],
            delay_quantiles_s: [[1200; 9], [0; 9]].concat(),
        };
        for mode in [0, 1] {
            let mut b = TimetableBuilder::new();
            let stops = ["Near", "Far", "Office"].map(|name| b.add_stop(name));
            for (profile, (stop, trains)) in stops.into_iter().zip([near, far]).enumerate() {
                for [leave, arrive] in trains {
                    let (ends, times) = match mode {
                        0 => (vec![stop, stops[2]], vec![leave, arrive]),
                        _ => (vec![stops[2], stop], vec![1080 - arrive, 1080 - leave]),
                    };
                    let line = b.add_route("Line", TransitMode::NationalRail, 1, ends);
                    b.add_trip(
                        line,
                        WINDOW_WEEKDAY_AM,
                        profile as u16,
                        times.clone(),
                        times,
                    );
                }
            }
            let mut router = WasmRouter::from_snapshot_slices(
                &b.build().unwrap().to_bytes().unwrap(),
                &delays.to_bytes().unwrap(),
                &walks.to_bytes().unwrap(),
            )
            .unwrap();
            router
                .load_drives_slice(&drives.to_bytes().unwrap())
                .unwrap();
            let (stop, window) = (stops[2], WINDOW_WEEKDAY_AM);
            let routes = router
                .compute_hex_routes_with_access(stop, mode, 540, window, 3, 20, None)
                .unwrap();
            for num_draws in [0, 5] {
                let times = router
                    .compute_isochrone_with_access(
                        stop, mode, 540, window, num_draws, 42, 3, 20, None,
                    )
                    .unwrap();
                let on_foot = router
                    .compute_isochrone_with_access(
                        stop, mode, 540, window, num_draws, 42, 0, 30, None,
                    )
                    .unwrap();
                // Drive to save 10 minutes, but not 9, or with no route on foot. Keep
                // to that on every kind of day, however late the walkers' trains are.
                for (hex, (way, mins, total, leaves)) in [
                    ("drive", 12, 42, [488, 550]),
                    ("walk", 13, 51, [473, 556]),
                    ("walk", 10, 48, [476, 556]),
                    ("drive", 20, 50, [480, 550]),
                ]
                .into_iter()
                .enumerate()
                {
                    let id = hex as u32;
                    let exp = router
                        .compute_hex_explanation_with_access(
                            id, stop, mode, 540, window, num_draws, 42, 3, 20, None,
                        )
                        .unwrap();
                    let shown = (exp.access_mode.as_deref(), exp.walk_mins);
                    assert_eq!(shown, (Some(way), Some(mins)), "{mode} {num_draws} {hex}");
                    assert_eq!(exp.departure_mins, Some(leaves[usize::from(mode)]));
                    assert_eq!(routes.hex_ways[hex], u8::from(way == "drive"));
                    assert_eq!(routes.routes[usize::from(routes.hex_routes[hex])], exp.legs);
                    let late = match (num_draws, way) {
                        (0, _) => [total; 2],
                        (_, "walk") => [on_foot.p50_mins[hex], on_foot.p90_mins[hex]],
                        _ => [total; 2],
                    };
                    assert_eq!(late[1] > total + 10, num_draws > 0 && way == "walk");
                    let expected = [total, late[0], late[1]];
                    let map = [&times.scheduled_mins, &times.p50_mins, &times.p90_mins];
                    assert_eq!(
                        map.map(|mins| mins[hex]),
                        expected,
                        "{mode} {num_draws} {hex}"
                    );
                    assert_eq!([exp.scheduled_mins, exp.p50_mins, exp.p90_mins], expected);
                }
            }

            // Any mix is the best of its ways alone, by the same rule.
            let cycles = table(&[1, 3, 5], [&[(0, 3), (2, 6)], &[(0, 25), (1, 21)]]);
            router
                .load_cycles_slice(&cycles.to_bytes().unwrap())
                .unwrap();
            let map = |access, limit, num_draws| {
                let times = router
                    .compute_isochrone_with_access(
                        stop, mode, 540, window, num_draws, 42, access, limit, None,
                    )
                    .unwrap();
                let hexes = router.compute_hex_h3_indices_for_access(access).unwrap();
                let times = [times.scheduled_mins, times.p50_mins, times.p90_mins];
                let entry = |(hex, id)| (id, [0, 1, 2].map(|day: usize| times[day][hex]));
                hexes.into_iter().enumerate().map(entry).collect::<Vec<_>>()
            };
            for num_draws in [0, 5] {
                for (access, singles) in [
                    (2, vec![(0, "walk"), (1, "cycle")]),
                    (3, vec![(0, "walk"), (4, "drive")]),
                    (4, vec![(4, "drive")]),
                    (5, vec![(1, "cycle"), (4, "drive")]),
                    (6, vec![(0, "walk"), (1, "cycle"), (4, "drive")]),
                ] {
                    for limit in [5, 12, 20] {
                        let alone = singles.iter().map(|&(way, _)| map(way, limit, num_draws));
                        let alone: Vec<_> = alone.collect();
                        let routes = router
                            .compute_hex_routes_with_access(
                                stop, mode, 540, window, access, limit, None,
                            )
                            .unwrap();
                        for (hex, (id, times)) in
                            map(access, limit, num_draws).into_iter().enumerate()
                        {
                            let mut best = [UNREACHABLE; 3];
                            let mut best_way = None;
                            for (&(_, name), found) in singles.iter().zip(&alone) {
                                let Some((_, new)) = found.iter().find(|(other, _)| *other == id)
                                else {
                                    continue;
                                };
                                let saves = best[0].saturating_sub(new[0]);
                                if saves >= if name == "drive" { 10 } else { 1 } {
                                    best_way = Some(name);
                                    if name == "drive" {
                                        best = *new;
                                    }
                                }
                                if name != "drive" {
                                    best = [0, 1, 2].map(|day| best[day].min(new[day]));
                                }
                            }
                            let context = format!("{mode} {num_draws} {access} {limit} {id}");
                            assert_eq!(times, best, "{context}");
                            let exp = router
                                .compute_hex_explanation_with_access(
                                    hex as u32, stop, mode, 540, window, num_draws, 42, access,
                                    limit, None,
                                )
                                .unwrap();
                            let shown = [exp.scheduled_mins, exp.p50_mins, exp.p90_mins];
                            assert_eq!(shown, best, "{context}");
                            assert_eq!(exp.access_mode.as_deref(), best_way, "{context}");
                            let route = routes.hex_routes[hex];
                            assert_eq!(route == NO_ROUTE, best_way.is_none(), "{context}");
                            if best_way.is_some() {
                                let way = usize::from(routes.hex_ways[hex]);
                                assert_eq!(Some(singles[way].1), best_way, "{context}");
                            }
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn searched_workplaces_use_the_best_stop_nearby_both_ways() {
        // Home is a long walk or a short ride or drive from its station. Work is
        // 4 minutes from Near, 12 from Far, and too far from Express.
        // Trains take 30, 10 and 1 minutes to them. Another area is by Far, and
        // the last one is a short ride or drive from Near.
        let table = |walks: [&[(u16, u8)]; 4]| WalkTable {
            flags: 0,
            hex_h3_indices: vec![1, 2, 3, 4, 5],
            station_edge_offsets: (0..=4)
                .map(|end| walks[..end].concat().len() as u32)
                .collect(),
            edge_hex_ids: walks.concat().iter().map(|walk| walk.0).collect(),
            edge_walk_mins: walks.concat().iter().map(|walk| walk.1).collect(),
        };
        let walks = table([
            &[(0, 13)],
            &[(1, 4)],
            &[(1, 12), (2, 2)],
            &[(1, 31), (3, 31)],
        ]);
        let quicker = table([&[(0, 3)], &[(4, 3)], &[], &[]]).to_bytes().unwrap();
        let delays = DelayTable {
            flags: 0,
            p_cancel_bps: vec![0],
            delay_quantiles_s: vec![0; 9],
        };
        let mut b = TimetableBuilder::new();
        let [home, near, far, express] =
            ["Home", "Near", "Far", "Express"].map(|name| b.add_stop(name));
        for (stop, mins) in [(near, 30), (far, 10), (express, 1)] {
            for (ends, leave) in [(vec![home, stop], 520 - mins), (vec![stop, home], 560)] {
                let line = b.add_route("Line", TransitMode::Tube, 1, ends);
                let times = vec![leave, leave + mins];
                b.add_trip(line, WINDOW_WEEKDAY_AM, 0, times.clone(), times);
            }
        }
        let timetable = b.build().unwrap().to_bytes().unwrap();
        let load = |walks: &[u8]| {
            let mut router =
                WasmRouter::from_snapshot_slices(&timetable, &delays.to_bytes().unwrap(), walks)
                    .unwrap();
            router.load_cycles_slice(&quicker).unwrap();
            router.load_drives_slice(&quicker).unwrap();
            router
        };
        let mut router = load(&walks.to_bytes().unwrap());

        let work = router.workplace_stop(2).unwrap();
        let other = router.workplace_stop(3).unwrap();
        assert_eq!([work, other], [4, 5]);
        assert_eq!(router.stops_near(work), [1, 4, 2, 12]);
        assert_eq!(router.workplace_stop(2), Some(work));
        for unknown_or_far in [9, 4] {
            assert_eq!(router.workplace_stop(unknown_or_far), None);
        }

        let window = WINDOW_WEEKDAY_AM;
        for mode in [0, 1] {
            for (access, way, mins) in [
                (0, "walk", 13_u8),
                (1, "cycle", 3),
                (2, "cycle", 3),
                (3, "drive", 3),
                (4, "drive", 3),
                (5, "cycle", 3),
                (6, "cycle", 3),
            ] {
                for (stop, last) in [(work, 12), (other, 2)] {
                    let context = format!("{mode} {way} {stop}");
                    let total = u16::from(mins) + 10 + last;
                    let times = router
                        .compute_isochrone_with_access(
                            stop, mode, 540, window, 5, 42, access, 20, None,
                        )
                        .unwrap();
                    for found in [&times.scheduled_mins, &times.p50_mins, &times.p90_mins] {
                        assert_eq!(found[0], total, "{context}");
                    }
                    let shown = router
                        .compute_hex_explanation_with_access(
                            0, stop, mode, 540, window, 5, 42, access, 20, None,
                        )
                        .unwrap();
                    assert_eq!(shown.scheduled_mins, total, "{context}");
                    assert_eq!(shown.access_mode.as_deref(), Some(way));
                    let leave = [510 - u16::from(mins), 560 - last][usize::from(mode)];
                    assert_eq!(shown.departure_mins, Some(leave), "{context}");
                    let ends =
                        |leg: &JourneyLeg| [leg.from_stop_name.clone(), leg.to_stop_name.clone()];
                    let mut legs: Vec<_> = shown.legs.iter().map(ends).collect();
                    if mode == 1 {
                        legs.reverse();
                        for ends in &mut legs {
                            ends.reverse();
                        }
                    }
                    assert_eq!(legs, [["Home", "Far"], ["Far", ""]], "{context}");
                    let routes = router
                        .compute_hex_routes_with_access(stop, mode, 540, window, access, 20, None)
                        .unwrap();
                    assert_eq!(routes.routes[usize::from(routes.hex_routes[0])], shown.legs);
                }
            }
            // Nobody needs a train from a station by work, on any day.
            for (access, way) in [(1, "cycle"), (2, "cycle"), (3, "drive"), (4, "drive")] {
                let context = format!("{mode} {way}");
                let shown = router
                    .compute_hex_explanation_with_access(
                        4, work, mode, 540, window, 5, 42, access, 20, None,
                    )
                    .unwrap();
                let times = [shown.scheduled_mins, shown.p50_mins, shown.p90_mins];
                assert_eq!(times, [3 + 4; 3], "{context}");
                assert_eq!(shown.access_mode.as_deref(), Some(way));
                let leave = [540 - 4 - 3, 540][usize::from(mode)];
                assert_eq!(shown.departure_mins, Some(leave), "{context}");
                let [walk] = &shown.legs[..] else {
                    panic!("{context}: {:?}", shown.legs);
                };
                let mut names = [&walk.from_stop_name[..], &walk.to_stop_name];
                names.sort_unstable();
                assert_eq!((names, walk.duration_mins), (["", "Near"], 4), "{context}");
                let times = router
                    .compute_isochrone_with_access(work, mode, 540, window, 5, 42, access, 20, None)
                    .unwrap();
                let times = [times.scheduled_mins, times.p50_mins, times.p90_mins];
                assert_eq!(times.map(|mins| mins[4]), [3 + 4; 3], "{context}");
                let routes = router
                    .compute_hex_routes_with_access(work, mode, 540, window, access, 20, None)
                    .unwrap();
                assert_eq!(routes.routes[usize::from(routes.hex_routes[4])], shown.legs);
            }
            // The older calls take the same number.
            let times = router.compute_isochrone(work, mode, 540, window, 5, 42);
            assert_eq!(times.unwrap().scheduled_mins[0], 35);
            let shown = router.compute_hex_explanation(0, work, mode, 540, window, 5, 42);
            assert_eq!(shown.unwrap().scheduled_mins, 35);
        }

        // For another walking speed, match a new router with the same walks,
        // which also reach another area. Keep only the search from a stop.
        let map = |router: &WasmRouter, stop, access| {
            router
                .compute_isochrone_with_access(stop, 0, 540, window, 5, 42, access, 20, None)
                .unwrap()
        };
        router.searches.borrow_mut().clear();
        map(&router, near, 0);
        let at_work = map(&router, work, 0);
        let slower = table([&[(0, 15)], &[(1, 5), (3, 9)], &[(2, 3)], &[(1, 40)]]);
        let slower = slower.to_bytes().unwrap();
        router.load_walks_slice(&slower).unwrap();
        let kept: Vec<u16> = (router.searches.borrow().iter())
            .map(|(key, _)| key.target_stop_id)
            .collect();
        assert_eq!(kept, [near]);
        let fresh = load(&slower);
        // Search from the areas in another order, so that old numbers would
        // give the wrong workplace.
        for hex in [3, 2] {
            let stop = router.workplace_stop(hex).unwrap();
            assert_eq!(fresh.workplace_stop(hex), Some(stop));
            assert_eq!(router.stops_near(stop), fresh.stops_near(stop));
            for access in 0..7 {
                for stop in [near, stop] {
                    assert_eq!(map(&router, stop, access), map(&fresh, stop, access));
                }
            }
            assert_ne!(map(&router, stop, 0), at_work);
        }
        // Refuse walks for other stops, and carry on with the ones before.
        let before = map(&router, near, 0);
        assert!(router.load_walks_slice(&slower[..20]).is_err());
        assert_eq!(map(&router, near, 0), before);
    }

    #[test]
    fn wasm_router_explains_tram_and_river_bus_routes() {
        let mut b = TimetableBuilder::new();
        let hub = b.add_stop("Canary Wharf Pier");
        let tram_stop = b.add_stop("East Croydon");
        let river_stop = b.add_stop("Westminster Pier");

        let tram = b.add_route(
            "Tram to Canary Wharf Pier",
            TransitMode::Tram,
            1,
            vec![tram_stop, hub],
        );
        b.add_trip(tram, WINDOW_WEEKDAY_AM, 0, vec![510, 530], vec![510, 530]);

        let river = b.add_route(
            "RB1 to Canary Wharf Pier",
            TransitMode::RiverBus,
            2,
            vec![river_stop, hub],
        );
        b.add_trip(river, WINDOW_WEEKDAY_AM, 0, vec![505, 530], vec![505, 530]);

        let timetable = b.build().expect("valid tram and river bus timetable");
        let delays = DelayTable {
            flags: 0,
            p_cancel_bps: vec![150],
            delay_quantiles_s: vec![0, 0, 60, 120, 180, 240, 300, 420, 540],
        };
        let tram_hex = 0x8919_5da0_0000_0010u64;
        let river_hex = 0x8919_5da0_0000_0020u64;
        let walks = WalkTable {
            flags: 0,
            hex_h3_indices: vec![tram_hex, river_hex],
            station_edge_offsets: vec![0, 0, 1, 2],
            edge_hex_ids: vec![0, 1],
            edge_walk_mins: vec![4, 3],
        };

        let router = WasmRouter::from_snapshot_slices(
            &timetable.to_bytes().unwrap(),
            &delays.to_bytes().unwrap(),
            &walks.to_bytes().unwrap(),
        )
        .expect("construct WasmRouter with Tram and RiverBus");

        let tram_exp = router
            .compute_hex_explanation(0, hub, 0, 540, WINDOW_WEEKDAY_AM, 20, 42)
            .expect("explain tram hex");
        assert_eq!(tram_exp.legs.len(), 1);
        assert_eq!(tram_exp.legs[0].mode, Some(TransitMode::Tram));
        assert_eq!(
            tram_exp.dominant_risk.as_ref().map(|r| r.mode),
            Some(TransitMode::Tram)
        );

        let river_exp = router
            .compute_hex_explanation(1, hub, 0, 540, WINDOW_WEEKDAY_AM, 20, 42)
            .expect("explain river bus hex");
        assert_eq!(river_exp.legs.len(), 1);
        assert_eq!(river_exp.legs[0].mode, Some(TransitMode::RiverBus));
        assert_eq!(
            river_exp.dominant_risk.as_ref().map(|r| r.mode),
            Some(TransitMode::RiverBus)
        );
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
                    let oracle_query = super::build_query(
                        &oracle_targets,
                        mode,
                        time,
                        WINDOW_WEEKDAY_AM,
                        max_changes,
                    )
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

                            let hex_count =
                                router.compute_num_hexes_for_access(access_mode).unwrap();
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
            ..super::build_query(&nr_targets, 0, 540, WINDOW_WEEKDAY_AM, None).unwrap()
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
                .compute_isochrone_with_access(
                    kgx,
                    0,
                    500 + i,
                    WINDOW_WEEKDAY_AM,
                    10,
                    42,
                    0,
                    20,
                    None,
                )
                .unwrap();
        }
        for i in 0..quick_count as u16 {
            router
                .compute_isochrone_with_access(
                    kgx,
                    0,
                    600 + i,
                    WINDOW_WEEKDAY_AM,
                    0,
                    42,
                    0,
                    20,
                    None,
                )
                .unwrap();
        }
        assert_eq!(router.searches.borrow().len(), MAX_KEPT_SEARCHES);

        // Explaining the oldest quick entry (600) must promote it to MRU and keep it compact.
        router
            .compute_hex_explanation_with_access(
                0,
                kgx,
                0,
                600,
                WINDOW_WEEKDAY_AM,
                0,
                42,
                0,
                20,
                None,
            )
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
}
