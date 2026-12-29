//! WebAssembly (`wasm-bindgen`) bindings for the London Commute Map RAPTOR engine.

#![forbid(unsafe_code)]

use router_core::monte_carlo::{
    AccessMode, AccessUnionIndex, HexExplanation, MonteCarloHexResult, combine_dual_hex_results,
    explain_hex, explain_hex_with_max_walk, explain_union_hex, project_monte_carlo_to_hexes,
    project_monte_carlo_to_hexes_with_max_walk, project_monte_carlo_to_union_hexes,
    run_monte_carlo_sequential,
};
use router_core::raptor::{DEFAULT_MAX_ROUNDS, QueryMode, RaptorQuery};
use router_core::snapshot::{DelayTable, MAX_WALK_MINS, RentTable, Timetable, WalkTable};
use wasm_bindgen::prelude::*;

struct CycleAccess {
    table: WalkTable,
    union_index: AccessUnionIndex,
}

enum ResolvedAccess<'a> {
    Single {
        mode: AccessMode,
        table: &'a WalkTable,
    },
    Union {
        walks: &'a WalkTable,
        cycles: &'a WalkTable,
        union_index: &'a AccessUnionIndex,
    },
}

/// Stateful WebAssembly router holding decoded binary snapshots in linear memory.
#[wasm_bindgen]
pub struct WasmRouter {
    timetable: Timetable,
    delays: DelayTable,
    walks: WalkTable,
    rents: RentTable,
    cycles: Option<CycleAccess>,
}

