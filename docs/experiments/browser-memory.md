# Where Does the Map's Browser Memory Go?

**Two things dominate the map's roughly 190 MB footprint: two 32 MB `h3-js` Emscripten heaps (one in the page, one in the router worker) and 65–89 MB of `router-wasm` linear memory.** Everything else – the street basemap, tile caches, per-area objects and reply payloads – is individually under 7 MB, and there is no memory leak across workplace changes. Measured on 1–2 January 2027.

## The Question

The map runs its routing engine and hexagon geometry in the browser. Before chasing memory optimisations, we measured a full session in Chrome to find out where memory actually sits, whether repeated searches leak, and which reductions are real rather than accounting noise.

## Baseline Footprint

Measured at commit `9059690d` (`main`, after [#257](https://github.com/IsaacCheng9/london-commute-map/pull/257), [#259](https://github.com/IsaacCheng9/london-commute-map/pull/259) and [#305](https://github.com/IsaacCheng9/london-commute-map/pull/305)) using a production-equivalent build with the real Protomaps basemap (`london-20261231.pmtiles`), served with cross-origin isolation headers (COOP/COEP) so `performance.measureUserAgentSpecificMemory()` (MUSAM) reports per-context totals. Each row is the mean of three Chrome 159 runs (SwiftShader software rendering) with rotated workplaces (Bank, Victoria, Canary Wharf) and rotated area clicks, with garbage collection forced via the Chrome DevTools Protocol (CDP) before every heap read:

| Scenario | MUSAM total | Router worker ctx | Page ctx | Page JS heap | Router JS heap | Router WASM memory | Hex worker JS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| a. First map | 177.3 MB | 75.2 MB | 74.9 MB | 30.0 MB | 27.4 MB | 64.9 MB | 4.5 MB |
| b. Workplace chosen, buses on | 174.4 MB | 75.2 MB | 72.7 MB | 27.8 MB | 27.4 MB | 72.9 MB | 4.5 MB |
| c. Area's details open | 189.0 MB | 84.9 MB | 77.6 MB | 36.8 MB | 37.3 MB | 72.9 MB | 4.4 MB |
| d. Day kind switched 5 times | 189.0 MB | 85.1 MB | 77.7 MB | 33.1 MB | 37.4 MB | 72.9 MB | 4.5 MB |
| e. After 10 more workplace changes | 191.1 MB | 85.2 MB | 79.1 MB | 34.0 MB | 37.5 MB | 72.9 MB (one run 89.1) | 4.6 MB |

Three smaller contexts stayed flat throughout: a constant 11.8 MB Blink window entry for map canvas and compositing, the hex worker at 7.7–8.8 MB MUSAM (4.4–4.6 MB JS heap), and the second MapLibre blob worker at 5.1–5.3 MB MUSAM (1.6 MB JS heap).

**No leak.** Comparing point e against point d with forced GC showed page JS +0.9 MB, router worker JS +0.1 MB and MUSAM +2.1 MB across 10 workplace changes. WASM linear memory stayed flat at 72.9 MB in a separate stress run cycling across 3 workplaces (30 workplace changes, 20 day-kind switches, 12 area clicks, 20 slider changes and 20 seconds idle), and stepped up to 81–89 MB only when the bounded search cache filled across 10 distinct workplaces (not an unbounded leak).

Heap snapshots at steady state (point e) explained the bulk of both large contexts:

- **Page (85.7 MB self size):** 42.3 MB of `JSArrayBufferData` across 511 buffers – dominated by a 32 MB `h3-js` Emscripten heap, about 7 MB of hex tiles and about 2.5 MB of basemap buffers – plus 34.0 MB of JS heap and 4.3 MB of external strings (22,565 strings)
- **Router worker:** 72.9 MB of `router-wasm` linear memory, a second 32 MB `h3-js` Emscripten heap (`HEAP8`) and about 14 MB of typed-array tables

## Finding 1: `h3-js` Virtual Reservation vs Physical RAM

`h3-js@4.5.0` (a 534 KB browser ESM bundle) is loaded in both the main page (17 modules, 25 call sites) and the router worker (5 modules, 17 call sites). On import, each context allocates a 32 MB Emscripten `ArrayBuffer` (`INITIAL_TOTAL_MEMORY = 33,554,432`, with a 5 MB stack via `DYNAMIC_BASE = 5,271,296` and 16 MB growth alignment).

An ablation page that only imports the `geo` chunk containing `h3-js` jumps from 1.0 MB to 33.5 MB MUSAM (+32.5 MB) before a single H3 call runs. Across the page and worker, `h3-js` accounts for roughly 64 MB of Chrome's reported MUSAM.

The twist is how little of that buffer the map actually uses. Across 32,431 London `cellToBoundary` and `cellToLatLng` calls ([#327](https://github.com/IsaacCheng9/london-commute-map/pull/327)), `h3-js` touches only about 33 KB (28 KB of static data, under 3 KB of peak stack and 4–12 KB of dynamic heap), and the library already compiles with `ALLOW_MEMORY_GROWTH=1`. Because operating systems leave untouched zero-filled pages unbacked until written, most of the 32 MB is virtual reservation rather than physical RAM.

That splits the fix into two distinct tiers:

- **Shrinking the initial heap from 32 MB to 256 KB ([#327](https://github.com/IsaacCheng9/london-commute-map/pull/327)).** A Vite pre-transform plugin (`shrinkH3Heap()`) rewrites the four Emscripten memory constants in both page and worker bundles (stack to 64 KB, `DYNAMIC_BASE` to `93,952`, `INITIAL_TOTAL_MEMORY` to `262,144`, growth step to 64 KB) with build-time drift checks. That removes about 63.5 MB of MUSAM and V8 external-memory accounting (and frees virtual address space and commit charge on constrained platforms), without changing untouched OS resident pages.
- **Reclaiming real physical RAM and bundle weight.** Dropping the actual resident memory and the 534 KB JS bundle on the main thread requires removing `h3-js` from the page altogether – routing its six page-side calls (`cellToLatLng`, `cellToBoundary`, `latLngToCell`, `greatCircleDistance`, `isValidCell` and `getResolution`) through the worker or replacing them with a small resolution-9 helper.

## Finding 2: Permanently Pinned `router-wasm` Linear-Memory Slack

`router-wasm` started at 64.9 MB of WASM linear memory after loading the rail and bus engines, stepped up to 72.9 MB after the first workplace switches, and reached 81.0–89.1 MB in runs with heavier search-cache usage.

WebAssembly's `memory.grow` only expands linear memory; it can never hand pages back to the browser. As a result, any transient spike during a query or startup permanently pins the linear-memory ceiling for the rest of the tab's life, even after the live heap shrinks back down.

Three zero-format-change levers target that live heap and high-water slack directly:

1. **Tame transient RAPTOR query peaks.** An unmerged follow-up prototype in [`engine/router-core/src/raptor.rs`](../../engine/router-core/src/raptor.rs) and [`engine/router-core/src/raptor/days.rs`](../../engine/router-core/src/raptor/days.rs) replaces doubling `Vec` buffers with fixed 64 KiB `RideArena` chunks (4,096 rides per chunk) and a chunked 16 KiB `WalkBuckets` minute wheel (drained with `mem::take` and capped at 128 KiB of recycled chunks). That avoids large reallocation spikes that force `memory.grow`.
2. **Retire the rail-only engine and drop the unused `RentTable`.** A second unmerged follow-up prototype in [`engine/router-wasm/src/lib.rs`](../../engine/router-wasm/src/lib.rs) removes the unused `RentTable` from `WasmRouter` and adds `exclude_buses` filtering, letting [`web/src/worker/routerWorker.ts`](../../web/src/worker/routerWorker.ts) dispose `railEngine` once `busEngine` loads instead of holding both engines in linear memory simultaneously.
3. **Compact quick search cache entries ([#329](https://github.com/IsaacCheng9/london-commute-map/pull/329)).** `WasmRouter` caches up to 46 searches (up to 10 delayed searches and 36 zero-draw quick searches). Previously every entry kept full `RaptorResult` ride and departure tables (about 294 KiB each), so 36 quick entries held over 10 MiB of live WASM heap even though quick searches only read per-station scheduled minutes. Storing `CachedSearch::Quick(Vec<u16>)` instead (and re-running the timetable search on demand for rare zero-draw explanations) cuts live heap for 36 quick entries by about 10.1 MiB and lowers session peak WASM linear memory by about 8.1 MiB with identical outputs.

## What Was Measured and Left Alone

Every other candidate was well under 10 MB on its own:

| Candidate | Measured cost | Verdict |
| --- | --- | --- |
| Capping MapLibre or PMTiles caches | Whole Protomaps basemap costs 6.3–6.4 MB MUSAM (177.0 vs 170.6 MB at first map; 188.8 vs 182.5 MB at area details) and 2.5 MB page buffers | Not worth it |
| Replacing per-area plain cell objects (32,431 rows) | 3.3 MB for restored cells, 0.9 MB for hex property objects; typed columns with IDs take 2.1 MB (0.5 MB map-only) | Small on its own |
| Shrinking packed reply `values` array (421,316 values) | 4.1 MB per reply (16.3 MB for 4 held copies) | Small unless multiple replies are retained |
| Dropping duplicate hex tile vertex arrays | About 7 MB total for all hex-tile buffers | Modest (2–4 MB estimated saving) |
| Shrinking the hex worker (corners + `geojson-vt`) | 4.5 MB JS heap, 2.1 MB `ArrayBuffer`s | Below threshold |

## Limits

- **SwiftShader inflates compositing memory.** Headless Chrome ran without a hardware GPU (`--use-angle=swiftshader`), which adds a little canvas and compositing overhead compared with a GPU-accelerated desktop browser.
- **MUSAM is not OS physical RAM.** As the `h3-js` finding shows, MUSAM counts full `ArrayBuffer` byte lengths even when pages are untouched; OS `phys_footprint` or RSS must be checked separately before claiming physical-RAM savings from virtual-reservation cuts.
- **Phones and Safari weren't measured.** All runs used desktop Chrome 159 on macOS.
