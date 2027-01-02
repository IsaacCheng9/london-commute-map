# Routing Engine

A Rust engine that works out door-to-door commute times across London. It runs in the browser as WebAssembly, or natively from the command line, and contains no `unsafe` code.

It does three things:

1. **Finds routes** by going through every train in the timetable once, which is called a connection scan. [Range RAPTOR](../docs/experiments/range-raptor.md), another common method, took about twice as long.
2. **Allows for delays** by simulating many days with random delays and cancellations
3. **Covers the map** by adding the walk, cycle or drive from each hexagon of the [H3 grid](https://h3geo.org) (resolution 9, about 350 m across)

| Folder | Contents |
| --- | --- |
| `router-core` | The routing library and data file formats. Its optional `parallel` feature uses several threads |
| `router-cli` | Command-line tools |
| `router-wasm` | The browser version: `WasmRouter`, and `LateTrains` for the last trains home |

## How It Works

### Finding Routes

- To arrive by 09:00, it takes the shortest journey that arrives from 08:30, or the last to arrive if two are equal. Trips home mirror this.
- It takes one that arrives before 08:30 if leaving then and waiting until 08:30 would still be as quick, but doesn't count the wait. So no journey rides past work and back, and few wait at a change, just to arrive after 08:30.
- It looks up to 30 minutes outside the half hour to work, and 15 going home, so a few areas can still show an avoidable wait. If nothing ends close to the half hour, it takes the last journey to leave.
- Changing at one stop needs at least 1 minute between trains, or 3 if either service is a bus. Walks between stops need no extra time.
- Nobody walks to a stop only to walk on to another, so a limit on the walk from home holds for buses too.
- A search can limit the number of changes. `run_raptor_first_arrival` runs the same search to find the first arrival after a given minute.

### Allowing for Delays

- On each simulated day, people set off for the planned journey, then take whatever gets them there first. A delay counts in full, and a day is never quicker than planned.
- Trains can be caught up to 30 minutes late. A day counts as out of reach if it arrives over 45 minutes after the chosen time to work, or 90 minutes after the planned time home. A journey with no limit on changes can take more of them on such a day.
- It simulates 100 days by default, and the map asks for 50 with buses. Each line and trip gets an even spread of good and bad days. With twice as many days as before, that [nearly halved the error from luck](../docs/experiments/simulated-days.md). A fixed seed gives the same results each time.
- It times up to 64 days in one pass over the timetable. A train that is equally late on several days is followed once for all of them, which [more than halved the time for a new map](../docs/experiments/delayed-days-together.md).
- Trips that share a delay profile tend to be late together (a one-factor Gaussian copula with `rho = 0.75`), though this [makes bad days slightly shorter](../docs/experiments/linked-delays.md). Cancellations are separate for each trip.
- The results are the scheduled, typical (P50) and bad-day (P90) times.

The browser version keeps up to 46 recent searches, so changing how people reach a station needs no new one. Searches with delays keep the full `RaptorResult`, so explaining an area reuses it too; quick searches without delays keep only per-station scheduled times and re-run the timetable search if explained. When full, it drops the oldest without delays, or the oldest with delays once it has 10 of those.

## Command-Line Tools

These use built-in sample networks, so they need no data files:

```bash
# Measure speed on 800 stations and 15,000 hexagons.
cargo run --release -p router-cli -- bench

# Compare the three commute views and the late Saturday trip for 10 sample journeys.
cargo run -p router-cli -- validate

# Break one of those journeys down step by step.
cargo run -p router-cli -- explain --journey "Reading"
```

The [Benchmarks workflow](../.github/workflows/benchmarks.yml) runs `bench` every day on `main`, unless nothing that affects speed has changed, and fails when a whole map (`isochrone`) is clearly slower than at a fixed earlier commit. The [web guide](../web/README.md#speed-checks) explains the limits, and how to compare two commits yourself.

## Data File Formats

The engine reads four formats, described here. The website reads three more itself, which the pipeline guide describes: [`crime.bin`](../etl/README.md#street-crime), [`neighbourhood.bin`](../etl/README.md#neighbourhood-data) and [`places.bin`](../etl/README.md#place-names). Every file is little-endian and tightly packed, and starts with a 4-byte name, a `u16` version (`1`, or `3` for `rents.bin`) and a `u16` flags field (`0`). The engine rejects a file with the wrong length, inconsistent offsets or out-of-range values.

| File | Name | Header | Contents | Built by |
| --- | --- | --- | --- | --- |
| [`timetable.bin`](#timetablebin) | `LCMT` | 36 bytes | Stops, routes, trips and changes | [`timetable build`](../etl/README.md#tube-and-dlr-timetables) |
| [`delays.bin`](#delaysbin) | `LCMD` | 12 bytes | Cancellation rates and delays | [`delays build`](../etl/README.md#delays-and-cancellations) |
| [`h3_walks.bin`](#h3_walksbin) | `LCMW` | 20 bytes | Walking times from stations | [`walks build`](../etl/README.md#walking-times) |
| [`rents.bin`](#rentsbin) | `LCMR` | 12 bytes | Median rents and sale prices | [`rents build`](../etl/README.md#rents-and-sale-prices) |

Rust, Python and TypeScript are all tested against the same example files: [`timetable.bin`](router-core/tests/golden/timetable.bin), [`delays_v1.bin`](router-core/tests/golden/delays_v1.bin), [`walks_v1.bin`](router-core/tests/golden/walks_v1.bin) and [`rents_v2.bin`](router-core/tests/golden/rents_v2.bin). [`compact.json`](router-core/tests/golden/compact.json) does the same for the [compact copies](../etl/README.md#compact-copies) that the website downloads and restores before the engine reads them. `rents_v2.bin` checks that version 2 can still be read, as version 3 is written now.

Fields are listed below in file order. An `offsets` array has one more entry than the items it describes: item `i` owns the values from `offsets[i]` up to `offsets[i + 1]`.

### `timetable.bin`

The header continues with seven `u32` counts: stops, routes, trips, route stops, stop times, transfers and stop routes.

| Field | Type | Meaning |
| --- | --- | --- |
| `stop_route_offsets`, `stop_routes` | `u32`, `u16` | Routes calling at each stop, once each in ascending order |
| `route_stop_offsets`, `route_trip_offsets` | `u32`, `u32` | Where each route's stops and trips start |
| `route_mode` | `u8` | Tube `0`, Elizabeth line `1`, Overground `2`, DLR `3`, National Rail `4`, Bus `5`, Tram `6`, River Bus `7` |
| `route_line_id`, `route_stops` | `u16`, `u16` | Line of each route, then the stops of every route |
| `trip_stop_time_offsets` | `u32` | Where each trip's times start |
| `trip_window_mask` | `u8` | Weekday morning `1`, late Saturday `2`, weekday evening `4`, Saturday afternoon `8`. A search skips trips without its own bit, so new windows don't affect older versions. If any train is high-speed, these mark searches that avoid such trains, and the same values times 16 mark those that allow them |
| `trip_delay_profile_id` | `u16` | Entry in `delays.bin`, or `65535` for none |
| `arrival_mins`, `departure_mins` | `u16`, `u16` | Minutes since midnight, up to `1680` (04:00 the next day), or `65535` if not served. Times never decrease along a trip |
| `transfer_offsets`, `transfer_to_stop`, `transfer_walk_mins` | `u32`, `u16`, `u8` | Walks from each stop |
| `stop_name_offsets`, `stop_names_utf8` | `u32`, `u8` | Stop names |
| `route_name_offsets`, `route_names_utf8` | `u32`, `u8` | Route names |

An optional `timetable_late.bin` file uses the same `LCMT` v1 layout for [the last trains home](../etl/README.md#tube-and-dlr-timetables), under the masks for weekday evenings and late Saturdays. `LateTrains` reads it on its own, so it never slows a map. `journeys_home` lists when to leave a workplace's station and when each journey reaches a home station, from the last to the first.

### `delays.bin`

The header continues with a `u32` count of delay profiles. Each field below covers all the profiles.

| Field | Type | Meaning |
| --- | --- | --- |
| `p_cancel_bps` | `u16` | Chance of cancellation in hundredths of a percent, `0` to `10000` |
| `delay_quantiles_s` | 9 x `i16` | Delay in seconds at the 10th, 25th, 50th, 60th, 70th, 80th, 90th, 95th and 99th percentiles, never decreasing |

### `h3_walks.bin`

The header continues with three `u32` counts: hexagons (up to 65,535), stations and edges.

| Field | Type | Meaning |
| --- | --- | --- |
| `hex_h3_indices` | `u64` | H3 cells in ascending order |
| `station_edge_offsets` | `u32` | Where each station's walks start |
| `edge_hex_ids` | `u16` | Position of the hexagon in `hex_h3_indices`, ascending for each station |
| `edge_walk_mins` | `u8` | Access minutes, `0` to `45` |

An optional `h3_cycles.bin` file uses the same `LCMW` v1 layout to store cycling times from stations, and can be loaded into `WasmRouter` via `load_cycles`. `load_walks` replaces the walks, for another walking speed. An optional `h3_drives.bin` does the same for driving via `load_drives`, with parking already in its times. The `access_mode` number says which ways people may use:

| `access_mode` | Ways | Longest `max_access_mins` |
| ---: | --- | ---: |
| `0` | Walk | 45 |
| `1` | Cycle | 30 |
| `2` | Walk or cycle | 45 |
| `3` | Walk or drive | 45 |
| `4` | Drive | 20 |
| `5` | Cycle or drive | 30 |
| `6` | Walk, cycle or drive | 45 |

`max_access_mins` applies to every way, and each also stops where its own data ends: 45 minutes for walking, 30 for cycling and 20 for driving. A hexagon takes the quickest way, but drives only if that saves at least 10 scheduled minutes over the others allowed, or if they have no route. Its typical and bad days then go by car too.

### `rents.bin`

The header continues with a `u32` count of hexagons. Writers emit `version = 3` (22 bytes per hexagon):

| Field | Type | Meaning |
| --- | --- | --- |
| `hex_h3_indices` | `u64` | H3 cells in ascending order |
| `median_rent_gbp` | `u16` | All-property monthly rent in pounds, or `0` if unknown |
| `median_rent_1bed_gbp` | `u16` | 1-bedroom monthly rent in pounds, or `0` if unknown |
| `median_rent_2bed_gbp` | `u16` | 2-bedroom monthly rent in pounds, or `0` if unknown |
| `median_rent_3bed_gbp` | `u16` | 3-bedroom monthly rent in pounds, or `0` if unknown |
| `median_price_k_gbp` | `u16` | Sale price in thousands of pounds, or `0` if unknown |
| `price_sales_count` | `u16` | Number of sales in the median price sample, or `0` if unknown |
| `last_sold_days` | `u16` | Most recent sale date in days since 1970-01-01 UTC, or `0` if unknown |

Two older versions can still be read, with `0` for what they lack: `version = 2` (18 bytes per hexagon) has no `price_sales_count` or `last_sold_days`, and `version = 1` (12 bytes) has only `hex_h3_indices`, `median_rent_gbp` and `median_price_k_gbp`.

## Development

[`rust-toolchain.toml`](../rust-toolchain.toml) sets the Rust version, which `rustup` installs on first use. The main checks are in the [main README](../README.md#4-tests-and-checks). [`.github/workflows/rust-ci.yml`](../.github/workflows/rust-ci.yml) also runs the browser test below, fails if `router_wasm_bg.wasm` is over 153,600 bytes with `gzip -9`, and checks the browser build:

```bash
cargo clippy -p router-wasm --target wasm32-unknown-unknown -- -D warnings
```

[`.cargo/config.toml`](../.cargo/config.toml) makes the browser version use SIMD, which works on 16 numbers at once. Chrome and Firefox have had it since 2021 and Safari since 16.4, from 2023. An older browser can't start the engine, so the page asks for an update. Cargo finds that file only when run from inside the repository, and ignores it if `RUSTFLAGS` is set. The build then fails, as the engine would be several times slower.

If a change alters journey times on purpose, [accept the new times](../docs/hosting.md#7-journey-times-against-tfl) in the same pull request, or the monthly comparison with TfL fails.

To test the compiled JavaScript exports, build them as in [step 2 of the main README](../README.md#2-the-map-with-the-real-routing-engine), then run:

```bash
node engine/router-wasm/tests/explain_hex.mjs target/pkg
```

In JavaScript, `explain_hex` and `explain_hex_with_access` return `h3_index` and `hex_index` as `BigInt`. Keep the H3 index as a `BigInt`, or use `h3_index.toString(16)`, because a plain number loses digits. Pass the hexagon's position in as an ordinary number.

`workplace_stop` takes an area's H3 index as a `BigInt`, and returns a number to pass as the target stop for a workplace there. The search then ends at the best stop within 30 minutes' walk and counts that walk, which is the leg with an empty stop name at the workplace's end. Someone who cycles or drives to one of those stops can also just walk from there, which is then the only leg. It returns `undefined` if there is no such stop. `stops_near` lists the stops behind that number, each followed by its walk, for calls that need real ones.

`explain_hex_without_routes` explains an area by the timetable as if some routes weren't running, for a day when a line stops. Pass their positions in `route_names`. It skips their trips as it searches, so the timetable stays as it was, and it never keeps the search, so no map can use it.

`explain_hex_by_other_station` explains an area's quickest journey by any home station except the stops in `left_out`. `view` says which time to choose by: `0` for scheduled, `1` for typical or `2` for bad day. For searches with delays, it reuses the map's kept `RaptorResult`, which takes about 0.1 ms, and otherwise runs the search; quick searches without delays keep only per-station scheduled times, so explaining one always re-runs the timetable search.

`hex_routes_with_access` returns the scheduled legs that `explain_hex_with_access` would give for every hexagon, in one call without simulated delays. Its `routes` hold each home station's legs once, and `hex_routes` gives each hexagon's position in them, or 65535 when no station is in reach. `hex_ways` gives the way each hexagon uses, as its position among the ways that `access_mode` allows. With `6`, for example, `2` means driving.

`ride_timing` says how often one ride of a scheduled journey leaves, and how much later than `arrival_mins`, when that journey ends, the rider would arrive if they just missed it. It returns the minutes lost, the services in the hour around it, then each gap between them. The minutes are 65535, or the rest is missing, where the timetable data can't tell. The definitions are in [`frequency.rs`](router-core/src/frequency.rs).
