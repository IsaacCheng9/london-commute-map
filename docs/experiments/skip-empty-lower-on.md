# Should the Minute Loop Skip No-Op Lowerings?

**No. It made the bus search 13.6 to 16.1% slower, not the 5 to 8% faster that was expected.** The calls it skipped turned out to cost less than the flag that skipped them. Measured on 1 January 2027.

## The Question

After planning every journey from the timetable, the engine times it again on 50 simulated days with buses. The minute loop in [`days.rs`](../../engine/router-core/src/raptor/days.rs) handles each ride twice: when a passenger can board it, and when one riding it can get off. Both sides call `lower_on`, which keeps the sooner arrival for each day, except on days when the ride has a different delay.

Profiling counted 990,000 of 5.66 million board-side `lower_on` calls (17.5%) going through arrays that were all `NEVER`, meaning no passenger had boarded that ride on any day. The calls could do nothing. Could a flag per run and ride — set when a get-off side lowering first changes anything, checked before the board side — skip them? About 10 to 15 ms was expected off the browser's roughly 200 ms workplace query.

## The Test

- A version of the minute loop with a "has anyone boarded yet" flag alongside the riding arrays, in 21 added and 7 removed lines. The experiment relied on an invariant, commented in its code: entries in the riding arrays only ever fall from `NEVER`, so until one drops the whole array is `NEVER` and the board-side call can do nothing.
- The live snapshot of 31 December 2026 (`2026-12-31-v8`), journeys to Bank and Victoria by bus, arriving by 09:00 on a weekday, 50 days over several seeds.
- A Node benchmark with the website's release build settings, Node bindings for the harness: `cargo build --release --locked -p router-wasm --target wasm32-unknown-unknown`, then `wasm-bindgen --target nodejs`. A harness mirroring `WasmEngine.queryPin` called both builds in turn, best of 7 rounds, across two sessions. The switch was an environment variable pointing at each build.

## Results

**Correctness passed.** Every scheduled, typical and bad-day checksum was bit-identical at Bank and Victoria, over all draws and seeds.

**Speed failed.** Every single interleaved round was slower, in both sessions:

| Bus query | Before | After | Slower by |
| --- | ---: | ---: | ---: |
| Bank, best over sessions | 151.1 ms | 174.7 ms | 15.6% |
| Bank, median of the rounds | 157.3 ms | 182.7 ms | 16.1% |
| Victoria, best over sessions | 154.7 ms | 176.1 ms | 13.8% |
| Victoria, median of the rounds | 160.7 ms | 182.5 ms | 13.6% |

A native build showed the same direction, 6 to 9% slower.

## Why It Loses

- **The empty call was cheap.** `lower_on` does little more than a `min` and a bitwise change check per day over a hot 64-byte array. The time saved by skipping the empty calls was outweighed by the cost of maintaining and checking the flag.
- **The flag taxed the path everyone takes.** Only 17.5% of board-side calls were empty, so the check ran on the other 82.5% — the hottest loop — as a load and a branch per ride that the flag-free loop did not have.
- **It burdened the other side too.** `lower_on` returns a byte that says whether any day improved; the get-off side used to discard it. To set the flag, the experiment had to keep that byte and branch on it, which the implementer judged had stopped the call vectorising cleanly.

The lesson: call counts from instrumentation overestimate what skipping vectorised no-ops is worth. Timing first, before building the flag, would have said so.

## What This Doesn't Show

- **Phones weren't timed.** The cost is instruction-level, so the same direction is expected, but unconfirmed.
- **Rail wasn't timed.** Its minute loop is the same code with 100 days instead of 50; rail uses two batches of up to 64 days, so the flag is checked on more days. The effect on rail queries is unmeasured.

The change isn't in this repository: it was rejected and never committed.
