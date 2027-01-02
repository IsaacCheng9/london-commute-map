# Can a Flat Rest Queue Beat the Per-Minute Lists?

**No. Timing simulated days took about 20% longer on rail and 22 to 26% on buses natively, and 9 to 17% longer in the browser's WASM build, so `sweep_days` keeps its `Vec<Vec<Rest>>`.** Measured on 1 January 2027.

## The Question

[sweep_days](../../engine/router-core/src/raptor/days.rs) times every planned journey on 64 simulated days at once. It keeps each trip's remaining calls in a `Rest`, parked — for a bus query, per the instrumented run below — in one of about 234 per-minute lists until the minute that needs it comes round. Counters over one workplace query with buses — Bank at 09:00, 50 days, the same call the browser makes — show the churn the lists were suspected of:

| Counter, one bus query | Count |
| --- | ---: |
| Rests drained | 11,159,610 |
| Drains that are minute-boundary re-queues | 10,776,172 (96.6%) |
| Memory given to the lists (`t_alloc`, of 292 ms minute loop) | 473 µs |

96.6% of drains are re-queues, but the lists' allocations cost 0.16% of the minute loop. [sort_calls](../../engine/router-core/src/raptor.rs) had already replaced a similar per-minute structure with one counting-sorted array for the timetable's calls, so the plan was to mirror it: one flat arena of rests, threaded per minute, with no per-minute lists to grow and drop.

## Why the Lists Are Hard to Beat

When a rest's next call lies in an earlier minute, it moves there; a call landing in the rest's current minute runs inline without a re-queue. So every re-queue joins an earlier minute the descending sweep has not reached yet. Per-minute lists turn that into a clean pattern: each entry is written once, when its minute is still ahead of the sweep, and read back as one sequential run when the list drains.

The flat arena keeps the same order — a first-in list over the arena, which reproduced every checksum exactly — but entries of one minute are scattered wherever the sweep's growing tail happened to be when they were pushed. Each drain becomes a dependent read at a random offset in about 98 MB of entries, and each re-queue adds a random write to the previous entry's link. The per-entry memory work goes from two streaming touches to three random ones.

Counting sorting, as `sort_calls` does, cannot avoid this. `sort_calls` sorts a fixed list whose minutes are known upfront. A rest's minutes depend on the calls it has left, which are only known as the sweep runs. Pre-counting would mean traversing all 11 million rest steps a second time to count each one's minute boundaries upfront, about a second full pass over the rests, to save the 473 µs that allocation actually costs.

## Results

Twenty cold queries per variant and office, reporting the best time and, for WASM, the median too; both variants run in one process with the order alternating each rep. Native rows link a probe crate to each engine copy and time the whole `plan_and_simulate` at 09:00, with 100 days by rail and 50 with buses; in the instrumented runs buses spent about 95% of that in `time_days`. The WASM column is the bus isochrone call the browser makes, 50 draws.

| | Native rail best | Native bus best | WASM bus best | WASM bus median |
| --- | ---: | ---: | ---: | ---: |
| Bank | 22.7 → 27.3 | 250.5 → 315.1 | 162.5 → 176.7 | 196.3 → 216.5 |
| Victoria | 22.8 → 27.5 | 255.7 → 311.1 | 165.5 → 180.7 | 188.8 → 221.0 |

Milliseconds, before → after. Slower by about 20% on rail, 22 to 26% on buses natively, and 9 to 17% in WASM, at every office and in both measures. Both variants returned identical p50, p90 and scheduled checksums at Bank and Victoria over 100 native draws. The counters above came from a scratch copy of the engine with the same instrumentation as earlier experiments.

## How to Repeat It

1. Build the engine twice from the same commit, once unchanged and once with `queue_trips` and the drain loop in `sweep_days` using one `Vec<RestEntry>` arena with a next index per entry plus `head`/`tail` indexes per minute instead of `Vec<Vec<Rest>>`, reusing one arena across the `time_days` passes. Keep the entries in first-in order, since the sweep's answers depend on the order within a minute.
2. Native: link a probe crate to each `router-core` and call `plan_and_simulate` for the Bank and Victoria targets at 09:00, with 100 draws by rail and 50 with buses, alternating which runs first within each rep, on an Apple M5 Max. Compare best of 20 cold calls, and check that both return the same times for every stop.
3. WASM: build `router-wasm` for `wasm32-unknown-unknown` with the SIMD flags from `.cargo/config.toml`, convert each with `wasm-bindgen --target nodejs`, and call `query_isochrone_with_access` for Bank and Victoria with 50 draws and a fresh seed per rep, so no result comes from the search cache.

## Limits

Both variants keep the same fixed costs, so the native rows are close to the `time_days` share alone; the WASM column measures the browser's own call. One snapshot, one machine. The 292 ms minute loop and 11 million drains come from the instrumented scratch copy, whose counters add a little to each figure but not to the 20 to 26% native gap between two copies of the same loop.

The prototype isn't in this repository, as nothing uses it.
