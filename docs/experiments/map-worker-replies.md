# How Quickly Can the Worker Send a New Map?

**About 5 ms sooner, out of about 207 ms for a new workplace with buses.** Sending each list of field names once cut the time spent outside routing from 19.7 ms to 14.4 ms in Chrome, for 32,431 areas. Measured on 1 January 2027.

## The Question

Every time the map asks for new commutes, the worker sends one object per area. Most of those objects have the same fields. Can the worker send the names once and still return exactly the same data to the page?

## In the Browser

Chrome chose Victoria, Canary Wharf, Bank and Victoria again in turn, with buses, on the site built from each version. Each version had four fresh visits, swapping which went first, with the engine at `f0cebb2e` and snapshot `2026-12-31-v8`. These are middle times over 16 maps:

| Part | Before | After |
| --- | ---: | ---: |
| From the request to the answer, without routing | 19.7 ms | 14.4 ms |
| Reading the reply on the page, which can't respond meanwhile | 10.5 ms | 6.7 ms |

Routing took 188 ms and 198 ms in these runs. This change doesn't touch it, and that difference between runs is larger than the saving, so the totals alone wouldn't show it. Nine Top areas lists, for three workplaces and three commute limits, matched exactly.

## In Node

Smaller maps show how the saving changes with the number of areas and the kind of map.

1. Load snapshot `2026-12-29-v4` and its WebAssembly router with the worker code at `f0cebb2e`. Check that the walking table has 317 stations and the first map has 8,220 distinct areas. Use the demo engine separately.
2. In a Node worker thread, call `computeIsochrone` once per case below. Use a weekday morning arrival at 09:00, `p50`, a 60-minute cutoff and no buses. The first workplace is Bank and the second is Canary Wharf. Include the snapshot's coverage note and modes in the real data replies.
3. Start a timer on the main thread and send the worker the case and format to use. Have it call `postMessage` with the original `ISOCHRONE_RESULT` or the result of [`packIsochrone`](../../web/src/worker/isochroneReply.ts). Stop the timer on receipt, after calling `unpackIsochrone` for the packed reply.
4. Compare each complete reply to the original with `deepStrictEqual` outside the timer. Warm up four times per format, then measure 11 times each, swapping which goes first after each pair. Repeat in a fresh process on a quiet machine.

Median times on an Apple M5 Max with Node 26.10.0. CPU idle time averaged 88% during the repeat.

| Map | Areas | Original | Shared Names | Original, Repeat | Shared Names, Repeat |
| --- | ---: | ---: | ---: | ---: | ---: |
| Walk up to 30 minutes, one workplace | 8,220 | 5.27 ms | 3.36 ms | 5.18 ms | 3.25 ms |
| Walk up to 10 minutes, two workplaces | 8,220 | 4.75 ms | 2.84 ms | 4.62 ms | 2.82 ms |
| Cycle up to 30 minutes, two workplaces | 12,943 | 8.92 ms | 5.70 ms | 8.80 ms | 5.46 ms |
| Demo, walk to station, two workplaces | 2,037 | 1.81 ms | 1.40 ms | 1.70 ms | 1.27 ms |

All four replies matched. The shorter walk left 4,636 areas without a scheduled journey. Each real map included 309 areas with station lists. The demo included separate times for each workplace.

## Why It Helps

On the first map, 7,911 areas have the same 12 fields. The other 309 add a list of stations. The worker sends the values in order, with each area referring to one of just two lists of field names. The message copies each list once. Each reply stands alone, so the client can discard an older one without unpacking it.

An earlier test put each field in its own array, leaving gaps for missing values. That took 6.2 ms against 5.1 ms for ordinary objects on the first map. Sharing names also keeps the original numbers and distinguishes missing fields from `undefined` and `null` without special values.

## What This Doesn't Show

Neither test covers drawing the map, and phones weren't tested. The Node test used an older snapshot that lacks crime rates. A map with many more combinations of optional fields could take longer to pack.
