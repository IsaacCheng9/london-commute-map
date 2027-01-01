# How Many Days Should the Map Simulate?

**100 by rail and 50 with buses, with good and bad days spread evenly.** That is twice as many days as before, no longer drawn at random. The two changes helped about equally, and together they nearly halved the error in the bad-day time. Measured on 31 December 2026.

## The Question

The map's bad-day time is one that 9 in 10 days don't exceed. To find it, the engine makes up delays and cancellations for a number of days and times every journey on each. With only a few days, luck decides too much: one unlucky delay can move an area by several minutes, so two neighbours can swap places for no real reason.

More days even out the luck, but each takes time, and people wait for the result. The map used to simulate 50 random days, or 25 with buses. [#193](https://github.com/IsaacCheng9/london-commute-map/pull/193) doubled both and spread the days evenly, but only gave the error for the two changes together. This test separates them.

| | How each day's delays are chosen |
| --- | --- |
| **Random days** | Every line and train draws its luck afresh each day, so some get too many bad days and others too few |
| **Evenly spread days** | Every line and train gets the same mix of good and bad luck over the whole set of days, in its own random order |

## The Test

- Today's engine with each way of choosing days. The random one is the code from before #193.
- The live timetables and delays of 31 December 2026, by rail, tram and boat, and with buses added
- Journeys to and from four workplaces (Bank, King's Cross, Canary Wharf and Oxford Circus), arriving by 09:00 or leaving at 17:30 on a weekday, with up to 30 minutes' walk at the home end
- Four sets of random numbers for each number of days, the same for every workplace, giving 32 maps for each figure below
- The same maps made with 8,000 random days, to stand in for the right answer

The error below is the root mean square, which gives extra weight to big misses. The average miss is about half as large: 0.8 minutes by rail and 1.2 with buses at the current settings.

The 8,000 days were run as two halves, which differed from each other by 0.7 minutes on this measure. That puts their average about 0.3 to 0.4 minutes out, which makes the 400-day figures read slightly high, by less than 0.1. A map made with 4,000 evenly spread days was about as close to each half (0.6 to 0.8), so both methods aim at the same answer.

## Results

Error in the bad-day time, in minutes, with the map's current settings in bold:

| Days | Rail, random | Rail, evenly spread | With buses, random | With buses, evenly spread |
| ---: | ---: | ---: | ---: | ---: |
| 25 | 4.6 | 3.4 | 4.3 | 3.2 |
| 50 | 3.4 | 2.3 | 3.2 | **2.2** |
| 100 | 2.5 | **1.6** | 2.4 | 1.6 |
| 200 | 1.8 | 1.2 | 1.7 | 1.2 |
| 400 | 1.3 | 0.9 | 1.2 | 0.9 |

- **Spreading the days evenly cut the error by about a quarter to a third.** An evenly spread set did about as well as twice as many random days.
- **Doubling the days cut it by about the same.** Halving the error takes about four times as many.
- **Both together nearly halved it**, from 3.4 to 1.6 minutes by rail and from 4.3 to 2.2 with buses. #193 reported 3.4 to 1.8 and 4.3 to 2.5 on the data of the time. With only four sets of random numbers, these cuts could be a few points out: a repeat with other numbers gave 46% by rail and 43% with buses, instead of 51% and 48%.

Areas at least 5 minutes out fell from 9% to 2% by rail, and from 13% to 4% with buses.

Time for a new map with evenly spread days, across the four workplaces and both directions:

| Days | Rail | With buses |
| ---: | ---: | ---: |
| 25 | 0.03–0.05 s | 0.3–0.4 s |
| 50 | 0.06–0.10 s | **0.5–0.8 s** |
| 100 | **0.11–0.18 s** | 0.9–1.5 s |
| 200 | 0.2–0.4 s | 1.5–2.9 s |
| 400 | 0.4–0.7 s | 3.1–5.1 s |

Random days were no quicker. This is the engine as the website runs it, in WebAssembly, but in Node on an Apple M5 Max. Each time is the fastest of three runs, or fewer for 200 and 400 days with buses. The computer was very busy, so an idle one would be quicker.

## Why Stop There?

**With buses, 50 is a sensible limit.** Another 50 days would take off about 0.6 minutes of error, but add 0.4 to 0.7 seconds to a new map.

**By rail, it's less clear.** Another 100 days would take off about 0.4 minutes and add 0.1 to 0.2 seconds. #193 doesn't say why it stopped at 100, and 200 would be reasonable too. Buses are on by default, though, so the figure with buses matters more.

## What This Doesn't Show

- **Whether the bad days are realistic.** This is only the error from luck in the simulation. If the delays it starts from are wrong, more days give a steadier wrong answer.
- **How often the map changes.** It uses the same random numbers every time, so its errors stay put until the data changes.
- **Slower devices.** A phone would take longer, which makes extra days cost more.

A small part of the error isn't luck. On average, the bad-day time came out about 0.4 minutes too low with 50 days and 0.2 with 100, because the 45th of only 50 days tends to fall slightly short of the true 9 in 10.

It would be worth another look if the way the engine makes up delays changed, or now that it [times several days at once](delayed-days-together.md). That came after these timings, and makes extra days cheaper.
