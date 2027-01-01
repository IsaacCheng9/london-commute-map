# Hosting Guide

How to put your own copy of the map online for £0 a month on Cloudflare's free plan, and what to do when an automatic job emails you.

- **Cloudflare Pages** serves the site and the compiled engine, with the caching and security rules in [web/public/_headers](../web/public/_headers).
- **Cloudflare R2** holds the map's data and the base map.
- **GitHub Actions** deploys the site, rebuilds the data every Sunday, and runs the checks below.

| If this fails | Read |
| --- | --- |
| Snapshot Refresh | [Trains in the weekly refresh](#5-trains-in-the-weekly-refresh), or [when a new map isn't published](#8-when-a-new-map-isnt-published) |
| The weekly check of dates | [Figures that need checking](#6-figures-that-need-checking) |
| The monthly check against TfL | [Journey times against TfL](#7-journey-times-against-tfl) |
| The nightly merge of live trains | [If the nightly job fails](#if-the-nightly-job-fails) |
| Benchmarks | [Speed checks](../web/README.md#speed-checks) in the web guide |

Everything below assumes you already have a Cloudflare account and an R2 bucket (the one that `etl/` publishes to works).

## 1. Enable public access and CORS on R2

1. In the Cloudflare dashboard, open **R2 Object Storage**, select your bucket, and open **Settings**.
2. Under **Public Access**, connect a **Custom Domain** (for example `assets.example.com`) rather than relying on the `r2.dev` development URL. Custom domains enable Cloudflare edge caching and avoid `r2.dev` rate limits.
3. Apply [infra/r2-cors.json](../infra/r2-cors.json) with Wrangler so that browsers can load the base map and data from it:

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

Install the `pmtiles` CLI from [protomaps/go-pmtiles releases](https://github.com/protomaps/go-pmtiles/releases) (on macOS: `brew install pmtiles`), and `tile-join`, which comes with [tippecanoe](https://github.com/felt/tippecanoe) (`brew install tippecanoe`).

Extract London and its commuter towns (the box `-1.05,50.92,0.80,52.10`) from the latest Protomaps v4 daily planet build and write `data/basemap/london.pmtiles`:

```bash
./scripts/build-pmtiles.sh
```

The script then drops what the map never draws, such as buildings and shops, which cuts the file from 367 MB to 127 MB. If you draw something new in [`web/src/map/style.ts`](../web/src/map/style.ts), add it to [`scripts/basemap-filter.json`](../scripts/basemap-filter.json) and upload the map again first.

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
- The command above suits a first upload. When the file changes, upload it under a new key, then point `VITE_PMTILES_URL` at it and deploy again. Browsers can then keep it for good, and the old file stays in case you need to switch back:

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
| `CLOUDFLARE_API_TOKEN` | Cloudflare API token with `Cloudflare Pages: Edit`, plus [two more](#set-it-up) to record live trains |
| `CLOUDFLARE_ACCOUNT_ID` | 32-character Cloudflare account ID |

**Variables**

| Name | Required | Example |
| --- | --- | --- |
| `CLOUDFLARE_PAGES_PROJECT` | Yes | `london-commute-map` |
| `VITE_PMTILES_URL` | Optional | `https://assets.example.com/basemap/london.pmtiles` |
| `VITE_SNAPSHOT_BASE_URL` | Optional | `https://assets.example.com/snapshots/latest` |
| `VITE_WASM_URL` | Optional | Defaults to `/wasm/router_wasm.js?v=<version>` in Pages deploys (override to load WASM from R2 or another URL) |

See [web/.env.example](../web/.env.example) for local development equivalents.

[pages-deploy.yml](../.github/workflows/pages-deploy.yml) builds the engine and puts it in `web/dist/wasm/`, so R2 needs only the data and the base map. If the engine's code hasn't changed, it reuses the last build. The site asks for both engine files with `?v=` and a hash of that code, so a new page never runs an old engine that the browser kept. The plain addresses still work, and `scripts/check_times.py` uses them. If `VITE_WASM_URL` points to your own copy of the engine, update that copy before you deploy the site.

Pushes to `main` touching `web/**`, `engine/**`, `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, `.cargo/**`, or `.github/workflows/pages-deploy.yml` are skipped until `CLOUDFLARE_PAGES_PROJECT` is set. Once configured, trigger the first deployment from the **Actions** tab (**Deploy Web to Cloudflare Pages -> Run workflow**, choosing `production` or `preview`) or push a change under `web/` or `engine/`.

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

A published map older than version 6 of `neighbourhood.bin` has gigabit but not 100 or 30 Mbps, so those two stay unknown until you publish from a machine that can reach Ofcom.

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
- **Trains that are missing** – the map lacks more than 15% of the Elizabeth line, Overground and National Rail trains in TfL's answers, for example because every time is 20 minutes out, or no longer knows the names of their stations. If the summary says that the map knows few of the stations and no journeys have moved, TfL or the map probably writes their names differently now. Update the name pattern in `find_missing_trains` in [check_times.py](../scripts/check_times.py), because `--accept` can't clear this.
- **Could not check** – TfL, the map data or the engine couldn't be read, which says nothing about the times. Run it again later from the **Actions** tab, unless the summary says that the engine did not run. In that case, [map_times.mjs](../scripts/map_times.mjs) probably needs to match a change to the engine.

Engineering work or an odd answer from TfL doesn't fail it, because the map hasn't moved. It would miss the loss of the Circle line, EMR or Gatwick Express, and possibly the Hammersmith & City line, because other trains on the same tracks take nearly as long.

When journeys have moved, compare the last good and newest runs of **Snapshot Refresh**, and look up a journey from the table on the map. For example, if every journey in the table uses Southeastern, its trains are probably missing from the newest timetable. Just after the timetable changes each May and December, a few moves of 5 to 9 minutes are probably real, and you can accept them once checked.

To put a wrong map right, use `curl --compressed` to download every file of the last good snapshot from `snapshots/<id>/` into one folder, then [publish that folder](../etl/README.md#packaging-and-publishing-snapshots) with `--update-latest`. Set the repository variable `ENABLE_SNAPSHOT_REFRESH` to `false` until the cause is fixed, or the next Sunday refresh will replace it.

Accept new times when you have checked that they are right, or in any pull request that changes them on purpose, such as a new way of counting a journey. This asks TfL again, shows what moved and saves the new minutes in [tfl_journeys.json](../scripts/tfl_journeys.json) to commit. It saves nothing if trains are missing or a journey has no route:

```bash
python3 scripts/check_times.py <SNAPSHOT_BASE_URL> --accept
```

For an engine that isn't live yet, [build it](../README.md#2-the-map-with-the-real-routing-engine) and add `--engine target/pkg`. For data that isn't published yet, give its folder instead of the URL. Leave out `--accept` to only check. It needs Node.js, and takes about two minutes without `TFL_APP_KEY`.

## 8. When a new map isn't published

Before a refresh replaces the live map, [compare_builds.py](../scripts/compare_builds.py) compares the two. If too much changed, nothing is uploaded, the live map stays as it was, and the run fails, so GitHub emails you. The run's summary lists what changed most, with example places. For example, a build without the Victoria line says:

> **Too much: Weekday trains on each line** – Victoria line, evening: 362 to 0

It uses the live site's engine on both maps to work out scheduled and slow-day journeys between every area and Bank, Canary Wharf and Victoria. It also compares the trains on each line, bus routes, stations, walks, cycle rides, drives, rents, crime and neighbourhood figures. A figure that the live map doesn't have yet is ignored, and so is one that has changed its meaning: supermarkets, if the live map is from before version 5 of `neighbourhood.bin`.

### What to do

1. Read the summary. If the change is meant, such as a new way of counting walks, accept it as below. The end of the summary lists the days and sources used, so that you can look up planned work. If a whole line is closed for weeks, accepting shows journeys without it.
2. If it isn't meant, leave the live map alone. Look for a warning about a missing or old source in the run's log, and compare with the last good run. The next Sunday refresh tries again, so a one-off fault clears by itself.
3. If the summary says that the build **could not be compared**, the live map or the live site's engine couldn't be read, or the engine couldn't read the new data. Run it again. If the new data needs an engine that isn't live yet, deploy the website first.

To accept the changes, run **Snapshot Refresh** from the **Actions** tab with `accept_changes` and `update_latest` on and `dry_run` off, or add `--accept-changes` to `refresh_snapshot.py`. The summary still shows the comparison. With the R2 keys and `update_latest` on, a dry run shows it too and is never stopped, so try one first. The build is made again each time, so check that the summary shows the same changes. The next refresh compares with the map you accepted.

To compare any two folders of map data yourself, run this from `etl/`:

```bash
uv run python ../scripts/compare_builds.py <new folder> <live folder>
```

The first map ever published has nothing to compare with, so it goes ahead and the summary says so. Runs without `--update-latest` don't replace the live map, so they aren't compared. Nor is a folder published by hand with `commute-etl snapshot publish`.

### Where the limits come from

The limits are in one table at the top of the script. They were set on 31 December 2026 from the real and deliberate changes below. 'Journeys' and 'Slow days' are the largest share of areas whose time to or from one workplace moved by over 4 minutes, and 'No route' the largest share that lost their route.

| Real change | Journeys (limit 30%) | Slow days (limit 30%) | No route (limit 2%) | Largest other change | Result |
| --- | ---: | ---: | ---: | --- | --- |
| Newer timetables, five pairs 6 to 46 days apart | 0–1.7% | 10–19% | 0% | 1.3% of departures gone (limit 12%) | Published |
| New National Rail timetable, 13 December | 2.7% | 20.1% | 0% | 6.5% of departures gone | Published |
| EMR closed on Saturday 27 February | 1.3% | 19.0% | 0% | 1.4% of Saturday lines (limit 10%) | Published |
| A month of new rents and crime | – | – | – | 1.7% of sale prices (limit 10%) | Published |
| Letting walkers use trunk roads | 0.1% | 0.1% | under 0.1% | 0.3% of walks to a station (limit 10%) | Published |
| A month of street map edits in London | 0% | 0% | 0% | 0.6% of supermarket walks (limit 20%) | Published |
| Rail service on New Year's Eve | 24.1% | 35.9% | 3.5% | 14.8% of departures gone | Stopped |

| Deliberate fault | Journeys | Slow days | No route | Stopped by |
| --- | ---: | ---: | ---: | --- |
| No Bakerloo, Circle, Victoria or Waterloo & City line | 1–21% | 14–26% | 0% | Weekday trains on each line |
| No c2c, Chiltern or Southeastern trains | 1–10% | 1–23% | 2.3–7.1% | No route, weekday trains on each line |
| No Saturday trains on any line, or on the Tube | 0% | 0% | 0% | Saturday trains on each line (90.3% and 27.8%, limit 10%) |
| Every train 5 minutes later | 4.3% | 9.4% | 0% | Departures (51.1% gone, limit 12%) |
| Only the Tube and DLR 5 minutes later, or 10 | 5.3%, 0.6% | 16.1%, 13.6% | 0% | Departures (21.8% and 22.8% gone) |
| Only the other trains 30 minutes later, or 60 | 9.2%, 10.4% | 29.1%, 27.4% | 0%, 0.8% | Departures (14.6% and 17.9% gone) |
| No evening trains | 0.3% | 0.1% | 99.7% | No route, departures, weekday trains on each line |
| A quarter of bus routes missing | 2.7% | – | 0.5% | Bus routes (24.3% gone, limit 10%) |
| Half of the areas missing | 0% | 0% | 50.0% | No route, walks |
| Walks 25% slower | 23.9% | 26.3% | 15.1% | No route, walks |
| Delays missing, or three times as long | 0% | 88.7%, 42.1% | 0% | Slow days |
| Rents ten times too high, or no crime figures | – | – | – | Rents, crime (100%) |

Some changes can't be told apart:

- **Part of a line missing** looks like engineering work, so both are published. Closing part of the Jubilee line moved 21.5% of journeys, and part of the Northern line 12.4%. A line only counts as lost without over 80% of its trains, and more than 9, in one part of the week.
- **One line without its Saturday trains** also looks like engineering work, so it is published. Losing them on over a tenth of lines is stopped.
- **A whole line closed on weekdays** looks like a missing line, so it is stopped and you need to accept it
- **Holiday trains** are stopped, but a refresh normally picks ordinary days
- **Slow days** use random delays, so 5–11% of areas move by over 4 minutes between ordinary builds, and 1–4% by over 9. The tables above are from when the map simulated half as many days, which moved 10–21%. Losing every measured TfL delay moved 54.9%, so that is stopped. Giving every TfL line a delay pattern from live recordings, as they build up, moved about 10%.

The limits rest on one National Rail timetable change and no real weekly pairs of whole maps, and the limit for drives is copied from walks. Look at them again if an ordinary refresh is stopped, or if the engine changes which journey it counts.

## 9. Recording live trains

A small Cloudflare Worker, [`recorder/`](../recorder/README.md), saves TfL's live trains to R2 every minute from 07:00 to 10:00 and 16:00 to 20:00 on weekdays, London time. A nightly GitHub job turns them into two files a day, which will be used to check the map's bad days (`P90`) against real trains. [Live TfL Data](../etl/README.md#live-tfl-data) describes the files. Cloudflare runs the timer because GitHub delays or drops frequent scheduled jobs.

The Worker has no public address, and fits Cloudflare's free plan:

| | A normal weekday | Free allowance |
| --- | --- | --- |
| Timers | 3 | 5 for the whole account |
| Runs | 1,740 | 100,000 a day |
| Files written to R2 | 2,100, or about 50,000 a month | 1 million a month |
| Space until the nightly job | About 3 GB | 10 GB, shared with the map data |
| Space afterwards | 20 to 50 MB, or up to 1 GB a month | The same 10 GB |

The space is an estimate from rush hour on 31 December 2026, a quiet day, plus 60%. The nightly job deletes daily files from over six months before the newest one, so they take 3 to 6.5 GB. At the very top of these estimates, the bucket would slightly pass 10 GB, which costs a penny or two a month. If it gets close, lower `_KEEP_RECORDINGS` in [`tfl.py`](../etl/src/commute_etl/tfl.py). To keep a day for longer, copy it out of `tfl/recordings/`.

### Set it up

1. In Cloudflare, open **My Profile -> API Tokens**, edit the token behind `CLOUDFLARE_API_TOKEN`, and add two account permissions: **Workers Scripts -> Edit** to deploy the Worker, and **Workers R2 Storage -> Read** to check that the bucket exists. The token itself stays the same.
2. In GitHub, check that the secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `R2_BUCKET` and `TFL_APP_KEY` exist.
3. Run **Deploy Train Recorder to Cloudflare Workers** from the **Actions** tab. After that, every push to `main` that changes `recorder/` deploys it.
4. In Cloudflare, open **Workers & Pages -> tfl-recorder** during the next commute. Check that its runs succeed and that their processor (CPU) time stays under the free plan's 10 ms.

### If the nightly job fails

GitHub emails you when [tfl-compact.yml](../.github/workflows/tfl-compact.yml) fails. The run lists what is wrong:

- **Only some of the 420 recordings held any trains** – if there was a strike or a holiday closure, such as the Elizabeth line on Boxing Day, nothing is wrong. Otherwise, look at the Worker's **Logs** in Cloudflare, which name each answer it skipped and why, such as 'TfL answered 429'. If the runs stopped with 'exceeded CPU', TfL's answers have grown too big for one run. Share them between more timers in [`worker.mjs`](../recorder/worker.mjs) and [`wrangler.jsonc`](../recorder/wrangler.jsonc). The first day also fails if the Worker was deployed partway through it.
- **Could not read** – download the named file from R2 to see what TfL sent, and delete it once you have. The job fails every night until then.

Each missed day is reported once recording starts again, and every night until it does. The nightly job catches up by itself on days it missed, so there is nothing to re-run.

### Stop it

1. In Cloudflare, open **Workers & Pages -> tfl-recorder -> Settings** and delete the Worker. To pause it instead, delete its triggers there.
2. In GitHub, open **Actions -> Deploy Train Recorder to Cloudflare Workers** and choose **Disable workflow**, so that a later push doesn't bring it back.
3. After the next nightly run has merged the last recordings, disable **TfL Nightly Compaction** in the same way. Otherwise it emails you after every weekday without recordings.

The daily files then stay in R2 until you delete them, because the nightly job no longer does.
