# Should Switching Typical and Bad Days Skip the Worker?

**No, not for now. Skipping the worker round-trip saves only 36–40 ms on an already fast (about 86–99 ms) toggle, and adds a second lifecycle path in the page.** Switching between `Scheduled`, `Typical day` (P50) and `Bad day` (P90) already hits the router's search cache, so the worker does almost no routing – the saving is just avoiding cloning and unpacking the 32,431-row packed reply (421,316 values, about 4.1 MB in V8 heap). Measured on 1–2 January 2027.

## The Question

Every map search already computes all three day kinds at once. In [`WasmEngine.horizons`](../../web/src/worker/wasmEngine.ts), the cache key includes the workplaces, access mode, max access time, max changes, high-speed flag and trip time, but not `mode` (`scheduled`, `p50`, `p90`), and every area cell returned to the page already carries `scheduledMins`, `p50Mins` and `p90Mins`.

Despite that, clicking between `Scheduled`, `Typical day` and `Bad day` still posts `COMPUTE_ISOCHRONE` to the router worker. The worker hits its cache, rebuilds the 32,431-row cell list, packs it via [`packIsochrone`](../../web/src/worker/isochroneReply.ts) into 421,316 packed values (about 4.1 MB in V8 heap) and sends it back over `postMessage`.

In [`WasmEngine.computeIsochrone`](../../web/src/worker/wasmEngine.ts), `request.mode` is not used when building `cells`, `pinA` or `pinB` – only `mode`, `requestId` and `computeMs` differ on the message envelope across `p90`, `p50` and `scheduled`. Should the page reuse `state.cells` directly on a day-kind switch instead of asking the worker?

## Why an Earlier Check Overstated the Saving

[`web/bench/page.mjs`](../../web/bench/page.mjs) times button clicks by waiting for `ISOCHRONE_RESULT` and then calling `b.drawn(start)`, which polls `drawing.size === 0` in 80 ms steps and returns `Math.max(b.drawnAt, await frame)`. Mixing those settle waits and asynchronous tile redraws into the switch metric made the worker round-trip look far larger than the real click-to-paint latency.

To isolate what the user actually waits for, we timed two metrics directly:

- **Map paint (`click` to two `requestAnimationFrame`s):** measured after `ISOCHRONE_RESULT` when the worker is called, or directly after `click` when skipped
- **Settled (`click` to last worker/draw event):** waiting for a 350 ms quiet window so card follow-ups (`EXPLAIN_RESULT`, `BACKUPS`, `RIDE_TIMING` and the 200 ms-debounced `AREA_TRAVEL`) are included consistently

## The Test

- A prototype patch adding a `modeOnly` option and `hasCurrentCells` guard in `mapTimes.ts`, `settings.ts`, `mapTotals.ts` and `areaDetails.ts`: reusing `state.cells` when the last full search succeeded, while still calling the worker if a search is in flight or failed, and still requesting `EXPLAIN_HEX` when an area details card is open (because the best route for a specific area can differ by day kind)
- Built against `main` (`9059690d`) and the live bus-enabled R2 snapshot, served locally to Chrome 159 (SwiftShader, 1280×800 viewport)
- Four fresh page pairs × three switches (`Typical day`, `Scheduled`, `Bad day`) = 12 AB/BA alternated paired switches per condition, run both with no area card open and with an area details card open

## Results

| Condition and metric | Base median (IQR) | Patch median (IQR) | Paired saving, median (range) |
| --- | ---: | ---: | ---: |
| **No card:** map paint (`click` → 2 rAF) | 85.7 ms (12.0) | 48.5 ms (12.5) | **36.2 ms** (29.5 to 49.0) |
| **No card:** settled (`click` → last event) | 85.7 ms (12.0) | 48.5 ms (12.5) | **36.2 ms** (29.5 to 49.0) |
| **Card open:** map paint (`click` → 2 rAF) | 99.3 ms (26.2) | 59.5 ms (14.4) | **39.5 ms** (−311.9 to 197.0) |
| **Card open:** `EXPLAIN_RESULT` | 90.1 ms (13.2) | 52.6 ms (14.4) | **36.1 ms** (16.7 to 84.3) |
| **Card open:** settled (`click` → last event) | 561.3 ms (49.0) | 523.8 ms (34.4) | **34.3 ms** (−307.1 to 64.3) |

Worker messages across the 12 switches per condition:

- **No card:** `COMPUTE_ISOCHRONE` dropped from 12 to 0; `EXPLAIN_HEX` stayed 0 on both
- **Card open:** `COMPUTE_ISOCHRONE` dropped from 12 to 0; `EXPLAIN_HEX` stayed 12 on both, and arrived 36.1 ms sooner because it no longer queued behind `COMPUTE_ISOCHRONE` on the worker

## Why It Was Parked

The gain is real and consistent – about 36–40 ms per toggle – but modest beside the complexity it buys:

- **Two lifecycles for one function.** Skipping the worker splits `recomputeIsochrone` into a worker path and a synchronous cell-reuse path with a `hasCurrentCells` state machine to avoid breaking in-flight bus refreshes, failed-search retries, `needsAreaTravel()` pricing waits and stale explanation clearing.
- **Tighter coupling to engine internals.** The UI would depend on `computeIsochrone` always returning identical cells for all three day kinds, even if a future change made any field mode-dependent.
- **Infrequent toggle.** Switching day kind is already under 100 ms on desktop and happens far less often than moving the commute slider or choosing a workplace. Any broader reduction to the worker reply payload (such as compact typed arrays) will shrink that roughly 36–40 ms overhead across every map update instead of special-casing one button.

## Limits

- **Phones weren't tested.** Structured-clone and unpack costs for the 32,431-row, 421,316-value packed reply (about 4.1 MB in V8 heap) are higher on slower mobile CPUs, where skipping the round-trip would save more than 36–40 ms.
- **Card-open jitter.** Two card-open runs showed roughly 300 ms outliers from SwiftShader and background frame scheduling, reflected in the min/max range above; medians and IQRs were tight across both conditions.

The prototype patch isn't merged into this repository.
