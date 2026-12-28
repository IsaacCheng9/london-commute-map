# London Commute Map

[![CI](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/ci.yml/badge.svg)](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/ci.yml)
[![Rust CI](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/rust-ci.yml/badge.svg)](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/rust-ci.yml)
[![Web CI](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/web-ci.yml/badge.svg)](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/web-ci.yml)

**Find where you could live in London, based on how long the commute really takes – including on a bad day.**

Most commute maps assume every train runs on time. This one also shows what happens when trains are late or cancelled, and how long it takes to get home late on a Saturday. Pick an office, and the map colours each neighbourhood by its door-to-door time, including walking and changes.

![Commute times to King's Cross on a bad day, with the journey from Peckham Rye broken down step by step](https://github.com/user-attachments/assets/1d9c487c-90ef-406d-b2ca-1c9ae9ea2abd)

> [!NOTE]
> This is a work in progress. The map runs on built-in demo data, so its times, delays and rents are illustrative. See [Project Status](#project-status) for what uses real data.

**Contents:** [Features](#features) · [Screenshots](#screenshots) · [Run It Locally](#run-it-locally) · [How It Works](#how-it-works) · [Project Status](#project-status) · [Data Sources](#data-sources)

## Features

- **Four views of the same commute** – switch between them and watch the reachable area shrink:

  | View | What it shows |
  | --- | --- |
  | Scheduled | On a weekday, if every train runs on time |
  | P50 | A typical day – half of journeys take this long or less |
  | P90 | A bad day – 9 in 10 journeys take this long or less |
  | Sat 23:30 | Getting home when you leave at 23:30 on a Saturday |

- **Morning and evening commutes** – switch weekday views between arriving by 09:00 and leaving the office at 17:30
- **Journey breakdown** – click a neighbourhood to see each walk, train and change, and which part is most likely to go wrong
- **Two offices** – find areas that work for both you and a partner
- **Rents** – colour the map by monthly rent, or fade out areas over your budget
- **Any workplace** – choose one of 11 office areas or drop your own pin

## Screenshots

<details>
<summary>The same commute if every train runs on time</summary>

![Scheduled commute times to King's Cross](https://github.com/user-attachments/assets/ba507d11-e77b-4cc9-bbf5-580f2a516a53)

</details>

<details>
<summary>Areas that suit two offices, even on a bad day</summary>

![Commute times on a bad day that work for both King's Cross and Canary Wharf](https://github.com/user-attachments/assets/10786d72-a55b-48db-8e76-c14a105a97ca)

</details>

<details>
<summary>Areas you can reach on a bad day, coloured by monthly rent</summary>

![Areas within reach of King's Cross on a bad day, coloured by monthly rent](https://github.com/user-attachments/assets/6d9f4541-0694-4c57-88fc-530a32d333b1)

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

The panel should now say 'WASM Engine' instead of 'Demo Engine'. The sample network still names its first station 'King's Cross' rather than 'King's Cross St. Pancras' and leaves out London Bridge and weekday evening trips, so pick another office such as Bank (in morning or Saturday view) to see routes on the map.

### 3. Real London Data

This builds real Tube and DLR timetables and walking times. You need [`uv`](https://docs.astral.sh/uv/), which also installs Python. The two downloads total about 320 MB, and no API keys are needed.

```bash
mkdir -p data/tfl data/osm
curl -Lo data/tfl/journey-planner-timetables.zip \
  https://tfl.gov.uk/tfl/syndication/feeds/journey-planner-timetables.zip
curl -Lo data/osm/greater-london-latest.osm.pbf \
  https://download.geofabrik.de/europe/united-kingdom/england/greater-london-latest.osm.pbf
```

Choose an ordinary weekday and Saturday in the next few weeks, then run:

```bash
cd etl
uv sync
uv run commute-etl tfl timetable \
  --archive ../data/tfl/journey-planner-timetables.zip \
  --weekday 2027-01-19 --saturday 2027-01-23 \
  --out ../data/tfl/stop_times.parquet
uv run commute-etl timetable build \
  --stop-times ../data/tfl/stop_times.parquet \
  --out ../data/timetable.bin --stations-out ../data/stations.parquet
uv run commute-etl walks build \
  --osm ../data/osm/greater-london-latest.osm.pbf \
  --stations ../data/stations.parquet --out ../data/h3_walks.bin
```

The map isn't ready for these yet. It also needs rents and delay data, and nothing builds the delay data so far. The [data pipeline guide](etl/README.md) covers the other commands, including rents and live TfL data, and which ones need an API key.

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
| Map | Works with demo data, including morning and evening switching (the demo uses the same times both ways) |
| Routing engine | Works with sample data |
| Tube and DLR timetables | Built from TfL data, for weekday mornings, weekday evenings and late Saturdays |
| Walking times | Built from OpenStreetMap |
| Rents and sale prices | Can be built, but the source files need preparing by hand |
| Delays and cancellations | Live TfL data is being collected, but isn't used yet |
| Overground, Elizabeth line and National Rail | Not started, as TfL's timetables don't include them |

## Data Sources

- **Timetables and live status** – powered by TfL Open Data, which contains OS data © Crown copyright and database rights
- **Streets and base map** – © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright)
- **Rents and sale prices** – Office for National Statistics and HM Land Registry, under the [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/)
