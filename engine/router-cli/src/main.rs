//! Native benchmark, validation, and explainability CLI for the London Commute
//! Map Rust RAPTOR engine.

#![forbid(unsafe_code)]

use std::env;
use std::hint::black_box;
use std::process::ExitCode;
use std::time::{Duration, Instant};

use router_core::fixtures::{build_benchmark_fixture, build_london_validation_fixture};
use router_core::monte_carlo::{
    DEFAULT_NUM_DRAWS, combine_dual_hex_results, explain_hex, project_monte_carlo_to_hexes,
    run_monte_carlo_parallel, run_monte_carlo_sequential,
};
use router_core::raptor::{LegKind, QueryMode, RaptorQuery, UNREACHABLE, run_raptor};
use router_core::snapshot::{
    DelayTable, MAX_HEXES, MAX_STOPS, RentTable, Timetable, WINDOW_SATURDAY_LATE,
    WINDOW_WEEKDAY_AM, WalkTable,
};

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() || matches!(args[0].as_str(), "-h" | "--help" | "help") {
        print_usage();
        return ExitCode::SUCCESS;
    }

    let result = match args[0].as_str() {
        "bench" => cmd_bench(&args[1..]),
        "validate" => cmd_validate(&args[1..]),
        "explain" => cmd_explain(&args[1..]),
        other => Err(format!(
            "unknown subcommand '{other}' (expected bench, validate, or explain)"
        )),
    };

    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("error: {err}");
            ExitCode::FAILURE
        }
    }
}

fn print_usage() {
    println!("London Commute Map Rust RAPTOR CLI");
    println!();
    println!("USAGE:");
    println!("  router-cli bench [--stations N] [--hexes N] [--draws N] [--samples N] [--seed N]");
    println!("  router-cli validate [--draws N] [--seed N]");
    println!("  router-cli explain [--journey INDEX_OR_SUBSTR] [--draws N] [--seed N]");
}

fn parse_u64_flag(args: &[String], name: &str, default: u64) -> Result<u64, String> {
    let mut i = 0;
    while i < args.len() {
        if args[i] == name {
            let val = args
                .get(i + 1)
                .ok_or_else(|| format!("missing value for {name}"))?;
            return val
                .parse::<u64>()
                .map_err(|e| format!("invalid value '{val}' for {name}: {e}"));
        }
        i += 1;
    }
    Ok(default)
}

fn parse_string_flag(args: &[String], name: &str) -> Result<Option<String>, String> {
    let mut i = 0;
    while i < args.len() {
        if args[i] == name {
            let val = args
                .get(i + 1)
                .ok_or_else(|| format!("missing value for {name}"))?;
            return Ok(Some(val.clone()));
        }
        i += 1;
    }
    Ok(None)
}

fn parse_draws_flag(args: &[String]) -> Result<u16, String> {
    let raw = parse_u64_flag(args, "--draws", u64::from(DEFAULT_NUM_DRAWS))?;
    u16::try_from(raw).map_err(|_| format!("--draws {raw} out of range (0..={})", u16::MAX))
}

fn parse_bounded_usize_flag(
    args: &[String],
    name: &str,
    default: u64,
    min: usize,
    max: usize,
) -> Result<usize, String> {
    let raw = parse_u64_flag(args, name, default)?;
    usize::try_from(raw)
        .ok()
        .filter(|&val| (min..=max).contains(&val))
        .ok_or_else(|| format!("{name} {raw} out of range ({min}..={max})"))
}

fn format_clock(mins: u16) -> String {
    let h = mins / 60;
    let m = mins % 60;
    format!("{h:02}:{m:02}")
}

fn format_duration(mins: u16) -> String {
    if mins == UNREACHABLE {
        "N/A".to_owned()
    } else {
        format!("{mins}m")
    }
}

