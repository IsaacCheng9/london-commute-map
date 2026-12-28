# London Commute Map

Interactive London door-to-door P50/P90 commute reliability and late-night isochrone map.

## Repository Layout

- `etl/` – Active Python 3.14 data pipeline package (`commute-etl`), managed with `uv`.
- `crates/` – Planned Rust/WASM routing engine.
- `web/` – Planned TypeScript web frontend.

## Local Setup

Requires Python 3.14 and [`uv`](https://docs.astral.sh/uv/).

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

## Verification

Run formatting, linting, type checking, and tests from `etl/`:

```bash
cd etl
uv run ruff format --check .
uv run ruff check .
uv run pyrefly check src tests
uv run pytest
```
