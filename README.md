# London Commute Map

[![CI](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/ci.yml/badge.svg)](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/ci.yml)
[![Rust CI](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/rust-ci.yml/badge.svg)](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/rust-ci.yml)
[![Web CI](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/web-ci.yml/badge.svg)](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/web-ci.yml)

**Find where you could live in London, based on how long the commute really takes – including on a bad day.**

Try the live map at [london-commute-map.pages.dev](https://london-commute-map.pages.dev/).

Most commute maps assume every train runs on time. This one also models what happens when trains are late or cancelled, and how long it takes to get home late on a Saturday. Pick an office, and the map colours each neighbourhood by its door-to-door time, including walking and changes.

![Commute times to King's Cross on real Tube and DLR timetables, with the 41-minute journey from Cutty Sark for Maritime Greenwich shown on the map and broken down step by step](https://github.com/user-attachments/assets/1d2625ab-015c-400b-a32b-501797462f9c)

> [!NOTE]
> The live site runs the Rust/WebAssembly routing engine on real Tube and DLR timetables, OpenStreetMap walking times, and ONS/HM Land Registry rents and sale prices. Overground, Elizabeth line, National Rail and empirical live delays are still in progress, so P50 and P90 currently match the scheduled timetable on the live site. Running `npm run dev` locally defaults to the built-in demo network for zero-setup startup. See [Project Status](#project-status) for details.

**Contents:** [Features](#features) · [Screenshots](#screenshots) · [Run It Locally](#run-it-locally) · [How It Works](#how-it-works) · [Project Status](#project-status) · [Data Sources](#data-sources)

## Features

- **Four views of the same commute** – switch between them to compare scheduled, typical, bad-day and late-night reach:

  | View | What it shows |
  | --- | --- |
  | Scheduled | On a weekday, if every train runs on time |
  | P50 | A typical day – half of journeys take this long or less |
  | P90 | A bad day – 9 in 10 journeys take this long or less |
  | Sat 23:30 | Getting home late on a Saturday (default departure 23:30) |

- **Configurable commute times** – switch weekday views between arriving at work (`Arrive by` 07:30–10:00, default 09:00) and leaving the office (`Leave at` 16:30–19:30, default 17:30), or adjust late-Saturday departures (22:30–00:30, default 23:30)
- **Journey breakdown, route overlay and direct walks** – click a neighbourhood to highlight its train legs and interchanges on the map, inspect each walk, ride and delay risk, and see a direct-walk alternative when the office is within 35 minutes on foot (direct walks up to 30 minutes cap the commute time)
- **Two workplaces** – enable a second workplace to find areas that suit both commuters, colouring each neighbourhood by the longer of the two journeys
- **Rents by bedroom count** – switch between `1-bed`, `2-bed`, `3-bed` and `All` monthly rents, colour the map by rent band, or fade out areas over your budget
- **Any workplace and location search** – pick one of 7 London office areas, search by UK postcode, station or neighbourhood, or drop your own pin on the map
- **Shareable links and reset** – the URL stays in sync with your current filters and selected area, with `Share link` to copy the link and `Reset` to return to defaults

## Screenshots

<details>
<summary>Scheduled weekday morning commutes to King's Cross</summary>

![Scheduled weekday morning commute times to King's Cross across Greater London on real Tube and DLR timetables](https://github.com/user-attachments/assets/0bc3c9b5-538f-4ad0-bdd8-334256e85049)

</details>

<details>
<summary>Areas that suit two workplaces (King's Cross and Canary Wharf)</summary>

![Commute times that work for both King's Cross and Canary Wharf, showing the dual-workplace overlap across London](https://github.com/user-attachments/assets/30eda7f5-7261-4e4e-aaa7-7af4b863ff50)

</details>

<details>
<summary>Areas within reach of King's Cross, coloured by 1-bed monthly rent</summary>

![Areas within reach of King's Cross coloured by real ONS 1-bed monthly rent bands across London](https://github.com/user-attachments/assets/08aebb24-ce8b-4fdb-9b64-60d7a2e7dcfc)

</details>

## Run It Locally

Start with the map. The other steps are only needed to work on the routing engine or the data.

### 1. The Map

You need [Node.js](https://nodejs.org) 22.22.2+, 24.15+ or 26+. There are no API keys to set up.

```bash
cd web
npm ci
npm run dev
```

Open the address it prints, usually <http://localhost:5173>.

### 2. The Map With the Real Routing Engine

Step 1 uses a simplified engine written in TypeScript. This step runs the real one, which is written in Rust and compiled to WebAssembly, on a small sample network, so expect only a handful of coloured dots.

You need [Rust](https://rustup.rs) and a matching version of the `wasm-bindgen` tool:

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

You can also run each stage separately (`tfl timetable`, `timetable build`, `walks build`, `delays build`, and `rents prep` / `rents build`) and pass delay or housing files into `snapshot build`. To test the resulting folder in the map locally, serve `data/snapshot` alongside the compiled WASM files from Step 2 (or point `VITE_WASM_URL` at them) and start `web/` with `VITE_SNAPSHOT_BASE_URL`. See the [data pipeline guide](etl/README.md) for all commands, housing and delay options, and which workflows need API keys.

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
  A[Timetables, street maps<br>and rents] --> B[Data pipeline<br>Python]
  B --> C[Compact data files]
  C --> D[Routing engine<br>Rust, in the browser]
  D --> E[Map<br>TypeScript]
```

The data pipeline does the slow work ahead of time, so the map needs no server. All routing happens in the browser. To estimate a typical day and a bad day, the engine replays the timetable 50 times with random delays and cancellations, then takes the middle and near-worst results. The demo is simpler and adds fixed delays for each line.

| Folder | Contents | Guide |
| --- | --- | --- |
| [`web/`](web) | The map | [Map guide](web/README.md) |
| [`engine/`](engine) | The routing engine | [Engine guide](engine/README.md) |
| [`etl/`](etl) | The data pipeline | [Data pipeline guide](etl/README.md) |

## Project Status

| Part | Status |
| --- | --- |
| Map | Live at [london-commute-map.pages.dev](https://london-commute-map.pages.dev/) on Cloudflare Pages and R2, with configurable commute times, location search, route overlays, bedroom rent bands, dual workplaces, shareable links and reset |
| Routing engine | Rust/WASM engine bundled with the Pages deploy and checked against a 150 KiB gzip size budget in CI; all four binary formats have shared cross-language golden tests |
| Tube and DLR timetables | Built from TfL data for weekday mornings, weekday evenings and late Saturdays, with weekly automated snapshot refreshes via [`snapshot-refresh.yml`](.github/workflows/snapshot-refresh.yml) |
| Walking times | Built from OpenStreetMap footpaths onto H3 resolution-9 cells |
| Rents and sale prices | Automated via `rents prep` and `rents build`, writing `LCMR` v3 bedroom-band rents (`1-bed`, `2-bed`, `3-bed` and all), sold prices, sales counts and latest sold dates from ONS private rents (PIPR), ONS postcodes (ONSPD) and HM Land Registry Price Paid Data |
| Street crime | Automated via `crime build` and `snapshot build --build-crime`, writing `crime.bin` (`LCMC` v1) with LSOA-normalised annualised residential and total crime rates per 1,000 residents, category breakdowns, London percentiles and high-footfall warnings from `data.police.uk` and ONS Census 2021 TS001 |
| Delays and cancellations | `delays build` supports TfL Excess Journey Time (EJT) priors and live TfL recordings polled every 15 minutes and compacted nightly; empirical delay profiles are not yet enabled in the published snapshot |
| Overground, Elizabeth line and National Rail | National Rail ATOC CIF parser (`rail timetable`) is ready and awaiting Rail Data Marketplace credentials; Overground and Elizabeth line timetables are not yet integrated |

## Data Sources

- **Timetables and live status** – powered by TfL Open Data, which contains OS data © Crown copyright and database rights
- **Streets and base map** – © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright)
- **Rents and sale prices** – Office for National Statistics and HM Land Registry, under the [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/)
- **Street crime** – Metropolitan Police Service and City of London Police via [data.police.uk](https://data.police.uk/), normalised by ONS Census 2021 usual-resident populations (TS001), under the [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/)
