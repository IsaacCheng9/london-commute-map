# Should the Map Round Its Simulated Delays to Coarser Minutes?

**No. Snapping delays to 2-minute buckets cut the timing step by 23%, but a single stop could move by 18 minutes on its typical time or 16 on its bad-day time, with a risk of those areas' patches changing colour on the map.** The speed case was real; the drift landed exactly where the map's precision matters most. Measured on 1 January 2027.

## The Question

To find each area's bad-day time (the P90, the time 9 days in 10 beat or match, and the P50 shown alongside), the engine times every journey on 50 simulated days with buses enabled. Inside [the minute loop](../../engine/router-core/src/raptor/days.rs), that work scales with the number of *distinct* delay values it is handed, not the number of days: each run's timetable is expanded once per distinct delay it draws; the original profiling counted about 6.1 million queued journey pieces drained per query, and measured a run landing on only about 9.5 distinct values over 50 draws, so days that drew the same delay are already timed once.

The idea was to finish the job: snap every sampled delay to a coarser bucket, say 2, 3 or 4 minutes, so the distinct values fall further and the loop's dominant work shrinks. Fewer draws would lose precision; fewer *values* shouldn't, or so the theory went.

## The Test

Both halves ran against a native instrumented build of the engine with a `BUCKET` switch for the snap width, plus accuracy and demo modes. The probe was transient, built under `/tmp`, and has since been deleted; no golden fixtures were touched.

- **Speed.** One bus query in the probe, plan and simulate together, best of 9 runs per bucket width.
- **Quality.** The live snapshot `2026-12-31-v8`, Victoria as the workplace, all 10,424 reachable stops, 50 draws. Each stop's P50 and P90 with buckets against the same query unrounded.

## Speed

| | Plan and simulate | The timing step alone | Saving (timing step) |
| --- | ---: | ---: | ---: |
| No buckets | 153.5 ms | 120.0 ms | |
| 2 minutes | 125.7 ms | 91.9 ms | −23% |
| 3 minutes | 99.0 ms | 64.3 ms | −46% |
| 4 minutes | 88.8 ms | 55.7 ms | −54% |

The savings tracked the idea: the loop costs what the distinct values cost, and the buckets cut them. On the full plan-and-simulate column the same widths give 18%, 36% and 42% off. The speed case stood up.

## Quality

Mean absolute drift across all 10,424 stops, at 2-minute buckets, was 0.6 minutes for the P50 and 0.6 for the P90 — smaller than the wobble the 50-draw estimate itself carries (the original profiling put its percentile noise at roughly ±2 to 3 minutes), so on average the buckets were invisible.

The tails were not. Worst drift for a single stop, minutes:

| Buckets | Worst P50 | Worst P90 |
| --- | ---: | ---: |
| 2 minutes | 18 | 16 |
| 3 minutes | 23 | 18 |
| 4 minutes | not recorded | not recorded |

Every worst-drift stop was a low-frequency bus stop. At such stops a bucket boundary can flip whether an infrequent bus counts as caught, a plausible explanation for drift this large — though the probe established the stop type, not the mechanism per stop. The five worst at 2 minutes, named:

| Stop | Measure | Unrounded | Rounded |
| --- | --- | ---: | ---: |
| Albury Close (Bus) | P50 | 63 | 81 |
| Hampton Church (Bus) | P50 | 63 | 78 |
| Longbury Drive (Bus) | P90 | 80 | 64 |
| Cotmandene Crescent (Bus) | P90 | 82 | 66 |
| Chorleywood Crescent (Bus) | P90 | 82 | 67 |

Rail-served stops behaved themselves. The worst were ±1 to 2 minutes (Abbey Wood P50 46 to 48; Albany Park P90 58 to 60), and most stops came out bit-identical to unrounded.

## Is It Worth It?

Rejected. The mean drift hides the problem, and the tails land on the bus-dependent catchments: the areas whose commute times are already the least certain, whose percentile precision is the point of the map, and whose hex colour is what the user actually sees (the probe measured stops, not rendered hexes, so colour changes are a risk, not a measurement). A quarter off the timing step is not worth areas at risk of changing colour between releases because a bucket boundary moved an infrequent bus.

## What This Doesn't Show

- **The hybrid.** Sampling bus trips at the full minute while rounding rail delays was noted as a possible middle ground. Whether it would actually keep bus precision — for journeys with a rail leg included — and how much of the saving would survive are both unknown: it was never built or timed.
- **WebAssembly.** The timings are native code; the site runs the engine in WebAssembly, where the saving may differ in size.
- **Other workplaces.** Quality was one workplace, Victoria, which is well served by rail. A workplace ringed by thin bus service could drift worse on average, not just in the tails.

The rounded engine isn't in this repository, as nothing uses it.
