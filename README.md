# London Commute Map

[![CI](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/ci.yml/badge.svg?event=pull_request)](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/ci.yml)
[![Rust CI](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/rust-ci.yml/badge.svg?event=pull_request)](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/rust-ci.yml)
[![Web CI](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/web-ci.yml/badge.svg?event=pull_request)](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/web-ci.yml)

**Find where you could live in and around London, based on how long the commute really takes – including on a bad day.**

Try it at [london-commute-map.pages.dev](https://london-commute-map.pages.dev/). It's free and needs no account.

Say where you work, and it colours every area by the journey from door to door. Choose an area to see the route, what a month there costs and what the neighbourhood is like.

![Map of London coloured by commute time to King's Cross on a bad day, from blue for the quickest to red for the slowest. Filters are on the left, a card explaining the colours is at the bottom, and details of Clapham are on the right, with its commute, monthly cost and neighbourhood open: 31 minutes on a typical day, 34 on a bad day and £2,242 a month.](https://github.com/user-attachments/assets/396c0816-a146-4683-8455-8fb25dbc4590)

**Contents:**

- [Motivation](#motivation)
- [What You Can Do](#what-you-can-do)
- [What It Doesn't Know](#what-it-doesnt-know)
- [How It Works](#how-it-works)
- [Engineering Challenges](#engineering-challenges)
- [Run It Locally](#run-it-locally)
- [Automatic Checks](#automatic-checks)
- [Data Sources](#data-sources)

## Motivation

Choosing where to live near London usually means a lot of separate searches. Google Maps and Citymapper are good at one journey at a time, but comparing ten areas takes ten searches, and ten more for a partner's workplace. Rents, council tax, crime and schools are each on another website.

Those tools also plan ahead as if everything runs to the timetable. Two areas can both be 40 minutes away on paper, while one has a train every few minutes and the other leaves you waiting half an hour if yours is cancelled. You'd normally find that out after moving in.

This map answers both at once: every area on one page, on an ordinary day and on a bad one.

## What You Can Do

### Find Areas

- Type a station, postcode or address into the workplace box, or click it to choose one of seven office areas or a point on the map. Type over it when you change jobs.
- Add a second workplace in a box of its own, and each area shows the longer of the two commutes
- Switch between the trip to work and the trip home, and choose the time
- Switch between three kinds of day:

  | Kind of day | What it shows |
  | --- | --- |
  | `Scheduled` | The timetable, with no delays |
  | `Typical day` (P50) | Half of journeys are quicker |
  | `Bad day` (P90) | 9 in 10 journeys are quicker |

- Set the longest commute and highest rent you'd accept, or tick `Include council tax and travel` to make it one budget for all three. You can also limit crime, air pollution, and the walk to schools and parks. A dark line surrounds the areas that fit, and the rest turn paler. If nowhere fits, the map suggests which limit to loosen and how many areas that would bring back.
- Colour the map by commute, rent, total cost, crime, delay risk (the minutes a bad day adds), noise, air quality, green space, or the walk to parks, schools, supermarkets and gyms. For schools, choose primary, secondary or any, and the lowest rating. You can also draw the train and tube lines on top.
- Walk, cycle or drive to the station, change your walking speed, limit changes, or avoid buses and dearer high-speed trains

### Look Closer at One

- Click an area, or look it up by name, station or postcode. Areas are named after places that people know, with the nearest station underneath.
- See each step of the journey, how often trains run, how busy they are, which have air conditioning and when the last one leaves
- Check your backups: another station that takes little longer, and the quickest way if a line on your route stops
- See how the commute changes with the time you travel, or check the journey on TfL's website
- Add up rent, council tax and travel for the days you go to the office, with your railcard or station parking, and see typical sold prices
- Find up to three similar areas that would cost at least £50 less a month
- Open homes to rent there on Rightmove, Zoopla or OpenRent, up to what your budget leaves for rent
- See what stands out in a sentence, and check crime, green space, pubs, restaurants, cafés, broadband, air quality, noise and flood risk. Coloured dots show how most of them compare with the rest of the map.
- Find the three nearest parks, supermarkets, convenience stores, gyms, schools, GPs and hospitals by name, on foot or, if you drive, by car where that's quicker
- See who lives nearby, by age, families and private renting
- Time Saturday trips to Soho, Shoreditch, Heathrow, Gatwick and up to three places of your own, plus the late trip and last train home from Soho
- Expand the details over most of the map on a computer. They stay open while you change the settings.

### Compare and Decide

- Rank areas under `Top areas` by best match, rent, commute or total cost, or chart what a longer commute would save. Tick what matters to you, such as quiet streets, clean air or a park nearby, and best match counts it too.
- Find each of the top areas by its number on the map, and go through them one by one without going back to the list. Nearby stations share a row. On a computer, expand the list to set the best five side by side.
- Put up to five areas and five flats you've found side by side, or three areas on a phone. Full screen starts with what stands out about each, such as `Quickest, by 10 min`, then shows every figure at once. Flats use their own rent, size and council tax band.
- Compare every area with where you live now
- Press Back to close what you opened last, without losing your settings. On a computer, it also returns to the area before.
- Come back to your last search, save others, share an area or comparison, print the details or export the list

Your last search stays in your browser. So do your home, saved flats and own quick-trip places, which are never part of a shared link.

### More Pictures

<details>
<summary>First visit: say where you work</summary>

![Opening screen over the map that asks 'Where do you work?', with a search box, seven office areas, tick boxes for walking, cycling or driving to the station, and optional limits for commute, bedrooms and rent](https://github.com/user-attachments/assets/f7fdad62-e2ca-43a3-9093-fa11e9dd7320)

</details>

<details>
<summary>Everything about one area, expanded</summary>

![Details of Blackheath over most of the map: each step of the journey, the quickest ways without Southeastern or the Northern line, times for other arrivals, monthly cost, neighbourhood, crime, who lives nearby, Saturday trips and similar but cheaper areas](https://github.com/user-attachments/assets/6a17f996-f67b-4e07-9f0e-b97a5ff7ddac)

</details>

<details>
<summary>Top areas for two workplaces</summary>

![Map coloured by the longer commute to King's Cross and Canary Wharf, with a line around the areas within 45 minutes. The best matches are numbered on the map and listed on the right, starting with Abbey Wood and Leyton](https://github.com/user-attachments/assets/cb1c1e90-15e2-467e-9809-818e9e36f535)

</details>

<details>
<summary>What a longer commute saves</summary>

![Chart of total monthly cost against commute time, which says that 20 more minutes saves about £450 a month, near Walthamstow instead of King's Cross](https://github.com/user-attachments/assets/1f5a789a-beb8-4392-ab9b-821bfbfc2e28)

</details>

<details>
<summary>Three areas side by side</summary>

![Full-screen table comparing Blackheath, Wimbledon and Ealing. It starts with what stands out about each, then gives commute, train frequency, backups if a line stops, crowding, monthly cost, crime and amenities](https://github.com/user-attachments/assets/aa73308b-1db8-417c-9db2-1b9fa7185c54)

</details>

<details>
<summary>Three saved flats side by side (made up)</summary>

![Full-screen table comparing invented flats in Walthamstow, Balham and Ealing by what stands out, commute, their own rent, total cost, rent per square metre, council tax band and notes](https://github.com/user-attachments/assets/b3744edd-f917-4b99-8c44-266f6aa95019)

</details>

<details>
<summary>On a phone</summary>

![Phone screen with a search box and buttons for filters, top areas and train lines above the map, and the card explaining its colours at the bottom](https://github.com/user-attachments/assets/3892ffc9-bf05-4b7c-879c-92c85af265b9)

![Phone screen with the route from Wood Green to King's Cross on the map, above a panel that gives its commute, monthly cost and neighbourhood](https://github.com/user-attachments/assets/b7852544-c43c-4d38-9228-451f828584bb)

</details>

## What It Doesn't Know

Use the map to narrow down where to look, then check the details yourself.

- **Bad days are simulated.** They come mostly from published averages for each line or train company, not from a record of what each train did.
- **Today's problems and planned engineering works** don't change the times, though live Tube and DLR disruption is shown beside them
- **Some buses are missing**, mainly ones outside London that TfL doesn't run
- **Travel costs are for adults, without National Rail season tickets.** `Up to` marks a price that a season ticket, or sometimes a weekly cap, could beat. Some routes have no price, so their total says what is missing.
- **Rents are estimates** for a borough or district, not adverts, and the monthly total leaves out bills
- **Noise** covers roads and railways, but not aircraft
- **Times are usually shorter than TfL's**, partly because TfL walks more slowly and carries on to the office door. You can [change both](web/README.md#how-close-to-tfls-planner).

## How It Works

```mermaid
flowchart LR
  A[Timetables, street maps,<br>housing and local figures] --> B[Data pipeline<br>Python, once a week]
  B --> C[Small data files]
  C --> D[Routing engine<br>Rust, in your browser]
  D --> E[Map<br>TypeScript]
```

1. Once a week, the pipeline reads timetables for one ordinary weekday and Saturday, and works out walks, cycle rides and drives to each station along real streets
2. Your browser downloads the results and finds the routes itself, so moving a slider needs no server. That takes Chrome from 2021, or Firefox or Safari from 2023. Older browsers are asked to update, and can show an example with made-up figures.
3. For each area, the engine takes the shortest journey from door to door that arrives in the 30 minutes before your chosen time. That includes the walk to the station, reaching the platform and changing trains.
4. It then replays that commute over 50 or 100 simulated days. It assumes that trains on the same line tend to be late together, and that any train can be cancelled.

| Folder | Contents |
| --- | --- |
| [`web/`](web/README.md) | The map, and how each figure is worked out |
| [`engine/`](engine/README.md) | The routing engine and its file formats. It must stay under 150 KiB when compressed |
| [`etl/`](etl/README.md) | The data pipeline, with its sources and estimates |
| [`recorder/`](recorder/README.md) | A small Cloudflare Worker that records live trains, to check the bad days against |
| [`docs/hosting.md`](docs/hosting.md) | Hosting the site, and what to do when an automatic check fails |
| [`docs/experiments/`](docs/experiments) | Other approaches that were measured, and why they were or weren't used |

## Engineering Challenges

### Routing to a Whole City in the Browser

Every change of workplace or time needs a route from about 38,000 areas, and asking a server each time would be slow and cost money. Instead, a Rust engine compiled to WebAssembly runs in a background thread of the browser. It goes through the timetable once, from the last train to the first (a connection scan), noting how soon each stop can reach work. That one pass answers every area at once: about 5 ms on an Apple M5 Max laptop, with some 20,000 train, tram and boat trips in the timetable. The engine has no `unsafe` code and is a 114 KB download. A check on each change to the engine fails if it passes 150 KiB (154 KB).

### Simulating Bad Days

Published figures give a line's typical delays, not what they do to a journey with two changes. So the engine replays each commute over 100 days, or 50 with buses, missing connections and rerouting as a person would. Many trains are equally late on several of those days, so it follows each one once for all of them and [times up to 64 days in a single pass](docs/experiments/delayed-days-together.md), comparing 16 at a time with WebAssembly SIMD. It assumes that trains on a line tend to be late together (a one-factor Gaussian copula with `rho = 0.75`), which [live recordings will test](docs/experiments/linked-delays.md) for TfL's trains, and that each is cancelled on its own. Each line and train gets an even spread of good and bad days instead of purely random ones, and the same seed every time, so the map never changes by itself. A rail map takes about 30 ms, a third of what it took to go through the days one by one. With different random numbers, its bad days would move by 1.3 minutes on average.

### Adding Buses Without Slowing the Trains

Buses add about 85,000 trips to those 20,000, and take the timetable from 440,000 stop times to 3.4 million. Three things keep that manageable:

- Trains have their own files, so the first map never waits for buses
- About 20,000 bus stops are merged into 8,300, one for each hexagon of a grid about 350 m across
- From each place, you can walk to only one stop of each route and direction, because more walks would slow every search

A map with buses takes about 20 ms by the timetable, or about 170 ms with 50 simulated days.

### Shrinking 24 MB of Timetables and Walks to 3.2 MB

The timetables, delays and journeys to the station are binary files, laid out column by column so that the engine can read them directly. Compressing them with gzip gives 8.7 MB. Storing each time as the difference from an earlier one first, which is usually a small number that repeats, gives 3.2 MB. The browser undoes this in place and checks each file's SHA-256, and downloads the original if anything is wrong. This also stops a new timetable from being paired with old delays while an update is being published.

### Reading 150 MB of a 1.7 GB Archive

Police forces publish street crime as one zip of 1.7 GB, but the map needs only about 220 of its 4,490 files. A zip lists its contents at the end, so the pipeline downloads that list first with an HTTP `Range` request, then only the files it wants: about 150 MB. It asks for the same version each time (`If-Match`), so an archive replaced halfway through can't mix two months.

### Not Publishing a Broken Map

The data updates itself every week, and a source can lose a whole line without any error. Before a new map goes live, the engine works out journeys to three workplaces with the old data and the new. If over 30% of areas move by more than 4 minutes for any of them, or over 2% lose their route, the old map stays. It also stays if any line loses nearly all of its weekday trains. A separate check compares 30 journeys with TfL's planner every month.

## Run It Locally

Start with the map. The other steps are only for work on the engine or the data.

### 1. The Map

You need [Node.js](https://nodejs.org) 22.22.2+, 24.15+ or 26+. There are no API keys to set up.

```bash
cd web
npm ci
npm run dev
```

Open the address it prints, usually <http://localhost:5173>. It shows a small network, marked `Made-up figures`.

### 2. The Map With the Real Routing Engine

This runs the Rust engine on a tiny sample network, so expect only a handful of coloured areas. You need [Rust](https://rustup.rs) and a matching version of `wasm-bindgen-cli`:

```bash
cargo install wasm-bindgen-cli --version 0.2.131 --locked
```

From the repository root, build the engine and its sample data:

```bash
cargo build --release --locked -p router-wasm --target wasm32-unknown-unknown
wasm-bindgen --target web --out-dir target/pkg target/wasm32-unknown-unknown/release/router_wasm.wasm
cargo run --locked -p router-wasm --example write_snapshots -- target/pkg
```

Serve those files in one terminal:

```bash
cd web
npx vite preview --outDir ../target/pkg --port 8080
```

Then start the map in another. `Made-up figures` should be gone:

```bash
cd web
VITE_SNAPSHOT_BASE_URL=http://localhost:8080 npm run dev
```

### 3. Real London Data

This builds the Tube, DLR, tram and river bus map. You need [`uv`](https://docs.astral.sh/uv/), which also installs Python, but no API keys. The downloads total about 320 MB.

```bash
mkdir -p data/tfl data/osm
curl -Lo data/tfl/journey-planner-timetables.zip \
  https://tfl.gov.uk/tfl/syndication/feeds/journey-planner-timetables.zip
curl -Lo data/osm/greater-london-latest.osm.pbf \
  https://download.geofabrik.de/europe/united-kingdom/england/greater-london-latest.osm.pbf
```

Choose an ordinary weekday and Saturday in the next few weeks in place of these dates:

```bash
cd etl
uv sync
uv run commute-etl snapshot build \
  --tfl-archive ../data/tfl/journey-planner-timetables.zip \
  --weekday 2027-01-19 --saturday 2027-01-23 \
  --osm ../data/osm/greater-london-latest.osm.pbf \
  --out-dir ../data/snapshot
```

To see it, copy the two `router_wasm` files from `target/pkg` into `data/snapshot`, then serve that folder instead of `target/pkg` as in step 2. The [pipeline guide](etl/README.md#packaging-and-publishing-snapshots) explains how to add trains, buses, delays, rents and the rest.

### 4. Tests and Checks

Pull requests run the checks for the parts they change:

| Folder | Commands |
| --- | --- |
| `web/` | `npm run typecheck`, `npm test`, `npm run build` |
| Repository root, for the engine | `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace` |
| `etl/` | `uv run ruff format --check . ../scripts`, `uv run ruff check . ../scripts`, `uv run pyrefly check src tests ../scripts/*.py`, `uv run pytest` |
| `recorder/` | `node --test` |

## Automatic Checks

GitHub emails the maintainer when one of these fails:

| When | What is checked |
| --- | --- |
| Every day | [Whether the site or engine got slower](web/README.md#speed-checks) |
| Every night | [Whether the day's train recordings are complete](recorder/README.md) |
| Every week, before new data goes live | [Whether too much changed](docs/hosting.md#8-when-a-new-map-isnt-published). If so, the old map stays |
| Every week | [Whether fares and other typed-in figures are due another look](docs/hosting.md#6-figures-that-need-checking) |
| Every month | [Whether journey times have moved away from TfL's](docs/hosting.md#7-journey-times-against-tfl) |

## Data Sources

Sources marked OGL are under the [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/).

- **Tube, DLR, tram, river and bus timetables, fare zones, crowding and live status** – [Powered by TfL Open Data](https://tfl.gov.uk/corporate/terms-and-conditions/transport-data-service). Contains OS data © Crown copyright and database rights 2016 and Geomni UK Map data © and database rights [2019].
- **National Rail, Elizabeth line and Overground timetables** – Rail Delivery Group, under the Rail Settlement Plan data licence, converted by [gb-transit](https://github.com/planarnetwork/gb-transit), with station locations from the Department for Transport's NaPTAN (OGL)
- **Reliability of those trains** – Office of Rail and Road [performance statistics](https://dataportal.orr.gov.uk/statistics/performance/passenger-rail-performance/), where TfL has no figures for the line
- **Streets, places, green space, search and base map** – © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), with search by Nominatim. The OpenStreetMap places listed in `places.bin`, and in the [list that areas are named after](web/README.md#names-of-areas), are available under the [Open Database License](https://opendatacommons.org/licenses/odbl/).
- **Driving speeds** – Department for Transport [A road speeds](https://www.gov.uk/government/statistical-data-sets/average-speed-delay-and-reliability-of-travel-times-cgn) and [Journey Time Statistics](https://www.gov.uk/government/statistical-data-sets/journey-time-statistics-data-tables-jts) (OGL)
- **Postcodes** – [postcodes.io](https://postcodes.io/) and the ONS Postcode Directory (OGL)
- **Rents and sale prices** – Office for National Statistics and HM Land Registry Price Paid Data (OGL)
- **Ages, private renting and families** – Office for National Statistics, [Census 2021](https://www.nomisweb.co.uk/sources/census_2021_bulk) (OGL)
- **Street crime** – police forces in and around London via [data.police.uk](https://data.police.uk/), with ONS Census 2021 populations (OGL)
- **Noise and flood risk** – Defra strategic noise mapping round 4 © Department for Environment, Food & Rural Affairs copyright and/or database right 2023, and Environment Agency flood maps © Environment Agency copyright and/or database right 2025 (OGL)
- **GPs and hospitals** – contains information from NHS England, licenced under the current version of the [Open Government Licence](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/)
- **Council tax, schools, broadband and air quality** – MHCLG, Ofsted, Ofcom Connected Nations 2026 and Defra modelled background maps (OGL)
