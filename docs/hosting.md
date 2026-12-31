# Hosting Guide (Cloudflare Pages + R2 + PMTiles)

This repository runs at £0/month on Cloudflare's free tiers:

- **Cloudflare Pages** serves the static Vite bundle from `web/dist` alongside the compiled `router-wasm` assets (`router_wasm.js`, `router_wasm_bg.wasm`) under `/wasm/` (built and bundled automatically by [.github/workflows/pages-deploy.yml](../.github/workflows/pages-deploy.yml)) and the caching and security rules in [web/public/_headers](../web/public/_headers).
- **Cloudflare R2** hosts the precomputed binary snapshots (`timetable.bin`, `delays.bin`, `h3_walks.bin`, `rents.bin`) and the Protomaps `.pmtiles` basemap. You only need to upload `router-wasm` to R2 if you explicitly override `VITE_WASM_URL`.

Everything below assumes you already have a Cloudflare account and an R2 bucket (the same bucket used by `etl/` works, or you can use a dedicated public assets bucket).

## 1. Enable public access and CORS on R2

1. In the Cloudflare dashboard, open **R2 Object Storage**, select your bucket, and open **Settings**.
2. Under **Public Access**, connect a **Custom Domain** (for example `assets.example.com`) rather than relying on the `r2.dev` development URL. Custom domains enable Cloudflare edge caching and avoid `r2.dev` rate limits.
3. Apply [infra/r2-cors.json](../infra/r2-cors.json) with Wrangler so browsers can issue cross-origin `Range` requests for PMTiles and fetch binary snapshots (plus WASM modules if you override `VITE_WASM_URL`):

```bash
npx wrangler r2 bucket cors set <BUCKET_NAME> --file infra/r2-cors.json
npx wrangler r2 bucket cors list <BUCKET_NAME>
```

Notes on CORS rules:

- **Custom Pages domain or project name:** Add your custom site origin (for example `https://commute.example.com`) to `rules[0].allowed.origins` in [infra/r2-cors.json](../infra/r2-cors.json) and re-run the command above. If you deploy under a different Cloudflare Pages project name (`CLOUDFLARE_PAGES_PROJECT`), replace both `london-commute-map.pages.dev` entries with your project's `.pages.dev` origins.
- **Localhost ports:** Cloudflare R2 rejects port wildcards such as `http://localhost:*`. The policy lists Vite's default dev (`5173`) and preview (`4173`) ports on `localhost` and `127.0.0.1`; add extra ports individually if needed.
- **Dashboard JSON format:** If you paste CORS rules into the Cloudflare dashboard JSON editor instead of using Wrangler, the dashboard expects a flat array with PascalCase keys (`AllowedOrigins`, `AllowedMethods`, `AllowedHeaders`, `ExposeHeaders`, `MaxAgeSeconds`) rather than Wrangler's `{ "rules": [...] }` schema.
- **Cache purge:** If your custom R2 domain has already served objects before CORS was configured, purge the cache for that hostname so cached responses pick up the `Access-Control-*` headers.

## 2. Build and upload the `.pmtiles` basemap

