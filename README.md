# London Commute Map

[![CI](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/ci.yml/badge.svg?event=pull_request)](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/ci.yml)
[![Rust CI](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/rust-ci.yml/badge.svg?event=pull_request)](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/rust-ci.yml)
[![Web CI](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/web-ci.yml/badge.svg?event=pull_request)](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/web-ci.yml)

**Find where you could live in and around London, based on how long the commute really takes – including on a bad day.**

Try the live map at [london-commute-map.pages.dev](https://london-commute-map.pages.dev/).

Most commute maps assume every train runs on time. This one models what happens when trains and buses are delayed or cancelled. Pick one or two workplaces, and the map colours each neighbourhood by its door-to-door time, monthly rent, street crime or delay risk.

![Bad-day (P90) weekday morning commute times to King's Cross with Tube and DLR lines overlaid and the Cutty Sark for Maritime Greenwich journey breakdown open](https://github.com/user-attachments/assets/a1d35e20-a2d5-47d9-afec-99bd095a59f0)

> [!NOTE]
> The live site runs the Rust/WebAssembly routing engine in your browser on real Tube, DLR and Greater London TfL bus timetables, 2026 TfL delay profiles (powering the typical day, bad day and delay risk), OpenStreetMap walking and cycling times, and ONS/HM Land Registry rents and sold prices (currently snapshot `2026-12-29-v4`). Street crime (`crime.bin`) and neighbourhood context (`neighbourhood.bin`) are built into the data pipeline and web UI and activate automatically once included in a published snapshot. Elizabeth line, Overground and National Rail trains appear once a snapshot built with them is published; until then, a badge on the map says they aren't loaded. Running `npm run dev` locally defaults to a built-in demo network for zero-setup startup. See [Project Status](#project-status) for details.

**Contents:** [Features](#features) · [Screenshots](#screenshots) · [How Commute Times Are Calculated](#how-commute-times-are-calculated) · [Engineering Challenges](#engineering-challenges) · [Run It Locally](#run-it-locally) · [How It Works](#how-it-works) · [Project Status](#project-status) · [Data Sources](#data-sources)

## Features

- **Three views of the same commute** – compare scheduled, typical and bad-day reach:

  | View | What it shows |
  | --- | --- |
  | Scheduled | On a weekday, if every service runs on time |
  | Typical day (P50) | Half of journeys take this long or less |
  | Bad day (P90) | 9 in 10 journeys take this long or less |

- **Flexible commute times** – switch weekday views between arriving at work (`Arrive by` 07:30–10:00, default 09:00) and leaving the office (`Leave at` 16:30–19:30, default 17:30)
- **Walk, cycle, drive, buses and transit lines** – pick `Walk`, `Cycle` or `Both` station access (5–45 minutes for Walk, 5–30 for Cycle or Both, default 30), or [`Drive`](web/README.md#how-results-are-calculated) to a station outside London (up to 20 minutes, with 5 to park and walk in), toggle Greater London TfL buses (`Include buses`) and Southeastern's dearer `High-speed trains`, limit each commute to `Direct only`, `Up to 1` or `Up to 2` changes, and overlay colour-coded `Transport lines` from the active timetable
- **Four map overlays** – colour neighbourhoods by `Commute`, `Rent` (`1-bed`, `2-bed`, `3-bed` or `All` monthly rents with a max-budget slider), `Delay risk` (minutes a bad day adds, showing where delays hit hardest), or `Crime` (annualised residential street crime per 1,000 residents, activating once `crime.bin` is included in a published snapshot)
- **Journey breakdown and quick trips** – click any hexagon to draw its route on the map, inspect every walk, station entry, ride, transfer, exit and the biggest delay risk, check a walk-only alternative (up to 35 minutes by default), and view Saturday times to Soho, Shoreditch, Heathrow, Gatwick and up to three places you choose, arriving by 14:00, plus the trip home from Soho at 23:30
- **Neighbourhood context and property links** – when `neighbourhood.bin` is included in a published snapshot, the card also adds borough, Council Tax Band D (included in an estimated monthly total with rent and travel), walk times to parks, supermarkets and gyms (plus GPs, hospitals and schools by minimum Ofsted rating and type), gigabit broadband, air quality, road and rail noise, flood risk, and pre-filled Rightmove, Zoopla and OpenRent search links
- **`Top areas` shortlist and comparison** – rank matching areas by `Best match`, `Cheapest` or `Fastest`, pin up to 3 neighbourhoods into the `Compare` tray, and filter by `Max crime` (`Any`, `≤50`, `≤80`, `≤110`, activating once `crime.bin` is included in a published snapshot)
- **Two workplaces and place search** – add a second workplace to colour each area by the longer commute, drop a custom pin, or search presets, stations, UK postcodes/outcodes (`postcodes.io`) and other places in and around London (OpenStreetMap Nominatim on submit)
- **Shareable URLs and mobile layout** – copy a URL synced to your current filters and pins, or browse on phones using the floating search bar, the card that explains the map's colours, and swipeable bottom sheets

## Screenshots

<details>
<summary>Delay risk overlay (minutes a bad day adds) with Tube and DLR lines</summary>

![Delay risk map showing where bad-day (P90) commutes diverge most from scheduled times across Greater London](https://github.com/user-attachments/assets/9fe92629-ad45-4488-ae3b-5f9b77d31e72)

</details>

<details>
<summary>Two workplaces (King's Cross and Canary Wharf), 1-bed rent overlay and Top areas shortlist</summary>

![Dual-workplace overlap for King's Cross and Canary Wharf coloured by 1-bed monthly rent with the Top areas Best match drawer open](https://github.com/user-attachments/assets/c71be43b-a207-4dbb-840a-538dc1454800)

</details>

<details>
<summary>Side-by-side area comparison (Cutty Sark, Clapham Common and Walthamstow Central)</summary>

![Side-by-side comparison tray pinning Cutty Sark, Clapham Common and Walthamstow Central for commutes to King's Cross](https://github.com/user-attachments/assets/91a69341-3dd2-489e-b094-a4a536c509ac)

</details>

<details>
<summary>Mobile layout with floating search bar, quick-filter chips and compact controls</summary>

![Mobile map layout showing floating search bar, single-row quick chips, Tube and DLR lines and bottom summary pill](https://github.com/user-attachments/assets/e8c15e35-d084-4f21-9480-62f9a547266e)

</details>

## How Commute Times Are Calculated

Every hexagon on the map is an [H3 resolution-9](https://h3geo.org) cell (roughly 350 m across). Each door-to-door commute time adds station access, station entry/exit, and transit/transfer time, then simulates delays and caps the result with a direct walk where that is quicker. At the workplace end, preset offices finish at the station entrance unless you add a `Walk from station to office`, while dropped pins also add the walk to the pin from whichever nearby station or stop makes the trip quickest:

1. **Home to station** – the data pipeline runs shortest-path searches over OpenStreetMap footpaths at 4.8 km/h (up to 45 minutes, default filter 30; the web app rescales these walks for its [`Slower` and `Faster` settings](web/README.md#how-results-are-calculated)) and cycleways at 15 km/h plus a 2-minute lock/unlock allowance (up to 30 minutes), recording the time between every rail station and the typical (median) street in each nearby hexagon. Bus stops are grouped into H3 resolution-9 clusters, and walks to them are timed along the same streets, for up to 15 minutes or your Max Walk if that is shorter. An optional file adds drives of up to 15 minutes to stations outside London, at typical peak speeds plus 5 minutes to park and walk in.
2. **Station entry and exit** – published timetables only measure platform-to-platform train times, so the pipeline adds realistic street-to-platform times at each end:
   - `1 min` for sub-surface Tube, DLR, Overground and National Rail platforms
   - `2 min` baseline for deep-level Tube lines and the Elizabeth line (including their surface stations)
   - `3 min` for 12 smaller deep stations (such as Old Street, Camden Town and Belsize Park)
   - `4 min` for 18 major multi-level hubs and deep lift/escalator stations (such as King's Cross St. Pancras, Bank, Angel, Waterloo and Canary Wharf)
   - `5 min` for Hampstead (the deepest Tube station at 58.5 m, with lift-only access)

   The 4–5 minute deep-hub tiers apply from the next published snapshot; the current live snapshot (`2026-12-29-v4`) predates that change, so King's Cross exit still shows 3 minutes in the screenshot above.
3. **Train and bus legs plus transfers** – the Rust engine searches the real timetable across weekday morning (06:00–10:00), weekday evening (16:00–22:30), Saturday afternoon (12:00–14:00) and late Saturday (22:30–03:00) windows, allowing up to 4 transit legs. Connections follow these transfer rules:

   | Transfer type | Rule |
   | --- | --- |
   | Same-station line change | `4 min` default; `5 min` at 8 major hubs (Euston, Green Park, King's Cross St. Pancras, Liverpool Street, Oxford Circus, Paddington, Victoria, Waterloo); `6 min` at Bank |
   | Shared-platform lines | No walking transfer between Circle, District, Hammersmith & City and Metropolitan lines |
   | Same-stop connection buffer | Minimum `1 min` between rail services; `3 min` when either leg is a bus |
   | Cross-station walk (up to 500 m) | Walk at 4.8 km/h with a 1.3x street detour, plus `4 min` when changing trains (or platform access time when entering or leaving) |
   | Bus transfers | Walk of up to 15 minutes along real streets: bus-to-rail takes at least `2 min` to the entrance, plus platform access time, and uses the quickest stop of each route and direction; bus-to-bus takes at least `4 min`, and uses the nearest |
4. **Direct-walk cap** – a door-to-door walk from the hexagon to the workplace is estimated from straight-line distance times a 1.3x street detour at 4.8 km/h, or at the walking speed you choose. Whenever that walk is 30 minutes or less, it caps the reported commute time so nearby areas never show a slower transit route; walks up to 35 minutes also appear as a walk-only alternative in the journey card. Raising Max Walk above 30 minutes increases the cap to the selected limit and shows alternatives up to at least that limit.
5. **Choosing the journey** – of the journeys that arrive in the 30 minutes up to your chosen time, the map takes the shortest from door to desk. From Hatfield to King's Cross by 09:00, that is leaving at 08:06 and taking 38 minutes, not the slow train at 08:09 that takes 51. Trips home mirror this, with the shortest that leaves work in the 30 minutes after your chosen time. It also takes a journey that arrives sooner, or leaves work later, if that saves time, so it rarely counts a wait at a change just to arrive within the 30 minutes.
6. **Typical day (`P50`) and bad day (`P90`)** – people set off for the scheduled journey, then the engine replays the timetable with seeded random delays and cancellations and gets them there as soon as it can (`Xoshiro256**` seeded via `SplitMix64` from fixed seed `42` so results are repeatable). It simulates 100 days for rail alone and 50 with buses. `P50` is the middle day. 9 in 10 days take no longer than `P90`. Each line and each trip gets an even spread of good and bad days in a random order, which steadies the map more than leaving their number to chance. Delays on services sharing a delay profile are correlated (`rho = 0.75`) so a disrupted line slows consecutive trains together instead of letting passengers jump onto an on-time train two minutes later, while individual cancellations stay independent per trip. Enabling a second workplace scores each hexagon by the longer of the two commutes.

## Engineering Challenges

### Browser-Speed Transit Routing Inside a 150 KiB WebAssembly Budget

Calculating routes on a server for every slider drag or pin drop would add latency and hosting cost. Instead, all routing runs locally in the user's browser on a background thread (a Web Worker), using a memory-safe Rust engine (zero `unsafe` code, scanning each timetable once per search and compiled to `wasm32-unknown-unknown`). Storing timetables, transfers and map cells in flat lists and reusing working memory across simulation runs keeps the map responsive while holding the release `router_wasm_bg.wasm` binary under a CI-enforced 150 KiB (`153,600` bytes with `gzip -9`) budget.

### Realistic Delay Simulation Without Server Compute

Giving every train an independent random delay breaks down on high-frequency London Underground lines: if one Victoria line train is 8 minutes late, an independent simulation simply boards the next train 2 minutes later and reports almost no delay. Instead, each simulated run draws one shared disruption level per delay profile so consecutive trains on a disrupted line slow down together (a one-factor Gaussian copula with `rho = 0.75`), looks up the matching delay on a simple 9-point curve (via an Abramowitz–Stegun normal CDF approximation and piecewise-linear quantile interpolation), and keeps cancellations independent per train – all in pure Rust with no heavy maths libraries.

### Scaling From 317 Rail Stations to Greater London Buses

London has tens of thousands of bus stops and hundreds of bus routes; downloading and routing across every individual stop upfront would stall first paint and make the map sluggish. The pipeline merges nearby stops into each map hexagon (H3 resolution-9 clusters), limits walks to 15 minutes, uses one stop of each route for each place people change, and writes separate `timetable_buses.bin` and `h3_walks_buses.bin` files. The browser renders the rail map first while loading the bus network in the background, and steps down from 100 to 50 simulated days when buses are active so interactions remain responsive.

### Streaming 1.7 GB Open Data Archives Over HTTP Range Requests

`data.police.uk` publishes street crime for police forces across England, Wales and Northern Ireland in a single archive (`latest.zip`, around 1.7 GB), even though the map only needs the trailing 12 months from the forces in and around London. Rather than downloading the entire file on every refresh, `crime.py` reads the ZIP's index (with ZIP64 support) using partial downloads (HTTP `Range` requests) and fetches only the matching CSV files. Checking server version tags (`If-Match`, `ETag` and `Last-Modified`) and writing to a temporary file before renaming ensures mid-download archive updates or unexpected HTTP 200 error pages cannot silently corrupt local caches.

### Six Compact Binary Formats

Sending timetables, delay curves, walk/cycle times, rents, crime rates and neighbourhood data as plain text (JSON) would create tens of megabytes of download and slow browser parsing. Instead, the project stores each dataset in a compact binary file laid out column by column (little-endian), checking file headers, offsets, value ranges and sort order on load. The four core routing and housing formats (`LCMT`, `LCMD`, `LCMW` and `LCMR`) are shared across Python (`etl`), Rust (`router-core`) and TypeScript (`web`), with shared reference test files (golden fixtures in `engine/router-core/tests/golden/`) verified in CI to protect the `LCMT`, `LCMD` and `LCMW` layouts plus legacy `LCMR` v2 decoding (while writers emit `LCMR` v3). The two newer optional overlays (`LCMC` for street crime and `LCMN` for neighbourhood context) are shared between Python (`etl`) and TypeScript (`web`) and decoded directly in the browser Web Worker rather than in Rust.

## Run It Locally

Start with the map. The other steps are only needed to work on the routing engine or the data pipeline.

### 1. The Map

You need [Node.js](https://nodejs.org) 22.22.2+, 24.15+ or 26+. There are no API keys to set up.

```bash
cd web
npm ci
npm run dev
```

Open the address it prints, usually <http://localhost:5173>.

### 2. The Map With the Real Routing Engine

Step 1 uses a simplified engine written in TypeScript. This step runs the real Rust engine compiled to WebAssembly on a small sample network, so expect only a handful of coloured dots.

You need [Rust](https://rustup.rs) and a matching version of `wasm-bindgen-cli`:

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

Then start the map in another:

```bash
cd web
VITE_SNAPSHOT_BASE_URL=http://localhost:8080 npm run dev
```

The `Demo mode` pill should no longer appear in the panel header.

### 3. Real London Data

This builds a complete Tube, DLR, Tram and River Bus snapshot bundle (`timetable.bin`, `delays.bin`, `h3_walks.bin`, `rents.bin` and `manifest.json`). You need [`uv`](https://docs.astral.sh/uv/), which also installs Python. The timetable and street downloads total about 320 MB, and no API keys are needed.

```bash
mkdir -p data/tfl data/osm
curl -Lo data/tfl/journey-planner-timetables.zip \
  https://tfl.gov.uk/tfl/syndication/feeds/journey-planner-timetables.zip
curl -Lo data/osm/greater-london-latest.osm.pbf \
  https://download.geofabrik.de/europe/united-kingdom/england/greater-london-latest.osm.pbf
```

Choose an ordinary weekday and Saturday in the next few weeks, then build a validated snapshot directory:

```bash
cd etl
uv sync
uv run commute-etl snapshot build \
  --tfl-archive ../data/tfl/journey-planner-timetables.zip \
  --weekday 2027-01-19 --saturday 2027-01-23 \
  --osm ../data/osm/greater-london-latest.osm.pbf \
  --out-dir ../data/snapshot
```

You can also enable cycling (`--build-cycles`), driving to stations outside London (`--build-drives`), buses (`--build-buses`), street crime (`--build-crime`), neighbourhood data (`--build-neighbourhood`) or run each stage separately. Without delay inputs, `delays.bin` holds only built-in Tram and River Bus estimates (plus bus profiles with `--build-buses`), and without housing inputs `rents.bin` is valid but empty; pass delay or housing files to `snapshot build` for full P50/P90 and rents, `--neighbourhood-onspd` for the postcode-based neighbourhood data and `--neighbourhood-ofsted-csv` for school walk times. To test the resulting folder in the map locally, serve `data/snapshot` alongside the compiled WASM files from Step 2 (or point `VITE_WASM_URL` at them) and start `web/` with `VITE_SNAPSHOT_BASE_URL`. See the [data pipeline guide](etl/README.md) for all commands, options and which workflows need API keys.

### 4. Tests and Checks

Pull requests run the checks for the parts they change:

| Part | Folder | Commands |
| --- | --- | --- |
| Map | `web/` | `npm run typecheck`, `npm test`, `npm run build` |
| Routing engine | Repository root | `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace` |
| Data pipeline | `etl/` | `uv run ruff format --check .`, `uv run ruff check .`, `uv run pyrefly check src tests`, `uv run pytest` |

## How It Works

```mermaid
flowchart LR
  A[Timetables, street maps,<br>housing, crime and amenities] --> B[Data pipeline<br>Python]
  B --> C[Compact binary files]
  C --> D[Routing engine<br>Rust, in the browser]
  D --> E[Map<br>TypeScript]
```

The data pipeline does the slow work ahead of time, so the map needs no server. All routing runs in a browser Web Worker on compact binary snapshots fetched directly from object storage.

| Folder | Contents | Guide |
| --- | --- | --- |
| [`web/`](web) | The map | [Map guide](web/README.md) |
| [`engine/`](engine) | The routing engine | [Engine guide](engine/README.md) |
| [`etl/`](etl) | The data pipeline | [Data pipeline guide](etl/README.md) |

## Project Status

| Part | Status |
| --- | --- |
| Map | Live at [london-commute-map.pages.dev](https://london-commute-map.pages.dev/) on Cloudflare Pages and R2, with three commute views, `Commute`, `Rent` and `Delay risk` overlays, `Transport lines`, `Top areas` shortlist (`Best match`), side-by-side comparison tray, dual workplaces, postcode/place search, Soho/Shoreditch/Heathrow/Gatwick quick-checks, mobile bottom sheets and shareable URLs (`Crime` overlay and `Max crime` filter activate once `crime.bin` is included in a published snapshot; neighbourhood metrics and outcode-gated property links activate once `neighbourhood.bin` is included) |
| Routing engine | Rust/WASM engine bundled with the Pages deploy and checked against a 150 KiB gzip size budget in CI; core formats (`LCMT`, `LCMD`, `LCMW`, `LCMR`) have shared cross-language golden tests |
| Tube, DLR, Tram, River Bus and bus timetables | Built from TfL TransXChange data (Tram and River Bus from the next published snapshot) for weekday mornings, weekday evenings, Saturday afternoons and late Saturdays, with realistic 1–5 minute station entry/exit times and H3-clustered Greater London bus routing; automated via [`snapshot-refresh.yml`](.github/workflows/snapshot-refresh.yml) |
| Walking and cycling sheds | Built from OpenStreetMap footpaths and cycleways onto H3 resolution-9 cells (`h3_walks.bin`, `h3_cycles.bin`, `h3_walks_buses.bin`) |
| Drives to stations | Built by the weekly refresh from OpenStreetMap roads and car parks, at typical morning peak speeds, for stations outside London (`h3_drives.bin`) |
| Last trains home | Built by the weekly refresh from one ordinary weeknight, 22:00 to 04:00 (`timetable_late.bin`) |
| Delays and cancellations | Built from TfL service status, service operated % and Excess Journey Time priors (plus optional National Rail HSP and live TfL recordings), with fixed estimates for Tram and River Bus where no TfL data exists; 2026 TfL delay profiles are active on the live site via a correlated Gaussian copula Monte Carlo simulation |
| Rents and sale prices | Rebuilt by the weekly refresh from the newest releases (or by hand with `rents prep` and `rents build`), writing `LCMR` v3 bedroom-band rents (`1-bed`, `2-bed`, `3-bed` and `All`), sold prices, sales counts and latest sold dates from ONS PIPR, ONSPD and HM Land Registry Price Paid Data |
| Street crime | Automated via `crime build` and `snapshot build --build-crime`, writing `crime.bin` (`LCMC` v1) with LSOA-normalised annualised residential and total crime rates per 1,000 residents, category breakdowns, London percentiles and high-footfall warnings from `data.police.uk` and ONS Census 2021 TS001; ready for the next snapshot publish |
| Neighbourhood context | Automated via `neighbourhood build` and `snapshot build --build-neighbourhood`, writing `neighbourhood.bin` (`LCMN` v4) with each council's Band D Council Tax, OSM park/supermarket/gym walk times, NHS GP/hospital walk times, optional walk times to the nearest school by minimum Ofsted rating (Expected standard, Good or Outstanding) and type (any, primary or secondary), Ofcom gigabit broadband coverage, Defra NO₂/PM2.5 air quality, Defra road and rail noise, and Environment Agency flood risk; ready for the next snapshot publish |
| Overground, Elizabeth line and National Rail | Built by the weekly refresh from the gb-transit GTFS feed (`--rail-gtfs`), with operator-level delay estimates from the Office of Rail and Road. [Permission to republish the timetable](#data-sources) hasn't been confirmed. A parser for the official ATOC CIF feed (`rail timetable`) is also ready and awaiting Rail Data Marketplace credentials |

## Data Sources

- **Timetables, fare zones, train crowding and live status** – [Powered by TfL Open Data](https://tfl.gov.uk/corporate/terms-and-conditions/transport-data-service). Contains OS data © Crown copyright and database rights 2016 and Geomni UK Map data © and database rights [2019]
- **National Rail, Elizabeth line and Overground reliability** – operator averages from the Office of Rail and Road's [passenger rail performance statistics](https://dataportal.orr.gov.uk/statistics/performance/passenger-rail-performance/), used where no line-level data is available
- **National Rail, Elizabeth line and Overground timetables** – Rail Delivery Group, under the Rail Settlement Plan data licence, converted by [gb-transit](https://github.com/planarnetwork/gb-transit), with station locations from the Department for Transport's NaPTAN under the [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/). It isn't clear whether that data licence lets this map publish files made from the timetable, and Rail Delivery Group hasn't been asked to confirm it. The map is not commercial
- **Streets, amenities, place search and base map** – © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright) (including OpenStreetMap Nominatim for submit-only place search). The OpenStreetMap places listed in `places.bin` are available under the [Open Database License](https://opendatacommons.org/licenses/odbl/)
- **Driving speeds** – Department for Transport [average speeds on local A roads](https://www.gov.uk/government/statistical-data-sets/average-speed-delay-and-reliability-of-travel-times-cgn) (table CGN0503) and [Journey Time Statistics](https://www.gov.uk/government/statistical-data-sets/journey-time-statistics-data-tables-jts), under the [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/)
- **Postcodes** – [postcodes.io](https://postcodes.io/) and ONS Postcode Directory (ONSPD), under the [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/)
- **Rents and sale prices** – Office for National Statistics (PIPR) and HM Land Registry Price Paid Data, under the [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/)
- **Street crime** – Metropolitan Police Service, City of London Police and the forces around London via [data.police.uk](https://data.police.uk/), normalised by ONS Census 2021 usual-resident populations (TS001), under the [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/)
- **Noise and flood risk** – Defra strategic noise mapping round 4 (road and rail) © Department for Environment, Food & Rural Affairs copyright and/or database right 2023, and Environment Agency Risk of Flooding from Rivers and Sea and from Surface Water © Environment Agency copyright and/or database right 2025, under the [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/)
- **GP surgeries and hospitals** – NHS England's Organisation Data Service (GP practices and branch surgeries) and Estates Returns Information Collection 2025/26 (hospitals). Contains information from NHS England, licenced under the current version of the [Open Government Licence](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/)
- **Council tax, schools, broadband and air quality** – MHCLG Council Tax Levels Set by Local Authorities in England (Table 10, 2026–27), Ofsted state-funded schools management information, Ofcom Connected Nations 2026 fixed broadband coverage and Defra PCM 2024 modelled background NO₂ and PM2.5 maps, under the [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/)
