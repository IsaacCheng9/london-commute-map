# Can SIMD Layout, Projection Fusion, and Bounded Scratch Arenas Speed Up the Engine and Cut Peak Memory?

**Yes. Aligning and tightening the simulated-day SIMD loop, deduplicating reachability walks, fusing hex projection, and bounding transient RAPTOR scratch memory cut bus query latency by 10 to 15%, cut peak WebAssembly linear memory by up to 10.9 MiB, and left every output bit-identical.** Three other ideas that looked promising on paper — conditional `BOARD` write-back, a scalar 1-day `SingleRest` fast path, and `min_alight[stop]` walk-queue pruning — were measured and rejected because each slowed bus queries down. Measured on 2 January 2027.

## The Question

Earlier work put [up to 64 simulated days into one SIMD pass](./delayed-days-together.md), cutting bus searches from over 400 ms to roughly 175 ms in WebAssembly. Two problems remained in `router-core`:

- **CPU overhead in the hot loops.** The simulated-day sweep in [`days.rs`](../../engine/router-core/src/raptor/days.rs) ran unaligned `v128` loads across cache-line boundaries, reduced `lower_on` change masks via horizontal `i8x16.shuffle` sequences instead of `v128.any_true`, and chased separate `delays[run]`, `riding[run]`, and `self.runs[run].kind` arrays per trip. Separately, `Search::follow` in [`raptor.rs`](../../engine/router-core/src/raptor.rs) re-propagated redundant alights across outgoing walks, and [`monte_carlo.rs`](../../engine/router-core/src/monte_carlo.rs) scanned `WalkTable` three separate times for scheduled, P50, and P90 projection and linearly scanned edges in `best_access_for_hex`.
- **Transient query-peak memory in WebAssembly.** Because `wasm32` linear memory grows monotonically and never returns pages to the host, a single transient spike during `Search::plan_rides` or `Search::sweep_days` permanently inflated worker memory. Doubling reallocations on `rides: Vec<Ride>`, inline 40-byte entries retained across all minute buckets of `due`, unchunked `walks` buckets in `days.rs`, and keeping `Pass` and `steps` alive into `keep_useful_calls` pushed a fresh bus router from 34.0 MiB to 55.6 MiB on its first query (and 61.7 MiB with `max_changes = 2`).

Could we fix both without changing the snapshot format, public API, or any journey time, and without slowing down scheduled-only routing?

## The Test

- Live Greater London snapshots of 31 December 2026 (`timetable.bin`, `timetable_buses.bin`, `delays.bin`, `h3_walks.bin`, `h3_walks_buses.bin`, and `h3_cycles.bin`).
- Release `wasm32-unknown-unknown` builds with `+simd128` (matching production `.cargo/config.toml`), bound with `wasm-bindgen 0.2.131` and executed in Node on one core of an Apple M5 Max.
- CPU timing ran 7 interleaved rounds (`origin/main` vs `HEAD`, alternating order each round) with distinct seeds per round to bypass the router search cache, reporting the median round. Memory peaks were measured on fresh WebAssembly instances via `memory.buffer.byteLength`.
- Native synthetic throughput was checked with 3 interleaved rounds of `router-cli bench --samples 200` (800 stations, 15,000 hexes, 100 draws).
- Every run verified SHA-256 checksums across `scheduled_mins`, `p50_mins`, `p90_mins`, and full `explain_hex_with_access` JSON payloads.

## Winning Optimisations

1. **SIMD alignment, `v128.any_true`, and zero-copy `RunData` ([`days.rs`](../../engine/router-core/src/raptor/days.rs)).**
   - Added `#[repr(align(64))]` to `Stop<R>` and `RunData<R>` so every 64-byte `EachDay` starts on a cache-line boundary for aligned `v128` loads and stores.
   - Changed `lower_on` to return `bool` (`changed |= sooner != *old`) and added `lower_on_void` for the `ALIGHT` path, eliminating 50 `i8x16.shuffle` opcodes in the compiled WASM module (`84` down to `34`) in favour of `v128.any_true`.
   - Fused `delays[run]` and `riding[run]` into `RunData<R> { delays, riding }`, constructed directly from the lazy `SpreadDelays::pack_days` iterator to avoid a transient roughly 1.4 MiB `Vec<EachDay>` copy, and packed `is_rail` into bit 31 of `Rest::run`.
