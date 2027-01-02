#!/usr/bin/env bash
# Extract a Protomaps PMTiles basemap for London and its commuter towns, keep
# only what the map draws, and optionally upload it to Cloudflare R2.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

# Cover the 60 km around Charing Cross that etl/src/commute_etl/map_area.py maps.
DEFAULT_BBOX="-1.05,50.92,0.80,52.10"
DEFAULT_OUT="${REPO_ROOT}/data/basemap/london.pmtiles"
DEFAULT_R2_KEY="basemap/london.pmtiles"
FILTER_PATH="${SCRIPT_DIR}/basemap-filter.json"
DEFAULT_CACHE_CONTROL="public, max-age=604800, stale-while-revalidate=86400"
PROTOMAPS_BUILDS_URL="https://build-metadata.protomaps.dev/builds.json"
PROTOMAPS_BASE_URL="https://build.protomaps.com"

SOURCE=""
BBOX="${DEFAULT_BBOX}"
OUT_PATH="${DEFAULT_OUT}"
MAXZOOM=""
UPLOAD_R2=0
R2_KEY="${DEFAULT_R2_KEY}"
CACHE_CONTROL="${DEFAULT_CACHE_CONTROL}"
UPLOADER="auto"

usage() {
  cat <<'EOF'
Usage: scripts/build-pmtiles.sh [OPTIONS]

Extract a Greater London and commuter-belt Protomaps v4 PMTiles basemap using
the official pmtiles CLI, keep only what the map draws from zoom 7 up using
tile-join, and optionally upload it to Cloudflare R2.

Options:
  --source URL_OR_PATH    Protomaps .pmtiles URL or local file path. Defaults
                          to the latest v4 daily build from Protomaps.
  --bbox COORDS           Bounding box as min_lon,min_lat,max_lon,max_lat.
                          Default: -1.05,50.92,0.80,52.10
  --out PATH              Output .pmtiles file path.
                          Default: data/basemap/london.pmtiles
  --maxzoom N             Optional maximum zoom level for pmtiles extract.
  --upload-r2             Upload the extracted archive to Cloudflare R2.
  --r2-key KEY            Destination R2 object key.
                          Default: basemap/london.pmtiles
  --cache-control VALUE   Cache-Control header for R2 uploads.
                          Default: public, max-age=604800, stale-while-revalidate=86400
  --uploader MODE         R2 upload backend: auto, etl, aws, or wrangler.
                          Default: auto (prefers etl/uv, then aws, then wrangler)
  -h, --help              Show this help message and exit.

Environment variables for --upload-r2:
  etl / aws uploaders:    R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID,
                          R2_SECRET_ACCESS_KEY
  wrangler uploader:      R2_BUCKET (plus wrangler login or Cloudflare token)

Examples:
  scripts/build-pmtiles.sh
  scripts/build-pmtiles.sh --source https://build.protomaps.com/20261228.pmtiles
  scripts/build-pmtiles.sh --source ./planet.pmtiles --out /tmp/london.pmtiles
  scripts/build-pmtiles.sh --upload-r2 --r2-key basemap/london.pmtiles
EOF
}

die() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

require_arg_value() {
  local flag="$1"
  local remaining="$2"
  local value="${3:-}"
  if [ "${remaining}" -lt 2 ] || [ -z "${value}" ]; then
    die "Missing or empty value for ${flag}. Run with --help for usage."
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --source)
      require_arg_value "$1" "$#" "${2:-}"
      SOURCE="$2"
      shift 2
      ;;
    --bbox)
      require_arg_value "$1" "$#" "${2:-}"
      BBOX="$2"
      shift 2
      ;;
    --out)
      require_arg_value "$1" "$#" "${2:-}"
      OUT_PATH="$2"
      shift 2
      ;;
    --maxzoom)
      require_arg_value "$1" "$#" "${2:-}"
      MAXZOOM="$2"
      shift 2
      ;;
    --upload-r2)
      UPLOAD_R2=1
      shift
      ;;
    --r2-key)
      require_arg_value "$1" "$#" "${2:-}"
      R2_KEY="$2"
      shift 2
      ;;
    --cache-control)
      require_arg_value "$1" "$#" "${2:-}"
      CACHE_CONTROL="$2"
      shift 2
      ;;
    --uploader)
      require_arg_value "$1" "$#" "${2:-}"
      UPLOADER="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown option: $1. Run with --help for usage."
      ;;
  esac
done