/// Time `samples` runs of `op` and return its Markdown table row.
///
/// Run a tenth as many untimed runs first to warm caches and the thread pool.
/// Drop each result outside the timed section.
fn measure<T>(
    name: &str,
    samples: usize,
    mut op: impl FnMut() -> Result<T, String>,
) -> Result<String, String> {
    for _ in 0..samples.div_ceil(10) {
        black_box(op()?);
    }

    let mut latencies = Vec::with_capacity(samples);
    for _ in 0..samples {
        let start = Instant::now();
        let output = black_box(op()?);
        latencies.push(start.elapsed());
        drop(output);
    }
    Ok(format_row(name, &mut latencies))
}

/// Format throughput and nearest-rank p50 and p99 latency as a table row.
fn format_row(name: &str, latencies: &mut [Duration]) -> String {
    latencies.sort_unstable();
    let percentile_ms = |pct: usize| {
        let rank = (latencies.len() * pct).div_ceil(100);
        latencies[rank - 1].as_secs_f64() * 1_000.0
    };
    let total: Duration = latencies.iter().sum();
    format!(
        "| {name:<18} | {:>10.1} | {:>8.3} | {:>8.3} |",
        latencies.len() as f64 / total.as_secs_f64(),
        percentile_ms(50),
        percentile_ms(99),
    )
}

/// Benchmark the routing engine on a synthetic Greater London network and
/// print the results as Markdown, ready for a PR or CI job summary.
///
/// Scenarios:
/// - `snapshot_decode` - decode and validate all four snapshot files.
/// - `scheduled_route` - one route search without delays.
/// - `hex_projection` - spread station times across every hex.
/// - `isochrone` - one-office query as the browser runs it, on one thread.
/// - `isochrone_dual` - two-office query as the browser runs it.
/// - `isochrone_parallel` - one-office query across all cores (native only).
fn cmd_bench(args: &[String]) -> Result<(), String> {
    let num_stations = parse_bounded_usize_flag(args, "--stations", 800, 16, MAX_STOPS)?;
    let num_hexes = parse_bounded_usize_flag(args, "--hexes", 15_000, 16, MAX_HEXES)?;
    let samples = parse_bounded_usize_flag(args, "--samples", 500, 1, 100_000)?;
    let num_draws = parse_draws_flag(args)?;
    let seed = parse_u64_flag(args, "--seed", 42)?;

    let bench = build_benchmark_fixture(num_stations, num_hexes, seed);
    let encode_err = |e| format!("encode snapshot: {e}");
    let tt_bytes = bench.timetable.to_bytes().map_err(encode_err)?;
    let delay_bytes = bench.delays.to_bytes().map_err(encode_err)?;
    let walk_bytes = bench.walks.to_bytes().map_err(encode_err)?;
    let rent_bytes = bench.rents.to_bytes().map_err(encode_err)?;

    let decode = || {
        let decode_err = |e| format!("decode snapshot: {e}");
        Ok((
            Timetable::from_bytes(&tt_bytes).map_err(decode_err)?,
            DelayTable::from_bytes(&delay_bytes).map_err(decode_err)?,
            WalkTable::from_bytes(&walk_bytes).map_err(decode_err)?,
            RentTable::from_bytes(&rent_bytes).map_err(decode_err)?,
        ))
    };
    let (tt, delays, walks, _rents) = decode()?;

    let targets = [[bench.central_hub_stop], [bench.secondary_hub_stop]];
    let [query_a, query_b] = targets
        .each_ref()
        .map(|target| RaptorQuery::arrive_by(target, 540, WINDOW_WEEKDAY_AM));
    let query_err = |e| format!("query failed: {e}");
    let isochrone = |query| {
        run_monte_carlo_sequential(&tt, &delays, query, num_draws, seed)
            .map(|stations| project_monte_carlo_to_hexes(&stations, &walks))
            .map_err(query_err)
    };
    let isochrone_parallel = || {
        run_monte_carlo_parallel(&tt, &delays, &query_a, num_draws, seed)
            .map(|stations| project_monte_carlo_to_hexes(&stations, &walks))
            .map_err(query_err)
    };

    // Compare stations, not hexes, as projection can hide a differing station.
    let stations =
        run_monte_carlo_sequential(&tt, &delays, &query_a, num_draws, seed).map_err(query_err)?;
    let par_stations =
        run_monte_carlo_parallel(&tt, &delays, &query_a, num_draws, seed).map_err(query_err)?;
    if stations != par_stations {
        return Err("sequential and parallel Monte Carlo outputs diverged".to_owned());
    }
    let reachable_hexes = project_monte_carlo_to_hexes(&stations, &walks)
        .scheduled_mins
        .iter()
        .filter(|&&m| m < UNREACHABLE)
        .count();

    let rows = [
        measure("snapshot_decode", samples, decode)?,
        measure("scheduled_route", samples, || {
            run_raptor(&tt, &query_a).map_err(query_err)
        })?,
        measure("hex_projection", samples, || {
            Ok(project_monte_carlo_to_hexes(&stations, &walks))
        })?,
        measure("isochrone", samples, || isochrone(&query_a))?,
        measure("isochrone_dual", samples, || {
            combine_dual_hex_results(&isochrone(&query_a)?, &isochrone(&query_b)?)
                .map_err(query_err)
        })?,
        measure("isochrone_parallel", samples, isochrone_parallel)?,
    ];

    println!("## Routing Engine Benchmark");
    println!();
    println!(
        "- Topology: {} stations, {} routes, {} trips, {} stop times, {} hexes, {} walk edges",
        tt.num_stops(),
        tt.num_routes(),
        tt.num_trips(),
        tt.arrival_mins.len(),
        walks.num_hexes(),
        walks.num_edges()
    );
    println!(
        "- Snapshots: timetable {} B, delays {} B, walks {} B, rents {} B",
        tt_bytes.len(),
        delay_bytes.len(),
        walk_bytes.len(),
        rent_bytes.len()
    );
    println!(
        "- Query: Arrive-By 09:00, {num_draws} Monte Carlo draws (seed={seed}), {samples} samples"
    );
    println!(
        "- Verification: sequential == parallel (bit-for-bit); {reachable_hexes}/{num_hexes} hexes reachable"
    );
    println!();
    println!("| Scenario           |    Ops/sec | p50 (ms) | p99 (ms) |");
    println!("| ------------------ | ---------: | -------: | -------: |");
    for row in rows {
        println!("{row}");
    }

    Ok(())
}

