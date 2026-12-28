# London Commute Map Web Frontend

Static TypeScript, MapLibre GL JS, Protomaps PMTiles, H3 Resolution-9, and Web Worker frontend for exploring London door-to-door `Scheduled`, `P50`, `P90`, and `Saturday 23:30` commute reliability isochrones.

## Local Development

Requires Node.js 22.22.2+, 24.15+ or 26+ and `npm`.

```bash
cd web
npm ci
npm run dev
```

The demo requires no API keys. Its basemap needs an internet connection.

- **Routing Engine** – A built-in deterministic TypeScript London rail, Tube, Elizabeth line, Overground, and DLR engine runs inside the Web Worker (`Demo Engine`). Reliability and housing values are illustrative. Custom pins must be within an estimated 25-minute walk of a demo station.
- **Basemap** – Uses OpenStreetMap Standard raster tiles when `VITE_PMTILES_URL` is unset. Follow the [tile usage policy](https://operations.osmfoundation.org/policies/tiles/) for light interactive use and configure self-hosted PMTiles for production.

## Connecting `router-wasm` and Cloudflare R2 Snapshots

Copy `.env.example` to `.env.local` in `web/` and configure the optional environment variables:

```bash
cp .env.example .env.local
```

| Variable | Purpose |
| --- | --- |
| `VITE_PMTILES_URL` | Public URL of a self-hosted Protomaps `.pmtiles` archive on Cloudflare R2 (served via MapLibre `pmtiles://` protocol). It must use the Protomaps basemap tile schema v4 (checked with v4.15.2). Older v3 archives use `pmap:kind` and will not show roads, railways or parks. |
| `VITE_SNAPSHOT_BASE_URL` | Base URL hosting the v1 binary snapshots (`timetable.bin`, `delays.bin`, `h3_walks.bin`, `rents.bin`). |
| `VITE_WASM_URL` | Optional explicit URL to the compiled `router-wasm` ES module JS glue (defaults to `${VITE_SNAPSHOT_BASE_URL}/router_wasm.js`). |

When `VITE_SNAPSHOT_BASE_URL` is configured, the Web Worker validates the v1 binary headers and columnar payloads (`LCMT`, `LCMD`, `LCMW`, `LCMR`), parses `h3_walks.bin` and `rents.bin`, and delegates routing to `router-wasm`. If remote snapshots or WASM fail to load, it gracefully falls back to the built-in London engine and reports status in the control panel.

Serve the wasm-bindgen web target glue alongside `router_wasm_bg.wasm`. The worker constructs `WasmRouter.from_snapshots` and caches the last pair of weekday and Saturday results. Weekdays arrive by 09:00, and Saturday shows scheduled travel home departing at 23:30. Both windows use 50 draws and seed 42. Station names and legs come from the scheduled route returned by `explain_hex` on selection.

National Rail legs use service-level Historical Service Performance (HSP) data. TfL legs (Tube, Elizabeth line, Overground and DLR) use coarser line-level data. The inspector states this difference with both engines, and labels demo figures as illustrative.

Preset offices look up their station by its exact name in the timetable, such as Oxford Circus for Soho / Mayfair. Dropped pins use the shortest walk edge in their resolution-9 cell. The worker adjusts the station time for that walk. When partners have different walks it runs separate queries and takes the maximum. Unsupported locations return a routing error.

## Binary Snapshot Contract

All four v1 snapshot binaries are little-endian and begin with an 8-byte common prefix (`magic[4]`, `version: u16 = 1`, `flags: u16 = 0`), validated in [`src/worker/snapshotClient.ts`](src/worker/snapshotClient.ts):

- **`LCMT` (`timetable.bin`)** – 36-byte header containing `num_stops`, `num_routes`, `num_trips`, `num_route_stops`, `num_stop_times`, `num_transfers`, and `num_stop_routes` (`u32` each).
- **`LCMD` (`delays.bin`)** – 12-byte header containing `num_profiles: u32`, followed by `num_profiles` 20-byte delay profiles (exact byte length `12 + 20 * num_profiles`).
- **`LCMW` (`h3_walks.bin`)** – 20-byte header containing `num_hexes: u32` (`<= 65535`), `num_stations: u32`, and `num_edges: u32`, followed by columnar CSR arrays: strictly ascending `hex_h3_indices: [u64; num_hexes]`, `station_edge_offsets: [u32; num_stations + 1]`, `edge_hex_ids: [u16; num_edges]`, and `edge_walk_mins: [u8; num_edges]` (`0..=20`) (exact byte length `20 + 8 * num_hexes + 4 * (num_stations + 1) + 3 * num_edges`).
- **`LCMR` (`rents.bin`)** – 12-byte header containing `num_hexes: u32`, followed by columnar arrays: strictly ascending `hex_h3_indices: [u64; num_hexes]`, `median_rent_gbp: [u16; num_hexes]` (`0` = missing), and `median_price_k_gbp: [u16; num_hexes]` (`0` = missing) (exact byte length `12 + 12 * num_hexes`).

## Verification Commands

Run type checking, unit tests, and production bundle verification from `web/`:

```bash
cd web
npm run typecheck
npm test
npm run build
```

## Cloudflare Pages Deployment

Configure a Cloudflare Pages project connected to this repository with:

- **Root directory**: `web`
- **Build command**: `npm run build`
- **Build output directory**: `dist`
- **Environment variables**: set `VITE_PMTILES_URL` and `VITE_SNAPSHOT_BASE_URL` (and optionally `VITE_WASM_URL`) in Pages project settings when pointing at R2 production assets.
