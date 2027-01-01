# London Commute Map

[![CI](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/ci.yml/badge.svg?event=pull_request)](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/ci.yml)
[![Rust CI](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/rust-ci.yml/badge.svg?event=pull_request)](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/rust-ci.yml)
[![Web CI](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/web-ci.yml/badge.svg?event=pull_request)](https://github.com/IsaacCheng9/london-commute-map/actions/workflows/web-ci.yml)

**Find where you could live in and around London, based on how long the commute really takes – including on a bad day.**

Try it at [london-commute-map.pages.dev](https://london-commute-map.pages.dev/). It's free and needs no account.

Most commute maps assume that every train runs on time. This one also shows what happens when trains and buses are late or cancelled. Say where you work, and it colours every area by the journey from door to door. Choose an area to see the route, what a month there costs and what the neighbourhood is like.

![Map of London coloured by commute time to King's Cross on a bad day, from blue for the quickest to red for the slowest. Filters are on the left, a card explaining the colours is at the bottom, and details of Blackheath are on the right: 42 minutes on a typical day, 49 on a bad day and £1,857 a month.](https://github.com/user-attachments/assets/ea78c587-df83-4176-b036-bf0fc268e380)

**Contents:** [What You Can Do](#what-you-can-do) · [What It Doesn't Know](#what-it-doesnt-know) · [How It Works](#how-it-works) · [Run It Locally](#run-it-locally) · [Automatic Checks](#automatic-checks) · [Data Sources](#data-sources)

## What You Can Do

### Find Areas

- Type a station, postcode or address into the workplace box, or click it to choose one of seven office areas or a point on the map. Type over it when you change jobs
- Add a second workplace in a box of its own, and each area shows the longer of the two commutes
- Switch between the trip to work and the trip home, and choose the time
- Switch between three kinds of day:

  | Kind of day | What it shows |
  | --- | --- |
  | `Scheduled` | The timetable, with no delays |
  | `Typical day` (P50) | Half of journeys are quicker |
  | `Bad day` (P90) | 9 in 10 journeys are quicker |

- Set the longest commute and highest rent you'd accept, or tick `Include council tax and travel` to make it one budget for all three. You can also limit crime, air pollution, and the walk to schools and parks. A dark line surrounds the areas that fit, and the rest turn paler
- Colour the map by commute, rent, total cost, crime, delay risk (the minutes a bad day adds), noise, air quality, green space, or the walk to parks, schools, supermarkets and gyms. You can also draw the train and tube lines on top
- Walk, cycle or drive to the station, change your walking speed, limit changes, or avoid buses and dearer high-speed trains

### Look Closer at One

- See each step of the journey, how often trains run, how busy they are, which have air conditioning and when the last one leaves
- See how the commute changes with the time you travel, or check the journey on TfL's website
- Add up rent, council tax and travel for the days you go to the office, with your railcard or station parking, and see typical sold prices
- Open homes to rent there on Rightmove, Zoopla or OpenRent, up to what your budget leaves for rent
- See what stands out in a sentence, and check crime, schools, GPs, hospitals, parks, green space, shops, gyms, pubs, restaurants, cafés, broadband, air quality, noise and flood risk
- Time Saturday trips to Soho, Shoreditch, Heathrow, Gatwick and up to three places of your own, plus the late trip home from Soho

### Compare and Decide

- Rank areas under `Top areas` by best match, rent, commute or total cost, or chart what a longer commute would save. Tick what matters to you, such as quiet streets, clean air or a park nearby, and best match counts it too. Nearby stations share a row, and each row has a number on the map. Go through them one by one without going back to the list. On a computer, expand it to set the best five side by side
- Put up to five areas and five flats you've found side by side, or three areas on a phone. Full screen starts with what stands out about each, such as `Quickest, by 10 min`, then shows every figure at once. Flats use their own rent, size and council tax band
- Compare every area with where you live now
- Press Back to return to the area or list before, without losing your settings
- Come back to your last search, save others, share an area or comparison, print the details or export the list

Your last search stays in your browser. So do your home, saved flats and own quick-trip places, which are never part of a shared link.

### More Pictures

<details>
<summary>First visit: say where you work</summary>

![Opening screen over the map that asks 'Where do you work?', with a search box, seven office areas, and optional limits for commute, bedrooms and rent](https://github.com/user-attachments/assets/24128554-0ce1-4ddf-b887-d226c9df6dfd)

</details>

<details>
<summary>Top areas for two workplaces</summary>

![Map coloured by the longer commute to King's Cross and Canary Wharf, with the best matches within 45 minutes listed on the right, starting with Abbey Wood and Lea Bridge](https://github.com/user-attachments/assets/14ce5291-8039-4b23-b4bb-d87741681cb2)

</details>

<details>
<summary>What a longer commute saves</summary>

![Chart of total monthly cost against commute time, which says that 20 more minutes saves about £450 a month, near Blackhorse Road instead of King's Cross](https://github.com/user-attachments/assets/9842e327-4aac-4333-aee7-a4a46b56ed0f)

</details>

<details>
<summary>Three areas side by side</summary>

![Full-screen table comparing Blackheath, Wimbledon and Ealing Broadway by commute, train frequency, crowding, monthly cost, crime, amenities and noise](https://github.com/user-attachments/assets/78adf853-ec08-488e-b1d1-7acf4a70e206)

</details>

<details>
<summary>Three saved flats side by side (made up)</summary>

![Full-screen table comparing invented flats in Walthamstow, Balham and Ealing by commute, their own rent, total cost, rent per square metre, council tax band and notes](https://github.com/user-attachments/assets/2117af62-6277-40f1-81ab-e6fff31eed3a)

</details>

<details>
<summary>On a phone</summary>

![Phone screen with a search box and buttons for filters, top areas and train lines above the map, and the card explaining its colours at the bottom](https://github.com/user-attachments/assets/594eb081-0c63-469a-a97e-d63cc4f15cfc)

![Phone screen with the route from Alexandra Palace to King's Cross on the map, above a panel that gives its commute, monthly cost and neighbourhood](https://github.com/user-attachments/assets/6563a3bb-11e2-414e-bef1-52c9e75e7b30)

</details>

## What It Doesn't Know

Use the map to narrow down where to look, then check the details yourself.

- **Bad days are simulated.** They come mostly from published averages for each line or train company, not from a record of what each train did
- **Today's problems and planned engineering works** don't change the times, though live Tube and DLR disruption is shown beside them
- **Some buses are missing**, mainly ones outside London that TfL doesn't run
- **Travel costs are for adults, without National Rail season tickets.** `Up to` marks a price that a season ticket, or sometimes a weekly cap, could beat. Some routes have no price, so their total says what is missing
- **Rents are estimates** for a borough or district, not adverts, and the monthly total leaves out bills
- **Noise** covers roads and railways, but not aircraft
- **Times are usually shorter than TfL's**, partly because TfL walks more slowly and carries on to the office door. You can [change both](web/README.md#how-close-to-tfls-planner)

## How It Works

```mermaid
flowchart LR
  A[Timetables, street maps,<br>housing and local figures] --> B[Data pipeline<br>Python, once a week]
  B --> C[Small data files]
  C --> D[Routing engine<br>Rust, in your browser]
  D --> E[Map<br>TypeScript]
```

1. Once a week, the pipeline reads timetables for one ordinary weekday and Saturday, and works out walks, cycle rides and drives to each station along real streets.
2. Your browser downloads the results and finds the routes itself, so moving a slider needs no server.
3. For each area, the engine takes the shortest journey from door to door that arrives in the 30 minutes before your chosen time. That includes the walk to the station, reaching the platform and changing trains.
4. It then replays that commute over 50 or 100 simulated days. A problem on a line delays its trains together, so the next train isn't a free escape.

| Folder | Contents |
| --- | --- |
| [`web/`](web/README.md) | The map, and how each figure is worked out |
| [`engine/`](engine/README.md) | The routing engine and its file formats. It must stay under 150 KiB when compressed |
| [`etl/`](etl/README.md) | The data pipeline, with its sources and estimates |
| [`recorder/`](recorder/README.md) | A small Cloudflare Worker that records live trains, to check the bad days against |
| [`docs/hosting.md`](docs/hosting.md) | Hosting the site, and what to do when an automatic check fails |
| [`docs/experiments/`](docs/experiments) | Other approaches that were measured, and why they were or weren't used |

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

- **Tube, DLR, tram, river and bus timetables, fare zones, crowding and live status** – [Powered by TfL Open Data](https://tfl.gov.uk/corporate/terms-and-conditions/transport-data-service). Contains OS data © Crown copyright and database rights 2016 and Geomni UK Map data © and database rights [2019]
- **National Rail, Elizabeth line and Overground timetables** – Rail Delivery Group, under the Rail Settlement Plan data licence, converted by [gb-transit](https://github.com/planarnetwork/gb-transit), with station locations from the Department for Transport's NaPTAN (OGL). It isn't clear whether that data licence lets this map publish files made from the timetable, and Rail Delivery Group hasn't been asked to confirm it. The map is not commercial
- **Reliability of those trains** – Office of Rail and Road [performance statistics](https://dataportal.orr.gov.uk/statistics/performance/passenger-rail-performance/), where TfL has no figures for the line
- **Streets, places, green space, search and base map** – © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), with search by Nominatim. The OpenStreetMap places listed in `places.bin`, and in the [list that areas are named after](web/README.md#names-of-areas), are available under the [Open Database License](https://opendatacommons.org/licenses/odbl/)
- **Driving speeds** – Department for Transport [A road speeds](https://www.gov.uk/government/statistical-data-sets/average-speed-delay-and-reliability-of-travel-times-cgn) and [Journey Time Statistics](https://www.gov.uk/government/statistical-data-sets/journey-time-statistics-data-tables-jts) (OGL)
- **Postcodes** – [postcodes.io](https://postcodes.io/) and the ONS Postcode Directory (OGL)
- **Rents and sale prices** – Office for National Statistics and HM Land Registry Price Paid Data (OGL)
- **Ages, private renting and families** – Office for National Statistics, [Census 2021](https://www.nomisweb.co.uk/sources/census_2021_bulk) (OGL)
- **Street crime** – police forces in and around London via [data.police.uk](https://data.police.uk/), with ONS Census 2021 populations (OGL)
- **Noise and flood risk** – Defra strategic noise mapping round 4 © Department for Environment, Food & Rural Affairs copyright and/or database right 2023, and Environment Agency flood maps © Environment Agency copyright and/or database right 2025 (OGL)
- **GPs and hospitals** – contains information from NHS England, licenced under the current version of the [Open Government Licence](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/)
- **Council tax, schools, broadband and air quality** – MHCLG, Ofsted, Ofcom Connected Nations 2026 and Defra modelled background maps (OGL)
