//! Station search cache and two-tier eviction policy.

use std::rc::Rc;

use router_core::monte_carlo::{MonteCarloStationResult, plan_and_simulate};
use router_core::raptor::{RaptorQuery, RaptorResult, run_raptor};

use crate::{Targets, WasmRouter, build_query};

/// Keep enough for two workplaces at all 13 times home, and for every quick
/// trip.
pub(crate) const MAX_KEPT_SEARCHES: usize = 46;

/// Let searches with delays take room from quick ones only up to this many,
/// enough for two workplaces at 5 times of day.
pub(crate) const MAX_DELAYED_SEARCHES: usize = 10;

/// Everything the time from each station depends on. Leave out how people reach
/// a station, so changing that needs no new search.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SearchKey {
    pub(crate) target_stop_id: u16,
    pub(crate) mode: u8,
    pub(crate) time_mins: u16,
    pub(crate) window_mask: u8,
    pub(crate) num_draws: u16,
    pub(crate) seed: u64,
    pub(crate) max_changes: Option<u8>,
}

impl SearchKey {
    pub(crate) fn query<'a>(&self, targets: &'a Targets) -> Result<RaptorQuery<'a>, String> {
        build_query(
            targets,
            self.mode,
            self.time_mins,
            self.window_mask,
            self.max_changes,
        )
    }
}

/// The journeys planned from every station, and how long they take.
pub(crate) type SearchResult = (RaptorResult, MonteCarloStationResult);

/// Cached output of a station search.
///
/// Quick searches (`num_draws == 0`) store only per-station scheduled
/// durations, since P50 and P90 equal scheduled and quick isochrone queries
/// never read `RaptorResult`.
pub(crate) enum CachedSearch {
    Quick(Vec<u16>),
    Full(Box<SearchResult>),
}

/// Build station times for a zero-draw search where P50 and P90 equal
/// scheduled durations.
pub(crate) fn quick_station_result(durations: &[u16], seed: u64) -> MonteCarloStationResult {
    MonteCarloStationResult {
        scheduled_mins: durations.to_vec(),
        p50_mins: durations.to_vec(),
        p90_mins: durations.to_vec(),
        num_draws: 0,
        seed,
    }
}

impl WasmRouter {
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
    pub(crate) fn search(&self, key: SearchKey) -> Result<Rc<CachedSearch>, String> {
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

    /// Promote an existing quick search to MRU, or insert a compact quick
    /// entry while enforcing the same eviction policy as `search`.
    pub(crate) fn record_quick_search(&self, key: SearchKey, durations: &[u16]) {
        let mut kept = self.searches.borrow_mut();
        let entry = if let Some(found) = kept.iter().position(|(other, _)| *other == key) {
            kept.remove(found)
        } else {
            Self::evict_if_full(&mut kept, false);
            (key, Rc::new(CachedSearch::Quick(durations.to_vec())))
        };
        kept.push(entry);
    }
}