impl WasmRouter {
    /// Pure-Rust constructor used by both `wasm-bindgen` and native tests.
    pub fn from_snapshot_slices(
        timetable: &[u8],
        delays: &[u8],
        walks: &[u8],
        rents: &[u8],
    ) -> Result<Self, String> {
        let timetable = Timetable::from_bytes(timetable).map_err(|e| format!("timetable: {e}"))?;
        let delays = DelayTable::from_bytes(delays).map_err(|e| format!("delays: {e}"))?;
        let walks = WalkTable::from_bytes(walks).map_err(|e| format!("walks: {e}"))?;
        let rents = RentTable::from_bytes(rents).map_err(|e| format!("rents: {e}"))?;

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
            rents,
            cycles: None,
        })
    }

    /// Decode and validate an optional `h3_cycles.bin` table and precompute the
    /// walk-and-cycle H3 union index.
    pub fn load_cycles_slice(&mut self, cycles_bytes: &[u8]) -> Result<(), String> {
        let table = WalkTable::from_bytes(cycles_bytes).map_err(|e| format!("cycles: {e}"))?;
        table
            .validate_against_timetable(&self.timetable)
            .map_err(|e| format!("cycles/timetable mismatch: {e}"))?;
        let union_index = AccessUnionIndex::build(&self.walks, &table);
        self.cycles = Some(CycleAccess { table, union_index });
        Ok(())
    }

    fn resolve_access(&self, access_mode: u8) -> Result<ResolvedAccess<'_>, String> {
        let parsed = AccessMode::from_u8(access_mode).ok_or_else(|| {
            format!("invalid access_mode {access_mode} (expected 0=Walk, 1=Cycle, 2=WalkOrCycle)")
        })?;
        match parsed {
            AccessMode::Walk => Ok(ResolvedAccess::Single {
                mode: AccessMode::Walk,
                table: &self.walks,
            }),
            AccessMode::Cycle => {
                let cycles = self.cycles.as_ref().ok_or_else(|| {
                    "cycling table not loaded; call load_cycles() first".to_owned()
                })?;
                Ok(ResolvedAccess::Single {
                    mode: AccessMode::Cycle,
                    table: &cycles.table,
                })
            }
            AccessMode::WalkOrCycle => {
                let cycles = self.cycles.as_ref().ok_or_else(|| {
                    "cycling table not loaded; call load_cycles() first".to_owned()
                })?;
                Ok(ResolvedAccess::Union {
                    walks: &self.walks,
                    cycles: &cycles.table,
                    union_index: &cycles.union_index,
                })
            }
        }
    }

    fn resolve_access_and_max(
        &self,
        access_mode: u8,
        max_access_mins: u8,
    ) -> Result<ResolvedAccess<'_>, String> {
        if max_access_mins > MAX_WALK_MINS {
            return Err(format!(
                "max_access_mins {max_access_mins} exceeds maximum {MAX_WALK_MINS}"
            ));
        }
        self.resolve_access(access_mode)
    }

    /// Return the number of H3 hexes for the requested access mode.
    pub fn compute_num_hexes_for_access(&self, access_mode: u8) -> Result<usize, String> {
        match self.resolve_access(access_mode)? {
            ResolvedAccess::Single { table, .. } => Ok(table.num_hexes()),
            ResolvedAccess::Union { union_index, .. } => Ok(union_index.num_hexes()),
        }
    }

    /// Return the sorted H3 cell indices for the requested access mode.
    pub fn compute_hex_h3_indices_for_access(&self, access_mode: u8) -> Result<Vec<u64>, String> {
        match self.resolve_access(access_mode)? {
            ResolvedAccess::Single { table, .. } => Ok(table.hex_h3_indices.clone()),
            ResolvedAccess::Union { union_index, .. } => Ok(union_index.hex_h3_indices.clone()),
        }
    }

    /// Run a single-pin Monte Carlo isochrone query with custom access mode and
    /// maximum access-time cutoff.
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
    ) -> Result<MonteCarloHexResult, String> {
        let access = self.resolve_access_and_max(access_mode, max_access_mins)?;
        let query_mode = QueryMode::from_u8(mode).map_err(|e| e.to_string())?;
        let query = RaptorQuery {
            target_stops: &[target_stop_id],
            mode: query_mode,
            time_mins,
            max_rounds: DEFAULT_MAX_ROUNDS,
            window_mask,
        };
        let station_res =
            run_monte_carlo_sequential(&self.timetable, &self.delays, &query, num_draws, seed)
                .map_err(|e| e.to_string())?;

        match access {
            ResolvedAccess::Single { table, .. } => Ok(project_monte_carlo_to_hexes_with_max_walk(
                &station_res,
                table,
                max_access_mins,
            )),
            ResolvedAccess::Union {
                walks,
                cycles,
                union_index,
            } => Ok(project_monte_carlo_to_union_hexes(
                &station_res,
                walks,
                cycles,
                union_index,
                max_access_mins,
                max_access_mins,
            )),
        }
    }

    /// Run a dual-pin couple overlap query (`max(pin_a, pin_b)` per hex) with
    /// custom access mode and maximum access-time cutoff.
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
        )?;
        combine_dual_hex_results(&pin_a, &pin_b).map_err(|e| e.to_string())
    }

    /// Explain a single hex under the requested access mode and maximum access
    /// time, indexing into `compute_hex_h3_indices_for_access(access_mode)`.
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
    ) -> Result<HexExplanation, String> {
        let access = self.resolve_access_and_max(access_mode, max_access_mins)?;
        let query_mode = QueryMode::from_u8(mode).map_err(|e| e.to_string())?;
        let query = RaptorQuery {
            target_stops: &[target_stop_id],
            mode: query_mode,
            time_mins,
            max_rounds: DEFAULT_MAX_ROUNDS,
            window_mask,
        };

        match access {
            ResolvedAccess::Single { mode, table } => {
                let mut exp = explain_hex_with_max_walk(
                    hex_index as usize,
                    &self.timetable,
                    &self.delays,
                    table,
                    Some(&self.rents),
                    &query,
                    num_draws,
                    seed,
                    max_access_mins,
                )
                .map_err(|e| e.to_string())?;
                if exp.best_station_id.is_some() {
                    exp.access_mode = Some(mode.as_str().to_owned());
                }
                Ok(exp)
            }
            ResolvedAccess::Union {
                walks,
                cycles,
                union_index,
            } => explain_union_hex(
                hex_index as usize,
                &self.timetable,
                &self.delays,
                walks,
                cycles,
                union_index,
                Some(&self.rents),
                &query,
                num_draws,
                seed,
                max_access_mins,
                max_access_mins,
            )
            .map_err(|e| e.to_string()),
        }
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
        let query_mode = QueryMode::from_u8(mode).map_err(|e| e.to_string())?;
        let query = RaptorQuery {
            target_stops: &[target_stop_id],
            mode: query_mode,
            time_mins,
            max_rounds: DEFAULT_MAX_ROUNDS,
            window_mask,
        };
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
        let query_mode = QueryMode::from_u8(mode).map_err(|e| e.to_string())?;
        let query = RaptorQuery {
            target_stops: &[target_stop_id],
            mode: query_mode,
            time_mins,
            max_rounds: DEFAULT_MAX_ROUNDS,
            window_mask,
        };
        explain_hex(
            hex_index as usize,
            &self.timetable,
            &self.delays,
            &self.walks,
            Some(&self.rents),
            &query,
            num_draws,
            seed,
        )
        .map_err(|e| e.to_string())
    }
}

