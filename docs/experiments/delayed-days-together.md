# Can the Map Time Several Delayed Days at Once?

**Yes. Timing up to 64 days in one pass more than halved the search for a new workplace, and every journey time stayed the same.** It needs browsers with WebAssembly SIMD, such as Safari 16.4 or later. Measured on 31 December 2026 and 1 January 2027.

## The Question

After planning every journey from the timetable, the engine times it again on 100 simulated days, or 50 with buses. It used to go through the whole timetable once for each day. Those scans took about 80% of a search with buses, and planning only about 7%.

The days have a lot in common, though. They differ only in how late each train is, and many are equally late on several days. Could one pass time them all?

## The Test

- The live timetables and delays of 31 December 2026, by rail, tram and boat, and with buses added
- Journeys between home and Bank on a weekday, arriving by 09:00 or leaving work in the evening
- Each version in turn on one core of an Apple M5 Max, which was also doing other work. The tables give the middle time.

Native code was used to compare ideas, and WebAssembly, as on the website, to check the best one.

## Ideas Compared

Time for the simulated days only, for a trip to work with buses. The engine's own scans took 300 to 390 ms in the same runs, as the computer's speed varied:

| Idea | Time |
| --- | --- |
| Drop journeys once they are too late to count as a bad day | About 20% less, but needs a second pass to be sure |
| Keep walks in a table by minute instead of lists | 12–14% less, but slower with a limit on changes |
| 8 days side by side, 2 bytes for each | 446 ms, against 299 ms |
| 10 to 50 days side by side, 2 bytes for each | 459–752 ms |
| **64 days side by side, 1 byte for each** | **About 130 ms** |

- **Fewer steps weren't enough.** Eight days at once halved the steps, and 50 cut them to about a fifth, but both moved so much memory that they took longer.
- **Single bytes made the difference.** Times are counted from the soonest arrival at work, so they nearly always fit in a byte. 64 days then fill one cache line, the block of memory that a typical processor loads at once. If arrivals are over four hours apart, the engine makes a second pass for the later ones.
- **Lists by minute helped too.** Keeping the trains due each minute together, instead of linking them across memory, took the time from 168 to 137 ms.
- **Smaller passes were slower.** An early version took 165 ms with 64 days a pass, 220 with 32 and 235 with 16.

Two other ideas weren't tried. Sharing the days between two workers would need a second copy of the engine, at about 110 MB. Showing a quick estimate first would make the figures change on screen.

## Results

A whole search in WebAssembly:

| Journey | Before | After |
| --- | ---: | ---: |
| To work, with buses | 415 ms | 166 ms |
| Home, with buses | 322 ms | 168 ms |
| To work, by rail | 98 ms | 27 ms |
| Home, by rail | 69 ms | 28 ms |
| To work with buses, up to two changes | 343 ms | 190 ms |
| To work with buses, up to one change | 147 ms | 66 ms |

- **On the website, a new workplace took 287 ms instead of 555**, with buses and `Bad day`. About 100 ms of that is the page and the map, which didn't change.
- **The times are identical.** 144 varied searches gave the same scheduled, typical and bad-day minutes for all 6.2 million area results.
- **Memory didn't grow after a mix of searches.** The engine held 70 MB after these instead of 75. Someone who starts with a limit of two changes needs up to 18 MB more, at 75 MB instead of 57, which is still no more than others use.

**SIMD is essential.** These instructions work on 16 bytes at once. Without them, the new version took 914 ms to work with buses, against 456 ms for the old one in the same run.

## What This Doesn't Show

- **Phones weren't timed.** They should gain too, but a smaller cache or slower memory could change by how much.
- **Older browsers lose the real map.** Without SIMD the engine can't start, so they show the demo. How many visitors that affects isn't known.
- **More days might now be worth it.** A rail search could use 128 days in the same two passes as 100. That would change the figures, so it wasn't done here.

The ideas that lost aren't in this repository, as nothing uses them.
