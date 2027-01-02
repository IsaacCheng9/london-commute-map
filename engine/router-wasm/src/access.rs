//! Access-mode resolution, table loading, and scheduled hex projection.

use router_core::monte_carlo::{
    AccessWay, MonteCarloHexResult, SharedHexes, project_to_hexes_by_ways,
};
use router_core::raptor::UNREACHABLE;
use router_core::snapshot::{MAX_WALK_MINS, WalkTable};

use crate::WasmRouter;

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

/// Total number of supported access-mode combinations.
pub(crate) const NUM_ACCESS_MODES: usize = ACCESS_MODES.len();

/// The ways to reach stations that a call allows, and the hexes they cover.
pub(crate) struct Access<'a> {
    pub(crate) ways: Vec<AccessWay<'a>>,
    pub(crate) hex_h3_indices: &'a [u64],
}

/// Project scheduled-only station times onto hexes by the best of `ways`,
/// matching `project_monte_carlo_by_ways` when P50 and P90 equal scheduled.
///
/// Expects ways without a saving threshold (`min_saving_mins == 0`) before
/// ways with one, matching `ACCESS_MODES`.
pub(crate) fn project_scheduled_by_ways(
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

impl WasmRouter {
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
    pub(crate) fn resolve_access(
        &self,
        access_mode: u8,
        max_access_mins: u8,
    ) -> Result<Access<'_>, String> {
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
}