2. **`follow` deduplication and fused Monte Carlo projection ([`raptor.rs`](../../engine/router-core/src/raptor.rs), [`monte_carlo.rs`](../../engine/router-core/src/monte_carlo.rs)).**
   - Tracked `alighted[stop]` in `Search::follow` and skipped `reach_from` whenever an alight did not improve the stop's earliest alighted labels.
   - Replaced the linear edge scan in `best_access_for_hex` with `hex_ids.binary_search(&target_hex)`, matching `best_other_station`.
   - Fused `scheduled`, `p50`, and `p90` hex projection into one CSR pass in `project_monte_carlo_table_into`, hoisting `!= UNREACHABLE` checks outside the inner edge loop.
3. **Bounded transient query memory ([`raptor.rs`](../../engine/router-core/src/raptor.rs), [`days.rs`](../../engine/router-core/src/raptor/days.rs)).**
   - Replaced `Vec<Ride>` with `RideArena` (fixed 64 KiB chunks, explicit bounds checks on chunk indices, no doubling reallocations).
   - Split `due` into 8-byte `Due` handles inside `DueBuckets` (fixed 8 KiB chunks with a 4-chunk recycle pool, clearing the active chunk in place and freeing overflow spikes) backed by `kept` buckets that drop allocations above 8 KiB on settle.
   - Replaced `walks: Vec<Vec<Walk>>` in `days.rs` with `WalkBuckets` (fixed 16 KiB chunks, 8-chunk pool) and dropped `Pass`, `steps`, `rides`, `moved`, `choices`, `ends`, `latest`, and `runs` as soon as their phase finishes.

## Results

**Correctness passed.** Every single rail, bus, walk-plus-cycle, and `explain_hex` checksum was bit-identical (`EXACT`). Release WASM gzip size moved from 111.0 KiB (`113,687` B) to 117.7 KiB (`120,520` B), well within the 150 KiB (`153,600` B) CI budget.

### Peak WebAssembly Linear Memory (Live Snapshot)

| Scenario | Init | Before peak | After peak | Delta |
| --- | ---: | ---: | ---: | ---: |
| Rail Bank AM (100 draws) | 7.38 MiB | 9.00 MiB | 8.81 MiB | -0.19 MiB |
| Bus Bank AM (50 draws, default) | 34.00 MiB | 55.56 MiB | 44.63 MiB | -10.94 MiB |
| Bus Bank AM (50 draws, `max_changes = 2`) | 34.00 MiB | 61.69 MiB | 54.81 MiB | -6.88 MiB |
| Bus Bank AM (0 draws, scheduled only) | 34.00 MiB | 46.25 MiB | 36.19 MiB | -10.06 MiB |
| Bus Bank PM (50 draws, 18:00 home) | 34.00 MiB | 50.13 MiB | 45.50 MiB | -4.63 MiB |
| Bus 5 workplaces (50 draws each) | 34.00 MiB | 55.56 MiB | 46.25 MiB | -9.31 MiB |

### WebAssembly (`+simd128`) CPU Latency (Live Snapshot, 7 Interleaved Rounds)

| Scenario | Before | After | Delta |
| --- | ---: | ---: | ---: |
| Rail Bank AM (100 draws, walk) | 26.3 ms | 23.2 ms | -11.6% |
| Rail Bank PM (100 draws, walk) | 27.5 ms | 23.4 ms | -14.8% |
| Rail Bank AM (100 draws, walk + cycle) | 28.7 ms | 24.3 ms | -15.4% |
| Bus Bank AM (50 draws, walk) | 178.9 ms | 152.4 ms | -14.8% |
| Bus Victoria AM (50 draws, walk) | 190.2 ms | 172.7 ms | -9.2% |
| Bus Bank PM (50 draws, walk) | 168.3 ms | 147.8 ms | -12.2% |
| Bus Bank AM (50 draws, `max_changes = 2`) | 203.3 ms | 189.9 ms | -6.6% |
| Bus Bank AM (50 draws, `max_changes = 1`) | 90.0 ms | 79.1 ms | -12.2% |
| Bus Bank AM (0 draws, scheduled) | 16.2 ms | 16.4 ms | +0.9% |
| Cached bus walk + cycle projection | 3.20 ms | 1.63 ms | -49.2% |
| Bus `explain_hex` (walk + cycle, per hex) | 0.415 ms | 0.071 ms | -82.9% |

