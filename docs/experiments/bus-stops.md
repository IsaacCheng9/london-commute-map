# Which Bus Stops Should the Map Include?

**All of them, with nearby stops merged into one.** Keeping every stop separate takes 1.4 to 1.8 times as long, and changes only 3 to 5% of journey times by more than 2 minutes. Decided on 29 December 2026 and measured again on 31 December.

## The Question

London has about 20,000 bus stops, against about 950 stations on the map. Each new workplace means searching the whole timetable in the browser, so buses make every search slower. Could the map leave some out, or simplify them, without giving wrong times?

Merging uses the map's own areas, which are hexagons about 350 m across. The stops in each one count as a single stop at their average position, which leaves about 8,300.

## The First Test

On 29 December 2026, 11 ways of adding buses were compared with having none. These tell the story:

| Version | Bus stops | Search | Areas within 45 minutes | Download |
| --- | ---: | ---: | ---: | ---: |
| No buses | 0 | 14 ms | 3,043 | 0.3 MB |
| Superloop express routes | 229 | 16 ms | 3,063 | 0.4 MB |
| Stops within 10 km of Charing Cross | 2,176 | 118 ms | 3,315 | 2.0 MB |
| Routes about every 10 minutes or better | 5,012 | 156 ms | 3,438 | 2.7 MB |
| **All routes, nearby stops merged** | 8,292 | 244 ms | 3,549 | 4.3 MB |
| All routes, every stop | 19,906 | 338 ms | 3,423 | 4.9 MB |

Searches ran in WebAssembly, as on the website, for journeys to six workplaces by 09:00 on a weekday. Each simulated 50 days of delays and was timed once per workplace, and the table shows the middle time. Areas are averages by the timetable.

The map was much simpler then. It had only the Tube and DLR, an older search method, a fixed walk of 2 or 4 minutes to a bus, and merged stops at the centre of their hexagon.

[#70](https://github.com/IsaacCheng9/london-commute-map/pull/70) chose merged stops because they kept the download small and matched the map's areas. In the test they also seemed to reach the most areas, though #70 doesn't mention that.

## Why Merging Seemed to Reach More

Fewer stops shouldn't reach more areas. Rebuilding both versions from the saved data shows that **the test wasn't fair to separate stops**:

- **Most of the gap came from a limit.** Each area could use only four separate stops, and not always the nearest. Without that limit, separate stops reached 3,527 areas instead of 3,423, against 3,549 when merged.
- **The rest came from free changes.** Merging let people change between any two buses in an area without walking. Allowing that for separate stops too took them to 3,575.

So merging was faster, but it didn't really reach more.

## The Test Today

The main choice was repeated on 31 December 2026 with the current pipeline, engine and live timetables:

- Trains, trams and boats alone, then with merged stops, then with every stop
- Weekday journeys to and from Bank, King's Cross, Canary Wharf, Oxford Circus, Waterloo and Stratford, arriving by 09:00 or leaving from 17:30, with walks from home of up to 30 minutes, the map's default
- WebAssembly in Node.js on an Apple M5 Max, taking turns, with the fastest of at least five runs for each workplace, as other work was running

Each range covers the six workplaces, and areas are averages by the timetable:

| | No buses | Merged stops | Every stop |
| --- | ---: | ---: | ---: |
| Bus stops | 0 | 8,282 | 19,873 |
| Search without delays | 5 ms | 20–22 ms | 30–32 ms |
| Search with 50 simulated days, to work | 59–71 ms | 502–565 ms | 818–934 ms |
| Search with 50 simulated days, home | 45–54 ms | 360–412 ms | 542–601 ms |
| Areas within 45 minutes, to work | 4,528 | 5,166 | 5,175 |
| Areas within 45 minutes, home | 4,717 | 5,542 | 5,556 |
| Extra download for buses | – | 1.7 MB | 2.2 MB |

Merging still saves a lot of time, and no longer seems to reach more areas.

## What Merging Costs

To save time, both versions with buses leave out walks that rarely help. To see what merging costs, merged stops were also compared with every stop and every walk of up to 15 minutes, for areas up to 90 minutes away:

| Journeys with merged stops look | To work | Home |
| --- | ---: | ---: |
| Quicker than with every stop | 9–12% of areas, by 1.5–1.8 min | 11–13%, by 1.6–2.0 min |
| Quicker by 5 minutes or more | 0.4–0.6% | 0.4–1.1% |
| Slower than with every stop | 10–20%, by 1.4–1.9 min | 11–13%, by 1.8–2.1 min |

So merging can make a journey look quicker than it is, but it does the opposite at least as often. Almost all of this comes from moving stops to their average position, which shortens some walks and lengthens others. Free changes matter little now.

## How Far to Walk to a Bus

[#197](https://github.com/IsaacCheng9/london-commute-map/pull/197) later replaced the fixed 2 or 4 minutes with real streets, for up to 15 minutes. These figures are from that change, also on 31 December 2026:

- With the longest walk from home set to 30 minutes, 27–33% of areas got slower and 6–7% got faster, both by about 3 minutes on average
- On 64 journeys, the map went from 7.6 minutes quicker than TfL's planner on average to 6.5
- A search for a new ready-made workplace on the website went from 0.50 to 0.58 seconds

More areas got slower because 2 or 4 minutes was often too short for the real walk. The change was still made, because it follows real streets and is closer to TfL's planner.

## What This Doesn't Show

- **Which version is closer to real journeys.** Merged and separate stops were compared with each other, not with TfL's planner.
- **What merging does to bad days.** Areas were compared by the timetable, without delays.
- **Times on a phone.** They would be longer for every version.

It would be worth another look if searches became much faster. Merging only the closest stops, such as a pair across a road, wasn't tested.

The test code isn't in this repository, as nothing uses it.
