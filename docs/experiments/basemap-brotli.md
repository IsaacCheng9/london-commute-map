# Can the Street Map's Tiles Use Brotli?

**No, not with the browser's built-in decompression.** PMTiles supports Brotli-compressed vector tiles and Node.js accepts `new DecompressionStream("brotli")`, so unit tests pass, but Chrome 159 and Chromium 161 throw a `TypeError` because Chromium does not expose Brotli in `DecompressionStream`. Keeping gzip and dropping unreachable data instead – the redundant `earth` layer and tiles below zoom 7 – shrinks the archive safely without touching the client. Measured on 1–2 January 2027.

## The Question

The street map is a self-hosted Protomaps v4 PMTiles archive for London and its commuter towns, built by [`scripts/build-pmtiles.sh`](../../scripts/build-pmtiles.sh). Filtering out buildings, shops and unused land uses already cut it from 367 MB to 127 MB (127.1 MB on the 31 December 2026 archive, covering 39,386 addressed tiles across zooms 0–15).

Unlike the map's [timetable and walk snapshots](smaller-files.md), which Cloudflare R2 serves as whole files with HTTP `Content-Encoding`, a PMTiles archive is fetched in byte ranges. The browser's HTTP stack does not decompress slices inside a single `.pmtiles` file; the JavaScript `pmtiles` client decompresses each tile itself. Could re-encoding those vector tiles with Brotli shrink tile transfers further without shipping a custom decoder?

## Why Unit Tests Pass and Chrome Fails

The PMTiles v3 specification includes `Compression.Brotli = 3`, though `pmtiles@4.5.0`'s built-in `defaultDecompress` only handles uncompressed and gzip tiles (`Compression.Gzip = 2`, via `DecompressionStream("gzip")` with an `fflate` fallback). Adding Brotli without bundling a JavaScript or WebAssembly decoder means passing a custom decompressor that calls `new DecompressionStream("brotli")`.

That creates a trap between the test runner and real browsers:

| Runtime | `gzip`, `deflate`, `deflate-raw` | `new DecompressionStream("brotli")` |
| --- | --- | --- |
| Node.js 26.15.1 (Vitest) | Supported | Supported |
| Chrome 159 (`159.0.0.0`) | Supported | `TypeError: Failed to construct 'DecompressionStream': Unsupported compression format: 'brotli'` |
| Chromium 161 (`161.0.8219.4`) | Supported | `TypeError: Failed to construct 'DecompressionStream': Unsupported compression format: 'brotli'` |

Because Vitest runs on Node.js, a custom decompressor using `DecompressionStream("brotli")` passes unit tests cleanly, yet fails to render a single street tile in Chrome or Chromium.

## What Shrinks the Archive Safely Today

Rather than changing tile compression, [#314](https://github.com/IsaacCheng9/london-commute-map/pull/314) keeps standard gzip and drops data the map can never show:

- **Drop the `earth` fill layer.** In [`web/src/map/style.ts`](../../web/src/map/style.ts), the `earth` polygon layer painted `#f4f2ec`, the exact same colour as the map's `background` layer beneath it. Removing `earth` from the style, [`scripts/basemap-filter.json`](../../scripts/basemap-filter.json) and [`scripts/build-pmtiles.sh`](../../scripts/build-pmtiles.sh) shrinks the archive by about 1.3% with pixel-identical rendering.
- **Extract from zoom 7 up (`--minzoom=7`).** [`web/src/map/mapController.ts`](../../web/src/map/mapController.ts) clamps `minZoom` at `7.2`, so tiles at zooms 0–6 are never fetched.

Keeping gzip avoids any client-side decompression changes or rollout ordering constraints before republishing the archive to R2.

## How to Repeat the Check

1. In Node.js 26.15.1, run `new DecompressionStream("brotli")` – it constructs without error.
2. In Playwright against Chrome 159 (`channel: "chrome"`) and bundled Chromium 161, evaluate `new DecompressionStream(fmt)` for `"gzip"`, `"deflate"`, `"deflate-raw"` and `"brotli"` inside a page context. All three deflate/gzip formats construct; `"brotli"` throws the `TypeError` above.
3. Inspect the 31 December 2026 London archive header (`pmtiles show` and bytes 0–101): PMTiles v3, `tile_type = mvt`, `internal_compression = gzip`, `tile_compression = gzip`, 39,386 addressed tiles (39,323 entries, 39,149 unique tile contents), 77-byte root directory, 74,955-byte leaf directories, 1,170-byte metadata and 127,006,858 bytes of tile data (127,083,187 bytes total).

## What Revisiting Brotli Would Need

- **A browser-safe decoder.** Either wait until Chrome, Firefox and Safari all support `DecompressionStream("brotli")`, or bundle a JavaScript/WebAssembly Brotli decoder – weighing its extra download and runtime memory against the per-tile saving on a typical session.
- **Multi-level PMTiles v3 directories.** The London archive's directory does not fit in a flat root: its 77-byte root directory points into 74,955 bytes of leaf directories, and `internal_compression` (directories and metadata) is distinct from `tile_compression`. Any re-packing script must handle leaf directories properly and keep internal compression readable by `pmtiles`.
- **Safe rollout.** Publish under a new versioned R2 key as described in [`docs/hosting.md`](../hosting.md#2-build-and-upload-the-pmtiles-basemap) and verify tile rendering in real Chrome before switching `VITE_PMTILES_URL`.

## Limits

- **Firefox and Safari weren't tested directly.** Chromium failing already blocks shipping a `DecompressionStream("brotli")` client.
- **Exact Brotli tile savings weren't measured.** Once browser support ruled out native decompression, work stopped before re-encoding the full 39,149-tile archive with Brotli.