fn cmd_validate(args: &[String]) -> Result<(), String> {
    let num_draws = parse_draws_flag(args)?;
    let seed = parse_u64_flag(args, "--seed", 42)?;
    let fx = build_london_validation_fixture();

    println!("London Synthetic Validation Suite ({num_draws} draws, seed={seed})");
    println!(
        "=========================================================================================="
    );
    println!(
        "{:<3} {:<40} {:<11} {:>6} {:>6} {:>6} {:>6} {:>12}",
        "#", "Journey", "Mode", "Sched", "P50", "P90", "Delta", "Sat 23:30"
    );
    println!("{}", "-".repeat(94));

    for (idx, j) in fx.journeys.iter().enumerate() {
        let (target_stop, query_stop) = match j.mode {
            QueryMode::ArriveBy => (j.destination_stop, j.origin_stop),
            QueryMode::DepartAfter => (j.origin_stop, j.destination_stop),
        };
        let query = RaptorQuery {
            target_stops: &[target_stop],
            target_walks: &[],
            mode: j.mode,
            time_mins: j.time_mins,
            max_rounds: 4,
            window_mask: j.window_mask,
            closed_routes: &[],
        };
        let mc = run_monte_carlo_sequential(&fx.timetable, &fx.delays, &query, num_draws, seed)
            .map_err(|e| format!("journey '{}' failed: {e}", j.name))?;

        let s = usize::from(query_stop);
        let sched = mc.scheduled_mins[s];
        let p50 = mc.p50_mins[s];
        let p90 = mc.p90_mins[s];
        let delta = if sched < UNREACHABLE && p90 < UNREACHABLE {
            format!("+{}m", p90.saturating_sub(sched))
        } else {
            "N/A".to_owned()
        };

        let sat_cell = if let Some(depart_mins) = j.sat_late_depart_mins {
            let (sat_origin, sat_dest) = match j.mode {
                QueryMode::ArriveBy => (j.destination_stop, j.origin_stop),
                QueryMode::DepartAfter => (j.origin_stop, j.destination_stop),
            };
            let sat_target = [sat_origin];
            let sat_q = RaptorQuery::depart_after(&sat_target, depart_mins, WINDOW_SATURDAY_LATE);
            let sat_res = run_raptor(&fx.timetable, &sat_q)
                .map_err(|e| format!("sat late query failed: {e}"))?;
            let dur = sat_res.durations[usize::from(sat_dest)];
            if dur == UNREACHABLE {
                "N/A".to_owned()
            } else {
                let arr = sat_res.departures[usize::from(sat_dest)] + dur;
                format!("{dur}m ({})", format_clock(arr))
            }
        } else {
            "N/A".to_owned()
        };

        let mode_str = match j.mode {
            QueryMode::ArriveBy => "ArriveBy",
            QueryMode::DepartAfter => "DepartAfter",
        };
        println!(
            "{:<3} {:<40} {:<11} {:>6} {:>6} {:>6} {:>6} {:>12}",
            idx + 1,
            j.name,
            mode_str,
            format_duration(sched),
            format_duration(p50),
            format_duration(p90),
            delta,
            sat_cell
        );
    }

    Ok(())
}

