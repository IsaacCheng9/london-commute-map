# Data Pipeline

Python commands that turn public transport, street and housing data into the files used by the [routing engine](../engine/README.md).

| Command | What it does | Needs a key |
| --- | --- | --- |
| [`tfl timetable`](#tube-and-dlr-timetables) | Reads TfL's published Tube and DLR timetables | No |
| [`rail timetable`](#national-rail-timetables) | Reads National Rail ATOC CIF timetables | No (feed download needs a Rail Data Marketplace account) |
| [`timetable build`](#tube-and-dlr-timetables) | Builds `timetable.bin` and the station list | No |
| [`walks build`](#walking-times) | Builds `h3_walks.bin`, the walking times around each station | No |
| [`delays build`](#delays-and-cancellations) | Builds `delays.bin` from TfL performance exports, National Rail HSP and live recordings | No |
| [`rents prep`](#rents-and-sale-prices) | Downloads and tidies ONS rents, ONSPD postcodes and HM Land Registry PPD | No |
| [`rents build`](#rents-and-sale-prices) | Builds `rents.bin`, the median rents and sale prices, which the weekly refresh also does | No |
| [`crime build`](#street-crime) | Builds `crime.bin`, normalised street crime rates | No |
| [`neighbourhood build`](#neighbourhood-data) | Builds `neighbourhood.bin` (`LCMN` v4) and `places.bin` (`LCMP` v1), council tax, amenities, schools, GP/hospitals, broadband, air quality, noise and flood risk | No |
| [`python -m commute_etl.crowding`](#train-crowding) | Rewrites the map's file of how full TfL trains are, once a year | No |
| [`snapshot build`](#packaging-and-publishing-snapshots) | Assembles and validates a complete v1 snapshot directory | No |
| [`snapshot publish`](#packaging-and-publishing-snapshots) | Validates and uploads a snapshot directory to Cloudflare R2 | Cloudflare R2 |
| [`tfl compact`](#live-tfl-data) | Merges each finished day of live train recordings into one file | Cloudflare R2 |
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

The Saturday afternoon window is for quick trips that arrive by 14:00, so it gives right answers for journeys of up to 90 minutes, and a longer one may miss a shorter trip that starts before 12:00. Its trips come last in the file. A trip's random delays depend on its place in the file, so mixing them in would change the weekday P50 and P90 times. The window has no delay profiles of its own, because Saturday daytime delays aren't known. The website shows only its timetabled times.

The evening runs until 22:30 so that long journeys home from 19:30 can finish on a bad day. Delays aren't measured after 21:00, so later trains and buses use the same ones as the rest of the evening, which may be worse than they really are.

`snapshot build --rail-gtfs` also writes `timetable_late.bin`, which holds the trains between 22:00 and 04:00 on that weeknight (mask `4`), to find [the last train home](../web/README.md#how-results-are-calculated).

- It is a separate file because these trains would add to the first download and slow evening searches. The compact copy is about 110 KB with gzip.
- It has the same stations in the same order as `timetable.bin`, so the walking times fit both. It leaves out buses, river buses and delays.
- Trains after midnight count towards the night before, so those of an ordinary Tuesday come partly from Wednesday's timetable.
- It covers one night, so late engineering work on that night shows in it. In a check of seven weeknights, a single night's last train was within 5 minutes of the usual one for about 87% of station pairs, and over 30 minutes out for about 6%, mostly too early.
- It has no Saturday, because weekend engineering work moves too many last trains. From King's Cross to Hatfield, it was 01:36 on one Saturday and 00:29 on the next.
- It isn't built when the weekday is a Friday, because the Night Tube makes that night unlike the others, or without `--rail-gtfs`, as other inputs may lack weeknight trains after midnight.

To keep the bus download small, Saturday bus times that the website never asks about are blank: those before 12:00 or after 14:00, and those before 23:30 late at night. A bus stop used only on Saturday afternoons is left out.

Walks to buses follow real streets for up to 15 minutes: from home, between buses, and between a bus and a train. Keeping every one would make searches much slower, so the file keeps one stop of each route and direction for each place. Between buses, that is the nearest. For a train, it is the quickest by the timetable, as getting off early to walk can beat staying on in traffic. Dropping the rest makes about 1 in 300 areas slower for a ready-made workplace, usually by 1–3 minutes, but by up to an hour for the few that then miss an infrequent bus. For a searched or dropped one it averages 2–11% in random samples, because that journey can end at a small bus stop. A few of those are slower for almost every area, such as one in Plumstead by about 8 minutes.

TfL's timetables don't say how long it takes to reach platforms or change trains, so these are estimates:

- Moving between a station entrance and platform takes 1 minute for sub-surface, DLR, Overground and National Rail platforms, 2 minutes for platforms on deep-level Tube lines and the Elizabeth line (including their surface stations), and 3–5 minutes at deep-level stations with long escalators, lifts or large concourses (3 minutes at smaller deep stations such as Old Street, 4 minutes at major hubs such as King's Cross St. Pancras and Angel, and 5 minutes at Hampstead).
- Changing lines at a station takes 4 minutes by default, or 5–6 minutes at major interchanges (such as Bank, King's Cross St. Pancras and Waterloo).
- Snapshots built with the [gb-transit feed](#national-rail-timetables) use longer times for trains, based on each station's [official change time](#change-times-for-trains).
- The Circle, District, Hammersmith & City and Metropolitan lines share platforms, so changing between them takes no extra time.
- Stations up to 500 m apart are linked on foot. The walk assumes 4.8 km/h over 1.3 times the straight-line distance, plus the platform access time when entering or leaving or 4 minutes when changing trains.

## National Rail Timetables

Convert a National Rail ATOC CIF `.zip` archive or loose `.MCA` schedule file into `stop_times.parquet` with the same schema as `tfl timetable`:

```bash
uv run commute-etl rail timetable \
  --archive ../data/rail/ttisf.zip \
  --weekday 2027-01-19 \
  --saturday 2027-01-23 \
  --merge-with ../data/tfl/stop_times.parquet \
  --out ../data/stop_times_all.parquet
```

- `--msn` points to an explicit Master Station Names (`.MSN`) file; if omitted, it is auto-discovered from the archive or sibling directory.
- `--merge-with` concatenates the parsed National Rail stop times onto an existing `stop_times.parquet` (such as TfL Tube and DLR), ready for `timetable build`.
- By default, stops are filtered to the London commuter-belt bounding box (`50.7` to `52.3` latitude, `-1.4` to `1.0` longitude). Pass `--no-bbox` to keep all Great Britain stations.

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
> It is unclear whether the feed's 'Rail Settlement Plan data licence' lets a public website serve files made from it, and Rail Delivery Group hasn't been asked to confirm it. This map publishes them anyway, because it isn't commercial. Decide for yourself before you publish anything built from this feed, and keep the credit to Rail Delivery Group and gb-transit.

- Only stations within 60 km of Charing Cross are kept, which takes in towns such as Reading, Luton, Stevenage, Chelmsford and Southend. Trains that go further are cut at the last station inside that area.
- Southeastern's high-speed trains to and from St Pancras cost more than normal ones, so the website can search with or without them. The files hold each one twice: the whole train, on a line called `Southeastern High Speed`, and the part within Kent, where it costs the normal fare. For example, people who avoid them can still ride one from Gravesend to Rochester.
  - `trip_window_mask` says which searches can use each version ([values](../engine/README.md)). Older versions of the website go on leaving the dearer part out.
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
- considers only weekdays and Saturdays with at least 95% of the trains on the feed's busiest one, both across the map and within London (counting Saturday afternoons and late evenings separately), then applies its usual checks on TfL lines. It rejects `--weekday` and `--saturday` dates that fall short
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

`snapshot build --build-drives` estimates the drive to each station outside London, and writes it to `h3_drives.bin` in the same format as `h3_walks.bin`. For example, Panshanger to Welwyn Garden City station takes 12 minutes: 7 of driving, and 5 to park and walk in. [`drives.py`](src/commute_etl/drives.py) and [`roads.py`](src/commute_etl/roads.py) hold the rules.

- **Times** run from 5 to 20 minutes, so at most 15 of driving. As with walking, each hexagon gets the time from its typical street, and open country is left out.
- **Stations** need a car park mapped in OpenStreetMap within 150 m, as 273 of the 314 outside London do. Private and on-street parking don't count, and parking for customers only counts within 50 m, because further away it mostly belongs to shops and pubs. Other stations have no rows. The map can't tell whether a car park is full.
- **Roads** include trunk roads and motorways. Private roads, those closed to cars or only for buses, and toll bridges and tunnels such as the Dartford Crossing are left out, and one-way streets are followed. Times are for the drive from home, and the website uses them for the drive back too, as it does with cycling.
- **Speeds** are averages for weekdays from 07:00 to 10:00, and include waits at junctions. Main roads follow their speed limit: 25 km/h where it is 30 mph and 39 km/h where it is 40 mph. Those two are fitted to the DfT's [2025 speeds on 233 A roads](https://www.gov.uk/government/statistical-data-sets/average-speed-delay-and-reliability-of-travel-times-cgn) around London (table CGN0503e), less 5% as its peak speeds are that much lower than its all-day ones. The values for 20, 50, 60 and 70 mph were smoothed by hand, because few of those roads have one limit throughout. Motorways (84 km/h) use the 2019 average in its [Journey Time Statistics](https://www.gov.uk/government/publications/journey-time-statistics-guidance), and small roads are guided by the averages there. A road with no mapped limit counts as 30 mph beside homes and 60 mph elsewhere.
- **Not covered**: banned turns, waits at a particular junction, traffic on the day, bollards part-way along a street, and charges on other roads, such as airport drop-off fees. A few times include crossing a large car park.

The times were checked against the DfT's own [morning peak car times](https://www.gov.uk/government/statistical-data-sets/journey-time-statistics-data-tables-jts) to 12 stations (table JTS0926, for 2015), which use speeds measured by satnavs. We didn't adjust our speeds to match them, though the averages for small roads come from the same statistics. Over 535 pairs of a station and a small area, ours average 0.1 minutes longer, and 97% are within 3 minutes. Both sets of DfT figures are under the Open Government Licence.

## Delays and Cancellations

Build `delays.bin` (`LCMD` v1) from TfL performance exports, National Rail HSP `serviceMetrics` and/or live TfL recordings in Parquet:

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

- `--tfl-service-status` accepts a CSV/Parquet file or directory of TfL Trains Service Status Messages; `--tfl-operated` accepts a long or wide CSV/Parquet TfL Service Operated % table; `--ejt` accepts a CSV or Parquet table of TfL Excess Journey Time (EJT) / Lost Customer Hours priors.
- `--hsp` accepts an HSP `serviceMetrics` `.parquet`/`.pq` file or directory tree from `hsp probe` or `hsp backfill`; `--min-hsp-services` sets the minimum distinct matched services per `(operator, window)` (default `30`).
- `--tfl-statuses` and `--tfl-arrivals` each accept a Parquet file or directory of daily recordings; `--min-live-samples` sets the minimum live observations per `(line, window)` (default `50`).
- Precedence per `(line, window)` runs from highest empirical fidelity to coarsest prior: live TfL data overrides all priors once it reaches `--min-live-samples`; HSP supplies National Rail operators (and any non-live-poll overlaps); for TfL priors, `--tfl-service-status` beats `--ejt`, and `--tfl-operated` floors cancellation rates on `--tfl-service-status` or acts as fallback for lines lacking both (such as DLR).
- `--profiles-out` writes a `.parquet` or `.json` profile mapping table for `commute-etl timetable build --delay-profiles`.
- `snapshot build`, but not `delays build`, gives rail lines from the gb-transit feed without any of the data above their operator's average from the Office of Rail and Road (ORR). It covers [punctuality within 1, 3 and 15 minutes and cancellations](https://dataportal.orr.gov.uk/statistics/performance/passenger-rail-performance/) (Tables 3133 and 3123) for the year to September 2026. These averages cover the operator's whole network and every time of day, so they are not specific to a line, station or train. ORR updates them each quarter; copy new figures into `_ORR_PERFORMANCE` in `delays.py`.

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

You only need this for other areas, dates or sources. Use `rents prep` to download and tidy raw ONS workbooks or CSVs (such as ONS PIPR), ONSPD postcode archives and HM Land Registry Price Paid Data CSVs into ready-to-use Parquet tables:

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

Then aggregate them onto H3 resolution-9 hexagons (`LCMR` v3 with `1-bed`, `2-bed`, `3-bed` and all-property rents plus sold-price sample counts and latest sale dates):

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

At least one of `--ons-rents` or `--ppd` is required. The `--hex-filter` flag accepts a walks snapshot (`LCMW` v1), a rents snapshot (`LCMR` v1, v2 or v3) or a CSV or Parquet file with a `hex_h3` column. All cells must be valid H3 Resolution-9 indices. Tabular filters accept decimal integers and hexadecimal strings with or without a `0x` prefix, and reject null or blank cells.

All tabular inputs can be CSV or Parquet, chosen by the `.parquet` or `.pq` suffix. Column names are case-insensitive. Where several aliases are present, the first one listed is used. Input paths must name a single file, not a glob or directory, and an output cannot be a directory or the same file as an input or the other output. If either output cannot be written, neither existing file is replaced.

`--postcodes` needs one row per postcode, such as an ONS Postcode Directory (ONSPD) extract. Rows with a blank postcode or invalid coordinates are ignored, and the first row is kept for repeated postcodes.

| Column | Accepted aliases, in order | Use |
| --- | --- | --- |
| Postcode | `postcode`, `pcds`, `pcd` | Required; case and spaces are ignored |
| Latitude | `lat`, `latitude` | Required, in WGS84 degrees |
| Longitude | `lon`, `long`, `longitude`, `lng` | Required, in WGS84 degrees |
| LSOA code | `lsoa21cd`, `lsoa21`, `lsoa`, `lsoa11cd`, `lsoa11` | Required |
| MSOA code | `msoa21cd`, `msoa21`, `msoa`, `msoa11cd`, `msoa11` | Optional; enables the MSOA fallback |
| LAD code | `ladcd`, `lad`, `oslaua`, then the latest year of `ladYYcd` (such as `lad25cd`) | Optional; enables the LAD fallback |

`--ons-rents` needs a tidy table with rents in columns (produced by `rents prep`), not the original ONS workbook.

| Column | Accepted aliases, in order | Use |
| --- | --- | --- |
| `median_rent_gbp` | | Required, in pounds per month; thousands separators are allowed |
| `median_rent_1bed_gbp`, `median_rent_2bed_gbp`, `median_rent_3bed_gbp` | Short forms such as `rent_1bed_gbp`, `one_bedroom`, `1_bed`, `1bed` (and `2`/`3` equivalents) | Optional, in pounds per month; encoded alongside overall rent in `LCMR` v3 (`0` when missing) |
| `area_code` | | LSOA, MSOA or LAD code; takes precedence over the columns below |
| LSOA, MSOA or LAD code | As for `--postcodes` | At least one is required without `area_code`; each row uses its first non-blank code in LSOA, MSOA, LAD order |

Area codes must match those in the postcode lookup, including the LSOA and MSOA census year. Each hex resolves `median_rent_gbp` and each bedroom band (`median_rent_1bed_gbp`, `median_rent_2bed_gbp`, `median_rent_3bed_gbp`) independently, using the median LSOA rent across its postcodes, then the median MSOA rent, then the median LAD rent. Suppressed rents (blank, `..`, `:`, `-`, `NA`, `N/A`, `NULL`, `[c]`, `[x]`, `[z]`, `[u]`, `[low]` or `suppressed`), other non-numeric values, and zero or negative rents count as missing, so they trigger the fallback. Repeated area codes use the median of their rents per band.

`--ppd` accepts the standard headerless 16-column HM Land Registry CSV or a CSV or Parquet file with named columns.

| Column | Accepted aliases | Use |
| --- | --- | --- |
| `Price` | | Required, in pounds |
| `Postcode` | | Required for the postcode lookup |
| `Date of Transfer` | `date_of_transfer` | Required with `--since-date`, which includes sales on the cutoff date, excludes blank dates and rejects others that are not `YYYY-MM-DD`, with or without a time; when present, also populates each hex's latest sale date (`last_sold_days`, days since `1970-01-01` UTC) in `LCMR` v3 |
| `PPD Category Type` | `ppd_category_type`, `ppd_cat` | Keep only category A when present |
| `Record Status` | `record_status` | Exclude deletions (D) when present |

Each hex records its winning sold-price sample size (`price_sales_count`, clamped to `65535`) and latest sale date (`last_sold_days`, days since `1970-01-01` UTC, clamped to `65535`) from the same geography level that supplied `median_price_k_gbp` (`0` when no price qualifies or no valid transfer date is present); fallback prices are weighted by postcode count (matching ONS rents), while fallback geographies are deduplicated per hex before summing sales counts so each qualifying LSOA, MSOA or LAD's sales count once.

</details>

### Borough and District Rent Changes

`snapshot build --build-rent-trends` and `scripts/refresh_snapshot.py` download the newest ONS [Price Index of Private Rents](https://www.ons.gov.uk/economy/inflationandpriceindices/datasets/priceindexofprivaterentsukmonthlypricestatistics) workbook (about 19 MB, no key needed) and add about 100 bytes for each council on the map to `manifest.json`:

```json
"rentTrends": {
  "month": "2026-11",
  "boroughs": { "Camden": { "oneYearPct": 3.871, "fiveYearPct": 39.089 } }
}
```

- London boroughs are matched by ONS code, then by name, and other councils by code. They are stored under the names `neighbourhood.bin` uses, so the website needs `--neighbourhood-onspd` data to show them
- A council missing the newest month, or the same month one or five years earlier, is left out. ONS doesn't publish the City of London
- Fewer than 25 London boroughs counts as a failed download, because the file's layout has probably changed

## Street Crime

Build `crime.bin` (`LCMC` v1) from the street crime records of each police force on the map (`data.police.uk`) normalised by ONS Census 2021 TS001 LSOA usual-resident population:

```bash
uv run commute-etl crime build \
  --walks ../data/h3_walks.bin \
  --buses-walks ../data/h3_walks_buses.bin \
  --cache-dir ../.cache/crime \
  --out ../data/crime.bin
```

- By default, `--police-source` fetches only the ZIP Central Directory, the three newest street CSVs from every force and the latest `--months` (default `12`) from forces on the map from `https://data.police.uk/data/archive/latest.zip` via HTTP Range requests (about 155 MB instead of the full 1.7 GB national archive), caching a trimmed ZIP when `--cache-dir` is set. Local `.zip` archives, `.csv` files and CSV directories are also accepted.
- `--population-source` downloads ONS Census 2021 TS001 (`census2021-ts001.zip`) by default or reads a local `.zip`, `.csv` or `.parquet` file.
- `LCMC` v1 stores a 16-byte header (`<4sHHIHH`) and 22 bytes per strictly ascending H3 Res-9 cell: annualised residential-relevant rate per 1,000 residents (8 categories split into violence/weapons, ASB/public order/criminal damage, burglary/robbery and vehicle crime), all-category total rate, 4 category bucket rates, London residential percentile (`1..=100`, `0` = no data) and a high-footfall warning flag (`1 << 0`, set when non-residential share is at least 40%, residential rate is at least 250 per 1,000 residents, or matched resident population is under 500). Hexes with no directly observed street crime fall back to the nearest LSOA centroid within 1 km.

Forces outside London follow the areas in the map rather than a fixed list:

- **Which forces:** the three newest files show which force records most crime in each district, so one poor or unreadable file doesn't hide a force. A force is used if any of its crimes there fall in an area on the map
- **One force per district:** neighbouring forces record a few crimes in each other's districts, so only a district's own force counts. If that force publishes nothing, the district has no figure instead of a very low one, though an area with no recorded crime can still show the figure of a neighbouring district within 1 km
- **Missing months:** a month with less than half a force's usual number of crimes is left out, and the rest are scaled up to a full year. A force with less than three quarters of the months is left out, with a warning in the log
- **Comparison:** the percentile always compares with London's own figures, inside and outside it, so a town's figures never count towards it. Percentiles can still move by a point when the map gains areas in or right beside London
- **Edge of London:** an area with crimes recorded in a London LSOA uses London's figures only. An area with no recorded crime uses the nearest LSOA, on either side of the boundary

## Neighbourhood Data

Build `neighbourhood.bin` (`LCMN` v4, 37 bytes/hex) for every H3 Res-9 cell on the map from MHCLG Band D Council Tax, ONSPD borough/outcode centroids, OpenStreetMap parks/supermarkets/gyms, NHS GP surgeries and hospitals, Ofsted-rated state schools, Ofcom Connected Nations broadband, Defra PCM air quality (NO2 and PM2.5) and a stored summary of [noise and flood risk](#noise-and-flood-risk):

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

- `--onspd-path` enables borough, outcode, council tax (`--council-tax-source`, defaulting to MHCLG Table 10) and broadband (`--broadband-coverage-source`, defaulting to Ofcom Connected Nations, plus optional `--broadband-performance-source`), and [GP surgeries and hospitals](#gps-and-hospitals), which the NHS lists by postcode. Use the full ONSPD file, because `postcodes.parquet` leaves out withdrawn postcodes and the NHS still lists a few hospitals under one. When omitted, those layers are skipped and only OSM amenities (`--osm-path`), optional Ofsted schools (`--ofsted-csv`, if coordinates are embedded) and Defra PCM air quality (`--no2-source` / `--pm25-source`) are populated.
- `--ofsted-csv` accepts a local CSV or HTTP(S) URL of GOV.UK Ofsted state-funded schools management information (supporting 2026 report-card and legacy OEIF schemas) and computes walking minutes to the nearest school for three minimum ratings (Expected standard or better, Good or better, and Outstanding only) and three types (any, primary and secondary). See [school ratings and types](#school-ratings-and-types).
- `--format-version` defaults to `4` (`LCMN` v4); pass `3`, `2` or `1` to emit an older 35, 27 or 24-byte/hex file. A website deployed before v4 support hides the whole Neighbourhood section when it meets a v4 file, so deploy the website first.
- `LCMN` v4 stores a 16-byte header (`<4sHHII`), 37 bytes per strictly ascending H3 Res-9 cell (the 24-byte v1 columns: borough/outcode string indices, Band D council tax GBP, walk minutes to nearest major park/supermarket/gym, gigabit broadband percentage, median download Mbps, NO2 and PM2.5 x10 ug/m3; followed by 3 `u8` columns for nearest Ofsted Good/Outstanding school, NHS GP surgery and NHS hospital walk minutes with `255` = no data; and then the 8 `u8` columns v3 adds for the nearest Good or better primary, Good or better secondary, Outstanding school, Outstanding primary, Outstanding secondary, Expected standard or better school, Expected or better primary and Expected or better secondary; and then the 2 `u8` columns v4 adds for typical noise in decibels and the percentage of land at risk of flooding, with `255` = no data) and a UTF-8 string table. In the school and hospital columns, `255` means none within 5 km, unless the whole column is `255`, which means the source could not answer. In the GP column it can also mean that only an unconfirmed branch surgery is nearby. The website says that no hospital is nearby only if `sources.neighbourhood` in `manifest.json` lists `NHS`, because older files missed hospitals outside their street map.

### Place Names

`places.bin` says which place each walking time leads to, such as `Clapham Common` for a park 0 minutes away. The name and the minutes come from the same nearest-place search, so they can't disagree. The website downloads it only when someone opens an area's details or the comparison.

- Names of parks, supermarkets and gyms come from the OpenStreetMap `name` tag. If there isn't one, all but parks use `brand`, then `operator`; a park's operator is usually its council, so an unnamed park stays unnamed.
- A school also has its phase and the minimum Ofsted rating it meets. Its location is the centre of its postcode unless the Ofsted file gives coordinates.
- An area inside a park gets that park's name. Where parks overlap, one with a name wins.
- Names of GP surgeries and hospitals come from the NHS lists, changed from capitals to normal lettering. A few hospital names are corrected in [`nhs.py`](src/commute_etl/nhs.py). Where several share a postcode, one name stands for all of them.

The file is gzipped, because R2 sends binary files uncompressed: about 470 KB, or 1.7 MB unpacked, for London and the towns around it. Unpacked, `LCMP` v1 is little-endian and holds:

1. A 48-byte header (`<4sHHII32s`): magic, version, flags, number of areas, number of places, and the SHA-256 of the `neighbourhood.bin` built with it. Readers must ignore the file if that doesn't match, or if the file's own SHA-256 differs from `placesSha256` in `manifest.json`. The second check catches two builds with the same walking times but different names, such as after a school is renamed.
2. Fourteen `u16` columns, one per walking time, in the order of `PLACE_COLUMNS` in [`places.py`](src/commute_etl/places.py). Areas follow the order of `neighbourhood.bin`. `0` means no place, and `1` is the first place in the table.
3. The table of places: `i32` latitudes and then longitudes in units of 0.00001 degrees, a `u8` detail each (for schools, the minimum rating plus 4 times the phase), and names as a `u8` byte length followed by UTF-8.

### Areas Outside London

Each source is read for the areas on the map plus 5 km around them, so a wider map needs no other setting:

- **Council:** the name comes from the council tax table, matched by the ONS code of the nearest postcode. It can be a borough, city or district, such as `St Albans`
- **Council tax:** the Band D figure covers the whole bill: the council, any county, police and fire service, and the average parish charge. For example, St Albans is £2,419 for 2026–27, of which £1,858 goes to Hertfordshire. A home's own parish can charge more or less than the average
- **Parks, shops and gyms:** these only cover the street map given to `--osm-path`, which also confirms branch GP surgeries. Areas beyond it measure to the nearest place inside it, so give it a street map that covers the whole map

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
- `Standards maintained` with no grade in the file doesn't count, because it could describe a Good school. This leaves out some schools whose Outstanding grade is from before September 2019

Expected standard or better counts every Good or better school, plus schools whose `Curriculum and teaching` grade is `Expected standard`. Ofsted says [old and new grades can't be compared](https://www.gov.uk/guidance/understanding-ofsted-report-cards-and-grades), so this is the map's own rule for older judgements:

- `Requires improvement` and `Inadequate` don't count, because they were the grades for schools that fell short of Good
- `Some aspects not as strong` with no grade in the file doesn't count, because it means [a judgement would now be Requires improvement or Inadequate](https://www.gov.uk/government/publications/school-inspection-handbook-eif/school-inspection-handbook-for-september-2023)
- Files from before report cards, with no `Curriculum and teaching` column, leave these three columns blank

Types follow the `Ofsted phase` column:

- Infant, junior and first schools are primary, and middle schools follow the phase Ofsted gives them
- All-through schools count as both primary and secondary. Ofsted files them under Secondary, so `Statutory lowest age` (7 or under) identifies them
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

## Packaging and Publishing Snapshots

`snapshot build` assembles and cross-validates the snapshot files (`timetable.bin`, `delays.bin`, `h3_walks.bin`, optional `h3_cycles.bin`, optional `h3_drives.bin`, optional `timetable_buses.bin` and `h3_walks_buses.bin`, optional `timetable_late.bin`, `rents.bin`, optional `crime.bin`, optional `neighbourhood.bin` with its `places.bin`, and `manifest.json`) in one directory:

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

- Pass `--stop-times`, or one or both of `--tfl-archive` and `--cif-archive` (with `--weekday` and `--saturday`; `--cif-archive` also accepts `--cif-msn` and `--no-cif-bbox`). When `--tfl-archive` is supplied, London Trams (mode `6`) and TfL River Bus (mode `7`) are included automatically alongside Tube and DLR (disable individually with `--no-include-trams` / `--no-include-river-bus`), and conservative line-wide delay priors are appended to `delays.bin` whenever Tram or River Bus routes lack empirical full-window profiles.
- Pass one or more `--osm` extracts (repeatable) or a pre-built `--walks-bin`; add `--build-cycles` (requires `--osm`) or a pre-built `--cycles-bin` to include `h3_cycles.bin`, and `--build-drives` or `--drives-bin` in the same way to include [`h3_drives.bin`](#driving-times).
- Add `--build-buses` (requires `--tfl-archive` and `--osm`), or pass pre-built `--buses-timetable-bin` and `--buses-walks-bin` together, to bundle `timetable_buses.bin` (rail plus H3 Res-9 stop-clustered TfL buses with calibrated `"Bus"` delay profiles) and `h3_walks_buses.bin` (baseline rail walks plus walks of up to 15 minutes to bus stops), setting `"hasBuses": true` in `manifest.json` and extending the rent hex filter union to bus-unlocked hexes. When passing pre-built bus binaries, provide the same rail delay inputs that were used to build them so delay profile IDs stay aligned.
- Add `--build-crime` (optionally with `--police-source`, `--population-source`, `--crime-cache-dir` and `--crime-months`) or a pre-built `--crime-bin` to bundle `crime.bin` (`LCMC` v1) across the union of walk, cycle, drive and bus hex grids, setting `"hasCrime": true` and a `"crime"` provenance entry in `manifest.json`.
- Add `--build-neighbourhood` with `--neighbourhood-onspd` set to the full ONSPD file, or a pre-built `--neighbourhood-bin`, to bundle `neighbourhood.bin` (`LCMN` v4 by default, or v1 to v3 when pre-built) across the union of walk, cycle, drive and bus hex grids. This sets `"hasNeighbourhood": true` and a `"neighbourhood"` provenance entry in `manifest.json`. A build reuses `--osm` and `--postcodes` automatically, but `postcodes.parquet` lacks a few hospitals' postcodes. Override the other sources with `--neighbourhood-osm`, `--neighbourhood-ofsted-csv`, `--neighbourhood-council-tax-source`, `--neighbourhood-no2-source`, `--neighbourhood-pm25-source`, `--neighbourhood-broadband-coverage-source`, `--neighbourhood-broadband-performance-source` and `--neighbourhood-cache-dir`. With several `--osm` extracts and no `--neighbourhood-osm`, only the first one is used for neighbourhood amenities. A build also writes `places.bin` and stores its SHA-256 as `"placesSha256"`. With `--neighbourhood-bin`, a `places.bin` in the same folder comes too if it matches that file and any `manifest.json` beside it.
- Add `--build-rent-trends` to store one-year and five-year [borough rent changes](#borough-rent-changes) as `rentTrends` in `manifest.json`.
- Optional delay inputs (`--tfl-service-status`, `--tfl-operated`, `--ejt`, `--hsp`, `--min-hsp-services`, `--tfl-statuses`, `--tfl-arrivals`) and housing inputs (`--postcodes`, `--ons-rents`, `--ppd`, or `--rents-bin`) populate `delays.bin` and `rents.bin`. Without delay inputs, `delays.bin` holds only the built-in fallback profiles for modes in the timetable (Tram, River Bus and, with `--build-buses`, Bus); without housing inputs, `rents.bin` is valid but empty.
- `--snapshot-id` (default UTC `YYYY-MM-DD`), `--modes`, `--coverage-note` and repeatable `--source KEY=VALUE` populate `manifest.json`.

`snapshot publish` validates a built directory and uploads it to Cloudflare R2 under `<prefix>/<snapshotId>/` (immutable cache) and, with `--update-latest`, `<prefix>/latest/` (5-minute cache). The `.bin` files are stored compressed with gzip (`places.bin` is a gzip file already), which browsers unpack as they download, so the first map appears sooner. `curl` needs `--compressed`. Publishing a snapshot without cycles, drives, buses, late trains, crime, neighbourhood or place names also deletes any existing `h3_cycles.bin`, `h3_drives.bin`, `timetable_buses.bin`, `h3_walks_buses.bin`, `timetable_late.bin`, `crime.bin`, `neighbourhood.bin` or `places.bin` under the target prefixes.

Publishing also uploads compact copies of the timetable, walking, cycling, driving and delay files, such as `timetable.compact.bin`, which the website downloads instead of the originals. All but `delays.bin` store each time or hexagon number as its difference from an earlier one, so gzip shrinks them from about 8.4 MB to 3.0 MB. `delays.bin` is copied as it is, so that it can be checked with them: trips refer to its profiles by position, and another snapshot can number them differently.

- `compactFiles` in the published `manifest.json` lists, for each original, its SHA-256 and the steps that restore it: `[start, end, width, back]` means that each `width`-byte value between two positions is a difference from the value `back` bytes before it. [`compact.py`](src/commute_etl/compact.py) writes the copies, and [`compactFiles.ts`](../web/src/worker/compactFiles.ts) restores them.
- The originals go up first, then `manifest.json`, then the compact copies. While `latest/` is being replaced, or if publishing stops half-way, the manifest therefore always matches the original or the compact copy of each of these files, and the website uses that one. `rents.bin`, `crime.bin` and `neighbourhood.bin` have no copy and aren't checked against the manifest. They list their figures by area, so a newer one can lack an area but can't give it another area's figure.
- If the browser holds an older manifest than the files, the website loads everything once more without its cache. This doesn't cover the bus and cycling files, so those stay off until the page is reloaded once the browser's copy of the manifest expires, at most 5 minutes later.
- Keep publishing the originals. Pages opened before this change, older versions of the site and anything that reads the files directly need them, and the website uses them when a compact copy is missing or doesn't match.
- To go back to an older snapshot, publish its whole folder again, which also replaces the compact copies. If you copy the folder over `latest/` instead, delete any `*.compact.bin` files it doesn't have. The website ignores copies that the manifest doesn't list, but still downloads them.

```bash
uv run commute-etl snapshot publish \
  --snapshot-dir ../build/snapshot \
  --prefix snapshots \
  --update-latest \
  --dry-run
```

Drop `--dry-run` to perform the upload (using the `R2_*` credentials below).

For end-to-end automated refreshes, [`scripts/refresh_snapshot.py`](../scripts/refresh_snapshot.py) downloads the TfL archive (or reads `--tfl-archive` from a local path, `r2`, or `r2://<key>`), validates the ZIP before committing to `--tfl-archive-cache`, automatically falls back to an R2-mirrored TfL ZIP via `--tfl-r2-fallback` (`r2`, `r2://<key>`, or `none`; defaults to `R2_TFL_ARCHIVE_KEY` or `inputs/tfl/journey-planner-timetables.zip` when R2 credentials are configured) if `tfl.gov.uk` returns HTTP 403 or another download/archive error, and can mirror a freshly validated non-R2 TfL ZIP to R2 with `--upload-tfl-archive-to-r2` (using `--tfl-r2-key`, defaulting to `R2_TFL_ARCHIVE_KEY` or `inputs/tfl/journey-planner-timetables.zip`). It also pulls recent compacted live TfL daily Parquets from R2 (`--lookback-days`, default `28`, or `0` to skip), accepts optional `--tfl-service-status` and `--tfl-operated` sources (local path, HTTP(S) URL or `r2://<key>`), downloads the Geofabrik extracts of Greater London and the 12 counties around it (about 580 MB), trims them to the map's area and joins them into one file of about 180 MB (`--osm-cache` keeps it for next time), optionally builds `h3_cycles.bin` (`--build-cycles`), `h3_drives.bin` (`--build-drives`), `timetable_buses.bin` + `h3_walks_buses.bin` (`--build-buses`), `crime.bin` (`--build-crime`, or preserves `<prefix>/latest/crime.bin` from R2 unless `--crime-bin` or `--no-reuse-r2-crime` is set) and `neighbourhood.bin` with `places.bin` (`--build-neighbourhood`, reusing the resolved OSM extract and optional `--neighbourhood-onspd` / `--neighbourhood-ofsted-csv` — pass `latest` to [find the newest file](#newest-postcodes-and-school-ratings); omitting ONSPD skips the borough, outcode, council tax, broadband, GP and hospital layers, and omitting Ofsted skips school walk times — or preserving `<prefix>/latest/neighbourhood.bin` and its `places.bin` from R2 unless `--neighbourhood-bin` or `--no-reuse-r2-neighbourhood` is set), builds `rents.bin` from the newest sources ([`--build-rents`](#in-the-weekly-refresh), or preserves `<prefix>/latest/rents.bin` from R2 unless `--rents-bin` or `--no-reuse-r2-rents` is set), always adds `rentTrends` from ONS (reusing the ones in `<prefix>/latest/manifest.json` if ONS is unavailable), and runs `snapshot build` and `snapshot publish`. With `--update-latest`, it first compares the build with the live map and [publishes nothing if too much changed](../docs/hosting.md#8-when-a-new-map-isnt-published), unless you pass `--accept-changes`. [`.github/workflows/snapshot-refresh.yml`](../.github/workflows/snapshot-refresh.yml) runs it weekly on Sundays at 03:30 UTC (gated behind repository variable `ENABLE_SNAPSHOT_REFRESH=true`) or on manual dispatch, reading optional repository variables `R2_TFL_ARCHIVE_KEY` (defaulting to `inputs/tfl/journey-planner-timetables.zip` when R2 secrets exist, or overridden via workflow dispatch `tfl_r2_fallback`), `TFL_SERVICE_STATUS_SOURCE`, `TFL_OPERATED_SOURCE`, `NEIGHBOURHOOD_ONSPD_SOURCE` and `NEIGHBOURHOOD_OFSTED_CSV` (or matching workflow dispatch inputs; both `NEIGHBOURHOOD_` ones default to `latest`). The R2 timetable mirror is seeded and refreshed via `--upload-tfl-archive-to-r2` (from a machine that can reach `tfl.gov.uk`, or with a local `--tfl-archive`); the mirror upload runs only after a successful non-dry-run publish. Scheduled weekly runs pass `--build-cycles`, `--build-drives`, `--build-buses`, `--rail-gtfs latest`, `--build-crime`, `--build-neighbourhood` and `--build-rents` by default; manual runs can toggle `build_cycles`, `build_drives`, `build_buses`, `build_rail`, `build_crime`, `build_neighbourhood` and `build_rents` (disabling any but `build_rail` and `build_rents` removes stale copies under the target prefixes on non-dry-run publish; without `build_rail` there is no `timetable_late.bin` either, and the published rents stay). If a remote `--build-crime` or `--build-neighbourhood` download or data check fails during a refresh, the script logs a warning and falls back to reusing `<prefix>/latest/crime.bin` or `<prefix>/latest/neighbourhood.bin` from R2 (or omits it if none exists); if only Ofcom's broadband download fails, it keeps the published broadband figures and builds the rest fresh. Passing `--no-reuse-r2-crime` or `--no-reuse-r2-neighbourhood` also disables this R2 outage fallback.

## Live TfL Data

On weekdays from 07:00 to 10:00 and from 16:00 to 20:00, a small Cloudflare Worker in [`recorder/`](../recorder/worker.mjs) saves TfL's line statuses and next trains at every Tube, Elizabeth line, Overground and DLR station, once a minute. The recordings are there to check the map's P90 times against real trains. Nothing on the map uses them yet.

Every night, [`tfl-compact.yml`](../.github/workflows/tfl-compact.yml) merges the day's 2,100 saved answers into two files, checks that each uploaded in full, and then deletes the answers. It catches up on any days it missed. To run it by hand, set the four `R2_` values in `.env`:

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

The job fails, and GitHub emails you, if a weekday has fewer than 315 of its 420 recordings for any kind of train, or if an answer can't be read. Bank holidays count, but not Christmas Day, when no trains run. See [the hosting guide](../docs/hosting.md#9-recording-live-trains) for setting it up, finding out what went wrong and stopping it.

## National Rail Performance

Download how punctual trains were between stations using the Rail Data Marketplace's Historical Service Performance (HSP) API. Set `RDM_HSP_API_KEY` in `.env` first.

Query a single corridor with `hsp probe`:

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

Batch-query the default 48 London commuter corridors across commute windows (`weekday_am`, `weekday_pm` and `saturday_late`) with `hsp backfill`:

```bash
uv run commute-etl hsp backfill \
  --from-date 2026-01-05 \
  --to-date 2026-02-01 \
  --chunk-days 7 \
  --max-requests 100 \
  --continue-on-error \
  --out-dir ../data/hsp/service_metrics
```

- `--corridors` overrides the default 48 London commuter corridors with a CSV or JSON file of `(from_loc, to_loc)` CRS pairs; `--windows` selects a subset of `weekday_am`, `weekday_pm` and `saturday_late` (reversing corridors automatically for outbound evening and Saturday night runs).
- `--chunk-days` sets the date-chunk size (default `7`); `--max-requests` caps live HTTP calls so large backfills can pause and resume cleanly from Parquet checkpoints; `--continue-on-error` records non-auth failures and keeps going (HTTP 401/403 still fail fast).
- Both commands save date chunks under `--out-dir` and resume where they stopped unless `--force` is passed. `--base-url` or `RDM_HSP_BASE_URL` overrides the API endpoint.
