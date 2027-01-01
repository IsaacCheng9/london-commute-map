# Should a Line's Trains Be Late Together?

**The published delay figures can't say, so the map is recording live trains to find out.** Until then, its simulated days assume that a line's trains tend to be late together. When that was added, it made bad days longer for trips to work, as intended. Since a later change made catching a train more realistic, it makes them 0.5 to 0.8 minutes shorter on average. Measured on 31 December 2026.

## The Question

The map times each journey on many simulated days, and its 'bad day' is the time that 9 days in 10 beat or match. If every train were late separately, one in a busy service would nearly always be on time, and bad days could look too easy.

[#74](https://github.com/IsaacCheng9/london-commute-map/pull/74) set out to fix that by linking trains that share the same delay figures, such as those on a Tube line, so that they tend to be late on the same days. It gave the example of a busy bus road, where a bad day added 4 minutes although a single bus would be 7 late. The strength of the link runs from 0 (separate) to 1 (all equally unlucky). It was set to 0.75, and the pull request doesn't say why.

## The Test

- Today's engine with the link at five strengths, and the engine from #74 with and without it
- The live timetables and delay figures of 31 December 2026
- Trips to Bank, King's Cross, Canary Wharf, Oxford Circus, Waterloo and Stratford by 09:00, and home from 18:00, on a weekday
- For the first table, 3,000 simulated days by rail, tram and boat, and 1,500 with buses, in three separate runs. For the second, 1,500 to 3,000 days.

In both tables, the averages of separate runs differed by at most 0.15 minutes, so luck doesn't explain the results. All figures below are new, and unless they say otherwise, they are averages over every area within 30 minutes' walk of a station or stop.

## Results

| Minutes that a bad day adds | 0 | 0.25 | 0.5 | **0.75 (now)** | 1 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Rail, to work | 8.7 | 8.6 | 8.4 | **8.2** | 7.2 |
| Rail, home | 15.3 | 15.1 | 14.9 | **14.6** | 13.1 |
| With buses, to work | 9.5 | 9.4 | 9.2 | **9.0** | 8.0 |
| With buses, home | 15.6 | 15.4 | 15.2 | **14.8** | 13.2 |

The link shortened bad days for all six workplaces, both ways. For 7 to 10% of areas it took off 2 minutes or more, and it added that much for under 1%. The map itself uses only 100 days by rail, where luck alone moves one area's bad day by about a minute.

By rail to work, that held for journeys with one train (6.3 minutes without the link, 5.9 with it) and with four (12.3 and 11.7). It also held whether or not another line was nearly as quick. It made no difference to single trains that run 25 or more times an hour.

## Why It Shortens Bad Days

In the simulation, a late train runs its whole route later. If all of a line's trains are 5 minutes late, they are still as frequent as ever, and the one due 5 minutes before yours turns up just as you do. You lose nothing.

#74's engine missed this for trips to work, because it counted the time from when your first train was due. Since [#182](https://github.com/IsaacCheng9/london-commute-map/pull/182), people set off as planned and take whatever gets them there first, including a late earlier train. A comment in its tests says that frequent buses hide most of a shared delay, but the link stayed.

To check, one more version stopped people catching any train that was due before they reached the stop. The link then lengthened bad days again:

| Minutes that a bad day adds, to work | Separate | Linked (0.75) |
| --- | ---: | ---: |
| **All journeys by rail** | | |
| #74's engine | 7.8 | 8.2 |
| Today's engine | 8.7 | 8.2 |
| Today's engine, if nobody can catch an earlier train running late | 9.3 | 10.3 |
| **347 journeys on one bus, the case behind #74** | | |
| #74's engine | 3.5 | 4.5 |
| Today's engine | 5.3 | 4.9 |
| Today's engine, if nobody can catch an earlier bus running late | 6.3 | 7.2 |

So #74 was right about trips to work at the time. For trips home, the link already shortened bad days in its own engine, from 7.6 minutes to 6.5 by rail. Its test missed that, as no bus on its made-up road ran before the person set off.

Two other explanations didn't hold up. Journeys with changes have more ways to go wrong when delays are separate, but single trains showed the same effect. Spreading good and bad days evenly ([#193](https://github.com/IsaacCheng9/london-commute-map/pull/193)) didn't cause it either, as the engine from just after #182 gave almost the same figures as today's.

## Is It Worth Keeping?

For now, yes. It no longer makes bad days longer, and nothing shows how strong it should be. But nothing shows that real delays are separate either, so removing it would swap one guess for another, and move the average bad day by under a minute.

The recordings can settle it for TfL's trains in two steps:

1. **Check bad days against real trains**, with the [script that already exists](../../etl/README.md#checking-the-maps-bad-days). If the map's are too short, give them longer gaps or slower trains, not just later ones. This can't choose between linked and separate delays, as their results are too close together.
2. **See whether a line's trains really are late on the same days.** If they aren't, remove the link.

## What This Doesn't Show

- **Whether real trains are late together.** The delay figures can't say. Most Tube ones turn a whole line's status into minutes, National Rail ones are averages for each company, and bus ones were set by hand. Only one day of live trains at every station had been recorded, which is far too little.
- **That people can't catch an earlier train running late.** That version was only a test. Real people do catch a late train that is standing there.
- **Links within one route only.** All of London's buses share one set of delays, and so do most of a National Rail company's trains, so the link makes all of them late together. Linking each bus route separately gave the same average for trips to work, 9.0 minutes. We didn't test that for National Rail.

It would be worth another look after about three months of [recorded weekdays](../../recorder/README.md). With one bad day in ten, that gives each line about six, enough to see whether its trains are late on the same days and whether the gaps between them grow. The recordings leave out buses and National Rail, which need their own daily figures.

The test code isn't in this repository, as nothing uses it.
