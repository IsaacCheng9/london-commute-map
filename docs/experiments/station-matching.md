# Should the Workplace Search Remember Station Names?

**No. It made searches after the first about 12 times as fast, but that saved only 0.7 ms per keystroke.** Nobody would notice, so it wasn't worth another cache to keep correct. Measured on 1 January 2027.

## The Question

Every keystroke in the workplace box [compares what was typed](../../web/src/ui/search/places.ts) with about 950 stations and office areas. Each time, it [tidies every name again](../../web/src/ui/search/stationNames.ts): it writes short forms in full, and drops punctuation and words like 'DLR'. Would it help to do that once and remember the result?

## The Test

- A version that kept the tidied spellings of each place after the first search, and checked that its names hadn't changed since
- 949 station names from the live timetable of 31 December 2026, and the seven office areas with their other names, which merge into 951 places
- Every step of typing eight searches, such as 'Oxford Circus', 'Kings X' and the misspelt 'Paddnigton', which makes 99 searches
- Node on an Apple M5 Max, with the two versions taking turns to go first. Each figure is the middle of 15 rounds, after three to warm up.
- 'First' below is a search for 'B' on a newly made list of places, and 'Later' is the average of the 99 searches on that list

## Results

| Time for one search | Before | After |
| --- | ---: | ---: |
| First | 0.81 ms | 0.59 ms |
| Later | 0.76 ms | 0.06 ms |

Two other runs gave nearly the same times. All 7,141 searches compared, including every step of typing each name, gave identical suggestions in the same order.

A screen that refreshes 60 times a second has about 17 ms to show each keystroke, and the search already takes under a twentieth of that. The change added about 55 lines of code, to prepare the names, remember them and check that they were still right.

## What This Doesn't Show

The very first search after opening the page would take longer, as the code hasn't warmed up. Phones weren't timed. One that is five times slower would save about 3.5 ms per keystroke, which is still well within one refresh. The times leave out drawing the suggestions and looking up addresses online.

The faster version isn't in this repository, as nothing uses it.
