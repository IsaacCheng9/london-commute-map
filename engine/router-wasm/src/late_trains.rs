//! Late-evening last-train queries backed by `timetable_late.bin`.

use router_core::raptor::{QueryMode, list_journeys};
use router_core::snapshot::{MAX_STOP_TIME_MINS, Timetable};
use wasm_bindgen::prelude::*;

use crate::build_query;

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
