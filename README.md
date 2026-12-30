# London Commute Map

[![CI](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/ci.yml/badge.svg)](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/ci.yml)
[![Rust CI](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/rust-ci.yml/badge.svg)](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/rust-ci.yml)
[![Web CI](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/web-ci.yml/badge.svg)](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/web-ci.yml)

**Find where you could live in London, based on how long the commute really takes – including on a bad day.**

Try the live map at [london-commute-map.pages.dev](https://london-commute-map.pages.dev/).

Most commute maps assume every train runs on time. This one models what happens when trains and buses are delayed or cancelled, and how long it takes to get home late on a Saturday. Pick one or two workplaces, and the map colours each neighbourhood by its door-to-door time, monthly rent, street crime or delay fragility.

![P90 weekday morning commute times to King's Cross with Tube and DLR lines overlaid and the Cutty Sark for Maritime Greenwich journey breakdown open](https://github.com/user-attachments/assets/1d2625ab-015c-400b-a32b-501797462f9c)

> [!NOTE]
> The live site runs the Rust/WebAssembly routing engine in your browser on real Tube, DLR and Greater London TfL bus timetables, 2026 TfL delay profiles (powering P50, P90 and Reliability Fragility), OpenStreetMap walking and cycling times, and ONS/HM Land Registry rents and sold prices (currently snapshot `2026-12-29-v4`). Street crime (`crime.bin`) and neighbourhood context (`neighbourhood.bin`) are built into the data pipeline and web UI and activate automatically once included in a published snapshot; Overground, Elizabeth line and National Rail timetables are next. Running `npm run dev` locally defaults to a built-in demo network for zero-setup startup. See [Project Status](#project-status) for details.

**Contents:** [Features](#features) · [Screenshots](#screenshots) · [How Commute Times Are Calculated](#how-commute-times-are-calculated) · [Engineering Challenges](#engineering-challenges) · [Run It Locally](#run-it-locally) · [How It Works](#how-it-works) · [Project Status](#project-status) · [Data Sources](#data-sources)

## Features

- **Four views of the same commute** – compare scheduled, typical, bad-day and late-night reach:

  | View | What it shows |
  | --- | --- |
  | Scheduled | On a weekday, if every service runs on time |
  | P50 | A typical day – half of journeys take this long or less |
  | P90 | A bad day – 9 in 10 journeys take this long or less |
  | Sat 23:30 | Getting home late on a Saturday (default departure 23:30) |

- **Configurable commute times** – switch weekday views between arriving at work (`Arrive by` 07:30–10:00, default 09:00) and leaving the office (`Leave at` 16:30–19:30, default 17:30), or adjust late-Saturday departures (22:30–00:30, default 23:30)
- **Walk, cycle, buses and transit lines** – choose `Walk`, `Cycle` or `Both` station access (`5–30 mins`), toggle Greater London TfL buses (`Include buses`), and overlay colour-coded `Tube & DLR lines` extracted straight from the active timetable
- **Four map overlays** – colour neighbourhoods by `Commute`, `Rent` (`1-bed`, `2-bed`, `3-bed` and `All` monthly rents with a max-budget slider), `Crime` (annualised residential street crime per 1,000 residents when present in the snapshot) or `Fragility` (`P90 - Scheduled` minutes, showing where delays hit hardest)
- **Journey breakdown, quick trips and property links** – click any hexagon to draw its route on the map and inspect each walk, station entry, ride, transfer, exit and reliability driver, alongside P90 quick-checks to Soho and Heathrow, a direct-walk alternative (up to 35 minutes), neighbourhood details (borough, Council Tax Band D, estimated monthly rent + tax, park/supermarket/gym walk times, gigabit broadband and air quality when present), and pre-filled Rightmove, Zoopla and OpenRent links
- **`Top areas` shortlist and side-by-side comparison** – rank matching areas by `Best match` (weighted commute, rent and crime), `Cheapest` or `Fastest`, filter by `Max crime` (`Any`, `≤50`, `≤80`, `≤110`), and pin up to 3 neighbourhoods into the `Compare` tray
- **Two workplaces, search and mobile layout** – enable a second workplace to colour each area by the longer commute, search presets, stations, UK postcodes/outcodes (`postcodes.io`) or London places (OpenStreetMap Nominatim on submit), drop a custom pin, share synced URLs or use the mobile floating search bar, quick-filter chips and swipeable bottom sheets

## Screenshots

<details>
<summary>Reliability Fragility overlay (P90 minus Scheduled) with Tube and DLR lines</summary>

![Reliability Fragility map showing where P90 bad-day commutes diverge most from scheduled times across Greater London](https://github.com/user-attachments/assets/0bc3c9b5-538f-4ad0-bdd8-334256e85049)

</details>

<details>
<summary>Two workplaces (King's Cross and Canary Wharf), 1-bed rent overlay and Top areas shortlist</summary>

![Dual-workplace overlap for King's Cross and Canary Wharf coloured by 1-bed monthly rent with the Top areas Best match drawer open](https://github.com/user-attachments/assets/30eda7f5-7261-4e4e-aaa7-7af4b863ff50)

</details>

<details>
<summary>Side-by-side area comparison (Cutty Sark, Clapham Common and Walthamstow Central)</summary>

![Side-by-side comparison tray pinning Cutty Sark, Clapham Common and Walthamstow Central for commutes to King's Cross](https://github.com/user-attachments/assets/08aebb24-ce8b-4fdb-9b64-60d7a2e7dcfc)

</details>

<details>
<summary>Mobile layout with floating search bar, quick-filter chips and compact controls</summary>

![Mobile map layout showing floating search bar, single-row quick chips, Tube and DLR lines and bottom summary pill](https://github.com/user-attachments/assets/1d2625ab-015c-400b-a32b-501797462f9c)

</details>

## How Commute Times Are Calculated

Every hexagon on the map is an [H3 resolution-9](https://h3geo.org) cell (roughly 350 m across). Each door-to-door commute time adds five pieces together:

1. **Home to station** – the data pipeline runs shortest-path searches over OpenStreetMap footpaths at 4.8 km/h (up to 30 minutes) and cycleways at 15 km/h plus a 2-minute lock/unlock allowance (up to 30 minutes), recording the fastest access time from every rail station to each nearby hexagon. Bus stops are grouped into H3 resolution-9 clusters with 2-minute access inside the cluster's own hexagon and 4-minute access to its immediate neighbours.
2. **Station entry and exit** – published timetables only measure platform-to-platform train times, so the pipeline adds realistic street-to-platform times at each end:
   - `1 min` for sub-surface Tube, DLR, Overground and National Rail platforms
   - `2 min` baseline for deep-level Tube lines and the Elizabeth line (including their surface stations)
   - `3 min` for 12 smaller deep stations (such as Old Street, Camden Town and Belsize Park)
   - `4 min` for 18 major multi-level hubs and deep lift/escalator stations (such as King's Cross St. Pancras, Bank, Angel, Waterloo and Canary Wharf)
   - `5 min` for Hampstead (the deepest Tube station at 58.5 m, with lift-only access)
3. **Train and bus legs plus transfers** – the Rust RAPTOR engine searches the real timetable across weekday morning (06:00–10:00), weekday evening (16:00–21:00) and late Saturday (22:30–03:00) windows, allowing up to 4 transit legs. Changing lines inside a station takes 4 minutes by default, 5 minutes at 8 major hubs (Euston, Green Park, King's Cross St. Pancras, Liverpool Street, Oxford Circus, Paddington, Victoria and Waterloo), 6 minutes at Bank, and 0 minutes between lines that share platforms (Circle, District, Hammersmith & City and Metropolitan). Same-stop connections also require a minimum buffer of 1 minute between rail services or 3 minutes when either leg is a bus. Nearby stations within 500 m are linked on foot (4.8 km/h with a 1.3x street detour); bus-to-rail transfers link stops within 400 m (minimum 2 minutes) and bus-to-bus transfers within 300 m (minimum 4 minutes).
4. **Direct-walk cap** – a door-to-door walk from the hexagon to the workplace is estimated from straight-line distance times a 1.3x street detour at 4.8 km/h. Whenever that walk is 30 minutes or less, it caps the reported commute time so nearby areas never show a slower transit route; walks up to 35 minutes also appear as a walk-only alternative in the journey card.
5. **Typical day (`P50`), bad day (`P90`) and Saturday late night** – for weekday views, the engine replays the timetable with seeded random delays and cancellations (`Xoshiro256**` seeded via `SplitMix64` from fixed seed `42` so results are repeatable) – 50 draws for rail-only queries and 25 draws when buses are enabled – and takes the median (`P50`) and 90th percentile (`P90`). Delays on services sharing a delay profile are correlated (`rho = 0.75`) so a disrupted line slows consecutive trains together instead of letting passengers jump onto an on-time train two minutes later, while individual cancellations stay independent per trip. Saturday late night shows the scheduled journey home from the workplace, and enabling a second workplace scores each hexagon by the longer of the two commutes.

## Engineering Challenges

### Browser-Speed Transit Routing Inside a 150 KiB WebAssembly Budget

Running a multi-modal timetable router on a server for every slider drag or pin drop would be slow and costly. Instead, all routing runs locally inside a browser Web Worker using a zero-`unsafe` Rust RAPTOR implementation compiled to `wasm32-unknown-unknown`. Storing timetables, transfers and H3 access graphs in flat contiguous arrays and reusing pre-allocated scratch buffers across Monte Carlo draws keeps queries interactive while holding the release `router_wasm_bg.wasm` binary under a CI-enforced 150 KiB (`153,600` bytes with `gzip -9`) budget.

### Realistic Delay Simulation Without Server Compute

Drawing independent delays for every train breaks down on high-frequency London Underground lines: if one Victoria line train is 8 minutes late, an independent simulation simply boards the next train 2 minutes later and reports almost no delay. The engine solves this with a one-factor Gaussian copula (`rho = 0.75`) that draws one shared disruption factor per delay profile in each Monte Carlo run, maps it to a delay percentile using an Abramowitz–Stegun normal CDF approximation and 9-point piecewise-linear quantile interpolation, and keeps cancellations independent per trip – all in pure Rust with no heavy numerical dependencies.

### Scaling From 317 Rail Stations to Greater London Buses

London has tens of thousands of bus stops and hundreds of bus routes; bundling raw stop-level bus graphs into the initial download would stall first paint and slow routing. The pipeline clusters bus stops into H3 resolution-9 cells, caps bus-to-bus walking transfers at 300 m (up to 6 nearest neighbours) and bus-to-rail transfers at 400 m, and emits separate `timetable_buses.bin` and `h3_walks_buses.bin` files. In the browser, the rail map renders immediately while the worker fetches and mounts the bus network asynchronously in the background, switching from 50 to 25 Monte Carlo draws when buses are active so interactions remain responsive.

### Streaming 1.7 GB Open Data Archives Over HTTP Range Requests

`data.police.uk` publishes street crime for all 43 UK police forces in a single archive (`latest.zip`, around 1.7 GB) even though London only needs Metropolitan Police and City of London Police CSVs for the trailing 12 months. Rather than downloading the entire file on every refresh, `crime.py` reads the ZIP64 End of Central Directory and Central Directory over HTTP `Range` requests and fetches only the matching London CSV entries. Validator-bound caching (`If-Match`, `ETag` and `Last-Modified`) plus atomic temp-file staging ensures upstream archive rotations or HTTP 200 error pages cannot silently corrupt local caches.

### Six Compact Binary Formats

Serialising timetables, delay curves, H3 walk/cycle graphs, rents, crime rates and neighbourhood profiles as JSON would produce tens of megabytes of payload and slow browser parsing. The project uses six tightly packed, little-endian columnar binary formats (`LCMT`, `LCMD`, `LCMW`, `LCMR`, `LCMC` and `LCMN`) with strict header, offset, range and sort-order validation. The four core routing and housing formats (`LCMT`, `LCMD`, `LCMW` and `LCMR`) are shared across Python (`etl`), Rust (`router-core`) and TypeScript (`web`), with shared golden fixtures in `engine/router-core/tests/golden/` verified in CI to protect the `LCMT`, `LCMD` and `LCMW` layouts plus legacy `LCMR` v2 decoding (while writers emit `LCMR` v3). The two newer optional overlays (`LCMC` for street crime and `LCMN` for neighbourhood context) are shared between Python (`etl`) and TypeScript (`web`) and decoded directly in the browser Web Worker rather than in Rust.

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

This builds a complete Tube and DLR snapshot bundle (`timetable.bin`, `delays.bin`, `h3_walks.bin`, `rents.bin` and `manifest.json`). You need [`uv`](https://docs.astral.sh/uv/), which also installs Python. The timetable and street downloads total about 320 MB, and no API keys are needed.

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

You can also enable cycling (`--build-cycles`), buses (`--build-buses`), street crime (`--build-crime`), neighbourhood data (`--build-neighbourhood`) or run each stage separately. To test the resulting folder in the map locally, serve `data/snapshot` alongside the compiled WASM files from Step 2 (or point `VITE_WASM_URL` at them) and start `web/` with `VITE_SNAPSHOT_BASE_URL`. See the [data pipeline guide](etl/README.md) for all commands, options and which workflows need API keys.

### 4. Tests and Checks

Pull requests always run the data pipeline checks, and run the others when those parts change:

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
| Map | Live at [london-commute-map.pages.dev](https://london-commute-map.pages.dev/) on Cloudflare Pages and R2, with four commute views, four overlays (`Commute`, `Rent`, `Crime`, `Fragility`), `Tube & DLR lines`, `Top areas` shortlist (`Best match` + `Max crime`), side-by-side comparison tray, dual workplaces, postcode/place search, property deep-links, Soho/Heathrow quick-checks, mobile bottom sheets and shareable URLs |
| Routing engine | Rust/WASM engine bundled with the Pages deploy and checked against a 150 KiB gzip size budget in CI; core formats (`LCMT`, `LCMD`, `LCMW`, `LCMR`) have shared cross-language golden tests |
| Tube, DLR and bus timetables | Built from TfL TransXChange data for weekday mornings, weekday evenings and late Saturdays, with realistic 1–5 minute station entry/exit times and H3-clustered Greater London bus routing; automated via [`snapshot-refresh.yml`](.github/workflows/snapshot-refresh.yml) |
| Walking and cycling sheds | Built from OpenStreetMap footpaths and cycleways onto H3 resolution-9 cells (`h3_walks.bin`, `h3_cycles.bin`, `h3_walks_buses.bin`) |
| Delays and cancellations | Built from TfL service status, service operated % and Excess Journey Time priors (plus optional National Rail HSP and live TfL recordings); 2026 TfL delay profiles are active on the live site via a correlated Gaussian copula Monte Carlo simulation |
| Rents and sale prices | Automated via `rents prep` and `rents build`, writing `LCMR` v3 bedroom-band rents (`1-bed`, `2-bed`, `3-bed` and `All`), sold prices, sales counts and latest sold dates from ONS PIPR, ONSPD and HM Land Registry Price Paid Data |
| Street crime | Automated via `crime build` and `snapshot build --build-crime`, writing `crime.bin` (`LCMC` v1) with LSOA-normalised annualised residential and total crime rates per 1,000 residents, category breakdowns, London percentiles and high-footfall warnings from `data.police.uk` and ONS Census 2021 TS001; ready for the next snapshot publish |
| Neighbourhood context | Automated via `neighbourhood build` and `snapshot build --build-neighbourhood`, writing `neighbourhood.bin` (`LCMN` v1) with 33-borough Council Tax Band D, OSM park/supermarket/gym walk times, Ofcom gigabit broadband coverage and Defra NO₂/PM2.5 air quality; ready for the next snapshot publish |
| Overground, Elizabeth line and National Rail | National Rail ATOC CIF parser (`rail timetable`) is ready and awaiting Rail Data Marketplace credentials; Overground and Elizabeth line timetables are next |

## Data Sources

- **Timetables and live status** – powered by TfL Open Data, which contains OS data © Crown copyright and database rights
- **Streets, amenities, place search and base map** – © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright) (including OpenStreetMap Nominatim for submit-only place search)
- **Postcodes** – [postcodes.io](https://postcodes.io/) and ONS Postcode Directory (ONSPD), under the [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/)
- **Rents and sale prices** – Office for National Statistics (PIPR) and HM Land Registry Price Paid Data, under the [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/)
- **Street crime** – Metropolitan Police Service and City of London Police via [data.police.uk](https://data.police.uk/), normalised by ONS Census 2021 usual-resident populations (TS001), under the [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/)
- **Council tax, broadband and air quality** – MHCLG Council Tax Levels Set by Local Authorities in England (Table 10, 2026–27), Ofcom Connected Nations 2026 fixed broadband coverage and Defra PCM 2024 modelled background NO₂ and PM2.5 maps, under the [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/)
