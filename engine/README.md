# Routing Engine

A Rust engine that works out door-to-door commute times across London. It runs in the browser as WebAssembly, or natively from the command line, and contains no `unsafe` code.

- **Finding routes** – goes through every train in the timetable once, from the last to the first (a profile connection scan). To arrive by 09:00, it takes the shortest of the journeys that arrive from 08:30, or the last to arrive if two are equal. It takes one that arrives before 08:30 if leaving then and waiting until 08:30 would still be quicker, or as quick as a journey that arrives at exactly 08:30, but doesn't count the wait: leaving at 08:00 and arriving at 08:10 beats a journey of 31 minutes. This way no journey rides past work and back, and few wait at a change, just to arrive after 08:30. Trips home mirror this. The search looks for journeys up to 30 minutes outside the half hour to work, and 15 minutes going home, so a few areas can still show an avoidable wait. If no journey ends in the half hour or close to it, it takes the last to leave. `run_raptor_first_arrival` runs the same search without that choice, to find the first arrival after a given minute. It can limit how many changes a journey has. Same-stop transit-to-transit changes require a minimum buffer (1 minute between rail services, 3 minutes when either service is a bus); walks between stops and target stops need no extra time. Nobody walks to a stop with services only to walk on to another, or gets off and walks through one on the way home, so a limit on the walk from home holds for buses. Walking from the entrance of one station to the platforms of another nearby can still add to it
- **Allowing for delays** – on each simulated day, people set off for the planned journey, then take whatever gets them there first, so a delay counts in full and a day is never quicker than planned. Missed trains can be caught up to 30 minutes late, and journeys that arrive more than 45 minutes after the chosen time to work, or 90 minutes after the planned time home, count as out of reach that day. A journey with no limit on changes can take more of them on such a day. Delays and cancellations are random (100 days by default; the map asks for 50 when Greater London buses are active), but each line and trip gets an even spread of good and bad days, with delays correlated across trips that share a delay profile via a one-factor Gaussian copula (`rho = 0.75`) while cancellations stay independent per trip. The results are the scheduled, typical (P50) and bad-day (P90) times. A fixed seed makes results repeatable. The browser version keeps up to 46 recent searches, so explaining an area, or changing how people reach a station, needs no new one. To make room, it drops the oldest without delays, or the oldest with delays once it has 10 of those
- **Covering the map** – combines train and walking times for each hexagon of the [H3 grid](https://h3geo.org) (resolution 9, about 350 m across)

| Folder | Contents |
| --- | --- |
| `router-core` | The routing library and data file formats. Its optional `parallel` feature uses several threads |
| `router-cli` | Command-line tools |
| `router-wasm` | The browser version: `WasmRouter`, and `LateTrains` for the last trains home |

## Command-Line Tools

These use built-in sample networks, so they need no data files:

```bash
# Measure speed on 800 stations and 15,000 hexagons.
cargo run --release -p router-cli -- bench

# Compare the three commute views and the late Saturday trip for 10 sample journeys.
cargo run -p router-cli -- validate

# Break one of those journeys down step by step.
cargo run -p router-cli -- explain --journey "Hatfield"
```

The [Benchmarks workflow](../.github/workflows/benchmarks.yml) runs `bench` every day on `main`, unless nothing that affects speed has changed, and fails when a whole map (`isochrone`) is clearly slower than at a fixed earlier commit. The [web guide](../web/README.md#speed-checks) explains the limits, and how to compare two commits yourself.

## Data File Formats

The engine reads four core binary formats. This section is the reference for all of them. (Three additional optional snapshot files – `crime.bin` (`LCMC` v1), `neighbourhood.bin` (`LCMN` v4) and `places.bin` (`LCMP` v1) – are read directly by the web worker rather than the Rust router and are documented in the [data pipeline guide](../etl/README.md).) Every file is little-endian and tightly packed, and starts with a 4-byte name, a `u16` version (`1`, or `3` for `rents.bin`) and a `u16` flags field (`0`). The engine rejects a file with the wrong length, inconsistent offsets or out-of-range values.

| File | Name | Header | Contents | Built by |
| --- | --- | --- | --- | --- |
| [`timetable.bin`](#timetablebin) | `LCMT` | 36 bytes | Stops, routes, trips and changes | [`timetable build`](../etl/README.md#tube-and-dlr-timetables) |
| [`delays.bin`](#delaysbin) | `LCMD` | 12 bytes | Cancellation rates and delays | [`delays build`](../etl/README.md#delays-and-cancellations) |
| [`h3_walks.bin`](#h3_walksbin) | `LCMW` | 20 bytes | Walking times from stations | [`walks build`](../etl/README.md#walking-times) |
| [`rents.bin`](#rentsbin) | `LCMR` | 12 bytes | Median rents and sale prices | [`rents build`](../etl/README.md#rents-and-sale-prices) |

All four formats have shared cross-language golden fixtures – [`timetable.bin`](router-core/tests/golden/timetable.bin), [`delays_v1.bin`](router-core/tests/golden/delays_v1.bin), [`walks_v1.bin`](router-core/tests/golden/walks_v1.bin) and [`rents_v2.bin`](router-core/tests/golden/rents_v2.bin) – tested across Rust (`router-core`), Python (`etl`) and TypeScript (`web`). [`compact.json`](router-core/tests/golden/compact.json) does the same for the [compact copies](../etl/README.md#packaging-and-publishing-snapshots) that the website downloads and restores before the engine reads them. The first three keep writers and decoders on the same binary layout, while `rents_v2.bin` tests legacy v2 decoding compatibility as `router-core` writes v3.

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

An optional `timetable_late.bin` file uses the same `LCMT` v1 layout for [the last trains home](../etl/README.md#tube-and-dlr-timetables), under the mask for weekday evenings. `LateTrains` reads it on its own, so it never slows a map. `journeys_home` lists when to leave a workplace's station and when each journey reaches a home station, from the last to the first.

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

An optional `h3_cycles.bin` file uses the same `LCMW` v1 layout to store cycling times from stations, and can be loaded into `WasmRouter` via `load_cycles`. An optional `h3_drives.bin` does the same for driving via `load_drives`, with parking already in its times. Access mode `3` then uses the quicker of walking and driving for each hexagon. Its `max_access_mins` limits the drive only, and walks can take up to 30 minutes, so `0` gives the times without driving.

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

Decoders also accept legacy `version = 2` files (18 bytes per hexagon, omitting `price_sales_count` and `last_sold_days`) and legacy `version = 1` files (12 bytes per hexagon, containing only `hex_h3_indices`, `median_rent_gbp` and `median_price_k_gbp`), filling omitted arrays with `0`.

## Development

[`rust-toolchain.toml`](../rust-toolchain.toml) sets the Rust version, which `rustup` installs on first use. The main checks are in the [main README](../README.md#4-tests-and-checks). [`.github/workflows/rust-ci.yml`](../.github/workflows/rust-ci.yml) also checks the browser build, runs the Node binding test below, and enforces a 150 KiB (`153,600` bytes with `gzip -9`) size budget on the release `router_wasm_bg.wasm` binary:

```bash
cargo clippy -p router-wasm --target wasm32-unknown-unknown -- -D warnings
```

If a change alters journey times on purpose, [accept the new times](../docs/hosting.md#7-journey-times-against-tfl) in the same pull request, or the monthly comparison with TfL fails.

To test the compiled JavaScript exports, build them as in [step 2 of the main README](../README.md#2-the-map-with-the-real-routing-engine), then run:

```bash
node engine/router-wasm/tests/explain_hex.mjs target/pkg
```

In JavaScript, `explain_hex` and `explain_hex_with_access` return `h3_index` and `hex_index` as `BigInt`. Keep the H3 index as a `BigInt`, or use `h3_index.toString(16)`, because a plain number loses digits. Pass the hexagon's position in as an ordinary number.

`workplace_stop` takes an area's H3 index as a `BigInt`, and returns a number to pass as the target stop for a workplace there. The search then ends at the best stop within 30 minutes' walk and counts that walk, which is the leg with an empty stop name at the workplace's end. Someone who cycles or drives to one of those stops can also just walk from there, which is then the only leg. It returns `undefined` if there is no such stop. `stops_near` lists the stops behind that number, each followed by its walk, for calls that need real ones.

`hex_routes_with_access` returns the scheduled legs that `explain_hex_with_access` would give for every hexagon, in one call without simulated delays. Its `routes` hold each home station's legs once, and `hex_routes` gives each hexagon's position in them, or 65535 when no station is in reach. `uses_extra` says whether each hexagon cycles or drives, and is empty for `walk` and `cycle`.

`ride_timing` says how often one ride of a scheduled journey leaves, and how much later than `arrival_mins`, when that journey ends, the rider would arrive if they just missed it. It returns the minutes lost, the services in the hour around it, then each gap between them. The minutes are 65535, or the rest is missing, where the timetable data can't tell. The definitions are in [`frequency.rs`](router-core/src/frequency.rs).
