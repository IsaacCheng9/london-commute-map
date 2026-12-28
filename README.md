# London Commute Map

Interactive London door-to-door P50/P90 commute reliability and late-night isochrone map.

## Repository Layout

- `etl/` – Active Python 3.15 data pipeline package (`commute-etl`), managed with `uv`.
- `crates/` – Planned Rust/WASM routing engine.
- `web/` – Planned TypeScript web frontend.

## Local Setup

Requires Python 3.15 and [`uv`](https://docs.astral.sh/uv/).

```bash
cd etl
uv sync
```

Verify the CLI entry point:

```bash
uv run commute-etl --version
uv run commute-etl --help
```

## Configuration

Copy `.env.example` to `.env` at the repository root and populate the credentials you need:

```bash
cp .env.example .env
```

See [`.env.example`](.env.example) for the supported environment variables (`TFL_APP_KEY`, `RDM_HSP_API_KEY`, optional `RDM_HSP_BASE_URL`, and Cloudflare R2 credentials). Shell environment variables always take precedence over values in `.env`.

## National Rail HSP Probe

Set `RDM_HSP_API_KEY` in `.env` (or your shell environment) with your Rail Data Marketplace Historical Service Performance API key, then run a chunked, checkpointed `serviceMetrics` probe:

```bash
cd etl
uv run commute-etl hsp probe \
  --from-loc HAT \
  --to-loc KGX \
  --from-date 2026-01-05 \
  --to-date 2026-01-18 \
  --from-time 0730 \
  --to-time 0930 \
  --days WEEKDAY \
  --tolerance 3 5 10
```

Each date chunk is written atomically as a ZSTD Parquet file under `data/hsp/service_metrics` (overridable with `--out-dir`). Re-running the same command resumes from existing checkpoints without re-querying the API unless `--force` is passed. Use `--base-url` or `RDM_HSP_BASE_URL` to override the default endpoint.

## TfL Data Collection

Poll live TfL line statuses and hub arrivals into local ZSTD Parquet snapshots (with optional Cloudflare R2 upload):

```bash
cd etl
uv run commute-etl tfl poll --out-dir ../data/tfl
uv run commute-etl tfl poll --hubs kings_cross victoria --upload-r2
```

Compact a UTC day of raw R2 snapshots into deduplicated daily ZSTD Parquet archives (`--date` defaults to yesterday UTC):

```bash
cd etl
uv run commute-etl tfl compact --date 2026-04-01 --prune-raw
```

### GitHub Actions Secrets

Scheduled workflows in [`.github/workflows/tfl-poll.yml`](.github/workflows/tfl-poll.yml) (every 15 minutes) and [`.github/workflows/tfl-compact.yml`](.github/workflows/tfl-compact.yml) (nightly at 00:25 UTC) require the following repository secrets:

- `TFL_APP_KEY` – TfL Unified API key (optional for local dry runs; recommended in CI).
- `R2_ENDPOINT` – Cloudflare R2 S3-compatible endpoint URL.
- `R2_BUCKET` – Target Cloudflare R2 bucket name.
- `R2_ACCESS_KEY_ID` – Cloudflare R2 API token access key ID.
- `R2_SECRET_ACCESS_KEY` – Cloudflare R2 API token secret access key.

## Verification

Run formatting, linting, type checking, and tests from `etl/`:

```bash
cd etl
uv run ruff format --check .
uv run ruff check .
uv run pyrefly check src tests
uv run pytest
```