### Native CLI Benchmark (`router-cli bench --samples 200`, Median of 3 Interleaved Rounds)

| Scenario | Before p50 | After p50 | Delta |
| --- | ---: | ---: | ---: |
| `scheduled_route` | 0.307 ms | 0.312 ms | +1.6% |
| `hex_projection` | 0.058 ms | 0.035 ms | -39.7% |
| `isochrone` | 5.241 ms | 4.927 ms | -6.0% |
| `isochrone_dual` | 10.431 ms | 9.805 ms | -6.0% |
| `isochrone_parallel` | 3.577 ms | 3.398 ms | -5.0% |

Keeping the active chunk in `DueBuckets` cleared in place (freeing only overflow chunks and oversized `kept` buckets above 8 KiB) was key to holding `scheduled_route` flat: freeing every bucket with `std::mem::take` on every minute caused per-minute `push_cold` churn that slowed `scheduled_route` by roughly 6 to 8% in earlier iterations.

## Negative Results (Measured and Rejected)

Three additional optimisations in [`days.rs`](../../engine/router-core/src/raptor/days.rs) were tested against the winning build above on the same live bus snapshot in WASM32 (`+simd128`) and rejected. None are committed.

| Rejected idea | Bus Bank AM (50 draws) | Bus Victoria AM (50 draws) | Verdict |
| --- | ---: | ---: | --- |
| `BOARD` conditional write-back | 144.2 ms to 164.9 ms (+14.4%) | 142.5 ms to 169.7 ms (+19.1%) | Rejected (8 to 19% slower) |
| Scalar 1-day `SingleRest` fast path | 154.8 ms to 163.6 ms (+5.7%) | 142.0 ms to 155.3 ms (+9.3%) | Rejected |
| `min_alight[stop]` walk-queue pruning | 140.3 ms to 146.9 ms (+4.6%) | 141.7 ms to 147.0 ms (+3.8%) | Rejected (+0.31 MiB peak) |

### Why Each Lost

- **`BOARD` conditional write-back (+8% to +19% slower across variants).** Staging the 64-byte `lower_on` result into a temporary buffer and writing `*old = out` only when `changed` is true added stack traffic and a data-dependent branch on every boarding call. Because `Stop<R>` is already 64-byte aligned and hot in L1 cache, four unconditional `v128.store` instructions are substantially cheaper than branching to skip unchanged writes — the same hardware lesson seen in [skipping empty `lower_on` calls](./skip-empty-lower-on.md).
- **Scalar 1-day `SingleRest` fast path (+5.7% to +9.3% slower).** Many trip delays occur on only 1 of the 64 simulated days, so specialising `Rest` with a `single_day` field to update just `stop.board[ride][day]` looked cheaper than running 4-vector SIMD. In practice, counting delay multiplicities in `queue_trips`, widening `Rest`, and branching between scalar and SIMD loops per popped trip hurt branch prediction and instruction cache density more than it saved in SIMD operations.
- **`min_alight[stop]` walk-queue pruning (+2.7% to +4.6% slower on default bus queries, +0.31 to +0.44 MiB peak memory).** Precomputing the earliest minute any trip can alight at each stop (`min_alight[stop]`) and skipping `Walk` pushes when `now - mins < min_alight[to]` is sound (`EXACT` checksums) and did speed up `max_changes = 1` (-7.3%), where few stops remain reachable. On default unlimited-changes bus searches and rail queries, however, `keep_useful_calls` already pruned dead calls and most reachable stops have early alights, so the pre-pass over all runs plus a random `min_alight[to]` load and branch on every offered walk cost more than the pruned walks saved.

## What This Doesn't Show

- **Mobile hardware wasn't timed.** Cache-line alignment and reduced peak linear memory should help phones at least as much as an M5 Max, especially on tighter Safari memory limits, but mobile timings remain unmeasured.
- **Packed stop times in `snapshot.rs` are deferred.** Compacting timetable storage touches the binary snapshot format and belongs in a separate follow-up change.