if [ -d "${OUT_PATH}" ] || [[ "${OUT_PATH}" == */ ]]; then
  die "--out must be a file path, not a directory: ${OUT_PATH}"
fi

resolve_uploader() {
  case "${UPLOADER}" in
    auto)
      if command -v uv >/dev/null 2>&1 && [ -f "${REPO_ROOT}/etl/pyproject.toml" ]; then
        printf 'etl\n'
      elif command -v aws >/dev/null 2>&1; then
        printf 'aws\n'
      elif command -v wrangler >/dev/null 2>&1; then
        printf 'wrangler\n'
      else
        die "No supported R2 uploader found. Install uv (for etl), aws CLI, or wrangler."
      fi
      ;;
    etl|aws|wrangler)
      printf '%s\n' "${UPLOADER}"
      ;;
    *)
      die "Invalid --uploader value '${UPLOADER}'. Expected auto, etl, aws, or wrangler."
      ;;
  esac
}

check_r2_env_vars() {
  local missing=()
  local var_name
  for var_name in "$@"; do
    if [ -z "${!var_name:-}" ]; then
      missing+=("${var_name}")
    fi
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    die "Missing required R2 environment variable(s): ${missing[*]}"
  fi
}

check_upload_prerequisites() {
  local backend="$1"
  case "${backend}" in
    etl)
      command -v uv >/dev/null 2>&1 || die "uv is required for --uploader etl."
      [ -f "${REPO_ROOT}/etl/pyproject.toml" ] || die "etl/pyproject.toml not found under ${REPO_ROOT}."
      check_r2_env_vars R2_ENDPOINT R2_BUCKET R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY
      ;;
    aws)
      command -v aws >/dev/null 2>&1 || die "aws CLI is required for --uploader aws."
      check_r2_env_vars R2_ENDPOINT R2_BUCKET R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY
      ;;
    wrangler)
      command -v wrangler >/dev/null 2>&1 || die "wrangler CLI is required for --uploader wrangler."
      check_r2_env_vars R2_BUCKET
      ;;
  esac
}

resolve_latest_protomaps_url() {
  command -v curl >/dev/null 2>&1 || die "curl is required to look up the latest Protomaps build (or pass --source)."
  command -v python3 >/dev/null 2>&1 || die "python3 is required to parse ${PROTOMAPS_BUILDS_URL} (or pass --source)."

  local builds_json
  builds_json="$(curl -fsSL "${PROTOMAPS_BUILDS_URL}")" \
    || die "Failed to fetch ${PROTOMAPS_BUILDS_URL}. Pass --source explicitly."

  local latest_key
  latest_key="$(
    python3 -c '
import json
import sys

entries = json.load(sys.stdin)
v4_builds = [
    entry for entry in entries
    if isinstance(entry, dict)
    and isinstance(entry.get("key"), str)
    and entry["key"].endswith(".pmtiles")
    and str(entry.get("version", "")).startswith("4.")
]
if not v4_builds:
    raise SystemExit("No Protomaps v4 daily builds found in builds.json")
latest = max(v4_builds, key=lambda item: item["key"])
print(latest["key"])
' <<<"${builds_json}"
  )"

  if [ -z "${latest_key}" ]; then
    die "Could not resolve latest Protomaps daily build URL. Pass --source explicitly."
  fi
  printf '%s/%s\n' "${PROTOMAPS_BASE_URL}" "${latest_key}"
}

upload_to_r2() {
  local backend="$1"
  local file_path="$2"

  printf 'Uploading %s to R2 key %s (%s uploader)...\n' "${file_path}" "${R2_KEY}" "${backend}"
  case "${backend}" in
    etl)
      uv run --project "${REPO_ROOT}/etl" python - "${file_path}" "${R2_KEY}" "${CACHE_CONTROL}" <<'PY'
import sys
from pathlib import Path
from commute_etl.r2 import R2Config, _create_s3_client

file_path = Path(sys.argv[1])
key = sys.argv[2]
cache_control = sys.argv[3]

