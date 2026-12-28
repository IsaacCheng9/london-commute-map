# Map

The map itself: a static TypeScript site using [MapLibre](https://maplibre.org) for the map and the [H3 grid](https://h3geo.org) for the hexagons. Routing runs in a Web Worker, so the page stays responsive.

To run it, follow [Run It Locally](../README.md#run-it-locally) in the main README.

## Demo and Real Data

By default the map uses a small built-in network with made-up delays, rents and prices. It needs no API keys, only an internet connection for the base map. Dropped pins must be within about a 25-minute walk of a demo station.

To use real data files or another base map, copy `.env.example` to `.env.local` and set:

| Variable | Purpose |
| --- | --- |
| `VITE_SNAPSHOT_BASE_URL` | Folder URL with all four [data files](../engine/README.md#data-file-formats) and the compiled engine |
| `VITE_WASM_URL` | The compiled engine's JavaScript file, if it isn't `router_wasm.js` in that folder |
| `VITE_PMTILES_URL` | A self-hosted [Protomaps](https://protomaps.com) base map, using tile schema v4 |

If the data files or engine can't be loaded, the map goes back to the demo and says so in the panel.

Without `VITE_PMTILES_URL`, the base map comes from OpenStreetMap's public tiles. Their [usage policy](https://operations.osmfoundation.org/policies/tiles/) allows light use, so host your own before publishing the site.

## How Results Are Calculated

- Weekday views either arrive by 09:00 or leave the office at 17:30. The Saturday view leaves the office at 23:30 and shows scheduled times. The demo has no timetable, so it estimates commutes from fixed waits and journey times and uses the same times for weekday mornings and evenings.
- P50 and P90 depend on the engine. The demo adds fixed delays for each line, while the Rust engine uses 50 random draws with a fixed seed. Both give the same result every time.
- With real data, each preset office maps to a station name in `timetable.bin` (for example, Soho / Mayfair maps to Oxford Circus and King's Cross maps to King's Cross St. Pancras).
- A dropped pin uses the station with the shortest walk, and that walk is added to the journey.
- With two offices, each area shows the longer of the two commutes.
- With real data, National Rail reliability will be per service, but TfL reliability will only be per line. The journey card explains this.

## Deployment

The site can be hosted for free on Cloudflare Pages:

| Setting | Value |
| --- | --- |
| Root directory | `web` |
| Build command | `npm run build` |
| Output directory | `dist` |
| Environment variables | The `VITE_` variables above |
