# London Commute Map

Interactive London door-to-door P50/P90 commute reliability and late-night isochrone map.

## Repository Layout

- `etl/` – Active Python 3.15 data pipeline package (`commute-etl`), managed with `uv`.
- `engine/` – Rust/WASM routing engine.
- `web/` – TypeScript web frontend.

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

Scheduled workflows in [`.github/workflows/tfl-poll.yml`](.github/workflows/tfl-poll.yml) (every 15 minutes during the weekday morning and evening peaks and late Saturday night) and [`.github/workflows/tfl-compact.yml`](.github/workflows/tfl-compact.yml) (nightly at 00:25 UTC) require the following repository secrets:

- `TFL_APP_KEY` – TfL Unified API key (optional for local dry runs; recommended in CI).
- `R2_ENDPOINT` – Cloudflare R2 S3-compatible endpoint URL.
- `R2_BUCKET` – Target Cloudflare R2 bucket name.
- `R2_ACCESS_KEY_ID` – Cloudflare R2 API token access key ID.
- `R2_SECRET_ACCESS_KEY` – Cloudflare R2 API token secret access key.

## TfL Timetables

Convert TfL's published Tube and DLR timetables into one ZSTD Parquet file of stop times for an ordinary weekday and Saturday:

```bash
mkdir -p data/tfl
curl -Lo data/tfl/journey-planner-timetables.zip \
  https://tfl.gov.uk/tfl/syndication/feeds/journey-planner-timetables.zip
cd etl
uv run commute-etl tfl timetable \
  --archive ../data/tfl/journey-planner-timetables.zip \
  --weekday 2027-01-19 \
  --saturday 2027-01-23 \
  --out ../data/tfl/stop_times.parquet
```

- Choose dates with normal service, as bank holiday rules in the timetables are ignored.
- The command stops if a line has two timetables on a chosen date, which usually means engineering works.
- Trip counts are printed for each line, so a line that is missing on a day is easy to spot. The Waterloo & City line does not run on Saturdays.
- Times are minutes from midnight at the start of the service day, so 01:00 the next morning is `1500`.
- The archive does not cover the Overground, Elizabeth line or National Rail.

Then build the routing snapshot, `timetable.bin` (`LCMT` v1), and the stations table for the walking sheds below:

```bash
cd etl
uv run commute-etl timetable build \
  --stop-times ../data/tfl/stop_times.parquet \
  --out ../data/timetable.bin \
  --stations-out ../data/stations.parquet
```

Build both files together, because the walking sheds refer to stations by their position in this table. The snapshot keeps trips that run in one of three time windows:

| Window | Trips running between | Window mask |
| --- | --- | --- |
| Weekday morning peak | 06:00 and 10:00 | `1` |
| Late Saturday | 22:30 and 03:00 | `2` |
| Weekday evening peak | 16:00 and 21:00 | `4` |

Changes between trains are estimates, as TfL's timetables do not include walking times:

- Changing lines at a station takes 4 minutes.
- The Circle, District, Hammersmith & City and Metropolitan lines share platforms, so changing between them takes no extra time.
- Stations up to 500 m apart are linked on foot at 4.8 km/h over 1.3 times the straight-line distance, plus the 4 minutes when changing trains.

## OSM Walking Sheds

Build a compact `h3_walks.bin` (`LCMW` v1) binary walking-shed snapshot from an OpenStreetMap `.osm.pbf` or `.osm` XML extract and a stations table (CSV or Parquet with `station_id`, `lat`, `lon`, and optional `name`):

```bash
cd etl
uv run commute-etl walks build \
  --osm ../data/osm/greater-london-latest.osm.pbf \
  --stations ../data/stations.parquet \
  --out ../data/h3_walks.bin \
  --parquet-out ../data/h3_walks.parquet
```

Optional flags tune the pedestrian routing parameters: `--max-walk-mins` (default `20`, max `20`), `--walk-speed-kmh` (default `4.8`), and `--max-snap-m` (default `300.0`).

### Walking Snapshot Binary Format

`h3_walks.bin` uses the little-endian `LCMW` v1 layout consumed directly by the Rust routing engine: a 20-byte header (`magic="LCMW"`, `version=1`, `flags=0`, `num_hexes`, `num_stations`, `num_edges`), followed by tightly packed `hex_h3_indices` (`num_hexes` x `u64`, strictly ascending H3 Resolution-9 integer IDs), CSR `station_edge_offsets` (`num_stations + 1` x `u32`), `edge_hex_ids` (`num_edges` x `u16`, ascending within each station), and `edge_walk_mins` (`num_edges` x `u8`, `0..=20`). Passing `--parquet-out` also writes a flat `(station_id, hex_h3, walk_mins)` ZSTD Parquet file for inspection.

## Private Rents and Property Prices

