//! Single-hex explanations, batched route collection, and ride timing.

use router_core::frequency::{mins_lost, ride_frequency};
use router_core::monte_carlo::{
    HexExplanation, HexRoutes, MonteCarloStationResult, collect_hex_routes, explain_hex,
    explain_hex_by_ways, project_to_hexes_by_ways,
};
use router_core::raptor::{
    QueryError, QueryMode, RaptorQuery, RaptorResult, UNREACHABLE, run_raptor,
    run_raptor_first_arrival,
};

use crate::cache::{CachedSearch, SearchKey, quick_station_result};
use crate::{WasmRouter, build_query};

impl WasmRouter {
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
            self.record_quick_search(key, &plan.durations);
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

    /// Compute missed-ride delay and service frequency for one scheduled ride.
    pub(crate) fn compute_ride_timing(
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
}