#[wasm_bindgen]
impl WasmRouter {
    /// Decodes all four binary snapshot buffers into a reusable `WasmRouter`.
    #[wasm_bindgen]
    pub fn from_snapshots(
        timetable: &[u8],
        delays: &[u8],
        walks: &[u8],
        rents: &[u8],
    ) -> Result<Self, JsValue> {
        Self::from_snapshot_slices(timetable, delays, walks, rents)
            .map_err(|err| JsValue::from_str(&err))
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
        serde_wasm_bindgen::to_value(&result).map_err(|err| JsValue::from_str(&err.to_string()))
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
        serde_wasm_bindgen::to_value(&result).map_err(|err| JsValue::from_str(&err.to_string()))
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

    /// Decode and load an optional `h3_cycles.bin` (`LCMW` v1) access table.
    #[wasm_bindgen]
    pub fn load_cycles(&mut self, cycles_bytes: &[u8]) -> Result<(), JsValue> {
        self.load_cycles_slice(cycles_bytes)
            .map_err(|err| JsValue::from_str(&err))
    }

    /// Return `true` when an optional cycling access table has been loaded.
    #[wasm_bindgen]
    pub fn has_cycles(&self) -> bool {
        self.cycles.is_some()
    }

    /// Return the H3 hex count for `access_mode` (`0 = Walk`, `1 = Cycle`, `2 = WalkOrCycle`).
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
    /// maximum access time in minutes (`0..=30`).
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
            )
            .map_err(|err| JsValue::from_str(&err))?;
        serde_wasm_bindgen::to_value(&result).map_err(|err| JsValue::from_str(&err.to_string()))
    }

    /// Run a dual-pin couple overlap query (`max(a, b)` per hex) with custom
    /// access mode and maximum access time in minutes (`0..=30`).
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
            )
            .map_err(|err| JsValue::from_str(&err))?;
        serde_wasm_bindgen::to_value(&result).map_err(|err| JsValue::from_str(&err.to_string()))
    }

    /// Explain a single hex under `access_mode` and `max_access_mins`, where
    /// `hex_index` indexes into `hex_h3_indices_for_access(access_mode)`.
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
            )
            .map_err(|err| JsValue::from_str(&err))?;
        let serializer =
            serde_wasm_bindgen::Serializer::new().serialize_large_number_types_as_bigints(true);
        serde::Serialize::serialize(&result, &serializer)
            .map_err(|err| JsValue::from_str(&err.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use std::fmt;

    use router_core::fixtures::{TimetableBuilder, build_london_validation_fixture};
    use router_core::raptor::UNREACHABLE;
    use router_core::snapshot::{DelayTable, RentTable, TransitMode, WINDOW_WEEKDAY_AM, WalkTable};
    use serde::ser;

    use super::WasmRouter;

    #[test]
    fn wasm_router_loads_snapshots_and_queries() {
        let fx = build_london_validation_fixture();
        let router = WasmRouter::from_snapshot_slices(
            &fx.timetable.to_bytes().unwrap(),
            &fx.delays.to_bytes().unwrap(),
            &fx.walks.to_bytes().unwrap(),
            &fx.rents.to_bytes().unwrap(),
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
        assert!(exp.dominant_risk.is_some());
    }

    #[test]
    fn wasm_router_access_modes_and_max_access_filtering() {
        let fx = build_london_validation_fixture();
        let mut router = WasmRouter::from_snapshot_slices(
            &fx.timetable.to_bytes().unwrap(),
            &fx.delays.to_bytes().unwrap(),
            &fx.walks.to_bytes().unwrap(),
            &fx.rents.to_bytes().unwrap(),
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
                    .contains("cycling table not loaded")
            );
            assert!(
                router
                    .compute_hex_h3_indices_for_access(bad_mode)
                    .unwrap_err()
                    .contains("cycling table not loaded")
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
                        15
                    )
                    .unwrap_err()
                    .contains("cycling table not loaded")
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
                        15
                    )
                    .unwrap_err()
                    .contains("cycling table not loaded")
            );
        }

        // Invalid access_mode and max_access_mins > 30 are rejected.
        assert!(
            router
                .compute_num_hexes_for_access(3)
                .unwrap_err()
                .contains("invalid access_mode")
        );
        assert!(
            router
                .compute_hex_h3_indices_for_access(3)
                .unwrap_err()
                .contains("invalid access_mode")
        );
        assert!(
            router
                .compute_isochrone_with_access(kgx, 0, 540, WINDOW_WEEKDAY_AM, 10, 42, 3, 15)
                .unwrap_err()
                .contains("invalid access_mode")
        );
        assert!(
            router
                .compute_isochrone_with_access(kgx, 0, 540, WINDOW_WEEKDAY_AM, 10, 42, 0, 31)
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
                    3,
                    15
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
                    31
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
            .compute_isochrone_with_access(kgx, 0, 540, WINDOW_WEEKDAY_AM, 20, 42, 0, 30)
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
            .compute_isochrone_with_access(kgx, 0, 540, WINDOW_WEEKDAY_AM, 20, 42, 0, 4)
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
            .compute_isochrone_with_access(kgx, 0, 540, WINDOW_WEEKDAY_AM, 20, 42, 1, 15)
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
            )
            .unwrap();
        assert_eq!(cycle_unreach_exp.best_station_id, None);
        assert_eq!(cycle_unreach_exp.scheduled_mins, UNREACHABLE);
        assert_eq!(cycle_unreach_exp.access_mode, None);

        // WalkOrCycle mode (2) picks cycle where faster, walk where faster, and reaches outer_h3.
        let union_iso = router
            .compute_isochrone_with_access(kgx, 0, 540, WINDOW_WEEKDAY_AM, 20, 42, 2, 15)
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
    }

    #[derive(Debug)]
    struct SerError(String);

    impl fmt::Display for SerError {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str(&self.0)
        }
    }

    impl std::error::Error for SerError {}

    impl ser::Error for SerError {
        fn custom<T: fmt::Display>(msg: T) -> Self {
            Self(msg.to_string())
        }
    }

    /// Collect `(struct_field, variant_name)` pairs emitted by `serde::Serialize`
    /// for unit enum variants without pulling in `serde_json`.
    struct UnitVariantCollector {
        current_field: Option<&'static str>,
        variants: Vec<(Option<&'static str>, &'static str)>,
    }

    impl UnitVariantCollector {
        fn collect<T: serde::Serialize>(value: &T) -> Vec<(Option<&'static str>, &'static str)> {
            let mut collector = Self {
                current_field: None,
                variants: Vec::new(),
            };
            value.serialize(&mut collector).expect("serialize value");
            collector.variants
        }
    }

    impl ser::SerializeSeq for &mut UnitVariantCollector {
        type Ok = ();
        type Error = SerError;

        fn serialize_element<T: ?Sized + serde::Serialize>(
            &mut self,
            value: &T,
        ) -> Result<(), Self::Error> {
            value.serialize(&mut **self)
        }

        fn end(self) -> Result<(), Self::Error> {
            Ok(())
        }
    }

    impl ser::SerializeStruct for &mut UnitVariantCollector {
        type Ok = ();
        type Error = SerError;

        fn serialize_field<T: ?Sized + serde::Serialize>(
            &mut self,
            key: &'static str,
            value: &T,
        ) -> Result<(), Self::Error> {
            let prev = self.current_field.replace(key);
            let res = value.serialize(&mut **self);
            self.current_field = prev;
            res
        }

        fn end(self) -> Result<(), Self::Error> {
            Ok(())
        }
    }

    macro_rules! ignore_primitives {
        ($($method:ident($ty:ty)),* $(,)?) => {
            $(
                fn $method(self, _: $ty) -> Result<(), SerError> {
                    Ok(())
                }
            )*
        };
    }

    impl<'a> ser::Serializer for &'a mut UnitVariantCollector {
        type Ok = ();
        type Error = SerError;
        type SerializeSeq = &'a mut UnitVariantCollector;
        type SerializeTuple = ser::Impossible<(), SerError>;
        type SerializeTupleStruct = ser::Impossible<(), SerError>;
        type SerializeTupleVariant = ser::Impossible<(), SerError>;
        type SerializeMap = ser::Impossible<(), SerError>;
        type SerializeStruct = &'a mut UnitVariantCollector;
        type SerializeStructVariant = ser::Impossible<(), SerError>;

        ignore_primitives!(
            serialize_bool(bool),
            serialize_i8(i8),
            serialize_i16(i16),
            serialize_i32(i32),
            serialize_i64(i64),
            serialize_u8(u8),
            serialize_u16(u16),
            serialize_u32(u32),
            serialize_u64(u64),
            serialize_f32(f32),
            serialize_f64(f64),
            serialize_char(char),
            serialize_str(&str),
            serialize_bytes(&[u8]),
        );

        fn serialize_none(self) -> Result<(), SerError> {
            Ok(())
        }

        fn serialize_some<T: ?Sized + serde::Serialize>(self, v: &T) -> Result<(), SerError> {
            v.serialize(self)
        }

        fn serialize_unit(self) -> Result<(), SerError> {
            Ok(())
        }

        fn serialize_unit_struct(self, _: &'static str) -> Result<(), SerError> {
            Ok(())
        }

        fn serialize_unit_variant(
            self,
            _: &'static str,
            _: u32,
            variant: &'static str,
        ) -> Result<(), SerError> {
            self.variants.push((self.current_field, variant));
            Ok(())
        }

        fn serialize_newtype_struct<T: ?Sized + serde::Serialize>(
            self,
            _: &'static str,
            v: &T,
        ) -> Result<(), SerError> {
            v.serialize(self)
        }

        fn serialize_newtype_variant<T: ?Sized + serde::Serialize>(
            self,
            _: &'static str,
            _: u32,
            _: &'static str,
            _: &T,
        ) -> Result<(), SerError> {
            Err(SerError("unsupported".to_owned()))
        }

        fn serialize_seq(self, _: Option<usize>) -> Result<Self::SerializeSeq, SerError> {
            Ok(self)
        }

        fn serialize_tuple(self, _: usize) -> Result<Self::SerializeTuple, SerError> {
            Err(SerError("unsupported".to_owned()))
        }

        fn serialize_tuple_struct(
            self,
            _: &'static str,
            _: usize,
        ) -> Result<Self::SerializeTupleStruct, SerError> {
            Err(SerError("unsupported".to_owned()))
        }

        fn serialize_tuple_variant(
            self,
            _: &'static str,
            _: u32,
            _: &'static str,
            _: usize,
        ) -> Result<Self::SerializeTupleVariant, SerError> {
            Err(SerError("unsupported".to_owned()))
        }

        fn serialize_map(self, _: Option<usize>) -> Result<Self::SerializeMap, SerError> {
            Err(SerError("unsupported".to_owned()))
        }

        fn serialize_struct(
            self,
            _: &'static str,
            _: usize,
        ) -> Result<Self::SerializeStruct, SerError> {
            Ok(self)
        }

        fn serialize_struct_variant(
            self,
            _: &'static str,
            _: u32,
            _: &'static str,
            _: usize,
        ) -> Result<Self::SerializeStructVariant, SerError> {
            Err(SerError("unsupported".to_owned()))
        }
    }

    #[test]
    fn wasm_router_supports_bus_mode_serialization_and_smaller_cycles_table() {
        // Confirm serde emits exact enum variant names across all modes, including Bus.
        for (mode, expected_variant) in [
            (TransitMode::Tube, "Tube"),
            (TransitMode::Elizabeth, "Elizabeth"),
            (TransitMode::Overground, "Overground"),
            (TransitMode::Dlr, "Dlr"),
            (TransitMode::NationalRail, "NationalRail"),
            (TransitMode::Bus, "Bus"),
        ] {
            assert_eq!(
                UnitVariantCollector::collect(&mode),
                vec![(None, expected_variant)]
            );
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
        let rents = RentTable {
            flags: 0,
            hex_h3_indices: vec![rail_hex, bus_hex],
            median_rent_gbp: vec![2000, 1800],
            median_rent_1bed_gbp: vec![1700, 1550],
            median_rent_2bed_gbp: vec![2300, 2050],
            median_rent_3bed_gbp: vec![2900, 2600],
            median_price_k_gbp: vec![550, 500],
            price_sales_count: vec![10, 8],
            last_sold_days: vec![20_000, 20_010],
        };

        let mut router = WasmRouter::from_snapshot_slices(
            &timetable.to_bytes().unwrap(),
            &delays.to_bytes().unwrap(),
            &walks.to_bytes().unwrap(),
            &rents.to_bytes().unwrap(),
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

        // Explain the bus-served hex via Walk and WalkOrCycle and verify serialized mode.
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

        assert_eq!(
            UnitVariantCollector::collect(&walk_exp.legs[0]),
            vec![(Some("kind"), "Transit"), (Some("mode"), "Bus")]
        );
        assert_eq!(
            UnitVariantCollector::collect(&walk_exp),
            vec![
                (Some("kind"), "Transit"),
                (Some("mode"), "Bus"),
                (Some("mode"), "Bus"),
            ]
        );

        // Cycle-only mode still serves rail_hex while WalkOrCycle serves both rail and bus hexes.
        let cycle_iso = router
            .compute_isochrone_with_access(hub, 0, 540, WINDOW_WEEKDAY_AM, 20, 42, 1, 15)
            .expect("cycle isochrone");
        assert_eq!(cycle_iso.num_hexes, 1);
        assert!(cycle_iso.scheduled_mins[0] < UNREACHABLE);

        let union_exp = router
            .compute_hex_explanation_with_access(1, hub, 0, 540, WINDOW_WEEKDAY_AM, 20, 42, 2, 15)
            .expect("union explain bus hex");
        assert_eq!(union_exp.access_mode.as_deref(), Some("walk"));
        assert_eq!(union_exp.legs.len(), 1);
        assert_eq!(union_exp.legs[0].mode, Some(TransitMode::Bus));
    }
}