Build an H3 Resolution-9 snapshot (`rents.bin`, `LCMR` v1) combining ONS Private Rental Market Statistics (with LSOA -> MSOA -> LAD geographic fallback) and HM Land Registry Price Paid Data (standard residential sales, with configurable minimum-sale fallback to LSOA -> MSOA -> LAD):

```bash
cd etl
uv run commute-etl rents build \
  --postcodes ../data/onspd_london.parquet \
  --ons-rents ../data/ons_private_rents.csv \
  --ppd ../data/ppd_london.csv \
  --since-date 2024-01-01 \
  --min-ppd-sales 3 \
  --hex-filter ../data/h3_walks.bin \
  --out ../data/rents.bin \
  --parquet-out ../data/rents.parquet
```

At least one of `--ons-rents` or `--ppd` is required. The `--hex-filter` flag accepts a walks snapshot (`LCMW` v1), a rents snapshot (`LCMR` v1) or a CSV or Parquet file with a `hex_h3` column. All cells must be valid H3 Resolution-9 indices. Tabular filters accept decimal integers and hexadecimal strings with or without a `0x` prefix, and reject null or blank cells.

All tabular inputs can be CSV or Parquet, chosen by the `.parquet` or `.pq` suffix. Column names are case-insensitive. Where several aliases are present, the first one listed is used. Input paths must name a single file, not a glob or directory, and an output cannot be a directory or the same file as an input or the other output. If either output cannot be written, neither existing file is replaced.

`--postcodes` needs one row per postcode, such as an ONS Postcode Directory (ONSPD) extract. Rows with a blank postcode or invalid coordinates are ignored, and the first row is kept for repeated postcodes.

| Column | Accepted aliases, in order | Use |
| --- | --- | --- |
| Postcode | `postcode`, `pcds`, `pcd` | Required; case and spaces are ignored |
| Latitude | `lat`, `latitude` | Required, in WGS84 degrees |
| Longitude | `lon`, `long`, `longitude`, `lng` | Required, in WGS84 degrees |
| LSOA code | `lsoa21cd`, `lsoa21`, `lsoa`, `lsoa11cd`, `lsoa11` | Required |
| MSOA code | `msoa21cd`, `msoa21`, `msoa`, `msoa11cd`, `msoa11` | Optional; enables the MSOA fallback |
| LAD code | `ladcd`, `lad`, `oslaua`, then the latest year of `ladYYcd` (such as `lad25cd`) | Optional; enables the LAD fallback |

`--ons-rents` needs a tidy table with one rent per row, not the original ONS workbook.

| Column | Accepted aliases, in order | Use |
| --- | --- | --- |
| `median_rent_gbp` | | Required, in pounds per month; thousands separators are allowed |
| `area_code` | | LSOA, MSOA or LAD code; takes precedence over the columns below |
| LSOA, MSOA or LAD code | As for `--postcodes` | At least one is required without `area_code`; each row uses its first non-blank code in LSOA, MSOA, LAD order |

Area codes must match those in the postcode lookup, including the LSOA and MSOA census year. Each hex uses the median LSOA rent across its postcodes, then the median MSOA rent, then the median LAD rent. Suppressed rents (blank, `..`, `:`, `-`, `NA`, `N/A`, `NULL`, `[c]`, `[x]` or `[z]`), other non-numeric values, and zero or negative rents count as missing, so they trigger the fallback. Repeated area codes use the median of their rents.

`--ppd` accepts the standard headerless 16-column HM Land Registry CSV or a CSV or Parquet file with named columns.

| Column | Accepted aliases | Use |
| --- | --- | --- |
| `Price` | | Required, in pounds |
| `Postcode` | | Required for the postcode lookup |
| `Date of Transfer` | `date_of_transfer` | Required with `--since-date`, which includes sales on the cutoff date, excludes blank dates and rejects others that are not `YYYY-MM-DD`, with or without a time |
| `PPD Category Type` | `ppd_category_type`, `ppd_cat` | Keep only category A when present |
| `Record Status` | `record_status` | Exclude deletions (D) when present |

### Binary Snapshot Format (`LCMR` v1)

`rents.bin` is a tightly packed little-endian binary matching `router-core`:

- Header (12 bytes, `<4sHHI`): magic `LCMR`, version `1` (`u16`), flags `0` (`u16`), `num_hexes` (`u32`).
- `hex_h3_indices`: `num_hexes` × `u64` strictly ascending unique H3 Resolution-9 indices.
- `median_rent_gbp`: `num_hexes` × `u16` rounded monthly rent in GBP (`0` = unavailable; positive values clamped to `1..=65535`).
- `median_price_k_gbp`: `num_hexes` × `u16` rounded median sale price in £k GBP (`0` = unavailable; positive values clamped to `1..=65535`).

## Verification

Run formatting, linting, type checking, and tests from `etl/`:

```bash
cd etl
uv run ruff format --check .
uv run ruff check .
uv run pyrefly check src tests
uv run pytest
```
