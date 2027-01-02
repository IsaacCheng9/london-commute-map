//! WebAssembly (`wasm-bindgen`) bindings for the London Commute Map RAPTOR engine.

#![forbid(unsafe_code)]

// The engine would still work without these instructions, but several times slower.
#[cfg(all(target_family = "wasm", not(target_feature = "simd128")))]
compile_error!(
    "Build with SIMD, as .cargo/config.toml asks. Cargo ignores it if RUSTFLAGS is set."
);

mod access;
mod cache;
mod explain;
mod late_trains;
#[cfg(test)]
mod tests;

use std::cell::{OnceCell, RefCell};
use std::rc::Rc;

use router_core::monte_carlo::{
    HexExplanation, MonteCarloHexResult, SharedHexes, combine_dual_hex_results,
    project_monte_carlo_by_ways, project_monte_carlo_to_hexes, run_monte_carlo_sequential,
};
use router_core::raptor::{DEFAULT_MAX_ROUNDS, QueryMode, RaptorQuery};
use router_core::snapshot::{DelayTable, Timetable, WalkTable};
use wasm_bindgen::prelude::*;

use crate::access::{NUM_ACCESS_MODES, project_scheduled_by_ways};
use crate::cache::{CachedSearch, SearchKey};
pub use crate::late_trains::LateTrains;

/// Stops to end a search at, and any walks from them to work.
pub(crate) type Targets = (Vec<u16>, Vec<u8>);

/// Longest walk between a station and a searched workplace. Those from a bus
/// stop are shorter in the walk table.
const WORKPLACE_MAX_WALK_MINS: u8 = 30;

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
pub(crate) fn build_query(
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
    pub(crate) timetable: Timetable,
    pub(crate) delays: DelayTable,
    pub(crate) walks: WalkTable,
    pub(crate) cycles: Option<WalkTable>,
    pub(crate) drives: Option<WalkTable>,
    /// Hexes that each access mode covers, worked out when first used.
    pub(crate) shared_hexes: [OnceCell<SharedHexes>; NUM_ACCESS_MODES],
    /// Areas of searched workplaces, which are numbered after the last stop.
    pub(crate) workplaces: RefCell<Vec<(u64, Targets)>>,
    /// Recent searches, with the latest used last.
    pub(crate) searches: RefCell<Vec<(SearchKey, Rc<CachedSearch>)>>,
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

    pub(crate) fn targets(&self, id: u16) -> Targets {
        let index = usize::from(id).checked_sub(self.timetable.num_stops());
        let workplaces = self.workplaces.borrow();
        let known = index.and_then(|i| workplaces.get(i));
        known.map_or_else(|| (vec![id], Vec::new()), |(_, targets)| targets.clone())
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

/// Serialize a hex explanation to JS with 64-bit integer fields encoded as
/// `BigInt` so H3 indices survive the boundary without rounding.
fn explain_to_js(result: &HexExplanation) -> Result<JsValue, JsValue> {
    let serializer =
        serde_wasm_bindgen::Serializer::new().serialize_large_number_types_as_bigints(true);
    serde::Serialize::serialize(result, &serializer)
        .map_err(|err| JsValue::from_str(&err.to_string()))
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
        explain_to_js(&result)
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
        explain_to_js(&result)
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
        explain_to_js(&result)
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
        explain_to_js(&result)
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
        self.compute_ride_timing(
            board_stop,
            alight_stop,
            departure_mins,
            arrival_mins,
            window_mask,
            max_changes,
            office_stops,
            office_walks,
            home_hex,
            access_mode,
            max_access_mins,
        )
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