fn cmd_explain(args: &[String]) -> Result<(), String> {
    let num_draws = parse_draws_flag(args)?;
    let seed = parse_u64_flag(args, "--seed", 42)?;
    let selector = parse_string_flag(args, "--journey")?;
    let fx = build_london_validation_fixture();

    let journey = match selector {
        None => &fx.journeys[0],
        Some(sel) => {
            if let Ok(one_based) = sel.parse::<usize>() {
                one_based
                    .checked_sub(1)
                    .and_then(|idx| fx.journeys.get(idx))
                    .ok_or_else(|| {
                        format!(
                            "journey index {one_based} out of range (1..={})",
                            fx.journeys.len()
                        )
                    })?
            } else {
                let needle = sel.to_lowercase();
                fx.journeys
                    .iter()
                    .find(|j| j.name.to_lowercase().contains(&needle))
                    .ok_or_else(|| format!("no validation journey matching '{sel}'"))?
            }
        }
    };

    let target_stop = match journey.mode {
        QueryMode::ArriveBy => journey.destination_stop,
        QueryMode::DepartAfter => journey.origin_stop,
    };
    let query = RaptorQuery {
        target_stops: &[target_stop],
        target_walks: &[],
        mode: journey.mode,
        time_mins: journey.time_mins,
        max_rounds: 4,
        window_mask: journey.window_mask,
        closed_routes: &[],
    };

    let exp = explain_hex(
        journey.origin_hex_index,
        &fx.timetable,
        &fx.delays,
        &fx.walks,
        Some(&fx.rents),
        &query,
        num_draws,
        seed,
    )
    .map_err(|e| format!("explain failed: {e}"))?;

    println!("Journey Explanation: {}", journey.name);
    println!("====================================================");
    println!(
        "Hex index:      {} (H3: 0x{:016x})",
        exp.hex_index, exp.h3_index
    );
    println!(
        "Best station:   {} (walk: {}m)",
        exp.best_station_name.as_deref().unwrap_or("None"),
        exp.walk_mins.unwrap_or(0)
    );
    println!(
        "Door-to-door:   Scheduled {}, P50 {}, P90 {}",
        format_duration(exp.scheduled_mins),
        format_duration(exp.p50_mins),
        format_duration(exp.p90_mins)
    );
    if let (Some(rent), Some(price_k)) = (exp.median_rent_gbp, exp.median_price_k_gbp) {
        println!("Housing:        median rent GBP {rent}/mo, median price GBP {price_k}k");
    }
    println!();
    println!("Legs:");
    for (idx, leg) in exp.legs.iter().enumerate() {
        match leg.kind {
            LegKind::Transit => {
                let dep = leg
                    .departure_mins
                    .map_or_else(|| "--:--".to_owned(), format_clock);
                let arr = leg
                    .arrival_mins
                    .map_or_else(|| "--:--".to_owned(), format_clock);
                println!(
                    "  {}. [{}] {} ({} -> {}) {} -> {} ({}m | cancel {:.1}%, P50 {:+}s, P90 {:+}s)",
                    idx + 1,
                    leg.mode.map_or("Transit", |m| m.as_str()),
                    leg.route_name.as_deref().unwrap_or("Unknown"),
                    leg.from_stop_name,
                    leg.to_stop_name,
                    dep,
                    arr,
                    leg.duration_mins,
                    f64::from(leg.p_cancel_bps) / 100.0,
                    leg.p50_delay_s,
                    leg.p90_delay_s
                );
            }
            LegKind::Transfer => {
                println!(
                    "  {}. [Transfer] {} -> {} ({}m walk)",
                    idx + 1,
                    leg.from_stop_name,
                    leg.to_stop_name,
                    leg.duration_mins
                );
            }
        }
    }
    println!();
    match exp.dominant_risk {
        Some(risk) => println!("Dominant reliability risk: {}", risk.summary),
        None => println!("Dominant reliability risk: None (deterministic)"),
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn to_args(raw: &[&str]) -> Vec<String> {
        raw.iter().map(|&s| s.to_owned()).collect()
    }

    #[test]
    fn explain_rejects_zero_and_out_of_range_journey_index() {
        let zero_err = cmd_explain(&to_args(&["--journey", "0"])).unwrap_err();
        assert!(zero_err.contains("out of range"), "got: {zero_err}");

        let high_err = cmd_explain(&to_args(&["--journey", "11"])).unwrap_err();
        assert!(high_err.contains("out of range"), "got: {high_err}");
    }

    #[test]
    fn bench_rejects_out_of_range_stations_hexes_and_draws() {
        let low_stations = cmd_bench(&to_args(&["--stations", "15"])).unwrap_err();
        assert!(low_stations.contains("--stations"), "got: {low_stations}");

        let high_stations = cmd_bench(&to_args(&["--stations", "65536"])).unwrap_err();
        assert!(high_stations.contains("--stations"), "got: {high_stations}");

        let low_hexes = cmd_bench(&to_args(&["--hexes", "15"])).unwrap_err();
        assert!(low_hexes.contains("--hexes"), "got: {low_hexes}");

        let high_hexes = cmd_bench(&to_args(&["--hexes", "65536"])).unwrap_err();
        assert!(high_hexes.contains("--hexes"), "got: {high_hexes}");

        let high_draws = cmd_bench(&to_args(&["--draws", "65536"])).unwrap_err();
        assert!(high_draws.contains("--draws"), "got: {high_draws}");

        let zero_samples = cmd_bench(&to_args(&["--samples", "0"])).unwrap_err();
        assert!(zero_samples.contains("--samples"), "got: {zero_samples}");
    }

    #[test]
    fn format_row_reports_throughput_and_nearest_rank_percentiles() {
        // 1 ms to 200 ms in reverse, so the total is 20.1 s.
        let mut latencies: Vec<_> = (1..=200).rev().map(Duration::from_millis).collect();
        assert_eq!(
            format_row("x", &mut latencies),
            "| x                  |       10.0 |  100.000 |  198.000 |"
        );
        assert_eq!(
            format_row("x", &mut [Duration::from_millis(4)]),
            "| x                  |      250.0 |    4.000 |    4.000 |"
        );
    }
}
