//! End-to-end tests that run the compiled `router-cli` binary.

#![forbid(unsafe_code)]

use std::process::Command;

/// Run `router-cli` and return stdout with each run of whitespace collapsed.
fn run_cli(args: &[&str]) -> String {
    let output = Command::new(env!("CARGO_BIN_EXE_router-cli"))
        .args(args)
        .output()
        .expect("run router-cli");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{args:?} failed: {stderr}");
    String::from_utf8(output.stdout)
        .expect("stdout is UTF-8")
        .lines()
        .map(|line| line.split_whitespace().collect::<Vec<_>>().join(" "))
        .collect::<Vec<_>>()
        .join("\n")
}

fn assert_contains_all(output: &str, expected: &[&str]) {
    for text in expected {
        assert!(output.contains(text), "missing '{text}' in:\n{output}");
    }
}

#[test]
fn bench_reports_matching_runs_for_smallest_network() {
    let output = run_cli(&[
        "bench",
        "--stations",
        "16",
        "--hexes",
        "16",
        "--draws",
        "8",
        "--samples",
        "2",
    ]);
    assert_contains_all(
        &output,
        &[
            "Topology: 16 stations, ",
            " 16 hexes, ",
            "Query: Arrive-By 09:00, 8 Monte Carlo draws (seed=42), 2 samples",
            "sequential == parallel (bit-for-bit); 16/16 hexes reachable",
            "| Scenario | Ops/sec | p50 (ms) | p99 (ms) |",
            "| snapshot_decode | ",
            "| scheduled_route | ",
            "| hex_projection | ",
            "| isochrone | ",
            "| isochrone_dual | ",
            "| isochrone_parallel | ",
        ],
    );
}

#[test]
fn bench_queries_arrive_by_the_hub() {
    // Departing the hub at 09:00 instead would leave two of these hexes
    // unreachable, so full reachability pins the query mode.
    let output = run_cli(&[
        "bench",
        "--stations",
        "16",
        "--hexes",
        "200",
        "--draws",
        "1",
        "--samples",
        "1",
    ]);
    assert_contains_all(&output, &["200/200 hexes reachable"]);
}

#[test]
fn validate_reports_scheduled_and_saturday_late_times_for_every_journey() {
    // Scheduled times and the Saturday column do not depend on the seed. The
    // last row also pins the seed-42 P50, P90, and delta, which all differ.
    let expected = [
        ("1 Hatfield -> King's Cross ArriveBy 30m ", " 55m (24:25)"),
        ("2 Stratford -> King's Cross ArriveBy 7m ", " 15m (23:45)"),
        (
            "3 West Hampstead -> King's Cross ArriveBy 18m ",
            " 17m (23:47)",
        ),
        (
            "4 Canary Wharf -> King's Cross ArriveBy 16m ",
            " 29m (23:59)",
        ),
        ("5 Paddington -> Bank ArriveBy 18m ", " 23m (23:53)"),
        ("6 Victoria -> Canary Wharf ArriveBy 15m ", " 27m (23:57)"),
        ("7 Old Street -> Paddington ArriveBy 17m ", " 44m (24:14)"),
        ("8 St Albans -> King's Cross ArriveBy 30m ", " 29m (23:59)"),
        ("9 Reading -> Paddington ArriveBy 30m ", " 35m (24:05)"),
        (
            "10 Leicester Square -> Hatfield (Sat 23:30) DepartAfter 55m 58m 81m +26m ",
            " 55m (24:25)",
        ),
    ];

    let output = run_cli(&["validate"]);
    let rows: Vec<&str> = output.lines().skip(4).collect();
    assert_eq!(rows.len(), expected.len(), "got:\n{output}");
    for (row, (start, end)) in rows.iter().zip(expected) {
        assert!(
            row.starts_with(start) && row.ends_with(end),
            "expected '{start}...{end}', got '{row}'"
        );
    }
}

#[test]
fn explain_defaults_to_the_first_arrive_by_journey() {
    let output = run_cli(&["explain"]);
    assert_contains_all(
        &output,
        &[
            "Journey Explanation: Hatfield -> King's Cross\n",
            "Best station: Hatfield (walk: 5m)",
            "Door-to-door: Scheduled 35m, ",
            "1. [National Rail] Great Northern (Hatfield -> King's Cross St. Pancras) 08:30 -> 08:54 (24m ",
        ],
    );
}

#[test]
fn explain_selects_the_saturday_late_depart_after_journey_by_index() {
    let output = run_cli(&["explain", "--journey", "10"]);
    assert_contains_all(
        &output,
        &[
            "Journey Explanation: Leicester Square -> Hatfield (Sat 23:30)\n",
            "Best station: Hatfield (walk: 5m)",
            "Door-to-door: Scheduled 60m, P50 63m, P90 86m\n",
            "1. [Tube] Piccadilly Line (Leicester Square -> King's Cross St. Pancras) 23:36 -> 23:44 (8m ",
            "2. [National Rail] Great Northern (King's Cross St. Pancras -> Hatfield) 23:55 -> 24:25 (30m ",
        ],
    );
}

#[test]
fn explain_selects_a_journey_by_case_insensitive_name() {
    let output = run_cli(&["explain", "--journey", "old street"]);
    assert_contains_all(
        &output,
        &[
            "Journey Explanation: Old Street -> Paddington\n",
            "Best station: Old Street (walk: 5m)",
            "1. [Tube] Northern Line (Old Street -> King's Cross St. Pancras) 08:43 -> 08:47 (4m ",
            "2. [Tube] Circle & H&C Line (King's Cross St. Pancras -> Paddington) 08:49 -> 08:59 (10m ",
        ],
    );
}

#[test]
fn explain_prints_transfer_endpoints_in_travel_order() {
    let output = run_cli(&["explain", "--journey", "5"]);
    assert_contains_all(
        &output,
        &["2. [Transfer] Liverpool Street -> Bank (6m walk)\n"],
    );
}

#[test]
fn unknown_subcommand_fails_with_error_on_stderr() {
    let output = Command::new(env!("CARGO_BIN_EXE_router-cli"))
        .arg("nope")
        .output()
        .expect("run router-cli");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success());
    assert_eq!(output.stdout, b"");
    assert!(
        stderr.starts_with("error: unknown subcommand 'nope'"),
        "got: {stderr}"
    );
}
