# Map

The map itself: a static TypeScript site using [MapLibre](https://maplibre.org) for the map and the [H3 grid](https://h3geo.org) for the hexagons. Routing runs in a Web Worker, so the page stays responsive.

To run it, follow [Run It Locally](../README.md#run-it-locally) in the main README.

## Demo and Real Data

By default the map uses a small built-in network with made-up delays, rents, prices and crime rates. It needs no API keys, only an internet connection for the base map. Dropped pins must be within about a 25-minute walk of a demo station.

To use real data files or another base map, copy `.env.example` to `.env.local` and set:

| Variable | Purpose |
| --- | --- |
| `VITE_SNAPSHOT_BASE_URL` | Folder URL with all four [data files](../engine/README.md#data-file-formats), plus optional `manifest.json`, `h3_cycles.bin` (`"hasCycles": true`), `timetable_buses.bin` / `h3_walks_buses.bin` (`"hasBuses": true`), `crime.bin` (`"hasCrime": true`), and `neighbourhood.bin` (`"hasNeighbourhood": true`) |
| `VITE_WASM_URL` | The compiled engine's JavaScript file. Cloudflare Pages deploys default to `/wasm/router_wasm.js`; local dev defaults to `${VITE_SNAPSHOT_BASE_URL}/router_wasm.js` |
| `VITE_PMTILES_URL` | A self-hosted [Protomaps](https://protomaps.com) base map, using tile schema v4 |
| `VITE_NOMINATIM_URL` | Custom [Nominatim](https://nominatim.org) `/search` endpoint for location search; defaults to OpenStreetMap's public Nominatim service (queried on explicit submit only) |
| `VITE_TFL_STATUS_URL` | Custom TfL Unified API `/Line/Mode/.../Status` endpoint for live Tube & DLR disruption status; defaults to `https://api.tfl.gov.uk/Line/Mode/tube,dlr/Status` (queried in live WASM mode only) |

When `manifest.json` is present alongside the snapshots, the panel footer shows the snapshot date, coverage summary and station/hex counts. A missing or unreadable manifest does not block loading the binary files. When `manifest.json` sets `"hasCycles": true`, the worker also fetches `h3_cycles.bin` for cycling access; if cycling data is absent or fails to load, the UI stays in walk-only mode. When `manifest.json` sets `"hasBuses": true`, the rail map renders immediately and the worker fetches `timetable_buses.bin` and `h3_walks_buses.bin` asynchronously in the background before silently refreshing the map with bus routes (controlled by the `Include buses` toggle); if bus files fail to load, rail-only routing stays active. When `manifest.json` sets `"hasCrime": true`, the worker also fetches `crime.bin` (with a timeout) for the `Crime` overlay and inspector breakdown; if crime data is absent, empty, times out or fails to load, the map loads normally with the `Crime` overlay disabled. When `manifest.json` sets `"hasNeighbourhood": true`, the worker also fetches `neighbourhood.bin` (with a timeout) for neighbourhood details and outcode-gated property links in the inspector and comparison tray; if neighbourhood data is absent, times out or fails to load, the map loads normally with those sections omitted. If the core data files or engine can't be loaded, the map falls back to the demo and says so in the panel.

Without `VITE_PMTILES_URL`, the base map comes from OpenStreetMap's public tiles. Their [usage policy](https://operations.osmfoundation.org/policies/tiles/) allows light use, so host your own before publishing the site – see [the hosting guide](../docs/hosting.md).

## How Results Are Calculated

- **Commute times** – weekday views let you switch between arriving at work (`Arrive by` 07:30–10:00 in 15-minute steps, default 09:00) and leaving the office (`Leave at` 16:30–19:30 in 15-minute steps, default 17:30). The Saturday view leaves the office between 22:30 and 00:30 in 30-minute steps (default 23:30) and shows scheduled times. The demo has no timetable, so it uses fixed synthetic times and assumes evening trips match morning trips.
- **P50 and P90** – depend on the engine. The demo adds fixed delays for each line, while the Rust engine runs 50 random draws for rail-only queries and 25 draws for combined rail-and-bus queries, both with a fixed seed for deterministic results.
- **Direct-walk capping and alternatives** – door-to-door commute times are capped by a direct walk (4.8 km/h with a 1.3x street detour) whenever that walk is 30 minutes or less. Direct walks up to 35 minutes also appear as a walk-only alternative in the journey card.
- **Station access** – switch between `Walk`, `Cycle` and `Both`, and cap station access time from `5–30 mins` (default 30 mins). Cycling options are disabled automatically when a snapshot has no `h3_cycles.bin`.
- **Bedroom rent bands** – rents switch between `1-bed` (default), `2-bed`, `3-bed` and `All`, read from `LCMR` v2 or v3 `rents.bin` files (legacy v1 files populate overall rents only; v3 also supplies the sales count and last sold date shown under `Median Sold Price` in the inspector card).
- **Crime overlay** – switch the map overlay to `Crime` (also supported via `overlay=crime` in the URL) to shade hexagons by annualised residential crime rate per 1,000 residents, read from `LCMC` v1 `crime.bin` files (the inspector card shows the London percentile rank, category breakdown and high-footfall caveat). The `Crime` button is disabled automatically when a snapshot has no crime data.
- **Fragility overlay** – switch the map overlay to `Fragility` (also supported via `overlay=fragility` in the URL) to shade hexagons by reliability fragility (`P90 - Scheduled` minutes), highlighting areas where worst-case delays diverge most from the scheduled timetable.
- **Tube & DLR lines overlay** – toggle `Tube & DLR lines` (also supported via `lines=1` in the URL) to display colour-coded TfL Tube, DLR, Elizabeth line and Overground lines and stations extracted from the timetable snapshot on top of the hex map.
- **Live TfL disruption status** – in live WASM mode, the map polls TfL's public Tube & DLR status feed at most every 5 minutes while the tab is visible, showing a floating status pill and popover (`TfL Live: All good` or `TfL Live: N disrupted`), inline disruption badges on affected inspector route legs, and live status cues on the `Tube & DLR lines` overlay. Demo mode skips the live fetch, and offline or API errors fail silently with the pill hidden.
- **Workplaces and dropped pins** – with real data, each preset office maps to a station name in `timetable.bin` (for example, Soho / Mayfair maps to Oxford Circus and King's Cross maps to King's Cross St. Pancras). A dropped pin snaps to the station with the shortest walk, and that walk is added to the journey.
- **Location search** – matches preset office areas and loaded stations instantaneously, resolves UK postcodes and outcodes via `postcodes.io`, and searches London neighbourhoods and addresses via OpenStreetMap Nominatim on explicit submit (`Enter` or clicking the search action row). Results can be inspected on the map or set directly as a workplace.
- **Top areas shortlist** – the collapsible `Top areas` drawer ranks matching neighbourhoods as `Best match` (combining normalised commute time, rent and residential crime rate), `Cheapest` or `Fastest` with one row per station under the active filters, and includes a `Max crime` cap (`Any`, `≤50`, `≤80`, `≤110` per 1,000 residents/yr) that filters both the shortlist and the map. On live WASM snapshots (and direct-walk areas) rows use a `Near <station>` approximate-station label; click a row to see the routed station in the inspector.
- **Side-by-side comparison** – pin up to 3 neighbourhoods from the inspector (`+ Compare`) to open the `Compare` tray and compare commutes, rents, sold prices, crime and neighbourhood metrics side by side (`cmp=` in the URL).
- **Neighbourhood context, quick trips and property links** – when `neighbourhood.bin` is present, the inspector shows borough, outcode, Council Tax Band D with estimated monthly total (`Rent + Band D / 12`), walk times to parks, supermarkets and gyms, gigabit broadband coverage, NO₂ and PM2.5 air quality, and pre-filled Rightmove, Zoopla and OpenRent search links (gated on the outcode); the comparison tray shows Council Tax Band D, estimated monthly total, amenity walk times, gigabit broadband, NO₂ and the outcode-gated property links (without borough, outcode or PM2.5). Lazy P90 quick-checks to Soho and Heathrow run independently of `neighbourhood.bin`.
- **Mobile layout** – on narrow viewports (`≤768 px`), the panel collapses into a floating top search bar, single-row quick-filter chips, a bottom summary pill and swipeable bottom sheets for filters, shortlist, inspector and comparison.
- **Route and station overlay** – clicking a neighbourhood draws its scheduled walk, transit legs and interchange stops on the map alongside the journey breakdown card.
- **Two workplaces** – when a second workplace is enabled, each area shows the longer of the two commutes.
- **Shareable URLs and reset** – active filters, clock times, station access (`access`, `walk`, and `buses=0` query parameters), crime cap (`maxCrime=50`, `80` or `110`), shortlist sort (`sort=best` or `commute`), workplaces, bedroom band, overlay mode and selected hexagon stay synced in the URL query string. `Share link` copies the current link and `Reset` restores defaults.
- **Reliability granularity** – with real data, National Rail reliability is per service, TfL rail reliability is per line, and TfL bus legs use calibrated network-level congestion profiles. The journey card explains this.

## Deployment

Production deploys run via [`.github/workflows/pages-deploy.yml`](../.github/workflows/pages-deploy.yml), which builds `web/dist`, compiles `router-wasm` for `wasm32-unknown-unknown`, bundles `router_wasm.js` and `router_wasm_bg.wasm` under `/wasm/`, and deploys to Cloudflare Pages with `VITE_WASM_URL` defaulting to `/wasm/router_wasm.js`.

For Cloudflare Pages, R2 CORS and Protomaps PMTiles setup, see [the hosting guide](../docs/hosting.md).
