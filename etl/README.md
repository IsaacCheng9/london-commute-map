# Data Pipeline

Python commands that turn public timetables, streets, rents and other open data into the files that the [map](../web/README.md) and its [routing engine](../engine/README.md) read. A full set of files is called a snapshot.

The live map's data is rebuilt every Sunday by [the weekly refresh](#the-weekly-refresh), so you need the commands below only to build a snapshot yourself or to change how one is made.

| Command | What it does | Needs a key |
| --- | --- | --- |
| [`tfl timetable`](#tube-and-dlr-timetables) | Reads TfL's published Tube and DLR timetables | No |
| [`rail timetable`](#national-rail-timetables) | Reads National Rail timetables, as CIF or from gb-transit | No for gb-transit. Yes to download CIF, from the Rail Data Marketplace |
| [`timetable build`](#tube-and-dlr-timetables) | Builds `timetable.bin` and the station list | No |
| [`walks build`](#walking-times) | Builds `h3_walks.bin`, the walking times around each station | No |
| [`delays build`](#delays-and-cancellations) | Builds `delays.bin`, how late trains run and how often they are cancelled | No |
| [`rents prep`](#rents-and-sale-prices) | Downloads and tidies rents, postcodes and sale prices | No |
| [`rents build`](#rents-and-sale-prices) | Builds `rents.bin`, the typical rents and sale prices | No |
| [`crime build`](#street-crime) | Builds `crime.bin`, the street crime rates | No |
| [`neighbourhood build`](#neighbourhood-data) | Builds `neighbourhood.bin` and `places.bin`: council tax, parks, shops, schools, doctors, broadband, green space, air, noise and flood risk | No |
| [`python -m commute_etl.crowding`](#train-crowding) | Rewrites the map's file of how full TfL trains are, once a year | No |
| [`python -m commute_etl.people`](#who-lives-nearby) | Rewrites the map's file of who lives near each area, once per census | No |
| [`snapshot build`](#packaging-and-publishing-snapshots) | Builds and checks a whole snapshot | No |
| [`snapshot publish`](#packaging-and-publishing-snapshots) | Checks a snapshot and uploads it to Cloudflare R2 | Cloudflare R2 |
| [`tfl compact`](#live-tfl-data) | Merges each finished day of live train recordings into two files | Cloudflare R2 |
| [`hsp probe`](#national-rail-performance) | Downloads past National Rail performance for one corridor | Rail Data Marketplace |
| [`hsp backfill`](#national-rail-performance) | Batch-downloads National Rail performance across London corridors and windows | Rail Data Marketplace |

## Setup

Install [`uv`](https://docs.astral.sh/uv/), which also installs Python 3.15, then run:

```bash
cd etl
uv sync
uv run commute-etl --help
```

Run every command below from `etl/`. Add `--help` to any of them to see all its options.

For commands that need a key, copy the example settings and fill in the ones you need. Variables already set in your shell take precedence.

```bash
cp ../.env.example ../.env
```

## Tube and DLR Timetables

Download TfL's timetable archive (about 190 MB):

```bash
mkdir -p ../data/tfl
curl -Lo ../data/tfl/journey-planner-timetables.zip \
  https://tfl.gov.uk/tfl/syndication/feeds/journey-planner-timetables.zip
```

Read the stop times for one ordinary weekday and one ordinary Saturday:

```bash
uv run commute-etl tfl timetable \
  --archive ../data/tfl/journey-planner-timetables.zip \
  --weekday 2027-01-19 \
  --saturday 2027-01-23 \
  --out ../data/tfl/stop_times.parquet
```

- Avoid bank holidays, as their special rules are ignored.
- If a line has two timetables on a date, usually because of engineering works, the command stops and asks for another date.
- The number of trips on each line is printed, so a missing line is easy to spot. The Waterloo & City line doesn't run on Saturdays.
- Times count minutes from midnight at the start of the service day, so 01:00 the next morning is `1500`.

Then build the timetable file and the station list:

```bash
uv run commute-etl timetable build \
  --stop-times ../data/tfl/stop_times.parquet \
  --out ../data/timetable.bin \
  --stations-out ../data/stations.parquet
```

Always build both together, because walking times refer to stations by their position in the list. Pass `--delay-profiles` (written by [`delays build`](#delays-and-cancellations)) to wire each trip to a delay profile, and optionally `--delays` to check every assigned profile ID is in bounds. Only trips running in one of these time windows are kept:

| Window | Trips running between | Mask |
| --- | --- | --- |
| Weekday morning | 06:00 and 10:00 | `1` |
| Late Saturday | 22:30 and 03:00 | `2` |
| Weekday evening | 16:00 and 22:30 | `4` |
| Saturday afternoon | 12:00 and 14:00 | `8` |

The Saturday afternoon window is for quick trips that arrive by 14:00. A journey of over 90 minutes may miss a shorter one that starts before 12:00. Its trips come last in the file, because a trip's random delays depend on its place there, and mixing them in would change the weekday times. It has no delay profiles, as Saturday daytime delays aren't known.

The evening runs until 22:30 so that long journeys home from 19:30 can finish on a bad day. Delays aren't measured after 21:00, so later trains and buses use the same ones as the rest of the evening, which may be worse than they really are.

`snapshot build --rail-gtfs` also writes `timetable_late.bin`, which holds the trains between 22:00 and 04:00 on that weeknight (mask `4`) and that Saturday night (mask `2`), to find [the last train home](../web/README.md#last-train-home).

- It is a separate file because these trains would add to the first download and slow evening searches. The compact copy is about 140 KB with gzip, of which Saturday adds about 30 KB.
- It has the same stations in the same order as `timetable.bin`, so the walking times fit both. It leaves out buses, river buses and delays.
- Trains after midnight count towards the night before, so those of an ordinary Tuesday come partly from Wednesday's timetable.
- It covers one weeknight and one Saturday, so engineering work on those nights shows in it. In a check of seven weeknights, a single night's last train was within 5 minutes of the usual one for about 87% of station pairs, and over 30 minutes out for about 6%, mostly too early.
- Only an ordinary Saturday will do, as weekend engineering work can move a last train by over an hour. The weekly refresh already [passes over Saturdays with too few trains](#from-the-gb-transit-feed). In a check of 14 that it could choose, from three feeds and 11 dates, the last train from Tottenham Court Road was within 5 minutes of the usual one for 92–98% of stations, and over 5 minutes too late for 3% at most.
- On any one Saturday, though, the train shown may not run. It was over 5 minutes too late for about 5% of stations on the other Saturdays that the refresh could choose, and for about 12% on those it passes over, which have more engineering work. These checks cover changes to National Rail, the Elizabeth line and the Overground only, as TfL's timetables had no weekend closures.
- Tube trains that start after about 03:00 are left out, as TfL lists them under Sunday.
- Fridays aren't like Saturdays: the last train differs by over 15 minutes for about 1 station in 8.
- It isn't built when the weekday is a Friday, because the Night Tube makes that night unlike the others, or without `--rail-gtfs`, as other inputs may lack weeknight trains after midnight.

To keep the bus download small, Saturday bus times that the website never asks about are blank: those before 12:00 or after 14:00, and those before 23:30 late at night. A bus stop used only on Saturday afternoons is left out.

All the bus stops in a hexagon count as one, at their average position. [Keeping every stop](../docs/experiments/bus-stops.md) made searches 1.4 to 1.8 times as long, and changed few journeys by more than 2 minutes.

Walks to buses follow real streets for up to 15 minutes: from home, between buses, and between a bus and a train. Keeping every one would make searches much slower, so for each place the file keeps one stop of each route and direction: the nearest between buses, and the quickest by the timetable for a train. This makes about 1% of areas slower, or up to 11% near a few searched workplaces, usually by 1–3 minutes, but by up to an hour for the few that then miss an infrequent bus.

TfL's timetables don't say how long it takes to reach platforms or change trains, so these are estimates:

- Moving between a station entrance and a platform takes 1 minute for sub-surface, DLR, Overground and National Rail platforms, and 2 for deep-level Tube lines and the Elizabeth line. Deep stations with long escalators or lifts take 3 to 5, such as 3 at Old Street, 4 at King's Cross St. Pancras and 5 at Hampstead.
- Changing lines at a station takes 4 minutes by default, or 5–6 minutes at major interchanges (such as Bank, King's Cross St. Pancras and Waterloo).
- Snapshots built with the [gb-transit feed](#national-rail-timetables) use longer times for trains, based on each station's [official change time](#change-times-for-trains).
- The Circle, District, Hammersmith & City and Metropolitan lines share platforms, so changing between them takes no extra time.
- Stations up to 500 m apart are linked on foot. The walk assumes 4.8 km/h over 1.3 times the straight-line distance, plus the platform access time when entering or leaving or 4 minutes when changing trains.

## National Rail Timetables

Convert a National Rail CIF `.zip` archive or loose `.MCA` file into the same `stop_times.parquet` layout as `tfl timetable`:

```bash
uv run commute-etl rail timetable \
  --archive ../data/rail/ttisf.zip \
  --weekday 2027-01-19 \
  --saturday 2027-01-23 \
  --merge-with ../data/tfl/stop_times.parquet \
  --out ../data/stop_times_all.parquet
```

- `--msn` names the station list (`.MSN`) if it isn't in the archive or beside the file.
- `--merge-with` adds the trains to an existing file, such as TfL's, ready for `timetable build`.
- Only stops from 50.7 to 52.3 latitude and -1.4 to 1.0 longitude are kept, unless you pass `--no-bbox`.

### From the gb-transit Feed

[gb-transit](https://github.com/planarnetwork/gb-transit) converts the same timetable to GTFS on most nights, without registration. Its `gtfs-national-rail-only.zip` covers the Elizabeth line, London Overground and National Rail. Add `--gtfs` to read it:

```bash
uv run commute-etl rail timetable --gtfs \
  --archive ../data/rail/gtfs-national-rail-only.zip \
  --weekday 2027-01-19 \
  --saturday 2027-02-13 \
  --merge-with ../data/tfl/stop_times.parquet \
  --out ../data/stop_times_all.parquet
```

> [!IMPORTANT]
> The feed is under the Rail Settlement Plan data licence. Credit Rail Delivery Group and gb-transit in anything you publish from it.

- Only stations within 60 km of Charing Cross are kept, which takes in towns such as Reading, Luton, Stevenage, Chelmsford and Southend. Trains that go further are cut at the last station inside that area.
- Southeastern's high-speed trains to and from St Pancras cost more than normal ones, so the website can search with or without them. The files hold each one twice: the whole train, on a line called `Southeastern High Speed`, and the part within Kent, where it costs the normal fare. For example, people who avoid them can still ride one from Gravesend to Rochester.
  - `trip_window_mask` says which searches can use each version ([values](../engine/README.md#timetablebin)). Older versions of the website go on leaving the dearer part out.
  - Their delays are the average for all of Southeastern, because no figures are published for these trains alone. The real ones may differ, as these trains use their own line as far as Ebbsfleet.
  - The walk between their platforms and the Tube station at King's Cross St Pancras is 8 minutes, as in TfL's planner.
- With `--merge-with`, a station within 500 m of a TfL station of the same name becomes part of it. Canary Wharf stays separate, because the Elizabeth line station is a six-minute walk from the Tube.
- Stops that only pick up or only set down keep that rule. Passengers can stay aboard trains that split or join.
- Dates outside the period in the feed's `feed_info.txt` are rejected, because it lists only some of their trains.
- Replacement buses are left out. The feed does not mark bank holidays, so choose dates that avoid them and engineering work.

To add the feed to a whole snapshot, pass `--rail-gtfs <zip>` to `snapshot build`, or `--rail-gtfs latest` to [`scripts/refresh_snapshot.py`](../scripts/refresh_snapshot.py). Both commands leave rail out unless you ask for it, and the weekly refresh asks for it ([how to turn it off](../docs/hosting.md#turn-trains-off)). The refresh script also:

- checks each download against its published checksum, which it must have, and rejects feeds that are far too large, take over five minutes to arrive, or have too few trains
- sends `GITHUB_TOKEN`, if set, when it asks GitHub for the list of releases, because GitHub limits anonymous requests from shared addresses
- tries the three newest releases, then the last good copy in `--rail-gtfs-cache <zip>`, and otherwise stops without publishing
- considers only weekdays and Saturdays with at least 95% of the trains on the feed's busiest one, both across the map and within London (counting Saturday afternoons and late evenings separately), then applies its usual checks on TfL lines. It rejects `--weekday` and `--saturday` dates that fall short.
- never copies the feed to R2

Trains bring many more areas within reach, most of them outside London. The weekly refresh builds rents, crime and neighbourhood data for whatever the new timetable reaches. If one of those fails and it keeps the live copy, areas missing from that copy have no figures until the next refresh that works.

### Change Times for Trains

The feed's `transfers.txt` gives the rail industry's minimum change time for each station, such as 4 minutes at Bromley South, 10 at Clapham Junction and 15 at Victoria. `snapshot build --rail-gtfs` uses it as follows; the first and last rules are estimates:

- Walking between the street and a train takes a third of the change time, from 2 minutes at most stations to 4 at the main termini, or the usual platform time above if that is longer. That is close to the times in TfL's planner.
- Changing between two trains takes the official time, from 4 minutes up to 10. The 15 minutes at the main termini includes slack that commuters do not need.
- Canary Wharf's Elizabeth line station uses the usual 5 minutes. Its official time is 11, which probably includes the walk to the Tube station. The feed does not say so, but the map adds that walk itself, so using 11 would count it twice.
- Changing between a train and the Tube takes at least the walk out of one plus the walk into the other. So does changing between nearby stations where either end is a train, with the street walk added.

The routing engine allows only 1 minute between trains at one stop, so each National Rail operator has two stops at a station: trains arrive at one and leave from the other. Changing means walking between them, and staying on board costs nothing. The Elizabeth line and each Overground line keep one stop, so changing between two trains on the same line still takes 1 minute.

## Walking Times

Download the streets of Greater London (about 130 MB) and any surrounding counties you need (such as Hertfordshire), then work out how far you can walk from each station:

```bash
mkdir -p ../data/osm
curl -Lo ../data/osm/greater-london-latest.osm.pbf \
  https://download.geofabrik.de/europe/united-kingdom/england/greater-london-latest.osm.pbf
curl -Lo ../data/osm/hertfordshire-latest.osm.pbf \
  https://download.geofabrik.de/europe/united-kingdom/england/hertfordshire-latest.osm.pbf
uv run commute-etl walks build \
  --osm ../data/osm/greater-london-latest.osm.pbf \
  --osm ../data/osm/hertfordshire-latest.osm.pbf \
  --stations ../data/stations.parquet \
  --out ../data/h3_walks.bin
```

- Repeat `--osm` to merge Greater London with Home Counties Geofabrik extracts (such as Hertfordshire, Surrey, Kent, Essex or Berkshire) without duplicating edges across borders.
- Each hexagon gets the walk from its typical (median) street, to stand for a typical home there. Only streets that homes usually front count, such as residential and main roads, because footpaths, tracks and service roads often cross parks and depots. A hexagon with fewer than three mapped points on such streets uses all of its paths.
- Streets beyond the time limit count towards the median, so a hexagon is left out when most of its streets are too far away.
- The walk in a station's own hexagon is its typical street too, so it can be longer than a neighbour's. The hexagon with the shortest walk is therefore not always the one a station is in, and `snapshot build` lists each station's own hexagon as `stationAreas` in `manifest.json` for the website to place it. Deploy the website before publishing such a snapshot. An older website still works, but draws about 1 in 4 stations one hexagon away from their own.
- Walks use a trunk road if OpenStreetMap says it has a pavement, or if its limit is 40 mph or less and nothing is said about one. Of the 40 mph roads that say either way, three in four have one, but only one in ten 60 mph roads do. Faster roads and motorways need a tag that allows walking, and roads marked `foot=no`, or `motorroad` unless `foot=yes`, are left out. Trunk roads over 30 mph don't count as streets that homes front.
- Walks start from the nearest connected street, because many platforms are mapped as paths that lead nowhere. If no connected street is in range, they start from the nearest path of any kind.
- Every area in reach of a London station is kept. Elsewhere, an area is kept only if at least three of it and its six neighbours have a residential street, which leaves out open country. Each station's own area always stays.
- Stations outside the supplied extracts, such as Amersham or Epping when using Greater London alone, only cover the hexagon they are in; the summary counts them as 'unsnapped'.
- `--max-walk-mins` (default and maximum 45 for walking or 30 with `--mode cycle`), `--walk-speed-kmh` (default `4.8`) and `--max-snap-m` (default `300`) adjust the walks.
- `--parquet-out` also writes a readable copy.
- `--stations` accepts any CSV or Parquet file with `station_id`, `lat`, `lon` and, optionally, `name`. IDs must count up from 0 without gaps.

## Driving Times

`snapshot build --build-drives` estimates the drive to each station outside London, and writes it to `h3_drives.bin` in the same format as `h3_walks.bin`. A time of 12 minutes means 7 of driving, and 5 to park and walk in. [`drives.py`](src/commute_etl/drives.py) and [`roads.py`](src/commute_etl/roads.py) hold the rules.

- **Times** run from 5 to 20 minutes, so at most 15 of driving. As with walking, each hexagon gets the time from its typical street, and open country is left out.
- **Stations** need a car park mapped in OpenStreetMap within 150 m, as 273 of the 314 outside London do. Private and on-street parking don't count, and parking for customers only counts within 50 m, because further away it mostly belongs to shops and pubs. Other stations have no rows. The map can't tell whether a car park is full.
- **Roads** include trunk roads and motorways. Private roads, those closed to cars or only for buses, and toll bridges and tunnels such as the Dartford Crossing are left out, and one-way streets are followed. Times are for the drive from home, and the website uses them for the drive back too, as it does with cycling.
- **Speeds** are averages for weekdays from 07:00 to 10:00, and include waits at junctions. Main roads follow their speed limit: 25 km/h where it is 30 mph and 39 km/h where it is 40 mph. Those two are fitted to the DfT's [2025 speeds on 233 A roads](https://www.gov.uk/government/statistical-data-sets/average-speed-delay-and-reliability-of-travel-times-cgn) around London (table CGN0503e), less 5% as its peak speeds are that much lower than its all-day ones. The values for 20, 50, 60 and 70 mph were smoothed by hand, because few of those roads have one limit throughout. Motorways (84 km/h) use the 2019 average in its [Journey Time Statistics](https://www.gov.uk/government/publications/journey-time-statistics-guidance), and small roads are guided by the averages there. A road with no mapped limit counts as 30 mph beside homes and 60 mph elsewhere.
- **Not covered**: banned turns, waits at a particular junction, traffic on the day, bollards part-way along a street, and charges on other roads, such as airport drop-off fees. A few times include crossing a large car park.

The times were checked against the DfT's own [morning peak car times](https://www.gov.uk/government/statistical-data-sets/journey-time-statistics-data-tables-jts) to 12 stations (table JTS0926, for 2015), which use speeds measured by satnavs. We didn't adjust our speeds to match them, though the averages for small roads come from the same statistics. Over 535 pairs of a station and a small area, ours average 0.1 minutes longer, and 97% are within 3 minutes. Both sets of DfT figures are under the Open Government Licence.

## Delays and Cancellations

Build `delays.bin` from any of TfL's performance exports, National Rail's Historical Service Performance (HSP) figures and recordings of live TfL trains:

```bash
uv run commute-etl delays build \
  --tfl-service-status ../data/tfl/service_status \
  --tfl-operated ../data/tfl/service_operated.csv \
  --ejt ../data/tfl/ejt.csv \
  --hsp ../data/hsp/service_metrics \
  --tfl-statuses ../data/tfl/statuses \
  --tfl-arrivals ../data/tfl/arrivals \
  --out ../data/delays.bin \
  --profiles-out ../data/delay_profiles.parquet
```

| Option | Takes |
| --- | --- |
| `--tfl-service-status` | TfL Trains Service Status Messages, as a CSV or Parquet file or folder |
| `--tfl-operated` | TfL Service Operated %, as a long or wide CSV or Parquet table |
| `--ejt` | TfL Excess Journey Time or Lost Customer Hours, as a CSV or Parquet table |
| `--hsp` | A Parquet file or folder from [`hsp probe` or `hsp backfill`](#national-rail-performance) |
| `--tfl-statuses`, `--tfl-arrivals` | A Parquet file or folder of daily recordings |

- For each line and time of day, live recordings win once there are at least `--min-live-samples` (default `50`). HSP supplies National Rail companies with at least `--min-hsp-services` matched services (default `30`).
- Without those, `--tfl-service-status` beats `--ejt`. `--tfl-operated` sets the lowest cancellation rate for the first, or is used alone for lines with neither, such as the DLR.
- `--profiles-out` writes a `.parquet` or `.json` table for `timetable build --delay-profiles`.
- `snapshot build`, but not `delays build`, gives trains from the gb-transit feed that have none of the data above their company's average from the Office of Rail and Road (ORR). It covers [punctuality within 1, 3 and 15 minutes and cancellations](https://dataportal.orr.gov.uk/statistics/performance/passenger-rail-performance/) (Tables 3133 and 3123) for the year to September 2026. These averages cover the company's whole network and every time of day, not one line, station or train. ORR updates them each quarter; copy new figures into `_ORR_PERFORMANCE` in `delays.py`.

## Rents and Sale Prices

This combines rents from the Office for National Statistics (ONS) with sale prices from HM Land Registry.

### In the Weekly Refresh

`scripts/refresh_snapshot.py --build-rents` builds `rents.bin` for the areas it has just mapped, from the newest release of each source:

| Source | How it finds the newest | Download |
| --- | --- | ---: |
| ONS private rents | The workbook already downloaded for [rent changes](#borough-and-district-rent-changes) | None extra |
| ONS postcodes | The file already found for [neighbourhood data](#newest-postcodes-and-school-ratings), so it needs `--neighbourhood-onspd` | None extra |
| HM Land Registry sold prices | One file for each year at a fixed address, replaced monthly | 280 to 500 MB |

- Sold prices cover 22 months, ending in the month of the latest sale. For example, sales up to 30 October 2026 start on 1 January 2025. In January, when the new year's file is missing or empty, the window ends in the year before.
- The step takes about 20 seconds plus the download, and uses about 0.7 GB of memory in a process of its own, which ends before the map is built.
- It keeps the published rents, logs a warning and says so in the run summary if a source is missing, damaged or older than the published one. It does the same if there are under 250,000 sales, if over 5% of areas lose a figure, or if typical figures move by more than about a fifth.

### By Hand

You only need this for other areas, dates or sources. `rents prep` turns ONS rent workbooks, the ONS Postcode Directory (ONSPD) and HM Land Registry's Price Paid Data into tidy Parquet tables:

```bash
uv run commute-etl rents prep \
  --ons-url "https://www.ons.gov.uk/..." \
  --onspd-raw ../data/raw/ONSPD.zip \
  --ppd-raw ../data/raw/pp-2026.csv \
  --since-date 2025-01-01 \
  --raw-dir ../data/raw \
  --out-dir ../data/housing
```

- Pass local files via `--ons-raw`, `--onspd-raw` and `--ppd-raw`, or download them with `--ons-url`, `--onspd-url` and `--ppd-url` (cached in `--raw-dir`, re-downloaded with `--force`).
- HM Land Registry publishes a file for each year. To cover more than one, join them first, such as with `cat pp-2025.csv pp-2026.csv > pp-2025-2026.csv`.
- `--out-dir` writes `postcodes.parquet`, `ons_rents.parquet` and `ppd.parquet` (or override individual paths with `--onspd-out`, `--ons-out` and `--ppd-out`).
- `--ons-sheet` and `--rent-column` override workbook detection when needed; `--bbox` sets the ONSPD WGS84 bounding box (default `50.9,-1.1,52.1,0.8`, about 60 km around Charing Cross); `--since-date`, `--postcodes` and `--postcode-prefix` filter PPD rows.

Then work out the typical figures for each hexagon:

```bash
uv run commute-etl rents build \
  --postcodes ../data/housing/postcodes.parquet \
  --ons-rents ../data/housing/ons_rents.parquet \
  --ppd ../data/housing/ppd.parquet \
  --since-date 2025-01-01 \
  --min-ppd-sales 3 \
  --hex-filter ../data/h3_walks.bin \
  --out ../data/rents.bin \
  --parquet-out ../data/rents.parquet
```

`--hex-filter` limits the file to those areas. For a map with cycling or buses, pass `--postcodes`, `--ons-rents` and `--ppd` to `snapshot build` instead, which covers every area on it. To publish a file you built yourself, pass it to `refresh_snapshot.py` with `--rents-bin` in place of `--build-rents`; the next weekly refresh replaces it.

Where a small area has no rent, or fewer sales than `--min-ppd-sales`, the figure for a larger area is used instead. Census areas go from LSOA (about 1,500 people) to MSOA (about 8,000) to local authority (LAD).

<details>
<summary>Input file requirements</summary>

Pass `--ons-rents`, `--ppd` or both. Every table can be CSV or Parquet, and column names ignore case. [`rents.py`](src/commute_etl/rents.py) lists the other column names it accepts.

| Input | Needs | Notes |
| --- | --- | --- |
| `--postcodes` | `postcode`, `lat`, `lon`, `lsoa21cd` | One row per postcode, keeping the first of any repeats. `msoa21cd` and `ladcd` are optional, and allow the larger areas above |
| `--ons-rents` | `median_rent_gbp` and `area_code`, in pounds a month | The table from `rents prep`, not the ONS workbook. `median_rent_1bed_gbp`, `median_rent_2bed_gbp` and `median_rent_3bed_gbp` are optional |
| `--ppd` | `Price`, `Postcode` | HM Land Registry's own file without headings also works. `Date of Transfer` is needed with `--since-date`, which includes that day |
| `--hex-filter` | An `LCMW` or `LCMR` file, or a table with `hex_h3` | Cells must be H3 resolution 9, as decimal numbers or hexadecimal text |

- Area codes must be from the same census year as those in the postcode table.
- Each number of bedrooms falls back to larger areas separately. Hidden rents, such as `[c]` or `..`, and zeros count as missing.
- Only standard sales (category A) count, and deleted records are left out, if the file has those columns.
- If either output can't be written, neither existing file is replaced.

Each hexagon also records the number of sales and the latest sale date (days since `1970-01-01`) behind its price, both up to `65535`, or `0` if there is no price. Prices from larger areas are weighted by postcode count, as rents are, while the sales of each larger area count once.

</details>

### Borough and District Rent Changes

`snapshot build --build-rent-trends` and `scripts/refresh_snapshot.py` download the newest ONS [Price Index of Private Rents](https://www.ons.gov.uk/economy/inflationandpriceindices/datasets/priceindexofprivaterentsukmonthlypricestatistics) workbook (about 19 MB, no key needed) and add about 100 bytes for each council on the map to `manifest.json`:

```json
"rentTrends": {
  "month": "2026-11",
  "boroughs": { "Camden": { "oneYearPct": 3.871, "fiveYearPct": 39.089 } }
}
```

- London boroughs are matched by ONS code, then by name, and other councils by code. They are stored under the names `neighbourhood.bin` uses, so the website needs `--neighbourhood-onspd` data to show them.
- A council missing the newest month, or the same month one or five years earlier, is left out. ONS doesn't publish the City of London.
- Fewer than 25 London boroughs counts as a failed download, because the file's layout has probably changed

## Street Crime

Build `crime.bin` from each police force's street crime records on `data.police.uk`, divided by the residents counted in the 2021 Census:

```bash
uv run commute-etl crime build \
  --walks ../data/h3_walks.bin \
  --buses-walks ../data/h3_walks_buses.bin \
  --cache-dir ../.cache/crime \
  --out ../data/crime.bin
```

- By default, the command reads only the parts it needs of the 1.7 GB national archive, about 150 MB: three months from every force, and the latest `--months` (default `12`) from forces on the map. `--cache-dir` keeps them. `--police-source` also takes a local `.zip`, `.csv` or folder of CSVs.
- `--population-source` downloads Census table TS001, or reads a local `.zip`, `.csv` or `.parquet` file.
- An area with no recorded street crime uses the nearest census area (LSOA) within 1 km.

`LCMC` v1 has a 16-byte header (`<4sHHIHH`), then 22 bytes for each H3 cell in ascending order:

- The yearly rate per 1,000 residents of crimes that matter most to residents, the rate for all crime, and four rates that make up the first: violence and weapons; anti-social behaviour, public order and criminal damage; burglary and robbery; and vehicle crime
- How it compares with London, from `1` to `100`, or `0` for no data
- A `Busy area` flag, set when at least 40% of crimes are of other kinds, the residential rate is at least 250 per 1,000, or fewer than 500 residents were matched

Forces outside London follow the areas in the map rather than a fixed list:

- **Which forces:** the three newest files show which force records most crime in each district, so one poor or unreadable file doesn't hide a force. A force is used if any of its crimes there fall in an area on the map.
- **One force per district:** neighbouring forces record a few crimes in each other's districts, so only a district's own force counts. If that force publishes nothing, the district has no figure instead of a very low one, though an area with no recorded crime can still show the figure of a neighbouring district within 1 km.
- **Missing months:** a month with less than half a force's usual number of crimes is left out, and the rest are scaled up to a full year. A force with less than three quarters of the months is left out, with a warning in the log.
- **Comparison:** the percentile always compares with London's own figures, inside and outside it, so a town's figures never count towards it. Percentiles can still move by a point when the map gains areas in or right beside London.
- **Edge of London:** an area with crimes recorded in a London LSOA uses London's figures only. An area with no recorded crime uses the nearest LSOA, on either side of the boundary.

## Neighbourhood Data

Build `neighbourhood.bin` and `places.bin` for every area on the map:

```bash
uv run commute-etl neighbourhood build \
  --walks-bin ../data/h3_walks.bin \
  --buses-walks-bin ../data/h3_walks_buses.bin \
  --cycles-walks-bin ../data/h3_cycles.bin \
  --onspd-path ../data/raw/ONSPD.zip \
  --osm-path ../data/osm/greater-london-latest.osm.pbf \
  --ofsted-csv ../data/ofsted/schools.csv \
  --cache-dir ../.cache/neighbourhood \
  --output ../data/neighbourhood.bin \
  --places-output ../data/places.bin
```

| Option | Adds | Default source |
| --- | --- | --- |
| `--onspd-path` | Borough, outcode, and everything below that says it needs postcodes | None |
| `--council-tax-source` | Band D council tax (needs postcodes) | Table 10 from the Ministry of Housing, Communities and Local Government |
| `--broadband-coverage-source`, `--broadband-performance-source` | Share of homes and businesses that can get gigabit, 100 Mbps and 30 Mbps broadband, and typical speed (needs postcodes) | Ofcom Connected Nations for coverage, and none for speed |
| None | [GP surgeries and hospitals](#gps-and-hospitals) (needs postcodes) | NHS |
| `--osm-path` | Parks, [supermarkets, convenience stores](#supermarkets-and-convenience-stores), gyms, [pubs, restaurants and cafés](#pubs-restaurants-and-cafés), and [green space](#green-space) | None |
| `--ofsted-csv` | [Schools by rating and type](#school-ratings-and-types), from a file or web address | None |
| `--no2-source`, `--pm25-source` | Air quality | Defra |
| None | [Noise and flood risk](#noise-and-flood-risk) | A summary in this repository |

- Use the full ONSPD file. `postcodes.parquet` leaves out withdrawn postcodes, and the NHS still lists a few hospitals under one.
- Without `--onspd-path`, schools need coordinates in the Ofsted file.
- `--format-version` (default `8`) can write an older file. A website hides the whole Neighbourhood section when it meets a file newer than it knows, so deploy the website first. A newer website reads every older file.

`LCMN` v8 has a 16-byte header (`<4sHHII`), then 47 bytes for each H3 cell in ascending order, then a UTF-8 string table:

1. **24 bytes from version 1:** borough and outcode (positions in the string table), council tax in pounds, minutes to the nearest large park, supermarket and gym, gigabit coverage in percent, typical download speed in Mbps, and nitrogen dioxide and PM2.5 in tenths of a µg/m³
2. **3 `u8` from version 2:** minutes to the nearest Good or better school, GP and hospital
3. **8 `u8` from version 3:** minutes to the nearest Good or better primary, Good or better secondary, Outstanding school, Outstanding primary, Outstanding secondary, Expected standard or better school, Expected or better primary, and Expected or better secondary
4. **2 `u8` from version 4:** typical noise in decibels and the percentage of land at risk of flooding
5. **1 `u8` from version 5:** minutes to the nearest convenience store. Before this, the supermarket figure was for the nearest shop tagged `shop=supermarket`, whatever its size.
6. **2 `u8` from version 6:** percentages of homes and businesses that can get broadband of 100 Mbps or faster, and of 30 Mbps or faster
7. **3 `u16` from version 7:** counts of pubs and bars, restaurants, and cafés within a 15-minute walk. `65535` means no data, and `0` means there are none.
8. **1 `u8` from version 8:** percentage of the land within a 15-minute walk that is public green space

In the one-byte columns, `255` means no data. For schools and hospitals it means none within 5 km, unless the whole column is `255`, which means the source couldn't answer. For GPs it can also mean that only an unconfirmed branch surgery is nearby. The website says that no hospital is near only if `sources.neighbourhood` in `manifest.json` lists `NHS`, because older files missed some.

### Place Names

`places.bin` says which places the walking times lead to, such as `Clapham Common` for a park 0 minutes away, and the next two nearest of each kind. The website downloads it only when someone opens an area's details or the comparison.

The file lists every place once, with the walking times it counts for, and the website finds the nearest three within 5 km itself, in about a millisecond on a laptop. Each area's three parks are stored instead, because a walk to a park ends at its edge. If none of the nearest three has a name, the nearest named park within 5 km takes the third place. Checking a snapshot looks up the nearest place for every tenth area, and refuses the file if any gives other minutes than `neighbourhood.bin`, or if the two files have different numbers of areas.

- Names of parks, shops and gyms come from the OpenStreetMap `name` tag. If there isn't one, all but parks use `brand`, then `operator`; a park's operator is usually its council, so a park with no name stays unnamed unless it is part of a named one.
- A school also has its phase and the minimum Ofsted rating it meets. Its location is the centre of its postcode unless the Ofsted file gives coordinates.
- An area inside a park gets that park's name. Where parks overlap, one with a name of its own wins.
- A place that is mapped twice is listed once, by these rules, which came from looking at every close pair in December 2026:
  - Two shops, gyms, surgeries or hospitals are one if one's name is the same as or part of the other's, and they are within 150 m, or 50 m for convenience stores, as some chains have two within 80 m. If either has no name, they must be within 25 m, and the unnamed one takes the name of the closest.
  - Two outlines are one park if they belong to one OpenStreetMap entry, or have the same name and middles within 3 km. A field inside a park is part of it if it has no name, or one that contains the park's. An unnamed outline takes the name of the closest park it is one with, but keeps its own location and minutes.
  - Schools are never joined, because Ofsted lists each once and two can share a postcode.
- Names of GP surgeries and hospitals come from the NHS lists, changed from capitals to normal lettering. A few hospital names are corrected in [`nhs.py`](src/commute_etl/nhs.py). Where several share a postcode, one name stands for all of them.

The file is gzipped, because R2 sends binary files uncompressed: about 510 KB, or 1.2 MB unpacked, for London and the towns around it. Unpacked, `LCMP` v3 is little-endian and holds:

1. A 48-byte header (`<4sHHII32s`): magic, version, flags, number of areas, number of places, and the SHA-256 of the `neighbourhood.bin` built with it. Readers must ignore the file if that doesn't match, or if the file's own SHA-256 differs from `placesSha256` in `manifest.json`. The second check catches two builds with the same walking times but different names, such as after a school is renamed.
2. The nearest three parks to each area, nearest first, as `u16` positions in the table, where `1` is the first place and `0` means none. Then the minutes to each as a `u8`, in the same order. Areas follow the order of `neighbourhood.bin`.
3. The table of places: `i32` latitudes and then longitudes in units of 0.0000001 degrees, which is OpenStreetMap's own precision, a `u8` detail each (for schools, the minimum rating plus 4 times the phase), a `u16` each with a bit for every walking time that the place counts for, by position in `PLACE_COLUMNS` in [`places.py`](src/commute_etl/places.py), and names as a `u8` byte length followed by UTF-8. Of several places at one point, the first counts as the nearest.

Versions 1 and 2 only name the nearest place. They have a `u16` column for each walking time instead of the parks (version 1 has no convenience stores), units of 0.00001 degrees, and no bits. The website still reads them.

### Supermarkets and Convenience Stores

OpenStreetMap tags many small shops as supermarkets, so `shop_kind` in [`neighbourhood.py`](src/commute_etl/neighbourhood.py) goes by the chain. For example, a Tesco Superstore is a supermarket, and a Tesco Express is a convenience store however it is tagged.

- **Supermarket:** Tesco, Sainsbury's, Asda, Morrisons, Aldi, Lidl, Waitrose, M&S food shops, Whole Foods Market, Iceland and The Food Warehouse, when tagged `shop=supermarket`. The last two also count as `shop=frozen_food`, and an M&S department store counts if a tag says that it sells food.
- **Convenience store:** everything tagged `shop=convenience`, those chains' small shops (such as Sainsbury's Local, Morrisons Daily and Little Waitrose), and every other `shop=supermarket`, such as Co-op, Budgens and independent shops
- **Neither:** wholesalers such as Costco, other frozen food shops such as Farmfoods, and closed shops. A shop is closed if it is tagged `disused:shop=yes`, or has a `disused:shop` or `was:shop` tag but no `shop` tag. Beside a `shop` tag, any other value names what was there before.

The chain is read from `brand`, or from `name` and then `operator` if there is no brand. The words that mark a small shop or one that sells food can also be in `branch` or `alt_name`. Aldi Local counts as a supermarket on purpose, as it still suits a weekly shop. To add a chain or one of its small shops, edit `_MAJOR_SUPERMARKETS`.

Most M&S department stores have no tag that says whether they sell food, so they are left out. At most 3% of areas would have a nearer supermarket if every one counted, usually by about 2 minutes.

### Pubs, Restaurants and Cafés

These are counts and not walking times, because the nearest one is only a few minutes away almost everywhere in London. A 15-minute walk is estimated from the middle of the area, like every other walking time.

- **Pubs and bars:** `amenity=pub`, `bar` and `biergarten`
- **Restaurants:** `amenity=restaurant`
- **Cafés:** `amenity=cafe`
- **Left out:** takeaways, nightclubs, food courts, places tagged `access=private` or `access=no`, and closed ones, which are usually tagged `disused:amenity`
- **Mapped twice:** the few places drawn as both a point and a building count twice

OpenStreetMap misses some, and more restaurants and cafés than pubs. In December 2026 it had about three quarters as many restaurants and cafés as the Food Standards Agency's hygiene ratings in Lambeth and two thirds in Guildford, though those also list places such as staff canteens. Both put areas in much the same order, so compare areas by these counts and don't quote them as exact.

### Green Space

`green_space_pct` is the share of the land within a 15-minute walk (900 metres in a straight line) that is green space anyone can use. [`green_space.py`](src/commute_etl/green_space.py) marks points 50 metres apart on the street map and counts them, which is within 1 percentage point of points 5 metres apart in the ten areas tested. It adds about 45 seconds and needs 1.1 GB of memory.

The [counts of pubs, restaurants and cafés](#pubs-restaurants-and-cafés) reach 930 metres instead. The two differ only by rounding: walking times are whole minutes, so 15 minutes takes in anything up to 15½.

- **Counted:** parks, commons, nature reserves, recreation grounds and village greens, and gardens tagged as open
- **Counted within about 75 to 100 metres of a public path:** woods, heath, scrub and grassland, because most of those outside London are private and the map seldom says so. The path marks a square of points, which reaches furthest at its corners, and the 5-metre comparison above used the same square.
- **Left out:** farmland and meadows, golf courses, schools, sports centres, cemeteries, grass beside roads and flats, and land tagged as private or for customers, such as Kew Gardens
- **Water, the sea and tidal mud** count as neither green space nor land, so the Thames doesn't lower the figure. From Canvey eastwards the street map draws the estuary only as a coastline, so everything on the seaward side of that line counts as sea.

Around commuter towns, a low figure doesn't mean built-up: of the areas outside London at 5% or less, over half have farmland or meadow on at least 30% of the land nearby. Large woods with few mapped paths also read low, as does Windsor Great Park, which is mapped only as a protected area.

`255` means the street map has no streets or no land nearby. An area near the edge of the street map reads low instead, because the land past it counts as not green.

### Areas Outside London

Each source is read for the areas on the map plus 5 km around them, so a wider map needs no other setting:

- **Council:** the name comes from the council tax table, matched by the ONS code of the nearest postcode. It can be a borough, city or district, such as `Guildford`.
- **Council tax:** the Band D figure covers the whole bill: the council, any county, police and fire service, and the average parish charge. A home's own parish can charge more or less than the average.
- **Parks, shops, gyms and green space:** these only cover the street map given to `--osm-path`, which also confirms branch GP surgeries. Areas beyond it measure to the nearest place inside it, so give it a street map that covers the whole map.

### Noise and Flood Risk

These official maps rarely change, so the build reads a 520 KB summary, `src/commute_etl/noise_flood.csv.gz`, instead of downloading the maps each week. Recreate it when Defra or the Environment Agency updates a map, or to cover more areas. It fetches 521 map tiles (about 540 MB) one at a time, because the service refuses several at once, so allow about 45 minutes and 4 GB of memory:

```bash
uv run python -m commute_etl.noise_flood
```

Nothing changes if a download fails. Areas missing from the file, or with too little mapped land, are stored as `255` (unknown), never as quiet or low risk.

| Column | Meaning | Source |
| --- | --- | --- |
| `noise_db` | Road and rail noise that at least half the land reaches, as a yearly average weighted towards evenings and nights (dB Lden). `0` means below 40 dB, the lowest level mapped. | [Road](https://environment.data.gov.uk/dataset/562c9d56-7c2d-4d42-83bb-578d6e97a517) and [rail](https://environment.data.gov.uk/dataset/3fb3c2d7-292c-4e0a-bd5b-d8e4e1fe2947) noise, Defra round 4 (2021 traffic) |
| `flood_pct` | Percentage of land with at least a 1 in 100 chance of flooding each year. | [Rivers and sea](https://environment.data.gov.uk/dataset/96ab4342-82c1-4095-87f1-0082e8d84ef1) (December 2026) and [surface water](https://environment.data.gov.uk/dataset/b5aaa28d-6eb9-460e-8d6f-43caa71fbe0e) (November 2026), Environment Agency |

- **Measure:** each area is sampled at 271 evenly spread points, so one loud road or flooded underpass can't speak for all of it
- **Rivers:** the flood map counts the Thames itself as flooded, so land likely to be 1.2 m deep in water is left out
- **Flood defences:** the rivers and sea map allows for defences and the chance that they fail. The Environment Agency doesn't name the Thames Barrier, but central London's mapped flood area is about a third of its size without defences.
- **Not covered:** sewers, groundwater and the risk to a single home, which the Environment Agency says these maps generally can't show
- **Aircraft:** Defra's aircraft and combined maps use 2021 flights, when Heathrow's 55 dB area was 76 km² instead of 176 km² in 2019 ([noise action plan](https://www.heathrow.com/company/local-community/noise/making-heathrow-quieter/noise-action-plan), table 7.1). They would make places under the flight path look quiet, so aircraft noise is left out.

### School Ratings and Types

A school's rating comes from the first of these that Ofsted has judged:

| Judgement | Good or better | Outstanding only |
| --- | --- | --- |
| `Curriculum and teaching` (report cards since November 2025) | `Strong standard` or `Exceptional` | `Exceptional` |
| `Overall effectiveness` | Good or Outstanding | Outstanding |
| `Quality of education` | Good or Outstanding | Outstanding |
| `Ungraded inspection overall outcome` | `School remains Good` or `Outstanding`, `Standards maintained`, or `Improved significantly` | `School remains Outstanding` |

Ofsted only lists an ungraded inspection beside a grade when the inspection came later, so for Outstanding only:

- `Standards maintained` keeps an existing Outstanding grade
- `Some aspects not as strong` cancels it
- `Standards maintained` with no grade in the file doesn't count, because it could describe a Good school. This leaves out some schools whose Outstanding grade is from before September 2019.

Expected standard or better counts every Good or better school, plus schools whose `Curriculum and teaching` grade is `Expected standard`. Ofsted says [old and new grades can't be compared](https://www.gov.uk/guidance/understanding-ofsted-report-cards-and-grades), so this is the map's own rule for older judgements:

- `Requires improvement` and `Inadequate` don't count, because they were the grades for schools that fell short of Good
- `Some aspects not as strong` with no grade in the file doesn't count, because it means [a judgement would now be Requires improvement or Inadequate](https://www.gov.uk/government/publications/school-inspection-handbook-eif/school-inspection-handbook-for-september-2023)
- Files from before report cards, with no `Curriculum and teaching` column, leave these three columns blank

Types follow the `Ofsted phase` column:

- Infant, junior and first schools are primary, and middle schools follow the phase Ofsted gives them
- All-through schools count as both primary and secondary. Ofsted files them under Secondary, so `Statutory lowest age` (7 or under) identifies them.
- Nursery schools, and sixth forms that start at 16, only count towards any type
- Special schools and alternative provision, such as pupil referral units and hospital schools, don't count at all, because children are usually placed there by a council or another school
- Files without both the phase and `Statutory lowest age` columns still build, with the primary and secondary columns left blank and every school counted

### Newest Postcodes and School Ratings

ONS publishes postcodes every three months and Ofsted publishes ratings every month, each time at a new address. With `--neighbourhood-onspd latest` and `--neighbourhood-ofsted-csv latest`, the weekly refresh reads the [ONS](https://geoportal.statistics.gov.uk/) and [GOV.UK](https://www.gov.uk/government/statistical-data-sets/monthly-management-information-ofsteds-school-inspections-outcomes) file lists and uses the newest file. Each file's address and date are stored under `sources` in `manifest.json`, such as `https://… (as at 2026-11-30)`. ONS only gives a month, so its date is the first of that month.

- An address given by option, workflow input or repository variable is always used instead
- Links from a file list or `manifest.json` must start at `assets.publishing.service.gov.uk` (Ofsted) or `www.arcgis.com` (ONS), or they are ignored
- A new file is rejected if it is older than the published one, has far fewer postcodes or schools than usual, lacks a column the map needs, such as a rating, school type or the date a postcode closed, or gives a well-rated school a type the code doesn't know
- If the list can't be read or the new file is rejected, the refresh logs a warning and uses the last good file: the one named in the published `manifest.json`, or in [`newest.py`](src/commute_etl/newest.py) if that is newer
- If that file can't be used either, or the published `manifest.json` doesn't name one (as after using your own address), the published `neighbourhood.bin` stays

Other links and figures only change by hand. See [figures that need checking](../docs/hosting.md#6-figures-that-need-checking).

### GPs and Hospitals

NHS lists decide what counts, because OpenStreetMap tags private clinics, laboratories and single departments like GPs and hospitals. For example, the nearest 'GP' to Farringdon used to be a private clinic. Each place is put at the centre of its postcode, usually within 100 metres of the building.

| Counted | Left out |
| --- | --- |
| Open [GP practices](https://digital.nhs.uk/services/organisation-data-service/data-search-and-export/csv-downloads/gp-and-gp-practice-related-data) | Private GPs, walk-in and out-of-hours services, and practices only for groups such as students, care home residents or homeless people |
| Branch surgeries with an open main practice, if OpenStreetMap shows a clinic within 150 metres | Other branches, because the NHS list keeps many that have closed |
| Every general or specialist acute hospital in the NHS [estates data](https://digital.nhs.uk/data-and-information/publications/statistical/estates-returns-information-collection) | Private hospitals, and mental health sites, which that data doesn't separate from offices |
| Community hospitals with 'Hospital' in their name, even without an A&E | Health centres, clinics, laboratories and offices. Sites the NHS records as outpatient departments or treatment centres don't count either, even when called a hospital, such as Wanstead Hospital, East Ham Memorial Hospital and Cheshunt Community Hospital |

- The lists cover all of England and add about 11 MB of downloads. `--cache-dir` keeps them for later builds.
- If a list can't be downloaded, has more than about 5% fewer entries than in December 2026, or is the hospital list and lacks any of its lines, the build stops. `refresh_snapshot.py` then keeps the last published `neighbourhood.bin` and `places.bin`.
- The hospital list comes out once a year at a new address. Update `HOSPITALS_URL` and `MIN_HOSPITAL_LINES` in [`nhs.py`](src/commute_etl/nhs.py) each autumn.

## Train Crowding

How full trains are comes from TfL's yearly [NUMBAT](https://crowding.data.tfl.gov.uk/) figures: the average number of passengers and trains between each pair of stations, every 15 minutes on a typical autumn day. They are estimated from ticket data. For example, about 610 people are on each Central line train from Bethnal Green to Liverpool Street around 08:30.

The figures change once a year, so they are a small file shipped with the map ([`crowding.json`](../web/src/ui/crowding.json)) and not part of each snapshot. To update it once TfL publishes a new year:

1. Change `YEAR` in [`crowding.py`](src/commute_etl/crowding.py).
2. Run the command below on the timetable the live map uses. It downloads one workbook of about 12 MB:

   ```bash
   curl -Lo ../data/timetable.bin <snapshot folder URL>/timetable.bin
   uv run python -m commute_etl.crowding ../data/timetable.bin
   ```

3. Read the list it prints of neighbouring stations without figures. The map calls these 'not known'.
4. Change the year in `crowdingNote` in [`crowding.ts`](../web/src/ui/crowding.ts), and check whether any line has new trains, as the seats and standing room are there too.

- Each figure is passengers divided by trains over the hour around it, for every half hour the map can show. Hours with fewer than three trains are left empty, because their averages are unreliable.
- Tuesday to Thursday figures cover every weekday.
- Trains that skip stops use the fullest part of the stretch they skip, or nothing when any part of it is unknown.
- Branches that share station names are averaged, such as the two Northern line branches from Camden Town to Euston.
- Circle line trains share the Hammersmith & City line's figures, as TfL reports them together.
- Station names are matched to the timetable's. An unknown line or station stops the command, so add it to the names at the top of `crowding.py`.
- The DLR, Lioness and Weaver lines are left out because they mix long and short trains, and the Liberty line because it has only two trains an hour. TfL's file has no figures for trams.

## Who Lives Nearby

Ages, private renting and families come from the [2021 Census](https://www.nomisweb.co.uk/sources/census_2021_bulk), published by the Office for National Statistics (ONS) under the Open Government Licence. For example, 43% of people around Stratford station were in their twenties, which is more than in at least 90% of the map's areas with a figure.

The figures stay the same until the next census, so they are a file shipped with the map ([`people.bin`](../web/src/app/people.bin)) and not part of each snapshot. The weekly refresh never downloads or rebuilds them. The file is gzipped on disk (about 262 KB, or 488 KB unpacked) because static binary assets are served uncompressed, and the website fetches it only when someone opens an area's details or the comparison.

To rebuild it, pass the full ONS Postcode Directory and the live map's `neighbourhood.bin`. The command downloads three tables (16 MB) and takes a few seconds:

```bash
uv run python -m commute_etl.people ../data/raw/ONSPD.zip ../data/neighbourhood.bin
```

| Figure | Meaning | Table |
| --- | --- | --- |
| `under15`, `twenties`, `thirtiesForties`, `over65` | Percentage of people aged 0 to 14, 20 to 29, 30 to 49, and 65 or over | TS007A |
| `medianAge` | Middle age at last birthday, estimated from five-year bands | TS007A |
| `children` | Percentage of households with dependent children | TS003 |
| `privateRent` | Percentage of households that rent privately, from a landlord, agency, employer or relative | TS054 |

- **Age groups:** ONS only gives five-year bands for areas this small, so children stop at 14 instead of 17. The groups leave out ages 15 to 19, which mix school pupils with students, and 50 to 64.
- **Placing people:** each census output area (about 300 people) is shared evenly among the postcodes for homes that were open on Census day.
- **Quiet areas:** a hexagon with fewer than 500 people, or 200 households for the last two figures, borrows only the number it lacks from hexagons up to two away (about 900 metres). If that isn't enough, the figure is stored as `255` (unknown). This applies to about one in nine of the map's areas, mostly farmland, large parks and airports.
- **Small counts:** ONS swaps some households between areas and changes small counts slightly to protect people's privacy, which is another reason to never show a share of only a few people.
- **Lockdown:** Census day was 21 March 2021, so some students and young renters may have been counted elsewhere. Areas have also changed since, most of all where many homes were built.
- **Comparison:** `tenths` lists the figure that each tenth of the live map's areas with a figure reaches, so areas without one don't count. Rebuild the file if the map grows a lot. It already covers every area within 70 km of Charing Cross, so new ones have figures.
- **Left out on purpose:** ethnicity, religion, health, disability, sexuality, nationality, language and benefits.

Unpacked, `people.bin` (`LCMO` v1, little-endian) has an 83-byte header (`<4sHHIQ63s`: magic, version `1`, flags `0`, area count, the first area's middle nine hex digits such as `194ad14d3` in `89194ad14d3ffff`, and the nine `tenths` bytes for each of the seven figures), followed by ULEB128 gaps to each remaining area and seven contiguous `u8` figure columns (`255` means unknown).

## Packaging and Publishing Snapshots

`snapshot build` makes all the files in one folder, checks that they fit together, and describes them in `manifest.json`:

```bash
uv run commute-etl snapshot build \
  --tfl-archive ../data/tfl/journey-planner-timetables.zip \
  --cif-archive ../data/rail/ttisf.zip \
  --weekday 2027-01-19 \
  --saturday 2027-01-23 \
  --tfl-service-status ../data/tfl/service_status \
  --tfl-operated ../data/tfl/service_operated.csv \
  --hsp ../data/hsp/service_metrics \
  --osm ../data/osm/greater-london-latest.osm.pbf \
  --osm ../data/osm/hertfordshire-latest.osm.pbf \
  --rents-bin ../data/rents.bin \
  --out-dir ../build/snapshot
```

| Part | Options |
| --- | --- |
| Trains | `--stop-times`, or `--tfl-archive`, `--cif-archive` or both with `--weekday` and `--saturday`. `--rail-gtfs` adds [the gb-transit feed](#from-the-gb-transit-feed) and `timetable_late.bin`. Trams and river buses come with `--tfl-archive`, unless you pass `--no-include-trams` or `--no-include-river-bus` |
| Walking | One or more `--osm`, or `--walks-bin` |
| Cycling and [driving](#driving-times) | `--build-cycles` and `--build-drives`, which need `--osm`, or `--cycles-bin` and `--drives-bin` |
| Buses | `--build-buses`, which needs `--tfl-archive` and `--osm`, or both `--buses-timetable-bin` and `--buses-walks-bin` |
| Delays | The [options of `delays build`](#delays-and-cancellations). Without them, trams, river buses and buses use built-in estimates |
| Rents | `--postcodes`, `--ons-rents` and `--ppd`, or `--rents-bin`. Without them, `rents.bin` is empty |
| Rent changes | `--build-rent-trends` adds [borough rent changes](#borough-and-district-rent-changes) |
| Crime | `--build-crime`, or `--crime-bin` |
| Neighbourhood | `--build-neighbourhood` with `--neighbourhood-onspd`, or `--neighbourhood-bin` |
| Labels | `--snapshot-id` (default: today's date in UTC), `--modes`, `--coverage-note` and `--source KEY=VALUE` |

- Files with rents, crime and neighbourhood figures cover every area that walking, cycling, driving or buses can reach.
- If you pass ready-made bus files, also pass the same delay inputs that they were built with, because trips refer to delays by position.
- With several `--osm` files, only the first is used for parks, shops, gyms and green space unless you pass `--neighbourhood-osm`.
- With `--neighbourhood-bin`, a `places.bin` in the same folder comes too if it matches.

### Publishing

`snapshot publish` checks a snapshot and uploads it to Cloudflare R2, using the `R2_*` values in `.env`:

```bash
uv run commute-etl snapshot publish \
  --snapshot-dir ../build/snapshot \
  --prefix snapshots \
  --update-latest \
  --dry-run
```

Drop `--dry-run` to upload.

- Files go to `<prefix>/<snapshotId>/`, which browsers keep, and with `--update-latest` also to `<prefix>/latest/`, which they check again after 5 minutes. The website reads `latest/`.
- Files are stored compressed, so `curl` needs `--compressed`. `places.bin` is a gzip file already.
- If the snapshot lacks an optional file, publishing deletes any copy of it already there.
- **To go back to an older snapshot**, publish its folder again with `--update-latest`. Don't copy files over `latest/` yourself, as that leaves compact copies that don't match. The hosting guide says how to [download a snapshot and stop the next refresh replacing it](../docs/hosting.md#7-journey-times-against-tfl).

### Compact Copies

Publishing also uploads brotli-compressed compact copies of the timetable, walking, cycling, driving and delay files, such as `timetable.compact.bin`, which the website downloads instead of the originals. All but `delays.bin` store each time or hexagon number as its difference from an earlier one, shrinking the download far more than gzip on the originals alone (with gzip, the compact copies cut these seven files from about 8.7 MB to 3.2 MB, and brotli shrinks the five core files further from 2.9 MB to 2.2 MB). `delays.bin` is copied as it is, so that it can be checked with them: trips refer to its profiles by position, and another snapshot can number them differently. [How this compares with other ways to shrink the files](../docs/experiments/smaller-files.md) shows sizes and loading times for the five that everyone downloads.

- `compactFiles` in the published `manifest.json` lists, for each original, its SHA-256 and the steps that restore it: `[start, end, width, back]` means that each `width`-byte value between two positions is a difference from the value `back` bytes before it. [`compact.py`](src/commute_etl/compact.py) writes the copies, and [`compactFiles.ts`](../web/src/worker/compactFiles.ts) restores them.
- The originals go up first, then `manifest.json`, then the compact copies. While `latest/` is being replaced, or if publishing stops half-way, the manifest therefore always matches the original or the compact copy of each of these files, and the website uses that one. `rents.bin`, `crime.bin` and `neighbourhood.bin` have no copy and aren't checked against the manifest. They list their figures by area, so a newer one can lack an area but can't give it another area's figure.
- If the browser holds an older manifest than the files, the core files fail their check. The website then loads all the data once more without its cache. Buses and cycling load later, so they stay off until the page is reloaded after the manifest's 5 minutes.
- Keep publishing the originals. Older versions of the site and anything that reads the files directly need them, and the website uses them when a compact copy is missing or doesn't match.

### The Weekly Refresh

[`snapshot-refresh.yml`](../.github/workflows/snapshot-refresh.yml) runs [`scripts/refresh_snapshot.py`](../scripts/refresh_snapshot.py) on Sundays at 03:30 UTC if the repository variable `ENABLE_SNAPSHOT_REFRESH` is `true`, or whenever you start it by hand. The script downloads every source, runs `snapshot build`, compares the result with the live map and runs `snapshot publish`.

With `--update-latest`, it [publishes nothing if too much changed](../docs/hosting.md#8-when-a-new-map-isnt-published), unless you pass `--accept-changes`.

| Source | If it can't be used |
| --- | --- |
| TfL timetables, from `tfl.gov.uk` or `--tfl-archive` | Uses the copy in R2 (`--tfl-r2-fallback`), then stops |
| National Rail, with `--rail-gtfs latest` | Tries older releases, then the last good copy, then stops |
| Streets of Greater London and the 12 counties around it (about 580 MB, trimmed to 210 MB, which `--osm-cache` keeps) | Stops |
| The last 28 days of `tfl/daily/` recordings in R2 (`--lookback-days`, or `0` to skip) | Uses only the published delay figures |
| Rents, crime and neighbourhood (`--build-rents`, `--build-crime`, `--build-neighbourhood`) | Keeps the published file and logs a warning, or leaves it out if you pass the matching `--no-reuse-r2-…` option |
| Broadband only | Keeps the published broadband and builds the rest |
| Rent changes | Keeps the published ones |

- **Old street maps:** delete an `--osm-cache` file trimmed before version 8 of `neighbourhood.bin`. It has no woods or water, so green space would be wrong without any warning.
- **A wrong coastline:** one drawn inland would turn whole towns into sea. An error that floods fewer than about 100 areas may not be caught. If too many streets end up in the sea, the refresh keeps the published `neighbourhood.bin`, updates everything else and still passes, so GitHub sends no email. The run's log has a warning, and its summary says `source: preserved`. The same street map is used until the next month, so once OpenStreetMap is fixed, delete the `osm-commuter-belt-natural-…` cache under **Actions** > **Caches** and run the refresh again.
- **What it builds:** scheduled runs build everything. A manual run has a box for each part, and is a dry run unless you clear `dry_run`. Turning off cycling, driving, buses, crime or neighbourhood removes that file when it publishes. Turning off trains removes them and the last train home, and turning off rents or neighbourhood keeps the published rents.
- **The copy of TfL's timetables:** `--upload-tfl-archive-to-r2` refreshes it after a successful publish, from your own computer. Its key is `--tfl-r2-key`, or the variable `R2_TFL_ARCHIVE_KEY`, or `inputs/tfl/journey-planner-timetables.zip`.
- **Other sources:** `TFL_SERVICE_STATUS_SOURCE`, `TFL_OPERATED_SOURCE`, `NEIGHBOURHOOD_ONSPD_SOURCE` and `NEIGHBOURHOOD_OFSTED_CSV` are repository variables that take a web address or `r2://<key>`, and the matching boxes in a manual run override them. The last two default to `latest`, which [finds the newest file](#newest-postcodes-and-school-ratings).

## Live TfL Data

The [train recorder](../recorder/README.md) saves TfL's live trains every minute of the weekday commute. The recordings are there to [check the map's bad days](#checking-the-maps-bad-days) against real trains, and nothing on the map uses them yet.

Every night, [`tfl-compact.yml`](../.github/workflows/tfl-compact.yml) merges the day's 2,100 saved answers into two files, checks that each uploaded in full, and then deletes the answers. It catches up on any days it missed, and deletes merged files after about six months (183 days). To run it by hand, set the four `R2_` values in `.env`:

```bash
uv run commute-etl tfl compact
```

| In R2 | What it holds |
| --- | --- |
| `tfl/raw/` | TfL's answers as they came, until the nightly job has merged them |
| `tfl/recordings/arrivals/dt=2027-01-04/data.parquet` | Each train expected at each platform, minute by minute |
| `tfl/recordings/statuses/dt=2027-01-04/data.parquet` | Each line's status, minute by minute |
| `tfl/daily/` | Recordings of 11 hubs from December 2026, which the weekly refresh uses for delays for 28 days |

To follow a train, filter `arrivals` by `line_id` and `vehicle_id` (TfL gives the DLR none), and watch `expected_arrival_utc` settle at each `stop_point_id`. `polled_at_utc` is the minute of the recording. TfL's prediction can be up to about a minute older, and was made `time_to_station_s` before `expected_arrival_utc`.

The job fails, and GitHub emails you, if a weekday has fewer than 315 of its 420 recordings for any kind of train, or if an answer can't be read. Bank holidays count, but not Christmas Day, when no trains run. The hosting guide says [what to do then](../docs/hosting.md#if-the-nightly-job-fails).

### Checking the Map's Bad Days

`check_bad_days.py` compares the map's typical and bad days (P50 and P90) with the recorded trains, for 15 trips to work and back. Run it once there are a few weeks of ordinary weekdays:

```bash
uv run python ../scripts/check_bad_days.py ../data/snapshot ../data/recordings \
  --download \
  --skip 2026-12-31 2027-01-01
```

- The first folder is the map's data, which can also be a URL, and the second holds the recordings. `--download` first copies any days that it lacks from R2, with each line's status, using the four `R2_` values in `.env`.
- Use `--skip` for bank holidays, strikes, planned closures and days like New Year's Eve. The map plans around an ordinary weekday's trains, so on a day with fewer of them, people would look late when nothing went wrong.
- The routing engine comes from the live site, unless `--engine` gives a folder.
- The trips are in [`bad_day_trips.json`](../scripts/bad_day_trips.json).

**What it compares:** the map counts from the minute the first train is due until the last one arrives. The script puts someone on the platform at that same minute on each recorded day, and times whichever train really got them there first. Neither side counts the walks at each end. For a trip with a change, both use the map's walk between the trains.

**How to read it:** expect 90% to 96% of real journeys to be within the map's bad day. A perfect map would score about 93% on average, not 90%, because its times are whole minutes. There are 30 rows, so one odd one means little.

| Verdict | Meaning |
| --- | --- |
| About right | From 85% to 97% were |
| Too hopeful, Too gloomy | Clearly fewer or more were, even allowing for luck |
| Not clear yet | Outside 85% to 97%, but it could be luck |
| Depends on boarding | The verdict would change without the minute that people get for boarding |
| Too few days | Under 20 days, so ignore the figures |

- **Left out** counts journeys near a gap of over 5 minutes in the recordings. Journeys that start too near the edges of the recorder's hours aren't planned at all.
- If a line lists no trains while others of its kind do, its journeys count as 30 minutes longer than the bad day. That is right for a breakdown, but not for a planned closure or a fault in TfL's list. The script lists those trips and days under the table, so check the `statuses` recording for each, and skip days that weren't ordinary.
- The Elizabeth line is recorded on its own, so if all of it stops, that still looks like a gap. A high **Left out** there can hide its worst days.
- A train can be caught for up to a minute after it arrives, because TfL gives arrivals and the map uses departures. On the first morning recorded, Tube trains stood for about 50 to 75 seconds at most of these stops. TfL almost never marks Elizabeth line and Overground trains as standing at theirs, so the minute is a guess for them. If they really leave sooner, **Within the map's bad day** is too high for them. **Without the boarding minute** shows how much this matters: that morning, the share fell from 94% to 78%.
- Expect to see **Depends on boarding** often, even if the map is right. A punctual train arrives before it is due to leave, so without the minute nobody can catch it, and a perfect map fails too. For the Tube, judge those rows by **Within the map's bad day** instead.
- If one trip looks far worse than the rest, check that TfL lists its trains. It leaves out most trains towards town at Southfields, for example, and drops some early at Harrow-on-the-Hill.
- The DLR is missing, because TfL gives its trains no ids to follow. Some Metropolitan line trains share the id `000`, so they are ignored too. That lost about one train at Preston Road on the first morning, so real journeys there can look slightly too long.
- For the Overground and Elizabeth line, TfL lists a train at its time in the timetable unless it expects a delay. So a cancelled train that stays on the list would look on time.

## National Rail Performance

Download how punctual trains were between stations using the Rail Data Marketplace's Historical Service Performance (HSP) API. Set `RDM_HSP_API_KEY` in `.env` first.

Query one pair of stations with `hsp probe`:

```bash
uv run commute-etl hsp probe \
  --from-loc HAT \
  --to-loc KGX \
  --from-date 2026-01-05 \
  --to-date 2026-01-18 \
  --from-time 0730 \
  --to-time 0930 \
  --days WEEKDAY \
  --tolerance 3 5 10 \
  --out-dir ../data/hsp/service_metrics
```

Query 48 pairs of commuter stations in one go, for `weekday_am`, `weekday_pm` and `saturday_late`, with `hsp backfill`:

```bash
uv run commute-etl hsp backfill \
  --from-date 2026-01-05 \
  --to-date 2026-02-01 \
  --chunk-days 7 \
  --max-requests 100 \
  --continue-on-error \
  --out-dir ../data/hsp/service_metrics
```

- `--corridors` takes a CSV or JSON file of `(from_loc, to_loc)` station codes instead of the default 48 pairs, and `--windows` picks some of the three times of day. Evening and Saturday night runs swap each pair.
- `--max-requests` caps the calls in one run, so a long download can stop and carry on later. `--continue-on-error` keeps going after any failure but a rejected key.
- Both commands save date chunks under `--out-dir` and resume where they stopped unless `--force` is passed. `--base-url` or `RDM_HSP_BASE_URL` overrides the API endpoint.