config = R2Config.from_env()
client = _create_s3_client(config)
client.upload_file(
    str(file_path),
    config.bucket,
    key,
    ExtraArgs={
        "ContentType": "application/vnd.pmtiles",
        "CacheControl": cache_control,
    },
)
print(f"Uploaded s3://{config.bucket}/{key} ({file_path.stat().st_size} bytes)")
PY
      ;;
    aws)
      AWS_ACCESS_KEY_ID="${R2_ACCESS_KEY_ID}" \
      AWS_SECRET_ACCESS_KEY="${R2_SECRET_ACCESS_KEY}" \
      AWS_DEFAULT_REGION="auto" \
      AWS_REQUEST_CHECKSUM_CALCULATION="when_required" \
      AWS_RESPONSE_CHECKSUM_VALIDATION="when_required" \
      aws s3 cp "${file_path}" "s3://${R2_BUCKET}/${R2_KEY}" \
        --endpoint-url "${R2_ENDPOINT}" \
        --content-type "application/vnd.pmtiles" \
        --cache-control "${CACHE_CONTROL}"
      ;;
    wrangler)
      wrangler r2 object put "${R2_BUCKET}/${R2_KEY}" \
        --file "${file_path}" \
        --content-type "application/vnd.pmtiles" \
        --cache-control "${CACHE_CONTROL}" \
        --remote
      ;;
  esac
}

# Check required tools before doing network or extraction work.
if ! command -v pmtiles >/dev/null 2>&1; then
  cat >&2 <<'EOF'
Error: pmtiles CLI not found on PATH.
Install it from https://github.com/protomaps/go-pmtiles/releases
On macOS with Homebrew: brew install pmtiles
EOF
  exit 1
fi
command -v tile-join >/dev/null 2>&1 \
  || die "tile-join not found on PATH. It comes with tippecanoe (brew install tippecanoe)."

SELECTED_UPLOADER=""
if [ "${UPLOAD_R2}" -eq 1 ]; then
  SELECTED_UPLOADER="$(resolve_uploader)"
  check_upload_prerequisites "${SELECTED_UPLOADER}"
fi

if [ -z "${SOURCE}" ]; then
  printf 'Resolving latest Protomaps v4 daily build...\n'
  SOURCE="$(resolve_latest_protomaps_url)"
fi

mkdir -p "$(dirname "${OUT_PATH}")"

# Write to a temporary .pmtiles file first so failed extractions never leave a
# corrupt archive at the destination path.
TMP_OUT="${OUT_PATH%.pmtiles}.tmp.$$.pmtiles"
SLIM_OUT="${OUT_PATH%.pmtiles}.slim.$$.pmtiles"
HEADER="${SLIM_OUT}.header.json"
METADATA="${SLIM_OUT}.metadata.json"
cleanup() {
  rm -f "${TMP_OUT}" "${SLIM_OUT}" "${SLIM_OUT}.tmp" "${SLIM_OUT}-journal" "${HEADER}" "${METADATA}"
}
trap cleanup EXIT

extract_args=(
  extract
  "${SOURCE}"
  "${TMP_OUT}"
  "--bbox=${BBOX}"
  # The map is clamped to zoom 7.2-15.5 (web/src/map/mapController.ts), so
  # nothing below zoom 7 is ever fetched.
  "--minzoom=7"
)
if [ -n "${MAXZOOM}" ]; then
  extract_args+=("--maxzoom=${MAXZOOM}")
fi

printf 'Extracting %s (bbox=%s) -> %s\n' "${SOURCE}" "${BBOX}" "${OUT_PATH}"
pmtiles "${extract_args[@]}"

# Buildings, shops and most land uses take over half of each tile, but the map
# never draws them. A web test checks that the filter keeps all that it draws.
# There is no earth layer either: the style's background layer paints the very
# same #f4f2ec.
printf 'Keeping only what the map draws...\n'
tile-join --quiet --force --no-tile-size-limit --output="${SLIM_OUT}" \
  --layer=water --layer=landuse --layer=roads \
  --layer=boundaries --layer=places \
  --include=kind --include=kind_detail --include=name --include=population \
  --feature-filter-file="${FILTER_PATH}" "${TMP_OUT}"

# tile-join says that the map covers the whole world, so browsers would ask for
# tiles that don't exist, and it records the paths on this computer. Put back
# what the extract said.
pmtiles show --header-json "${TMP_OUT}" >"${HEADER}"
pmtiles show --metadata "${TMP_OUT}" >"${METADATA}"
pmtiles edit "${SLIM_OUT}" --header-json="${HEADER}" --metadata="${METADATA}"
mv -f "${SLIM_OUT}" "${OUT_PATH}"

printf 'Wrote %s\n' "${OUT_PATH}"

if [ "${UPLOAD_R2}" -eq 1 ]; then
  upload_to_r2 "${SELECTED_UPLOADER}" "${OUT_PATH}"
fi