Install the `pmtiles` CLI from [protomaps/go-pmtiles releases](https://github.com/protomaps/go-pmtiles/releases) (on macOS: `brew install pmtiles`).

Extract London and its commuter towns (the box `-1.05,50.92,0.80,52.10`) from the latest Protomaps v4 daily planet build and write `data/basemap/london.pmtiles`:

```bash
./scripts/build-pmtiles.sh
```

To extract and upload directly to R2 with `Content-Type: application/vnd.pmtiles` and `Cache-Control: public, max-age=604800, stale-while-revalidate=86400`:

```bash
export R2_ENDPOINT="https://<ACCOUNT_ID>.r2.cloudflarestorage.com"
export R2_BUCKET="<BUCKET_NAME>"
export R2_ACCESS_KEY_ID="<ACCESS_KEY_ID>"
export R2_SECRET_ACCESS_KEY="<SECRET_ACCESS_KEY>"

./scripts/build-pmtiles.sh --upload-r2
```

Useful overrides:

- Pin a specific daily build or local planet file with `--source https://build.protomaps.com/YYYYMMDD.pmtiles` (or a local path).
- Version the object key for immutable long-term caching:

```bash
./scripts/build-pmtiles.sh \
  --upload-r2 \
  --r2-key basemap/london-20261228.pmtiles \
  --cache-control "public, max-age=31536000, immutable"
```

- Switch upload backend with `--uploader etl|aws|wrangler` (defaults to `auto`, which reuses `etl/`'s `uv` + `boto3` environment before falling back to `aws` or `wrangler`). Note that `--uploader wrangler` uses single-request REST uploads capped at 300 MB per object; use `etl` or `aws` for larger extracts.

## 3. Create the Cloudflare Pages project and GitHub Actions config

1. Create the Pages project once (or in the Cloudflare dashboard under **Workers & Pages**):

```bash
npx wrangler pages project create london-commute-map --production-branch=main
```

2. Create a Cloudflare API token (**My Profile -> API Tokens -> Create Token**) with **Account -> Cloudflare Pages -> Edit** permission.
3. In your GitHub repository (**Settings -> Secrets and variables -> Actions**), add:

**Secrets**

| Name | Value |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Cloudflare API token with `Cloudflare Pages: Edit` |
| `CLOUDFLARE_ACCOUNT_ID` | 32-character Cloudflare account ID |

**Variables**

| Name | Required | Example |
| --- | --- | --- |
| `CLOUDFLARE_PAGES_PROJECT` | Yes | `london-commute-map` |
| `VITE_PMTILES_URL` | Optional | `https://assets.example.com/basemap/london.pmtiles` |
| `VITE_SNAPSHOT_BASE_URL` | Optional | `https://assets.example.com/v1/latest` |
| `VITE_WASM_URL` | Optional | Defaults to `/wasm/router_wasm.js` in Pages deploys (override to load WASM from R2 or another URL) |

See [web/.env.example](../web/.env.example) for local development equivalents.

During deployment, [.github/workflows/pages-deploy.yml](../.github/workflows/pages-deploy.yml) compiles `router-wasm` for `wasm32-unknown-unknown`, runs `wasm-bindgen --target web`, and bundles `router_wasm.js` and `router_wasm_bg.wasm` into `web/dist/wasm/`. Because `VITE_WASM_URL` defaults to `/wasm/router_wasm.js`, R2 only needs binary snapshots and `.pmtiles` unless you explicitly override `VITE_WASM_URL`. If the engine's code hasn't changed, it reuses the last build instead.

Pushes to `main` touching `web/**`, `engine/**`, `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, or `.github/workflows/pages-deploy.yml` stay skipped until `CLOUDFLARE_PAGES_PROJECT` is set, so CI stays green before hosting is activated. Once configured, trigger the first deployment from the **Actions** tab (**Deploy Web to Cloudflare Pages -> Run workflow**, choosing `production` or `preview`) or push a change under `web/` or `engine/`.

## 4. Verify Range requests, CORS, and WASM loading

Replace `<ORIGIN>`, `<PMTILES_URL>`, `<SNAPSHOT_BASE_URL>`, and `<PAGES_URL>` with your deployed URLs.

### Check PMTiles headers and HTTP Range support

```bash
curl -sS -I \
  -H "Origin: <ORIGIN>" \
  "<PMTILES_URL>"

curl -sS -D - -o /dev/null \
  -H "Origin: <ORIGIN>" \
  -H "Range: bytes=0-511" \
  "<PMTILES_URL>"
```

Confirm the second response returns:

- `HTTP/2 206` (Partial Content)
- `accept-ranges: bytes` and `content-range: bytes 0-511/...`
- `access-control-allow-origin: <ORIGIN>`
- `access-control-expose-headers` including `Accept-Ranges`, `Content-Length`, `Content-Range`, `ETag`
- `etag` and `cache-control`

### Check CORS preflight for `Range`

```bash
curl -sS -I -X OPTIONS \
  -H "Origin: <ORIGIN>" \
  -H "Access-Control-Request-Method: GET" \
  -H "Access-Control-Request-Headers: Range" \
  "<PMTILES_URL>"
```

Confirm `access-control-allow-methods` includes `GET` and `access-control-allow-headers` includes `Range`.

### Check WASM MIME type, snapshots, and Pages headers

```bash
curl -sS -I "<PAGES_URL>/wasm/router_wasm_bg.wasm"
curl -sS -I -H "Origin: <ORIGIN>" "<SNAPSHOT_BASE_URL>/timetable.bin"
curl -sS -I "<PAGES_URL>/"
```

Confirm:

- `<PAGES_URL>/wasm/router_wasm_bg.wasm` returns `content-type: application/wasm` and `cache-control: public, max-age=300` so `WebAssembly.instantiateStreaming` succeeds in the worker and redeploys propagate quickly (if overriding `VITE_WASM_URL` to R2, check `<SNAPSHOT_BASE_URL>/router_wasm_bg.wasm` with `Origin: <ORIGIN>` instead and confirm `access-control-allow-origin: <ORIGIN>`).
- `timetable.bin` returns `200 OK` with `access-control-allow-origin: <ORIGIN>`.
- `<PAGES_URL>/` returns `cache-control: public, max-age=300` alongside `x-content-type-options: nosniff`, `referrer-policy: strict-origin-when-cross-origin`, and `permissions-policy: geolocation=(), microphone=(), camera=()`.

## 5. Trains in the weekly refresh

[snapshot-refresh.yml](../.github/workflows/snapshot-refresh.yml) adds Elizabeth line, Overground and National Rail trains to each scheduled snapshot. [Permission to republish the timetable](../README.md#data-sources) hasn't been confirmed.

### Turn trains off

Change `build_rail="true"` to `build_rail="false"` in the `else` branch for scheduled runs, and push to `main`. Trains leave the live map at the next scheduled refresh. To remove them straight away, also run **Snapshot Refresh** from the **Actions** tab with `build_rail` and `dry_run` off. Areas that only trains reach then lose their routes.

The website needs no change, because it describes whichever transport the snapshot contains. Older dated snapshots in R2 (`snapshots/<id>/`) still contain trains, so delete those too if the data has to come down.

### If the train timetable can't be downloaded

The refresh uses the last good copy, which GitHub Actions keeps between runs (never R2, whose files are public). If that is missing or out of date too, the refresh fails and the live map stays as it was.

GitHub deletes copies [unused for 7 days](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching) by default, which a weekly refresh only just meets. To keep them longer, raise the cache retention in the repository's **Settings -> Actions -> General**, for example to 30 days. GitHub only offers this to accounts with a payment method on file or a paid plan.

### If TfL's timetables can't be downloaded

TfL sometimes refuses downloads from GitHub. The refresh then uses the copy in R2 at `inputs/tfl/journey-planner-timetables.zip`, and the run summary says so. If every Tube and DLR timetable in that copy has ended, the refresh fails and the live map stays as it was.

The copy only changes when you publish from a machine that can reach TfL, with `--upload-tfl-archive-to-r2` added to your usual [`refresh_snapshot.py`](../scripts/refresh_snapshot.py) command. The [weekly check](#6-figures-that-need-checking) fails once the copy is more than four weeks old. TfL replaces its timetables about once a week and lists temporary changes about three weeks ahead, so by then the copy knows of no current ones.

### If Ofcom's broadband figures can't be downloaded

Ofcom also refuses downloads from GitHub. The refresh then keeps the broadband figures from the last published map and rebuilds the rest, such as council tax and schools. Areas without a published figure stay blank, and the run summary says that the figures were kept. If there is no published file, the new map has no neighbourhood figures. If the file is damaged, the refresh fails and the live map stays as it was.

Ofcom updates its figures twice a year. To use new ones, change the link in [`neighbourhood.py`](../etl/src/commute_etl/neighbourhood.py) and publish from a machine that can reach Ofcom. Later refreshes keep them.

### If new rents or sold prices can't be built

The refresh builds both each week from the newest ONS and HM Land Registry files. If one can't be downloaded, looks damaged or incomplete, or is older than the published one, it keeps all the published rents and sold prices and updates the rest of the map. Newly reachable areas then have no rent until a later refresh works. The run summary says that they were kept, and the log gives the reason. When councils are reorganised, as Surrey's will be in April 2027, this can last until ONS uses the same council codes in its rents and its postcode directory. Wait for ONS in that case. If sales have really fallen below 250,000 in 22 months, lower `_MIN_SALES` in [`newest_rents.py`](../etl/src/commute_etl/newest_rents.py).

If a download is refused for more than a few weeks, publish from a machine that can reach both sites, with `--build-rents`, `--build-neighbourhood` and `--neighbourhood-onspd latest` in your usual [`refresh_snapshot.py`](../scripts/refresh_snapshot.py) command, or [build them by hand](../etl/README.md#by-hand).

## 6. Figures that need checking

Fares, railcard discounts, council tax and some other figures are typed into the code or read from an address that changes each year. A comment beside each group, next to its sources, says when to look again:

```ts
 * Check again by 2027-02-20: TfL fares, caps, Travelcards and bus passes
```

[check-dates.yml](../.github/workflows/check-dates.yml) reads these comments every Sunday and fails once a date has passed. GitHub emails you about it by default, and the run lists each file and line. The map and the weekly refresh carry on as normal. It also checks the age of the [stored copy of TfL's timetables](#if-tfls-timetables-cant-be-downloaded).

To clear a group of figures, compare them with their sources, update any that changed, and move the date on. If TfL has announced new fares that haven't started yet, move the date to the day they start.

To add a group, write the same comment beside it in any `.ts` file under `web/src` or `.py` file under `etl/src`. To see what is due on a given day, run:

```bash
python3 scripts/check_dates.py 2027-03-01
```

## 7. Journey times against TfL

[check-times.yml](../.github/workflows/check-times.yml) asks TfL's Journey Planner for 30 fixed journeys on the 2nd of each month, and works out the same ones from the published map data with the live site's routing engine. It fails, and GitHub emails you, if a refresh has quietly made the times wrong:

- **Journeys that moved** – since times were last accepted, one journey has moved by at least 10 minutes, or two by at least 5, when TfL's times didn't
- **Trains that are missing** – the map lacks more than 15% of the Elizabeth line, Overground and National Rail trains in TfL's answers, for example because every time is 20 minutes out, or no longer knows the names of their stations. If the summary says that the map knows few of the stations and no journeys have moved, TfL or the map probably writes their names differently now. Update the name pattern in `find_missing_trains` in [check_times.py](../scripts/check_times.py), because `--accept` can't clear this
- **Could not check** – TfL, the map data or the engine couldn't be read, which says nothing about the times. Run it again later from the **Actions** tab, unless the summary says that the engine did not run. In that case, [map_times.mjs](../scripts/map_times.mjs) probably needs to match a change to the engine

Engineering work or an odd answer from TfL doesn't fail it, because the map hasn't moved. It would miss the loss of the Circle line, EMR or Gatwick Express, and possibly the Hammersmith & City line, because other trains on the same tracks take nearly as long.

When journeys have moved, compare the last good and newest runs of **Snapshot Refresh**, and look up a journey from the table on the map. For example, if every journey in the table uses Southeastern, its trains are probably missing from the newest timetable. Just after the timetable changes each May and December, a few moves of 5 to 9 minutes are probably real, and you can accept them once checked.

To put a wrong map right, use `curl --compressed` to download every file of the last good snapshot from `snapshots/<id>/` into one folder, then [publish that folder](../etl/README.md#packaging-and-publishing-snapshots) with `--update-latest`. Set the repository variable `ENABLE_SNAPSHOT_REFRESH` to `false` until the cause is fixed, or the next Sunday refresh will replace it.

Accept new times when you have checked that they are right, or in any pull request that changes them on purpose, such as a new way of counting a journey. This asks TfL again, shows what moved and saves the new minutes in [tfl_journeys.json](../scripts/tfl_journeys.json) to commit. It saves nothing if trains are missing or a journey has no route:

```bash
python3 scripts/check_times.py <SNAPSHOT_BASE_URL> --accept
```

For an engine that isn't live yet, [build it](../README.md#2-the-map-with-the-real-routing-engine) and add `--engine target/pkg`. For data that isn't published yet, give its folder instead of the URL. Leave out `--accept` to only check. It needs Node.js, and takes about two minutes without `TFL_APP_KEY`.
