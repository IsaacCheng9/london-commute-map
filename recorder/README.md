# Train Recorder

A small Cloudflare Worker that saves TfL's live trains every minute of the weekday commute, so that the map's bad days can be checked against real trains later. Nothing on the map uses the recordings yet.

- **When:** 07:00 to 10:00 and 16:00 to 20:00, London time, on weekdays
- **What:** the next trains at every Tube, London Overground, Elizabeth line and DLR station, and the status of each line
- **Where:** in the map's Cloudflare R2 bucket, under `tfl/raw/`. For example, `tfl/raw/arrivals/dt=2027-01-04/0830-tube.json` holds the Tube at 08:30.

Every night, a [GitHub job](../.github/workflows/tfl-compact.yml) merges the finished day into two files, deletes the raw answers, and deletes merged files after about six months. It emails you if a weekday has fewer than 315 of its 420 recordings for any kind of train, or if an answer can't be read. The [pipeline guide](../etl/README.md#live-tfl-data) describes the merged files.

## Deploy It

Every push to `main` that changes this folder [deploys it](../.github/workflows/recorder-deploy.yml), or run **Deploy Train Recorder to Cloudflare Workers** from the **Actions** tab. The workflow fills in the bucket's name and the TfL key from GitHub's secrets. The hosting guide covers [setting it up](../docs/hosting.md#set-it-up), [what it uses of the free plan](../docs/hosting.md#9-recording-live-trains), [what to do if the nightly job fails](../docs/hosting.md#if-the-nightly-job-fails) and [stopping it](../docs/hosting.md#stop-it).

## Change It

[`worker.mjs`](worker.mjs) is the whole Worker, and [`wrangler.jsonc`](wrangler.jsonc) holds its timers and settings. To run the tests from this folder, with nothing to install:

```bash
node --test
```

- Each run gets 10 ms of processor time, so three timers share the work.
- Times in the names of files are in UTC.
- A failed answer is skipped and logged, not tried again, because the next minute is soon.
- Never turn on traces or log a whole error, as both can hold the address with the TfL key.
