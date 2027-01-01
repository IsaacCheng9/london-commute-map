# Can Top Areas Skip Distance Checks?

**Yes, but the gain is small. With buses, ranking took 26–29% less time at a 60-minute limit and 44–45% less at 90 minutes, which saves up to 3 ms.** All 96 shortlists matched, including the order of nearby names. Measured on 1 January 2027.

## Why Latitude Helps

[Top areas](../../web/src/ui/topAreas/places.ts) groups rail stations by walking time. For a bus stop it has to check the distance to each place in order, even after the list fills up. A later stop can still add a nearby name to the first place within 1 km.

A degree of latitude spans about 111.2 km on H3's sphere. Even using 110 km per degree, the north–south gap alone rules out most pairs. For anything closer in latitude, H3 still checks the full distance against the strict 1 km limit. The coordinate cache also skips writes on a hit. It lasts for one ranking, so no result needs invalidating between updates.

## Results

Median milliseconds per [complete shortlist](../../web/src/ui/topAreas/ranking.ts), with the number of calls to H3's `greatCircleDistance` counted separately.

| Journey limit | Bus stops ranked | H3 calls before → after | Before | After | Quiet rerun before → after |
| --- | ---: | ---: | ---: | ---: | ---: |
| Rail only, 90 min | 0 | 0 → 0 | 1.05 | 1.06 | 1.07 → 1.08 |
| With buses, 60 min | 439 | 3,508 → 163 | 1.69 | 1.25 | 1.68 → 1.20 |
| With buses, 90 min | 2,431 | 19,414 → 765 | 6.15 | 3.39 | 6.28 → 3.50 |

The quiet rerun started with 92% of CPU time idle. Rail-only rankings never took the distance path and the difference was within the variation between runs.

## How to Repeat It

1. Use the router and London snapshot `2026-12-29-v4`. Load the rail timetable and walks, then repeat with their bus-inclusive versions. Call `query_isochrone_with_access(68, 0, 540, 1, 0, 42n, 0, 30)` for scheduled journeys to Bank by 09:00 with up to 30 minutes' walk.
2. Keep all 8,220 rail or 16,743 bus-inclusive cells in walk-table order. Treat 65,535 minutes as unreachable. Join one-bedroom rents by H3 index, using zero if missing. Label each cell by the shortest walk to rail, falling back to the shortest walk to any stop. Break ties by lower stop ID.
3. Place each of the 317 rail stations in its shortest-walk cell, breaking ties by first edge. Pass these stations, the rail walks and an empty south bank set to [findNearStations](../../web/src/worker/nearStations.ts).
4. Compare `buildTopAreasShortlist` at `f0cebb2e` and with the latitude check in the same Node 26.10.0 process on an Apple M5 Max. Time Best match with default weights, no rent cap, no crime figures and eight places. Alternate which version runs first. Warm up for five batches of four calls per version, then take the median of 15 batch times divided by four. Reverse the starting order for the quiet rerun.
5. Separately compare every returned field for both networks, limits of 45, 60, 75 and 90 minutes, all four sorts and lists of 1, 8 and 20 places. For this equality check supply synthetic monthly totals of rent plus £200.

## Limits

This measures ranking for one destination in Node. It excludes routing, React rendering and map updates. The snapshot lacks neighbourhood data, so the Thames check could never reject a pair early. With that data, fewer pairs may need a distance calculation in the first place. The [panel tests](../../web/tests/shortlistPanel.test.ts) cover opposite banks, piers and a tied bus stop within 1 km of two places.
