# Would Range RAPTOR Make the Map Faster?

**No. It took 3 to 6 times as long, so the engine kept its connection scan.** Measured on 31 December 2026.

## The Question

The engine first used [RAPTOR](https://www.microsoft.com/en-us/research/publication/round-based-public-transit-routing/), a well-known way to search timetables. That version found the last train that gets you to work on time, which isn't always the shortest journey: leaving a few minutes earlier can mean a much faster train. [#182](https://github.com/IsaacCheng9/london-commute-map/pull/182) replaced it with a connection scan, which can compare every journey that arrives in the half hour before work starts.

A version called range RAPTOR can do that too, and wasn't tested at the time. This is that test.

| | How it finds the way to work |
| --- | --- |
| **Connection scan** | Goes through every train once, from the last to the first, noting how soon each stop can reach work |
| **Range RAPTOR** | Takes each minute that you could arrive, earliest first, and follows lines back from work to see where you could have left later. It keeps what it learnt from the minutes before |

## Where the Time Goes

The engine plans every journey once from the timetable, then times it again on 100 simulated days with delays and cancellations, or 50 with buses. Planning takes only 3 to 5% of a rail search and 6 to 8% with buses, so range RAPTOR would have to be quicker at the simulated days to make a real difference. That's the part tested here.

## The Test

- A prototype of range RAPTOR in Rust, run in turn with the engine's own search on the same simulated days
- The live timetables of 31 December 2026: about 20,000 trips by rail, tram and boat, or 106,000 with buses
- Journeys to six workplaces (Bank, King's Cross, Canary Wharf, Oxford Circus, Waterloo and Stratford) by 09:00 on a weekday, with any number of changes
- Native code on one core of an Apple M5 Max, over 100 days by rail and 50 with buses. Each day counts the fastest of three runs, or two with buses, as other work was running

The prototype got every shortcut that was easy to give it. It skips the same trains and stops as the engine, never follows a train twice from the same place, and keeps its times packed together in memory.

## Results

Each range covers the six workplaces:

| Time for one simulated day | Connection scan | Range RAPTOR | Times as long |
| --- | ---: | ---: | ---: |
| Rail, tram and boat | 0.8–1.1 ms | 3.5–6.3 ms | 4.3–6.2 |
| With buses | 7.0–9.4 ms | 21.7–38.7 ms | 3.1–4.2 |

For a whole search, that would mean about 0.3 to 0.7 seconds instead of 0.1 by rail, and 1.2 to 2 seconds instead of 0.5 with buses.

With no delays, both gave the same time for every stop. With delays, they matched for 99.1 to 99.9% of stops, and range RAPTOR was later for the rest. It assumes that trains on a line stay in order, so it can miss one that overtakes another.

## Why It's Slower Here

- **It repeats work.** It goes back to the same lines for many arrival minutes. In one simulated day by rail it looked at a stop on a line 0.8 to 1.7 million times, while the scan goes through about 80,000 stops made by trains.
- **The map needs every area.** RAPTOR does well on a trip between two places, where it can ignore most trains. Here, almost every train matters to someone.
- **Going in order is quick.** The scan reads one sorted list from start to end, which suits a processor better than jumping between lines.

Published tests point the same way. In [the connection scan paper](https://arxiv.org/pdf/1703.05997) (Table 7), finding journeys between one stop and every other in London took 0.21 seconds with a connection scan and 0.97 with range RAPTOR. Both also looked for journeys with fewer changes.

## What This Doesn't Show

- **WebAssembly wasn't timed.** The website runs the engine that way, which is slower for both. A gap this size is unlikely to turn around.
- **The prototype could be faster.** It has had far less tuning than the engine, though more is unlikely to make up a factor of three.
- **Trips home and limits on changes weren't tested.**

It would be worth another look if the map only needed a few areas at a time, or stopped simulating delays.

The prototype isn't in this repository, as nothing uses it.
