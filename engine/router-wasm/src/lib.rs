//! WebAssembly (`wasm-bindgen`) bindings for the London Commute Map RAPTOR engine.

#![forbid(unsafe_code)]

use router_core::monte_carlo::{
    HexExplanation, MonteCarloHexResult, combine_dual_hex_results, explain_hex,
    project_monte_carlo_to_hexes, run_monte_carlo_sequential,
};
use router_core::raptor::{DEFAULT_MAX_ROUNDS, QueryMode, RaptorQuery};
use router_core::snapshot::{DelayTable, RentTable, Timetable, WalkTable};
use wasm_bindgen::prelude::*;

/// Stateful WebAssembly router holding decoded binary snapshots in linear memory.
#[wasm_bindgen]
pub struct WasmRouter {
    timetable: Timetable,
    delays: DelayTable,
    walks: WalkTable,
    rents: RentTable,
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
        })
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
}

#[cfg(test)]
mod tests {
    use router_core::fixtures::build_london_validation_fixture;
    use router_core::raptor::UNREACHABLE;
    use router_core::snapshot::WINDOW_WEEKDAY_AM;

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
        assert!(exp.dominant_risk.is_some());
    }
}
