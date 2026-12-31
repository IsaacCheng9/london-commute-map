# Would Range RAPTOR Make the Map Faster?

**No. It took about twice as long, so the engine kept its connection scan.** Measured on 31 December 2026.

## The Question

The engine first used [RAPTOR](https://www.microsoft.com/en-us/research/publication/round-based-public-transit-routing/), a well-known way to search timetables. That version found the last train that gets you to work on time, which isn't always the shortest journey: leaving a few minutes earlier can mean a much faster train. [#182](https://github.com/IsaacCheng9/london-commute-map/pull/182) replaced it with a connection scan, which can compare every journey that arrives in the half hour before work starts.

A version called range RAPTOR can do that too, and wasn't tested at the time. This is that test.

| | How it finds the way to work |
| --- | --- |
| **Connection scan** | Goes through every train once, from the last to the first, noting how soon each stop can reach work |
| **Range RAPTOR** | Takes each minute that you could arrive, earliest first, and follows lines back from work to see where you could have left later. It keeps what it learnt from the minutes before |

## Where the Time Goes

The engine plans every journey once from the timetable, then times it again on 100 simulated days with delays and cancellations, or 50 with buses. Planning takes only 3 to 4% of a rail search and 7 to 9% with buses, so range RAPTOR would have to be quicker at the simulated days to make a real difference. That's the part tested here.

## The Test

- A prototype of range RAPTOR in Rust, run in turn with the engine's own search on the same simulated days
- The live timetables of 31 December 2026: about 20,000 trips by rail, tram and boat, or 106,000 with buses
- Journeys to six workplaces (Bank, King's Cross, Canary Wharf, Oxford Circus, Waterloo and Stratford) by 09:00 on a weekday, with any number of changes
- Native code on one core of an Apple M5 Max, over 100 days by rail and 50 with buses. Each day counts the fastest of three runs, or two with buses, as other work was running.

The prototype skips the same trains and stops as the engine, never follows a train twice from the same place, and goes back to a line only when there's another train to catch. Those last two matter: the first version did neither fully, and took 3 to 6 times as long.

## Results

Each range covers the six workplaces:

| Time for one simulated day | Connection scan | Range RAPTOR | Times as long |
| --- | ---: | ---: | ---: |
| Rail, tram and boat | 0.9–1.2 ms | 1.7–2.6 ms | 2.0–2.2 |
| With buses | 6.3–10.4 ms | 12.7–25.0 ms | 2.0–2.4 |

For a whole search, that would mean about 0.2 to 0.3 seconds instead of 0.1 by rail, and 0.7 to 1.3 seconds instead of 0.4 to 0.6 with buses.

With no delays, both gave the same time for every stop. With delays, they matched for 99.1 to 99.9% of stops, and range RAPTOR was later for the rest. It assumes that trains on a line stay in order, so it can miss one that overtakes another.

## Why It's Slower Here

- **It has more to check.** Each time it finds a later train from a stop, it checks every line there for another one to catch. In one simulated day by rail it made 200,000 to 330,000 of those checks, on top of looking at 70,000 to 92,000 stops along the lines. The scan goes through about 80,000 stops, once each.
- **There's little to skip.** The map needs times from every area, so almost every train matters to someone.
- **Going in order is quick.** The scan reads one sorted list from start to end, which suits a processor better than jumping between lines.

Published tests point the same way, though the gap depends on tuning. In [the connection scan paper](https://arxiv.org/pdf/1703.05997), finding the best journeys between one stop and every other in London took 0.97 seconds with range RAPTOR and 0.21 with a connection scan (Table 7). That scan used special processor instructions and a shortcut for walks, which the engine doesn't. Without them it took 0.75 seconds (Table 6).

## What This Doesn't Show

- **WebAssembly wasn't timed.** The website runs the engine that way, which is slower for both. The gap could differ there.
- **The prototype could be faster.** It has had less tuning than the engine, so the real gap may be smaller. It would have to double in speed just to draw level.
- **Trips home and limits on changes weren't tested.**

The prototype isn't in this repository, as nothing uses it.
