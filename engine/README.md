# Rust Routing Engine

Zero-`unsafe` Rust/WASM RAPTOR routing and Monte Carlo reliability engine for London Commute Map.

## Workspace Crates

- `engine/router-core` – Pure Rust routing library (`#![forbid(unsafe_code)]`) implementing binary snapshot codecs, Forward-RAPTOR and Reverse-RAPTOR, deterministic 50-draw Monte Carlo P50/P90 simulation (with optional `parallel` Rayon feature), single-pass H3 hex projection, dual-pin couple overlap, and leg-by-leg explainability.
- `engine/router-cli` – Native CLI for running the 800-station / 15,000-hex latency benchmark (`bench`), the 10-journey synthetic London validation suite (`validate`), and leg-by-leg route explainability (`explain`).
- `engine/router-wasm` – `wasm-bindgen` `cdylib` + `rlib` wrapper exposing `WasmRouter` (`from_snapshots`, `query_isochrone`, `query_dual_isochrone`, `explain_hex`) for browser execution.

## Binary Snapshot Contract

All four snapshot files use packed little-endian encoding, format version `1`, strict bounds and CSR validation, and exact byte-length verification:

| File | Magic | Header | Payload |
| --- | --- | --- | --- |
| `h3_walks.bin` | `LCMW` | 20 B (`num_hexes`, `num_stations`, `num_edges`) | Strictly ascending H3 Res-9 `u64` indices (`<= 65535`), station edge CSR, `u16` hex IDs, `u8` walk minutes (`0..=20`) |
| `rents.bin` | `LCMR` | 12 B (`num_hexes`) | Strictly ascending H3 Res-9 `u64` indices, `u16` median rent GBP (`0` = missing), `u16` median price k GBP (`0` = missing) |
| `timetable.bin` | `LCMT` | 36 B (`num_stops`, `num_routes`, `num_trips`, `num_route_stops`, `num_stop_times`, `num_transfers`, `num_stop_routes`) | Structure-of-Arrays RAPTOR tables, ascending `stop_routes` matching `route_stops`, midnight-rollover `u16` minutes that never decrease along a trip (`0..=1680`, `u16::MAX` = not served), transfers CSR, UTF-8 stop/route name CSRs |
| `delays.bin` | `LCMD` | 12 B (`num_profiles`) | `u16` cancellation probabilities in basis points (`0..=10000`), 9 monotonic `i16` delay quantiles in seconds per profile (`p10..p99`) |

Each trip in `timetable.bin` has a time window mask: `1` for the weekday morning peak, `2` for late Saturday, and `4` for the weekday evening peak. `commute-etl timetable build` writes the file from TfL's timetables, and `router-core/tests/golden/small_timetable.bin` keeps its byte layout in step with this decoder.

## CLI Usage

Benchmark snapshot decoding, routing, and one- and two-office queries on an 800-station, 15,000-hex synthetic network, printing ops/sec, p50, and p99 as a Markdown table:

```bash
cargo run --release -p router-cli -- bench
```

The [Benchmarks workflow](../.github/workflows/benchmarks.yml) runs this on every pull request and `main` commit that touches the engine. Results appear in the job summary and are kept for 90 days as a `benchmark-results-<commit>` artifact. Shared runners vary between runs, so compare builds on one machine before trusting a small difference.

Run the 10-journey synthetic London validation suite (Scheduled vs P50 vs P90 vs Saturday 23:30):

```bash
cargo run -p router-cli -- validate
```

Explain a specific journey's door-to-door legs and dominant reliability risk:

```bash
cargo run -p router-cli -- explain --journey "Hatfield"
```

## Verification and WASM Checks

[`rust-toolchain.toml`](../rust-toolchain.toml) pins the Rust version for local builds and CI, so new Clippy lints only appear when the pin is raised. `rustup` installs that version on first use.

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo clippy -p router-wasm --target wasm32-unknown-unknown -- -D warnings
cargo test --workspace
cargo check -p router-wasm --target wasm32-unknown-unknown
```

The compiled `explain_hex` export returns JavaScript `BigInt` values for both
`h3_index` and `hex_index`. Keep the H3 ID as a `BigInt` or use
`h3_index.toString(16)` to preserve every bit. Pass the compact input index
as a JavaScript number. Isochrone array counts and times remain numbers.

Run the export regression with Node 22.12+ and the `wasm-bindgen` CLI version
matching `Cargo.lock`.

```bash
cargo build --locked -p router-wasm --target wasm32-unknown-unknown
wasm-bindgen --target web --out-dir target/pkg target/wasm32-unknown-unknown/debug/router_wasm.wasm
cargo run --locked -p router-wasm --example write_snapshots -- target/pkg
node engine/router-wasm/tests/explain_hex.mjs target/pkg
```
