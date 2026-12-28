# London Commute Map Web Frontend

Static TypeScript, MapLibre GL JS, Protomaps PMTiles, H3 Resolution-9, and Web Worker frontend for exploring London door-to-door `Scheduled`, `P50`, `P90`, and `Saturday 23:30` commute reliability isochrones.

## Local Development

Requires Node.js 22+ (or 24 LTS) and `npm`.

```bash
cd web
npm ci
npm run dev
```

Out of the box, the app runs with zero API keys or external services:

- **Routing Engine** – A built-in deterministic TypeScript London rail, Tube, Elizabeth line, Overground, and DLR engine runs inside the Web Worker (`Demo Engine`).
- **Basemap** – Uses a muted light Carto Positron raster style when `VITE_PMTILES_URL` is unset.

## Connecting `router-wasm` and Cloudflare R2 Snapshots

Copy `.env.example` to `.env.local` in `web/` and configure the optional environment variables:

```bash
cp .env.example .env.local
```

| Variable | Purpose |
| --- | --- |
| `VITE_PMTILES_URL` | Public URL of a self-hosted Protomaps `.pmtiles` archive on Cloudflare R2 (served via MapLibre `pmtiles://` protocol). |
| `VITE_SNAPSHOT_BASE_URL` | Base URL hosting the v1 binary snapshots (`timetable.bin`, `delays.bin`, `h3_walks.bin`, `rents.bin`). |
| `VITE_WASM_URL` | Optional explicit URL to the compiled `router-wasm` ES module JS glue (defaults to `${VITE_SNAPSHOT_BASE_URL}/router_wasm.js`). |

When `VITE_SNAPSHOT_BASE_URL` is configured, the Web Worker validates the 16-byte v1 binary headers (`LCMT`, `LCMD`, `LCMW`, `LCMR`), parses `h3_walks.bin` and `rents.bin`, and delegates routing to `router-wasm`. If remote snapshots or WASM fail to load, it gracefully falls back to the built-in London engine and reports status in the control panel.

## Binary Snapshot Contract

All four v1 snapshot binaries share a 16-byte little-endian header:

- Bytes `0..4`: 4-byte ASCII magic (`LCMT`, `LCMD`, `LCMW`, `LCMR`)
- Bytes `4..6`: `u16` format version (`1`)
- Bytes `6..8`: `u16` flags
- Bytes `8..12`: `u32` record count
- Bytes `12..16`: `u32` reserved

`LCMW` (`h3_walks.bin`) and `LCMR` (`rents.bin`) store 16-byte aligned records parsed directly in [`src/worker/snapshotClient.ts`](src/worker/snapshotClient.ts).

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
