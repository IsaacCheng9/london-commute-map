"""Build, validate, and publish complete routing snapshot bundles to R2."""

import argparse
import gc
import gzip
import hashlib
import json
import os
import re
import shutil
import struct
import sys
import tempfile
import zipfile
import zlib
from collections.abc import Collection, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

import brotli
import h3
import httpx
import polars as pl

from commute_etl.buses import build_buses_snapshot
from commute_etl.cif import (
    DEFAULT_BBOX as DEFAULT_CIF_BBOX,
)
from commute_etl.cif import (
    build_rail_stop_times,
    merge_stop_times,
)
from commute_etl.compact import compact_bytes, compact_steps, restore_bytes
from commute_etl.crime import (
    DEFAULT_CRIME_MONTHS,
    DEFAULT_POLICE_URL,
    DEFAULT_POPULATION_URL,
    CrimeSourceData,
    CrimeSourceError,
    CrimeTable,
    _is_http_url,
    build_crime_snapshot,
    format_year_month,
    parse_crime_binary,
    read_crime_bin,
)
from commute_etl.delays import (
    DEFAULT_MIN_HSP_SERVICES,
    DelayProfile,
    _resolve_tabular_files,
    append_bus_delay_profiles,
    append_rail_operator_delay_profiles,
    append_tram_and_river_bus_delay_profiles,
    build_tfl_delays,
    parse_delays_binary,
    serialize_delays,
)
from commute_etl.drives import write_drives
from commute_etl.gtfs_rail import build_gtfs_stop_times, read_change_mins
from commute_etl.hsp_delays import _resolve_hsp_parquet_files
from commute_etl.neighbourhood import (
    DEFAULT_BROADBAND_COVERAGE_URL,
    DEFAULT_BROADBAND_PERFORMANCE_URL,
    DEFAULT_COUNCIL_TAX_URL,
    DEFAULT_NO2_URL,
    DEFAULT_PM25_URL,
    NO_DATA_U8,
    NeighbourhoodSourceError,
    NeighbourhoodTable,
    build_neighbourhood_snapshot,
    check_places,
    parse_neighbourhood_binary,
    read_neighbourhood_bin,
)
from commute_etl.places import parse_places
from commute_etl.r2 import R2Store
from commute_etl.rent_trends import fetch_rent_trends, parse_rent_trends
from commute_etl.rents import (
    RENTS_SCHEMA,
    _is_same_file,
    _parse_iso_date,
    build_rents_snapshot,
    read_rents_bin,
    write_rents_bin,
)
from commute_etl.timetable import (
    HIGH_SPEED_LINE,
    MAX_STOP_TIME_MINS,
    NO_DELAY_PROFILE,
    NOT_SERVED,
    build_late_timetable,
    build_timetable,
)
from commute_etl.transxchange import build_tfl_stop_times
from commute_etl.walks import (
    H3_RESOLUTION,
    MAX_CYCLE_MINS_LIMIT,
    MAX_DRIVE_MINS_LIMIT,
    WalkGraph,
    WalksTable,
    _normalize_osm_paths,
    build_walks,
    deserialize_walks_bin,
    extract_walk_graph,
    read_walks_bin,
)

TIMETABLE_MAGIC = b"LCMT"
TIMETABLE_VERSION = 1
TIMETABLE_FLAGS = 0
TIMETABLE_HEADER_STRUCT = struct.Struct("<4s2H7I")
TIMETABLE_HEADER_SIZE = TIMETABLE_HEADER_STRUCT.size

MANIFEST_SCHEMA_VERSION = 1
SNAPSHOT_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")

SNAPSHOT_BINARY_FILES: tuple[str, ...] = (
    "timetable.bin",
    "delays.bin",
    "h3_walks.bin",
    "rents.bin",
)
SNAPSHOT_CYCLES_FILE = "h3_cycles.bin"
SNAPSHOT_DRIVES_FILE = "h3_drives.bin"
SNAPSHOT_BUSES_TIMETABLE_FILE = "timetable_buses.bin"
SNAPSHOT_BUSES_WALKS_FILE = "h3_walks_buses.bin"
SNAPSHOT_BUSES_FILES: tuple[str, ...] = (
    SNAPSHOT_BUSES_TIMETABLE_FILE,
    SNAPSHOT_BUSES_WALKS_FILE,
)
SNAPSHOT_LATE_FILE = "timetable_late.bin"
SNAPSHOT_CRIME_FILE = "crime.bin"
SNAPSHOT_NEIGHBOURHOOD_FILE = "neighbourhood.bin"
SNAPSHOT_PLACES_FILE = "places.bin"
SNAPSHOT_MANIFEST_FILE = "manifest.json"
SNAPSHOT_FILES: tuple[str, ...] = (*SNAPSHOT_BINARY_FILES, SNAPSHOT_MANIFEST_FILE)
_OPTIONAL_FILES: tuple[str, ...] = (
    SNAPSHOT_CYCLES_FILE,
    SNAPSHOT_DRIVES_FILE,
    *SNAPSHOT_BUSES_FILES,
    SNAPSHOT_LATE_FILE,
    SNAPSHOT_CRIME_FILE,
    SNAPSHOT_NEIGHBOURHOOD_FILE,
    SNAPSHOT_PLACES_FILE,
)
# Publish a compact copy of each of these too, for the website to download.
# delays.bin is small, but trips refer to its profiles by position, so it must
# come from the same snapshot as the timetables.
_COMPACT_SUFFIX = ".compact.bin"
_COMPACT_NAMES: dict[str, str] = {
    name: name.removesuffix(".bin") + _COMPACT_SUFFIX
    for name in (
        "timetable.bin",
        "delays.bin",
        "h3_walks.bin",
        SNAPSHOT_CYCLES_FILE,
        SNAPSHOT_DRIVES_FILE,
        *SNAPSHOT_BUSES_FILES,
        SNAPSHOT_LATE_FILE,
    )
}
# Non-compact binaries fetched directly by the browser (no `.compact.bin`
# copy), so uploading them with Brotli-11 shrinks first-visit downloads with
# no client changes.
_BROTLI_BINARY_FILES: frozenset[str] = frozenset(
    {
        "rents.bin",
        SNAPSHOT_CRIME_FILE,
        SNAPSHOT_NEIGHBOURHOOD_FILE,
    }
)
# Upload the compact copies and direct-fetched non-compact binaries
# brotli-compressed, which browsers unpack for free and Cloudflare never offers
# on its own. Set False to roll back to pre-compressed gzip uploads.
COMPACT_BROTLI = True
BROTLI_QUALITY = 11

BINARY_CONTENT_TYPE = "application/octet-stream"
MANIFEST_CONTENT_TYPE = "application/json; charset=utf-8"
IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable"
LATEST_CACHE_CONTROL = "public, max-age=300"
DEFAULT_SNAPSHOT_PREFIX = "snapshots"
DEFAULT_MODES: tuple[str, ...] = ("Tube", "DLR")

_MAX_STOPS = 65535
_MAX_ROUTES = 65535
_GTFS_RAIL_MODES = frozenset({"Elizabeth", "National Rail", "Overground"})
_VALID_RAIL_ROUTE_MODES: frozenset[int] = frozenset({0, 1, 2, 3, 4, 6, 7})
_VALID_ROUTE_MODES: frozenset[int] = frozenset({0, 1, 2, 3, 4, 5, 6, 7})

# Matches TransitMode in engine/router-core/src/snapshot.rs.
_ROUTE_MODE_DISPLAY_NAMES: dict[int, str] = {
    0: "Tube",
    1: "Elizabeth",
    2: "Overground",
    3: "DLR",
    4: "National Rail",
    5: "Bus",
    6: "Tram",
    7: "River Bus",
}
_MODE_DISPLAY_ORDER: tuple[str, ...] = (
    "Tube",
    "Elizabeth",
    "Overground",
    "DLR",
    "National Rail",
    "Tram",
    "River Bus",
    "Bus",
)


@dataclass(frozen=True, slots=True)
class TimetableHeader:
    """Validated counts, modes and stops from an LCMT v1 `timetable.bin`."""

    num_stops: int
    num_routes: int
    num_trips: int
    num_route_stops: int
    num_stop_times: int
    num_transfers: int
    num_stop_routes: int
    route_modes: tuple[int, ...] = ()
    stop_names: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class SnapshotManifest:
    """Parsed Schema v1 `manifest.json` payload matching `snapshotClient.ts`.

    Attributes:
        schema_version: Schema version integer (always 1).
        snapshot_id: Safe version identifier (e.g. '2026-12-28').
        built_at_utc: ISO-8601 UTC build timestamp.
        modes: Non-empty tuple of transit mode display names.
        coverage_note: Concise human-readable coverage summary.
        stations: Number of distinct physical stations (`walks.num_stations`).
        hexes: Number of unique H3 Res-9 cells (`len(walks.hex_h3_indices)`).
        delay_profiles: Number of profiles in `delays.bin`.
        sources: Optional provenance map (omitted from JSON when empty).
        has_cycles: Whether optional `h3_cycles.bin` is bundled (omitted from
            JSON when False).
        has_drives: Whether optional `h3_drives.bin` is bundled (omitted from
            JSON when False).
        has_buses: Whether optional `timetable_buses.bin` and
            `h3_walks_buses.bin` are bundled (omitted from JSON when False).
        has_late_trains: Whether optional `timetable_late.bin` is bundled
            (omitted from JSON when False).
        has_crime: Whether optional `crime.bin` is bundled (omitted from JSON
            when False).
        has_neighbourhood: Whether optional `neighbourhood.bin` is bundled
            (omitted from JSON when False).
        places_sha256: SHA-256 of the optional `places.bin` (omitted from
            JSON when None). It tells apart two builds that have the same
            walking times but different names.
        rent_trends: Optional borough rent changes (omitted from JSON when
            None). They live here because they are only about 3 KB.
        station_areas: H3 cell of each station in station order (omitted from
            JSON when empty). The website needs it to place stations, because
            the area with the shortest walk is often a neighbouring one.
    """

    schema_version: int
    snapshot_id: str
    built_at_utc: str
    modes: tuple[str, ...]
    coverage_note: str
    stations: int
    hexes: int
    delay_profiles: int
    sources: dict[str, str] = field(default_factory=dict)
    has_cycles: bool = False
    has_drives: bool = False
    has_buses: bool = False
    has_late_trains: bool = False
    has_crime: bool = False
    has_neighbourhood: bool = False
    places_sha256: str | None = None
    rent_trends: dict[str, Any] | None = None
    station_areas: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        """Serialise the manifest to its camelCase Schema v1 JSON dict."""
        payload: dict[str, Any] = {
            "schemaVersion": self.schema_version,
            "snapshotId": self.snapshot_id,
            "builtAtUtc": self.built_at_utc,
            "modes": list(self.modes),
            "coverageNote": self.coverage_note,
            "stations": self.stations,
            "hexes": self.hexes,
            "delayProfiles": self.delay_profiles,
        }
        if self.sources:
            payload["sources"] = dict(self.sources)
        if self.has_cycles:
            payload["hasCycles"] = True
        if self.has_drives:
            payload["hasDrives"] = True
        if self.has_buses:
            payload["hasBuses"] = True
        if self.has_late_trains:
            payload["hasLateTrains"] = True
        if self.has_crime:
            payload["hasCrime"] = True
        if self.has_neighbourhood:
            payload["hasNeighbourhood"] = True
        if self.places_sha256 is not None:
            payload["placesSha256"] = self.places_sha256
        if self.rent_trends is not None:
            payload["rentTrends"] = self.rent_trends
        if self.station_areas:
            payload["stationAreas"] = list(self.station_areas)
        return payload


@dataclass(frozen=True, slots=True)
class SnapshotFileInfo:
    """Size and content digest metadata for one snapshot artefact."""

    filename: str
    path: Path
    size_bytes: int
    sha256: str


@dataclass(frozen=True, slots=True)
class ValidatedSnapshot:
    """Summary returned after validating all artefacts in a snapshot dir."""

    snapshot_dir: Path
    manifest: SnapshotManifest
    timetable: TimetableHeader
    walks_num_stations: int
    walks_num_hexes: int
    walks_num_edges: int
    delays_num_profiles: int
    rents_num_hexes: int
    files: dict[str, SnapshotFileInfo]
    cycles_num_hexes: int = 0
    cycles_num_edges: int = 0
    drives_num_hexes: int = 0
    drives_num_edges: int = 0
    buses_timetable: TimetableHeader | None = None
    buses_num_stations: int = 0
    buses_num_hexes: int = 0
    buses_num_edges: int = 0
    crime_num_hexes: int = 0
    crime_served_hexes: int = 0
    crime_months_covered: int = 0
    crime_latest_year_month: int = 0
    neighbourhood_num_hexes: int = 0
    neighbourhood_served_hexes: int = 0
    neighbourhood_borough_hexes: int = 0
    neighbourhood_council_tax_hexes: int = 0
    neighbourhood_park_hexes: int = 0
    neighbourhood_supermarket_hexes: int = 0
    neighbourhood_gym_hexes: int = 0
    neighbourhood_broadband_hexes: int = 0
    neighbourhood_air_quality_hexes: int = 0
    neighbourhood_school_hexes: int = 0
    neighbourhood_gp_hexes: int = 0
    neighbourhood_hospital_hexes: int = 0

    @property
    def total_bytes(self) -> int:
        """Return total uncompressed byte size across all snapshot files."""
        return sum(info.size_bytes for info in self.files.values())


@dataclass(frozen=True, slots=True)
class PlannedUpload:
    """One planned or executed R2 object upload for a snapshot artefact."""

    filename: str
    local_path: Path
    key: str
    size_bytes: int
    sha256: str
    content_type: str
    cache_control: str


@dataclass(frozen=True, slots=True)
class SnapshotPublishResult:
    """Summary returned by `publish_snapshot`."""

    snapshot: ValidatedSnapshot
    uploads: tuple[PlannedUpload, ...]
    dry_run: bool


def _ordered_snapshot_files(present: Collection[str]) -> tuple[str, ...]:
    """Return the filenames in `present` with binaries before manifest.json."""
    ordered = (*SNAPSHOT_BINARY_FILES, *_OPTIONAL_FILES, SNAPSHOT_MANIFEST_FILE)
    return tuple(name for name in ordered if name in present)


def _count_neighbourhood_layers(table: NeighbourhoodTable) -> dict[str, int]:
    """Count served hexes and per-layer coverage in a NeighbourhoodTable."""
    served = 0
    borough = 0
    council_tax = 0
    park = 0
    supermarket = 0
    gym = 0
    broadband = 0
    air_quality = 0
    school = 0
    gp = 0
    hospital = 0
    for idx in range(table.num_hexes):
        has_borough = table.borough_name_idx[idx] > 0
        has_outcode = table.outcode_idx[idx] > 0
        has_ct = table.council_tax_band_d_gbp[idx] > 0
        has_park = table.park_walk_mins[idx] != NO_DATA_U8
        has_super = table.supermarket_walk_mins[idx] != NO_DATA_U8
        has_gym = table.gym_walk_mins[idx] != NO_DATA_U8
        has_bb = (
            table.gigabit_pct[idx] != NO_DATA_U8 or table.median_download_mbps[idx] > 0
        )
        has_aq = table.no2_ugm3_x10[idx] > 0 or table.pm25_ugm3_x10[idx] > 0
        has_school = table.school_walk_mins[idx] != NO_DATA_U8
        has_gp = table.gp_walk_mins[idx] != NO_DATA_U8
        has_hospital = table.hospital_walk_mins[idx] != NO_DATA_U8
        borough += int(has_borough)
        council_tax += int(has_ct)
        park += int(has_park)
        supermarket += int(has_super)
        gym += int(has_gym)
        broadband += int(has_bb)
        air_quality += int(has_aq)
        school += int(has_school)
        gp += int(has_gp)
        hospital += int(has_hospital)
        if (
            has_borough
            or has_outcode
            or has_ct
            or has_park
            or has_super
            or has_gym
            or has_bb
            or has_aq
            or has_school
            or has_gp
            or has_hospital
        ):
            served += 1
    # Keep these out of `served`: they come from a stored file, so they would
    # hide a build in which every downloaded source came back empty.
    noise_flood = sum(
        noise != NO_DATA_U8 or flood != NO_DATA_U8
        for noise, flood in zip(table.noise_db, table.flood_pct, strict=True)
    )
    return {
        "served_hexes": served,
        "borough_hexes": borough,
        "council_tax_hexes": council_tax,
        "park_hexes": park,
        "supermarket_hexes": supermarket,
        "gym_hexes": gym,
        "broadband_hexes": broadband,
        "air_quality_hexes": air_quality,
        "school_hexes": school,
        "gp_hexes": gp,
        "hospital_hexes": hospital,
        "noise_flood_hexes": noise_flood,
    }


def _format_neighbourhood_source_attribution(counts: Mapping[str, int]) -> str:
    """Build a concise provenance label for populated neighbourhood layers."""
    parts: list[str] = []
    if counts["borough_hexes"] > 0:
        parts.append("ONSPD")
    if counts["council_tax_hexes"] > 0:
        parts.append("MHCLG Council Tax")
    if (
        counts["park_hexes"] > 0
        or counts["supermarket_hexes"] > 0
        or counts["gym_hexes"] > 0
    ):
        parts.append("OSM")
    if counts["gp_hexes"] > 0 or counts["hospital_hexes"] > 0:
        # The website needs this name before it says no hospital is nearby.
        parts.append("NHS")
    if counts["school_hexes"] > 0:
        parts.append("Ofsted")
    if counts["broadband_hexes"] > 0:
        parts.append("Ofcom Connected Nations")
    if counts["air_quality_hexes"] > 0:
        parts.append("Defra PCM")
    if counts["noise_flood_hexes"] > 0:
        parts.append("Defra noise + EA flood risk")
    return " + ".join(parts) if parts else "LCMN neighbourhood"


def validate_snapshot_id(snapshot_id: str) -> str:
    """Validate that a snapshot ID is a safe single R2 path segment.

    Args:
        snapshot_id: Candidate snapshot identifier.

    Returns:
        Validated snapshot identifier unchanged.

    Raises:
        ValueError: If snapshot_id is not a string matching SNAPSHOT_ID_RE.
    """
    if not isinstance(snapshot_id, str) or not SNAPSHOT_ID_RE.fullmatch(snapshot_id):
        raise ValueError(
            f"Invalid snapshotId {snapshot_id!r}: must match {SNAPSHOT_ID_RE.pattern}"
        )
    return snapshot_id


def _normalize_prefix(prefix: str) -> str:
    """Normalise and validate an R2 key prefix without leading/trailing slash.

    Args:
        prefix: Raw R2 key prefix (e.g. 'snapshots' or 'prod/snapshots/').

    Returns:
        Clean slash-joined prefix string.

    Raises:
        ValueError: If prefix is empty or contains unsafe path segments.
    """
    trimmed = prefix.strip("/")
    if not trimmed:
        raise ValueError("R2 prefix must contain at least one path segment")
    segments = trimmed.split("/")
    for segment in segments:
        if not SNAPSHOT_ID_RE.fullmatch(segment):
            raise ValueError(
                f"Invalid R2 prefix segment {segment!r} in {prefix!r}: "
                f"must match {SNAPSHOT_ID_RE.pattern}"
            )
    return "/".join(segments)


def _validate_csr_offsets(
    offsets: Sequence[int],
    *,
    expected_total: int | None,
    field_name: str,
) -> int:
    """Verify CSR offsets start at 0, are non-decreasing, and match total.

    Args:
        offsets: Unpacked u32 CSR offset sequence.
        expected_total: Expected final offset, or None to return the final
            offset without comparing it.
        field_name: Column name for error messages.

    Returns:
        Final offset value.

    Raises:
        ValueError: If CSR invariants are violated.
    """
    if not offsets:
        raise ValueError(f"LCMT {field_name} must contain at least one offset")
    if offsets[0] != 0:
        raise ValueError(f"LCMT {field_name}[0] must be 0, got {offsets[0]}")
    for idx in range(1, len(offsets)):
        if offsets[idx] < offsets[idx - 1]:
            raise ValueError(
                f"LCMT {field_name} must be monotonically non-decreasing "
                f"(index {idx}: {offsets[idx]} < {offsets[idx - 1]})"
            )
    total = offsets[-1]
    if expected_total is not None and total != expected_total:
        raise ValueError(
            f"LCMT {field_name}[-1] must equal {expected_total}, got {total}"
        )
    return total


def _validate_stop_times(
    trip_stop_time_offsets: Sequence[int],
    arrival_mins: Sequence[int],
    departure_mins: Sequence[int],
) -> None:
    """Check trip stop times are in range and non-decreasing along each trip.

    Matches `Timetable::validate_stop_times` in `router-core`: skips
    `NOT_SERVED` (`0xFFFF`) entries, rejects values above `MAX_STOP_TIME_MINS`
    (1680), and requires each non-sentinel arrival and departure along a trip
    to be >= the previous non-sentinel time.

    Args:
        trip_stop_time_offsets: Validated CSR offsets of length num_trips + 1.
        arrival_mins: Unpacked u16 arrival times for all stop times.
        departure_mins: Unpacked u16 departure times for all stop times.

    Raises:
        ValueError: If any stop time is out of range or decreases along a trip.
    """
    num_trips = len(trip_stop_time_offsets) - 1
    for trip_id in range(num_trips):
        start = trip_stop_time_offsets[trip_id]
        end = trip_stop_time_offsets[trip_id + 1]
        previous = 0
        for stop_index, idx in enumerate(range(start, end)):
            for value in (arrival_mins[idx], departure_mins[idx]):
                if value == NOT_SERVED:
                    continue
                if value > MAX_STOP_TIME_MINS:
                    raise ValueError(
                        f"LCMT stop time out of range at trip {trip_id}, "
                        f"stop {stop_index}: {value} > {MAX_STOP_TIME_MINS}"
                    )
                if value < previous:
                    raise ValueError(
                        f"LCMT stop times decreasing at trip {trip_id}, "
                        f"stop {stop_index}: {value} < {previous}"
                    )
                previous = value


def _validate_stop_routes(
    num_stops: int,
    num_routes: int,
    stop_route_offsets: Sequence[int],
    stop_routes: Sequence[int],
    route_stop_offsets: Sequence[int],
    route_stops: Sequence[int],
) -> None:
    """Check `stop_routes` lists exact calling routes per stop in order.

    Matches `Timetable::validate_stop_routes` in `router-core`: visits routes
    in ascending order and advances one cursor per stop, allowing loop routes
    that call at the same stop twice while being listed once in `stop_routes`.

    Args:
        num_stops: Total stop count.
        num_routes: Total route count.
        stop_route_offsets: Validated CSR offsets of length num_stops + 1.
        stop_routes: Unpacked u16 route IDs per stop.
        route_stop_offsets: Validated CSR offsets of length num_routes + 1.
        route_stops: Unpacked u16 stop IDs per route.

    Raises:
        ValueError: If any stop's `stop_routes` slice does not match the exact
            ascending deduplicated set of routes calling at that stop.
    """
    listed = [0] * num_stops
    for route_id in range(num_routes):
        rs_start = route_stop_offsets[route_id]
        rs_end = route_stop_offsets[route_id + 1]
        for rs_idx in range(rs_start, rs_end):
            stop_id = route_stops[rs_idx]
            sr_start = stop_route_offsets[stop_id]
            sr_end = stop_route_offsets[stop_id + 1]
            sr_len = sr_end - sr_start
            next_idx = listed[stop_id]
            # Loop routes call at the same stop twice but are listed once.
            if next_idx > 0 and stop_routes[sr_start + next_idx - 1] == route_id:
                continue
            if next_idx >= sr_len or stop_routes[sr_start + next_idx] != route_id:
                raise ValueError(f"LCMT stop_routes mismatch at stop {stop_id}")
            listed[stop_id] = next_idx + 1

    # Reject leftover entries for routes that never call at the stop.
    for stop_id in range(num_stops):
        sr_len = stop_route_offsets[stop_id + 1] - stop_route_offsets[stop_id]
        if listed[stop_id] != sr_len:
            raise ValueError(f"LCMT stop_routes mismatch at stop {stop_id}")


def parse_timetable_binary(
    data: bytes,
    *,
    num_delay_profiles: int | None = None,
    allowed_modes: frozenset[int] = _VALID_ROUTE_MODES,
) -> TimetableHeader:
    """Parse and validate an LCMT v1 `timetable.bin` payload.

    Enforces every invariant checked by `Timetable::from_bytes` and
    `Timetable::validate` in `engine/router-core/src/snapshot.rs`: header
    fields, exact byte length, CSR offsets, index bounds (`stop_routes`,
    `route_stops`, `transfer_to_stop`), `stop_routes` consistency, route mode
    codes, per-trip stop counts, stop-time range and monotonicity, UTF-8
    string tables, and optional delay profile bounds.

    Args:
        data: Raw bytes of `timetable.bin` or `timetable_buses.bin`.
        num_delay_profiles: Optional profile count from `delays.bin` used to
            verify every non-sentinel `trip_delay_profile_id` is in range.
        allowed_modes: Set of permitted route mode codes (defaults to `0..=7`).

    Returns:
        Validated TimetableHeader counts and distinct route mode codes.

    Raises:
        ValueError: If header fields, layout lengths, indices, stop times,
            modes, UTF-8 blobs, or delay profile IDs are invalid.
    """
    if len(data) < TIMETABLE_HEADER_SIZE:
        raise ValueError(
            f"Truncated LCMT header: expected at least {TIMETABLE_HEADER_SIZE} "
            f"bytes, got {len(data)}"
        )

    (
        magic,
        version,
        flags,
        num_stops,
        num_routes,
        num_trips,
        num_route_stops,
        num_stop_times,
        num_transfers,
        num_stop_routes,
    ) = TIMETABLE_HEADER_STRUCT.unpack_from(data, 0)

    if magic != TIMETABLE_MAGIC:
        raise ValueError(
            f"Invalid LCMT magic: expected {TIMETABLE_MAGIC!r}, got {magic!r}"
        )
    if version != TIMETABLE_VERSION:
        raise ValueError(
            f"Unsupported LCMT version: expected {TIMETABLE_VERSION}, got {version}"
        )
    if flags != TIMETABLE_FLAGS:
        raise ValueError(
            f"Unsupported LCMT flags: expected {TIMETABLE_FLAGS}, got {flags}"
        )
    if num_stops > _MAX_STOPS:
        raise ValueError(f"LCMT num_stops exceeds u16 limit: {num_stops}")
    if num_routes > _MAX_ROUTES:
        raise ValueError(f"LCMT num_routes exceeds u16 limit: {num_routes}")

    view = memoryview(data)
    pos = TIMETABLE_HEADER_SIZE

    def _read_fmt(count: int, code: str, elem_size: int, name: str) -> tuple[int, ...]:
        nonlocal pos
        byte_len = count * elem_size
        end = pos + byte_len
        if end > len(view):
            raise ValueError(
                f"Truncated LCMT payload while reading {name}: "
                f"need {byte_len} bytes at offset {pos}, total {len(view)}"
            )
        values = struct.unpack_from(f"<{count}{code}", view, pos) if count else ()
        pos = end
        return values

    def _skip_bytes(byte_len: int, name: str) -> memoryview:
        nonlocal pos
        end = pos + byte_len
        if end > len(view):
            raise ValueError(
                f"Truncated LCMT payload while reading {name}: "
                f"need {byte_len} bytes at offset {pos}, total {len(view)}"
            )
        chunk = view[pos:end]
        pos = end
        return chunk

    stop_route_offsets = _read_fmt(num_stops + 1, "I", 4, "stop_route_offsets")
    _validate_csr_offsets(
        stop_route_offsets,
        expected_total=num_stop_routes,
        field_name="stop_route_offsets",
    )
    stop_routes = _read_fmt(num_stop_routes, "H", 2, "stop_routes")
    for idx, route_id in enumerate(stop_routes):
        if route_id >= num_routes:
            raise ValueError(
                f"LCMT stop_routes[{idx}]={route_id} out of range 0..{num_routes}"
            )

    route_stop_offsets = _read_fmt(num_routes + 1, "I", 4, "route_stop_offsets")
    _validate_csr_offsets(
        route_stop_offsets,
        expected_total=num_route_stops,
        field_name="route_stop_offsets",
    )

    route_trip_offsets = _read_fmt(num_routes + 1, "I", 4, "route_trip_offsets")
    _validate_csr_offsets(
        route_trip_offsets,
        expected_total=num_trips,
        field_name="route_trip_offsets",
    )

    route_modes = _skip_bytes(num_routes, "route_mode")
    distinct_modes: set[int] = set()
    for route_idx, mode in enumerate(route_modes):
        if mode not in allowed_modes:
            raise ValueError(
                f"Invalid LCMT route_mode[{route_idx}]={mode}: "
                f"expected one of {sorted(allowed_modes)}"
            )
        distinct_modes.add(mode)

    _skip_bytes(num_routes * 2, "route_line_id")
    route_stops = _read_fmt(num_route_stops, "H", 2, "route_stops")
    for idx, stop_id in enumerate(route_stops):
        if stop_id >= num_stops:
            raise ValueError(
                f"LCMT route_stops[{idx}]={stop_id} out of range 0..{num_stops}"
            )

    trip_stop_time_offsets = _read_fmt(num_trips + 1, "I", 4, "trip_stop_time_offsets")
    _validate_csr_offsets(
        trip_stop_time_offsets,
        expected_total=num_stop_times,
        field_name="trip_stop_time_offsets",
    )
    _skip_bytes(num_trips, "trip_window_mask")

    trip_delay_profile_ids = _read_fmt(num_trips, "H", 2, "trip_delay_profile_id")
    if num_delay_profiles is not None:
        for trip_idx, profile_id in enumerate(trip_delay_profile_ids):
            if profile_id != NO_DELAY_PROFILE and profile_id >= num_delay_profiles:
                raise ValueError(
                    f"LCMT trip {trip_idx} references delay profile "
                    f"{profile_id} >= {num_delay_profiles}"
                )

    arrival_mins = _read_fmt(num_stop_times, "H", 2, "arrival_mins")
    departure_mins = _read_fmt(num_stop_times, "H", 2, "departure_mins")

    # Verify every trip on a route has the exact same stop count as the route.
    for route_id in range(num_routes):
        expected_stops = route_stop_offsets[route_id + 1] - route_stop_offsets[route_id]
        trip_start = route_trip_offsets[route_id]
        trip_end = route_trip_offsets[route_id + 1]
        for trip_id in range(trip_start, trip_end):
            actual_stops = (
                trip_stop_time_offsets[trip_id + 1] - trip_stop_time_offsets[trip_id]
            )
            if actual_stops != expected_stops:
                raise ValueError(
                    f"LCMT trip {trip_id} on route {route_id} has "
                    f"{actual_stops} stop times, expected {expected_stops}"
                )

    _validate_stop_times(trip_stop_time_offsets, arrival_mins, departure_mins)
    _validate_stop_routes(
        num_stops,
        num_routes,
        stop_route_offsets,
        stop_routes,
        route_stop_offsets,
        route_stops,
    )

    transfer_offsets = _read_fmt(num_stops + 1, "I", 4, "transfer_offsets")
    _validate_csr_offsets(
        transfer_offsets,
        expected_total=num_transfers,
        field_name="transfer_offsets",
    )
    transfer_to_stop = _read_fmt(num_transfers, "H", 2, "transfer_to_stop")
    for idx, to_stop in enumerate(transfer_to_stop):
        if to_stop >= num_stops:
            raise ValueError(
                f"LCMT transfer_to_stop[{idx}]={to_stop} out of range 0..{num_stops}"
            )
    _skip_bytes(num_transfers, "transfer_walk_mins")

    stop_name_offsets = _read_fmt(num_stops + 1, "I", 4, "stop_name_offsets")
    stop_names_len = _validate_csr_offsets(
        stop_name_offsets,
        expected_total=None,
        field_name="stop_name_offsets",
    )
    stop_names_bytes = _skip_bytes(stop_names_len, "stop_names_utf8")
    stop_names: list[str] = []
    for idx in range(num_stops):
        start = stop_name_offsets[idx]
        end = stop_name_offsets[idx + 1]
        try:
            stop_names.append(bytes(stop_names_bytes[start:end]).decode("utf-8"))
        except UnicodeDecodeError as exc:
            raise ValueError(
                f"Invalid UTF-8 in LCMT stop_names_utf8 at entry {idx}"
            ) from exc

    route_name_offsets = _read_fmt(num_routes + 1, "I", 4, "route_name_offsets")
    route_names_len = _validate_csr_offsets(
        route_name_offsets,
        expected_total=None,
        field_name="route_name_offsets",
    )
    route_names_bytes = _skip_bytes(route_names_len, "route_names_utf8")
    for idx in range(num_routes):
        start = route_name_offsets[idx]
        end = route_name_offsets[idx + 1]
        try:
            bytes(route_names_bytes[start:end]).decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ValueError(
                f"Invalid UTF-8 in LCMT route_names_utf8 at entry {idx}"
            ) from exc

    if pos != len(view):
        raise ValueError(
            f"LCMT byte length mismatch: expected {pos} bytes, got {len(view)}"
        )

    return TimetableHeader(
        num_stops=num_stops,
        num_routes=num_routes,
        num_trips=num_trips,
        num_route_stops=num_route_stops,
        num_stop_times=num_stop_times,
        num_transfers=num_transfers,
        num_stop_routes=num_stop_routes,
        route_modes=tuple(sorted(distinct_modes)),
        stop_names=tuple(stop_names),
    )


def _require_non_empty_str(obj: Mapping[str, Any], field_name: str) -> str:
    """Validate that a manifest field is a non-empty string."""
    value = obj.get(field_name)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(
            f"Invalid snapshot manifest: '{field_name}' must be a non-empty string"
        )
    return value.strip()


def _require_non_negative_int(obj: Mapping[str, Any], field_name: str) -> int:
    """Validate that a manifest field is a non-negative non-bool integer."""
    value = obj.get(field_name)
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError(
            f"Invalid snapshot manifest: '{field_name}' must be a non-negative integer"
        )
    return value


def parse_snapshot_manifest(raw: Any) -> SnapshotManifest:
    """Parse and strictly validate a Schema v1 `manifest.json` object.

    Enforces every invariant checked by `parseSnapshotManifest` in
    `web/src/worker/snapshotClient.ts`, plus requires non-empty `modes` and a
    safe path-segment `snapshotId`.

    Args:
        raw: Decoded JSON value from `manifest.json`.

    Returns:
        Validated SnapshotManifest dataclass.

    Raises:
        ValueError: If any field is missing, mistyped, or out of bounds.
    """
    if not isinstance(raw, dict):
        raise ValueError("Invalid snapshot manifest: expected a JSON object")

    schema_version = raw.get("schemaVersion")
    if isinstance(schema_version, bool) or schema_version != MANIFEST_SCHEMA_VERSION:
        raise ValueError(
            f"Unsupported snapshot manifest schemaVersion: "
            f"expected {MANIFEST_SCHEMA_VERSION}, got {schema_version!r}"
        )

    snapshot_id = validate_snapshot_id(_require_non_empty_str(raw, "snapshotId"))
    built_at_utc = _require_non_empty_str(raw, "builtAtUtc")
    coverage_note = _require_non_empty_str(raw, "coverageNote")

    raw_modes = raw.get("modes")
    if not isinstance(raw_modes, list) or not raw_modes:
        raise ValueError(
            "Invalid snapshot manifest: 'modes' must be a non-empty list of strings"
        )
    modes: list[str] = []
    for idx, entry in enumerate(raw_modes):
        if not isinstance(entry, str) or not entry.strip():
            raise ValueError(
                f"Invalid snapshot manifest: 'modes[{idx}]' must be a non-empty string"
            )
        modes.append(entry.strip())

    stations = _require_non_negative_int(raw, "stations")
    hexes = _require_non_negative_int(raw, "hexes")
    delay_profiles = _require_non_negative_int(raw, "delayProfiles")

    sources: dict[str, str] = {}
    if "sources" in raw:
        raw_sources = raw["sources"]
        if not isinstance(raw_sources, dict):
            raise ValueError(
                "Invalid snapshot manifest: 'sources' must be a JSON object "
                "mapping strings to strings"
            )
        for key, value in raw_sources.items():
            if (
                not isinstance(key, str)
                or not key.strip()
                or not isinstance(value, str)
                or not value.strip()
            ):
                raise ValueError(
                    f"Invalid snapshot manifest: 'sources.{key}' must have a "
                    "non-empty string key and value"
                )
            trimmed_key = key.strip()
            if trimmed_key in sources:
                raise ValueError(
                    f"Invalid snapshot manifest: duplicate sources key {trimmed_key!r}"
                )
            sources[trimmed_key] = value.strip()

    flags = {
        key: raw.get(key, False)
        for key in (
            "hasCycles",
            "hasDrives",
            "hasBuses",
            "hasLateTrains",
            "hasCrime",
            "hasNeighbourhood",
        )
    }
    for key, flag in flags.items():
        if not isinstance(flag, bool):
            raise ValueError(f"Invalid snapshot manifest: {key!r} must be a boolean")

    places_sha256 = raw.get("placesSha256")
    if "placesSha256" in raw and not (
        isinstance(places_sha256, str) and re.fullmatch(r"[0-9a-f]{64}", places_sha256)
    ):
        raise ValueError(
            "Invalid snapshot manifest: 'placesSha256' must be 64 lowercase "
            "hexadecimal characters"
        )

    station_areas = raw.get("stationAreas", [])
    if not isinstance(station_areas, list) or not all(
        isinstance(area, str) and h3.is_valid_cell(area) for area in station_areas
    ):
        raise ValueError(
            "Invalid snapshot manifest: 'stationAreas' must be a list of H3 cells"
        )

    return SnapshotManifest(
        schema_version=MANIFEST_SCHEMA_VERSION,
        snapshot_id=snapshot_id,
        built_at_utc=built_at_utc,
        modes=tuple(modes),
        coverage_note=coverage_note,
        stations=stations,
        hexes=hexes,
        delay_profiles=delay_profiles,
        sources=sources,
        has_cycles=flags["hasCycles"],
        has_drives=flags["hasDrives"],
        has_buses=flags["hasBuses"],
        has_late_trains=flags["hasLateTrains"],
        has_crime=flags["hasCrime"],
        has_neighbourhood=flags["hasNeighbourhood"],
        places_sha256=places_sha256,
        rent_trends=(
            parse_rent_trends(raw["rentTrends"]) if "rentTrends" in raw else None
        ),
        station_areas=tuple(station_areas),
    )


def _read_matching_places(neighbourhood_path: Path) -> bytes | None:
    """Return the `places.bin` beside a file, or None if missing or stale.

    Check it against the `manifest.json` beside them too, if there is one,
    because `neighbourhood.bin` stays the same when only a name changes.
    """
    manifest_path = neighbourhood_path.with_name(SNAPSHOT_MANIFEST_FILE)
    try:
        data = neighbourhood_path.with_name(SNAPSHOT_PLACES_FILE).read_bytes()
        parse_places(data, neighbourhood_path.read_bytes())
        if manifest_path.exists():
            manifest = parse_snapshot_manifest(json.loads(manifest_path.read_bytes()))
            if manifest.places_sha256 != hashlib.sha256(data).hexdigest():
                return None
    except OSError, ValueError:
        return None
    return data


def validate_snapshot_dir(snapshot_dir: Path) -> ValidatedSnapshot:
    """Validate all required and optional artefacts in a snapshot directory.

    Checks file presence, parses and validates `timetable.bin` (LCMT v1),
    `delays.bin` (LCMD v1), `h3_walks.bin` (LCMW v1), `rents.bin`
    (LCMR v1/v2/v3), `manifest.json` (Schema v1), optional `h3_cycles.bin`
    (LCMW v1), optional `timetable_buses.bin` (LCMT v1) +
    `h3_walks_buses.bin` (LCMW v1), optional `crime.bin` (LCMC v1), and
    optional `neighbourhood.bin` (LCMN v1-v8) with its optional `places.bin`
    (LCMP v1-v2), and verifies cross-file consistency:
      - `walks.num_stations <= timetable.num_stops`
      - `manifest.stations == walks.num_stations`
      - `manifest.hexes == len(walks.hex_h3_indices)`
      - `manifest.delay_profiles == delays.num_profiles`
      - Every `trip_delay_profile_id` in `timetable.bin` exists in `delays.bin`
      - `h3_cycles.bin` presence matches `manifest.has_cycles` and, when
        present, `cycles.num_stations <= timetable.num_stops` and
        `cycles.num_stations == walks.num_stations`. The same goes for
        `h3_drives.bin` and `manifest.has_drives`
      - `timetable_buses.bin` and `h3_walks_buses.bin` are both present when
        `manifest.has_buses` (`hasBuses`) is true and both absent otherwise;
        when present, every `trip_delay_profile_id` exists in `delays.bin`,
        `walks.num_stations <= buses_walks.num_stations`, and
        `buses_walks.num_stations <= buses_timetable.num_stops`
      - `timetable_late.bin` presence matches `manifest.has_late_trains`
        (`hasLateTrains`) and, when present, it has every station
      - `crime.bin` presence matches `manifest.has_crime` (`hasCrime`); when
        present, `crime.num_hexes > 0`, `crime.served_hexes > 0`, and
        at least one H3 cell overlaps `h3_walks.bin` when
        `walks.num_hexes > 0`
      - `neighbourhood.bin` presence matches `manifest.has_neighbourhood`
        (`hasNeighbourhood`); when present, `neighbourhood.num_hexes > 0`,
        at least one hex has populated data, and at least one H3 cell overlaps
        `h3_walks.bin` when `walks.num_hexes > 0`
      - `places.bin` is present only with `manifest.places_sha256`
        (`placesSha256`) and matches it; when present, it was built with this
        exact `neighbourhood.bin`

    Args:
        snapshot_dir: Directory containing the snapshot files.

    Returns:
        ValidatedSnapshot summary with per-file byte sizes and SHA-256 digests.

    Raises:
        ValueError: If any file is missing, unexpected, invalid, or cross-file
            counts disagree.
    """
    if not snapshot_dir.exists():
        raise ValueError(f"Snapshot directory does not exist: {snapshot_dir}")
    if not snapshot_dir.is_dir():
        raise ValueError(f"Snapshot path is not a directory: {snapshot_dir}")

    files: dict[str, SnapshotFileInfo] = {}
    raw_bytes: dict[str, bytes] = {}
    for filename in SNAPSHOT_FILES:
        file_path = snapshot_dir / filename
        if not file_path.exists():
            raise ValueError(f"Missing required snapshot file: {file_path}")
        if not file_path.is_file():
            raise ValueError(f"Snapshot artefact is not a regular file: {file_path}")
        payload = file_path.read_bytes()
        raw_bytes[filename] = payload
        files[filename] = SnapshotFileInfo(
            filename=filename,
            path=file_path,
            size_bytes=len(payload),
            sha256=hashlib.sha256(payload).hexdigest(),
        )

    delays_table = parse_delays_binary(raw_bytes["delays.bin"])
    timetable_header = parse_timetable_binary(
        raw_bytes["timetable.bin"],
        num_delay_profiles=delays_table.num_profiles,
        allowed_modes=_VALID_RAIL_ROUTE_MODES,
    )
    walks_table = deserialize_walks_bin(raw_bytes["h3_walks.bin"])
    rents_df = read_rents_bin(snapshot_dir / "rents.bin")

    try:
        manifest_raw = json.loads(raw_bytes[SNAPSHOT_MANIFEST_FILE].decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError(f"Invalid JSON in {SNAPSHOT_MANIFEST_FILE}: {exc}") from exc
    manifest = parse_snapshot_manifest(manifest_raw)

    if walks_table.num_stations > timetable_header.num_stops:
        raise ValueError(
            f"Walk table station count ({walks_table.num_stations}) exceeds "
            f"timetable stop count ({timetable_header.num_stops})"
        )
    if manifest.stations != walks_table.num_stations:
        raise ValueError(
            f"Manifest stations ({manifest.stations}) does not match "
            f"h3_walks.bin num_stations ({walks_table.num_stations})"
        )
    if manifest.station_areas and (
        len(manifest.station_areas) != walks_table.num_stations
    ):
        raise ValueError(
            f"Manifest stationAreas ({len(manifest.station_areas)}) does not match "
            f"h3_walks.bin num_stations ({walks_table.num_stations})"
        )
    if manifest.hexes != len(walks_table.hex_h3_indices):
        raise ValueError(
            f"Manifest hexes ({manifest.hexes}) does not match "
            f"h3_walks.bin num_hexes ({len(walks_table.hex_h3_indices)})"
        )
    if manifest.delay_profiles != delays_table.num_profiles:
        raise ValueError(
            f"Manifest delayProfiles ({manifest.delay_profiles}) does not match "
            f"delays.bin num_profiles ({delays_table.num_profiles})"
        )

    access_counts = dict.fromkeys((SNAPSHOT_CYCLES_FILE, SNAPSHOT_DRIVES_FILE), (0, 0))
    for label, filename, expected, max_mins in (
        ("Cycle", SNAPSHOT_CYCLES_FILE, manifest.has_cycles, MAX_CYCLE_MINS_LIMIT),
        ("Drive", SNAPSHOT_DRIVES_FILE, manifest.has_drives, MAX_DRIVE_MINS_LIMIT),
    ):
        path = snapshot_dir / filename
        present = path.exists() or path.is_symlink()
        if expected and not present:
            raise ValueError(
                f"Missing required snapshot file when manifest has{label}s is true: "
                f"{path}"
            )
        if present and not expected:
            raise ValueError(
                f"Unexpected snapshot file {filename} present while "
                f"manifest has{label}s is false: {path}"
            )
        if not present:
            continue
        if not path.is_file():
            raise ValueError(f"Snapshot artefact is not a regular file: {path}")
        payload = path.read_bytes()
        table = deserialize_walks_bin(payload)
        if max(table.edge_walk_mins, default=0) > max_mins:
            raise ValueError(f"{label} times exceed {max_mins} minutes")
        if table.num_stations > timetable_header.num_stops:
            raise ValueError(
                f"{label} table station count ({table.num_stations}) exceeds "
                f"timetable stop count ({timetable_header.num_stops})"
            )
        if table.num_stations != walks_table.num_stations:
            raise ValueError(
                f"{label} table station count ({table.num_stations}) does not "
                f"match h3_walks.bin num_stations ({walks_table.num_stations})"
            )
        files[filename] = SnapshotFileInfo(
            filename=filename,
            path=path,
            size_bytes=len(payload),
            sha256=hashlib.sha256(payload).hexdigest(),
        )
        access_counts[filename] = (table.num_hexes, table.num_edges)
    cycles_num_hexes, cycles_num_edges = access_counts[SNAPSHOT_CYCLES_FILE]
    drives_num_hexes, drives_num_edges = access_counts[SNAPSHOT_DRIVES_FILE]

    buses_tt_path = snapshot_dir / SNAPSHOT_BUSES_TIMETABLE_FILE
    buses_walks_path = snapshot_dir / SNAPSHOT_BUSES_WALKS_FILE
    buses_tt_present = buses_tt_path.exists() or buses_tt_path.is_symlink()
    buses_walks_present = buses_walks_path.exists() or buses_walks_path.is_symlink()
    if buses_tt_present != buses_walks_present:
        raise ValueError(
            "Incomplete bus snapshot artefacts: "
            f"{SNAPSHOT_BUSES_TIMETABLE_FILE} and {SNAPSHOT_BUSES_WALKS_FILE} "
            "must either both exist or both be absent"
        )
    buses_present = buses_tt_present and buses_walks_present
    if manifest.has_buses and not buses_present:
        raise ValueError(
            "Missing required bus snapshot files when manifest hasBuses is true: "
            f"{buses_tt_path}, {buses_walks_path}"
        )
    if not manifest.has_buses and buses_present:
        raise ValueError(
            "Unexpected bus snapshot files present while manifest hasBuses is false: "
            f"{buses_tt_path}, {buses_walks_path}"
        )

    buses_timetable_header: TimetableHeader | None = None
    buses_num_stations = 0
    buses_num_hexes = 0
    buses_num_edges = 0
    if buses_present:
        for bus_path in (buses_tt_path, buses_walks_path):
            if not bus_path.is_file():
                raise ValueError(f"Snapshot artefact is not a regular file: {bus_path}")
        buses_tt_payload = buses_tt_path.read_bytes()
        buses_walks_payload = buses_walks_path.read_bytes()
        buses_timetable_header = parse_timetable_binary(
            buses_tt_payload,
            num_delay_profiles=delays_table.num_profiles,
            allowed_modes=_VALID_ROUTE_MODES,
        )
        buses_walks_table = deserialize_walks_bin(buses_walks_payload)
        if buses_walks_table.num_stations < walks_table.num_stations:
            raise ValueError(
                f"Bus walk table station count ({buses_walks_table.num_stations}) "
                f"is less than baseline rail station count "
                f"({walks_table.num_stations})"
            )
        if buses_walks_table.num_stations > buses_timetable_header.num_stops:
            raise ValueError(
                f"Bus walk table station count ({buses_walks_table.num_stations}) "
                f"exceeds bus timetable stop count "
                f"({buses_timetable_header.num_stops})"
            )
        files[SNAPSHOT_BUSES_TIMETABLE_FILE] = SnapshotFileInfo(
            filename=SNAPSHOT_BUSES_TIMETABLE_FILE,
            path=buses_tt_path,
            size_bytes=len(buses_tt_payload),
            sha256=hashlib.sha256(buses_tt_payload).hexdigest(),
        )
        files[SNAPSHOT_BUSES_WALKS_FILE] = SnapshotFileInfo(
            filename=SNAPSHOT_BUSES_WALKS_FILE,
            path=buses_walks_path,
            size_bytes=len(buses_walks_payload),
            sha256=hashlib.sha256(buses_walks_payload).hexdigest(),
        )
        buses_num_stations = buses_walks_table.num_stations
        buses_num_hexes = len(buses_walks_table.hex_h3_indices)
        buses_num_edges = buses_walks_table.num_edges

    late_path = snapshot_dir / SNAPSHOT_LATE_FILE
    if manifest.has_late_trains != late_path.is_file():
        raise ValueError(
            f"Manifest hasLateTrains is {manifest.has_late_trains}, which does "
            f"not match whether this file exists: {late_path}"
        )
    if manifest.has_late_trains:
        late_payload = late_path.read_bytes()
        late_header = parse_timetable_binary(
            late_payload, num_delay_profiles=0, allowed_modes=_VALID_RAIL_ROUTE_MODES
        )
        # The walking times find stations by number, so both files must agree.
        stations = slice(walks_table.num_stations)
        if late_header.stop_names[stations] != timetable_header.stop_names[stations]:
            raise ValueError(f"{late_path} lists other stations than timetable.bin")
        files[SNAPSHOT_LATE_FILE] = SnapshotFileInfo(
            filename=SNAPSHOT_LATE_FILE,
            path=late_path,
            size_bytes=len(late_payload),
            sha256=hashlib.sha256(late_payload).hexdigest(),
        )

    crime_path = snapshot_dir / SNAPSHOT_CRIME_FILE
    crime_present = crime_path.exists() or crime_path.is_symlink()
    if manifest.has_crime and not crime_present:
        raise ValueError(
            f"Missing required snapshot file when manifest hasCrime is true: "
            f"{crime_path}"
        )
    if not manifest.has_crime and crime_present:
        raise ValueError(
            f"Unexpected snapshot file {SNAPSHOT_CRIME_FILE} present while "
            f"manifest hasCrime is false: {crime_path}"
        )

    crime_num_hexes = 0
    crime_served_hexes = 0
    crime_months_covered = 0
    crime_latest_year_month = 0
    if crime_present:
        if not crime_path.is_file():
            raise ValueError(f"Snapshot artefact is not a regular file: {crime_path}")
        crime_payload = crime_path.read_bytes()
        crime_table = parse_crime_binary(crime_payload)
        if crime_table.num_hexes == 0:
            raise ValueError(
                f"{SNAPSHOT_CRIME_FILE} contains 0 hexes while manifest "
                "hasCrime is true"
            )
        if crime_table.served_hexes == 0:
            raise ValueError(
                f"{SNAPSHOT_CRIME_FILE} contains 0 served hexes while "
                "manifest hasCrime is true"
            )
        if walks_table.num_hexes > 0 and not (
            set(crime_table.hex_h3_indices) & set(walks_table.hex_h3_indices)
        ):
            raise ValueError(
                f"{SNAPSHOT_CRIME_FILE} has no overlapping H3 cells with h3_walks.bin"
            )
        files[SNAPSHOT_CRIME_FILE] = SnapshotFileInfo(
            filename=SNAPSHOT_CRIME_FILE,
            path=crime_path,
            size_bytes=len(crime_payload),
            sha256=hashlib.sha256(crime_payload).hexdigest(),
        )
        crime_num_hexes = crime_table.num_hexes
        crime_served_hexes = crime_table.served_hexes
        crime_months_covered = crime_table.months_covered
        crime_latest_year_month = crime_table.latest_year_month

    nb_path = snapshot_dir / SNAPSHOT_NEIGHBOURHOOD_FILE
    nb_present = nb_path.exists() or nb_path.is_symlink()
    if manifest.has_neighbourhood and not nb_present:
        raise ValueError(
            "Missing required snapshot file when manifest hasNeighbourhood "
            f"is true: {nb_path}"
        )
    if not manifest.has_neighbourhood and nb_present:
        raise ValueError(
            f"Unexpected snapshot file {SNAPSHOT_NEIGHBOURHOOD_FILE} present "
            f"while manifest hasNeighbourhood is false: {nb_path}"
        )

    nb_table: NeighbourhoodTable | None = None
    nb_num_hexes = 0
    nb_counts = {
        "served_hexes": 0,
        "borough_hexes": 0,
        "council_tax_hexes": 0,
        "park_hexes": 0,
        "supermarket_hexes": 0,
        "gym_hexes": 0,
        "broadband_hexes": 0,
        "air_quality_hexes": 0,
        "school_hexes": 0,
        "gp_hexes": 0,
        "hospital_hexes": 0,
        "noise_flood_hexes": 0,
    }
    if nb_present:
        if not nb_path.is_file():
            raise ValueError(f"Snapshot artefact is not a regular file: {nb_path}")
        nb_payload = nb_path.read_bytes()
        nb_table = parse_neighbourhood_binary(nb_payload)
        if nb_table.num_hexes == 0:
            raise ValueError(
                f"{SNAPSHOT_NEIGHBOURHOOD_FILE} contains 0 hexes while "
                "manifest hasNeighbourhood is true"
            )
        nb_counts = _count_neighbourhood_layers(nb_table)
        if nb_counts["served_hexes"] == 0:
            raise ValueError(
                f"{SNAPSHOT_NEIGHBOURHOOD_FILE} contains 0 served hexes while "
                "manifest hasNeighbourhood is true"
            )
        if walks_table.num_hexes > 0 and not (
            set(nb_table.hex_h3_indices) & set(walks_table.hex_h3_indices)
        ):
            raise ValueError(
                f"{SNAPSHOT_NEIGHBOURHOOD_FILE} has no overlapping H3 cells "
                "with h3_walks.bin"
            )
        files[SNAPSHOT_NEIGHBOURHOOD_FILE] = SnapshotFileInfo(
            filename=SNAPSHOT_NEIGHBOURHOOD_FILE,
            path=nb_path,
            size_bytes=len(nb_payload),
            sha256=hashlib.sha256(nb_payload).hexdigest(),
        )
        nb_num_hexes = nb_table.num_hexes

    places_path = snapshot_dir / SNAPSHOT_PLACES_FILE
    if places_path.is_file() != (manifest.places_sha256 is not None):
        raise ValueError(
            f"{SNAPSHOT_PLACES_FILE} presence does not match manifest "
            f"placesSha256 ({manifest.places_sha256}): {places_path}"
        )
    if manifest.places_sha256 is not None:
        if nb_table is None:
            raise ValueError(f"{SNAPSHOT_PLACES_FILE} needs a neighbourhood.bin")
        places_payload = places_path.read_bytes()
        check_places(nb_table, parse_places(places_payload, nb_path.read_bytes()))
        places_sha256 = hashlib.sha256(places_payload).hexdigest()
        if places_sha256 != manifest.places_sha256:
            raise ValueError(
                f"{SNAPSHOT_PLACES_FILE} does not match manifest placesSha256: "
                f"{places_path}"
            )
        files[SNAPSHOT_PLACES_FILE] = SnapshotFileInfo(
            filename=SNAPSHOT_PLACES_FILE,
            path=places_path,
            size_bytes=len(places_payload),
            sha256=places_sha256,
        )

    return ValidatedSnapshot(
        snapshot_dir=snapshot_dir,
        manifest=manifest,
        timetable=timetable_header,
        walks_num_stations=walks_table.num_stations,
        walks_num_hexes=len(walks_table.hex_h3_indices),
        walks_num_edges=walks_table.num_edges,
        delays_num_profiles=delays_table.num_profiles,
        rents_num_hexes=rents_df.height,
        files=files,
        cycles_num_hexes=cycles_num_hexes,
        cycles_num_edges=cycles_num_edges,
        drives_num_hexes=drives_num_hexes,
        drives_num_edges=drives_num_edges,
        buses_timetable=buses_timetable_header,
        buses_num_stations=buses_num_stations,
        buses_num_hexes=buses_num_hexes,
        buses_num_edges=buses_num_edges,
        crime_num_hexes=crime_num_hexes,
        crime_served_hexes=crime_served_hexes,
        crime_months_covered=crime_months_covered,
        crime_latest_year_month=crime_latest_year_month,
        neighbourhood_num_hexes=nb_num_hexes,
        neighbourhood_served_hexes=nb_counts["served_hexes"],
        neighbourhood_borough_hexes=nb_counts["borough_hexes"],
        neighbourhood_council_tax_hexes=nb_counts["council_tax_hexes"],
        neighbourhood_park_hexes=nb_counts["park_hexes"],
        neighbourhood_supermarket_hexes=nb_counts["supermarket_hexes"],
        neighbourhood_gym_hexes=nb_counts["gym_hexes"],
        neighbourhood_broadband_hexes=nb_counts["broadband_hexes"],
        neighbourhood_air_quality_hexes=nb_counts["air_quality_hexes"],
        neighbourhood_school_hexes=nb_counts["school_hexes"],
        neighbourhood_gp_hexes=nb_counts["gp_hexes"],
        neighbourhood_hospital_hexes=nb_counts["hospital_hexes"],
    )


def _derive_modes(
    route_modes: Sequence[int],
    explicit_modes: Sequence[str] | None,
) -> tuple[str, ...]:
    """Resolve manifest transit mode labels from args or built route modes."""
    if explicit_modes is not None:
        cleaned: list[str] = []
        seen: set[str] = set()
        for raw_mode in explicit_modes:
            mode = raw_mode.strip()
            if not mode:
                raise ValueError("--modes entries must be non-empty strings")
            if mode not in seen:
                seen.add(mode)
                cleaned.append(mode)
        if not cleaned:
            raise ValueError("--modes must contain at least one mode")
        return tuple(cleaned)

    if not route_modes:
        return DEFAULT_MODES

    discovered = {_ROUTE_MODE_DISPLAY_NAMES[code] for code in route_modes}
    return tuple(mode for mode in _MODE_DISPLAY_ORDER if mode in discovered)


def _format_modes_label(modes: Sequence[str]) -> str:
    """Format a sequence of mode names as natural English ('A & B')."""
    if len(modes) == 1:
        return modes[0]
    if len(modes) == 2:
        return f"{modes[0]} & {modes[1]}"
    return f"{', '.join(modes[:-1])} & {modes[-1]}"


def _default_coverage_note(
    modes: Sequence[str],
    *,
    delay_profiles: int,
    rent_hexes: int,
) -> str:
    """Build a concise default coverageNote describing snapshot scope."""
    base = (
        f"{_format_modes_label(modes)} timetables "
        "(weekday morning & evening, Saturday afternoon & late)"
    )
    extras: list[str] = []
    if delay_profiles > 0:
        extras.append("delay profiles")
    if rent_hexes > 0:
        extras.append("housing data")
    if not extras:
        return base
    return f"{base}; includes {' and '.join(extras)}"


def _normalize_sources(sources: Mapping[str, str] | None) -> dict[str, str]:
    """Validate and trim optional manifest provenance sources."""
    if not sources:
        return {}
    cleaned: dict[str, str] = {}
    for raw_key, raw_value in sources.items():
        key = raw_key.strip()
        value = raw_value.strip()
        if not key or not value:
            raise ValueError(
                f"Invalid source entry {raw_key!r}={raw_value!r}: "
                "both key and value must be non-empty"
            )
        if key in cleaned:
            raise ValueError(f"Duplicate source key: {key!r}")
        cleaned[key] = value
    return cleaned


def _parse_source_pairs(raw_sources: Sequence[str] | None) -> dict[str, str]:
    """Parse repeatable CLI `--source KEY=VALUE` flags into a dict."""
    if not raw_sources:
        return {}
    parsed: dict[str, str] = {}
    for item in raw_sources:
        key, sep, value = item.partition("=")
        if sep != "=" or not key.strip() or not value.strip():
            raise ValueError(
                f"Invalid --source value {item!r}: expected KEY=VALUE with "
                "non-empty key and value"
            )
        clean_key = key.strip()
        if clean_key in parsed:
            raise ValueError(f"Duplicate --source key: {clean_key!r}")
        parsed[clean_key] = value.strip()
    return parsed


def _require_input_file(path: Path, label: str) -> None:
    """Ensure a required input file exists and is a regular file."""
    if not path.exists():
        raise ValueError(f"{label} does not exist: {path}")
    if path.is_dir():
        raise ValueError(f"{label} is a directory, expected a file: {path}")
    if not path.is_file():
        raise ValueError(f"{label} is not a regular file: {path}")


def build_snapshot(
    *,
    out_dir: Path,
    stop_times_path: Path | None = None,
    tfl_archive_path: Path | None = None,
    include_trams: bool = True,
    include_river_bus: bool = True,
    cif_archive_path: Path | None = None,
    cif_msn_path: Path | None = None,
    cif_bbox: tuple[float, float, float, float] | None = DEFAULT_CIF_BBOX,
    rail_gtfs_path: Path | None = None,
    weekday: date | None = None,
    saturday: date | None = None,
    ejt_path: Path | None = None,
    tfl_service_status_path: Path | None = None,
    tfl_operated_path: Path | None = None,
    tfl_statuses_path: Path | None = None,
    tfl_arrivals_path: Path | None = None,
    hsp_path: Path | None = None,
    min_hsp_services: int = DEFAULT_MIN_HSP_SERVICES,
    osm_path: Path | Sequence[Path] | None = None,
    walks_bin_path: Path | None = None,
    cycles_bin_path: Path | None = None,
    build_cycles: bool = False,
    drives_bin_path: Path | None = None,
    build_drives: bool = False,
    build_buses: bool = False,
    buses_timetable_bin_path: Path | None = None,
    buses_walks_bin_path: Path | None = None,
    postcodes_path: Path | None = None,
    ons_rents_path: Path | None = None,
    ppd_path: Path | None = None,
    rents_bin_path: Path | None = None,
    trim_rents: bool = False,
    crime_bin_path: Path | None = None,
    build_crime: bool = False,
    police_source: str | Path | None = None,
    population_source: str | Path | None = None,
    crime_cache_dir: Path | None = None,
    crime_months: int = DEFAULT_CRIME_MONTHS,
    crime_inputs: CrimeSourceData | None = None,
    crime_client: httpx.Client | None = None,
    neighbourhood_bin_path: Path | None = None,
    build_neighbourhood: bool = False,
    neighbourhood_onspd_path: Path | None = None,
    neighbourhood_osm_path: Path | None = None,
    neighbourhood_ofsted_source: str | Path | None = None,
    neighbourhood_council_tax_source: str | Path | None = None,
    neighbourhood_no2_source: str | Path | None = None,
    neighbourhood_pm25_source: str | Path | None = None,
    neighbourhood_broadband_coverage_source: str | Path | None = None,
    neighbourhood_broadband_performance_source: str | Path | None = None,
    neighbourhood_cache_dir: Path | None = None,
    neighbourhood_client: httpx.Client | None = None,
    rent_trends: dict[str, Any] | None = None,
    snapshot_id: str | None = None,
    modes: Sequence[str] | None = None,
    coverage_note: str | None = None,
    sources: Mapping[str, str] | None = None,
    built_at_utc: datetime | None = None,
) -> ValidatedSnapshot:
    """Orchestrate building a complete self-contained v1 snapshot directory.

    Stages all intermediate files and final artefacts (`timetable.bin`,
    `delays.bin`, `h3_walks.bin`, optional `h3_cycles.bin`, optional
    `timetable_buses.bin` and `h3_walks_buses.bin`, `rents.bin`, optional
    `crime.bin`, optional `neighbourhood.bin`, and `manifest.json`) in a
    temporary directory inside `out_dir`, validates the complete bundle, and
    atomically replaces the output files so partial builds never corrupt
    `out_dir`.

    Manifest count semantics:
      - `stations`: distinct physical stations parsed from `h3_walks.bin`
        (`walks.num_stations`), matching entrance stops `0..stations-1` in
        `timetable.bin`.
      - `hexes`: unique H3 Res-9 cells parsed from `h3_walks.bin`
        (`len(walks.hex_h3_indices)`).
      - `delayProfiles`: number of delay profiles parsed from `delays.bin`.
      - `hasCycles`: present and true only when `h3_cycles.bin` is included.
      - `hasDrives`: present and true only when `h3_drives.bin` is included.
      - `hasBuses`: present and true only when `timetable_buses.bin` and
        `h3_walks_buses.bin` are included.
      - `hasLateTrains`: present and true only when `timetable_late.bin` is
        included, which needs `rail_gtfs_path` and a Monday to Thursday.
      - `hasCrime`: present and true only when `crime.bin` is included.
      - `hasNeighbourhood`: present and true only when `neighbourhood.bin` is
        included.

    Args:
        out_dir: Destination directory for the snapshot artefacts.
        stop_times_path: Pre-built stop-times Parquet from `tfl timetable` or
            `rail timetable` (mutually exclusive with archive inputs).
        tfl_archive_path: TfL TransXChange zip archive (may be combined with
            `cif_archive_path`; requires `weekday` and `saturday`).
        cif_archive_path: National Rail ATOC CIF `.zip` archive or loose `.MCA`
            file (may be combined with `tfl_archive_path`; requires `weekday`
            and `saturday`).
        cif_msn_path: Optional explicit ATOC `.MSN` station file for
            `cif_archive_path`.
        cif_bbox: Optional `(min_lat, max_lat, min_lon, max_lon)` filter for
            `cif_archive_path` (default `DEFAULT_CIF_BBOX`; pass `None` to
            include all Great Britain stations).
        rail_gtfs_path: Optional `gtfs-national-rail-only.zip` from gb-transit
            for the Elizabeth line, Overground, and National Rail (requires
            `tfl_archive_path`; mutually exclusive with `cif_archive_path`).
        include_trams: Include London Trams from `tfl_archive_path`.
        include_river_bus: Include TfL River Bus from `tfl_archive_path`.
        weekday: Ordinary weekday date for archive inputs.
        saturday: Ordinary Saturday date for archive inputs.
        ejt_path: Optional TfL EJT CSV/Parquet table for `delays.bin`.
        tfl_service_status_path: Optional TfL Trains Service Status Messages
            CSV/Parquet file or directory for `delays.bin`.
        tfl_operated_path: Optional TfL Service Operated % CSV/Parquet table
            for `delays.bin`.
        tfl_statuses_path: Optional live TfL statuses Parquet file or dir.
        tfl_arrivals_path: Optional live TfL arrivals Parquet file or dir.
        hsp_path: Optional National Rail HSP `serviceMetrics` Parquet file or
            directory tree for `delays.bin`.
        min_hsp_services: Minimum distinct matched services per
            `(operator, window)` required before emitting an HSP profile.
        osm_path: Single OSM PBF/XML file or non-empty sequence of files for
            building `h3_walks.bin` (mutually exclusive with `walks_bin_path`).
        walks_bin_path: Pre-built `h3_walks.bin` to copy and validate.
        cycles_bin_path: Optional pre-built `h3_cycles.bin` (LCMW v1) to copy
            and validate (mutually exclusive with `build_cycles`).
        build_cycles: Build `h3_cycles.bin` via `build_walks(...,
            access_mode="cycle")` from `osm_path` (requires `osm_path`;
            mutually exclusive with `cycles_bin_path`).
        drives_bin_path: Optional pre-built `h3_drives.bin` (LCMW v1) to copy
            and validate (mutually exclusive with `build_drives`).
        build_drives: Build `h3_drives.bin` from `osm_path` (requires
            `osm_path`; mutually exclusive with `drives_bin_path`).
        build_buses: Build optional `timetable_buses.bin` and
            `h3_walks_buses.bin` from `tfl_archive_path` (requires
            `tfl_archive_path` and `osm_path`; mutually exclusive with
            `buses_timetable_bin_path` and `buses_walks_bin_path`).
        buses_timetable_bin_path: Optional pre-built `timetable_buses.bin`
            (LCMT v1) to copy and validate (requires `buses_walks_bin_path`).
        buses_walks_bin_path: Optional pre-built `h3_walks_buses.bin` (LCMW v1)
            to copy and validate (requires `buses_timetable_bin_path`).
        postcodes_path: Optional postcode lookup for building `rents.bin`.
        ons_rents_path: Optional ONS private rents table for `rents.bin`.
        ppd_path: Optional Land Registry PPD table for `rents.bin`.
        rents_bin_path: Pre-built `rents.bin` to copy and validate (mutually
            exclusive with `postcodes_path`/`ons_rents_path`/`ppd_path`).
        trim_rents: Keep only the areas on the map from `rents_bin_path`.
        crime_bin_path: Optional pre-built `crime.bin` (LCMC v1) to copy and
            validate (mutually exclusive with `build_crime`).
        build_crime: Build optional `crime.bin` from `data.police.uk` and ONS
            TS001 over the union of walk, cycle, drive, and bus H3 hexes.
        police_source: Optional Police UK URL, `.zip`, `.csv`, or directory
            used when `build_crime` is True (defaults to `DEFAULT_POLICE_URL`).
        population_source: Optional ONS TS001 URL or `.zip`/`.csv`/`.parquet`
            used when `build_crime` is True (defaults to
            `DEFAULT_POPULATION_URL`).
        crime_cache_dir: Optional local cache directory for remote crime
            downloads when `build_crime` is True.
        crime_months: Number of latest calendar months to aggregate when
            `build_crime` is True (default `DEFAULT_CRIME_MONTHS`).
        crime_inputs: Optional pre-validated `CrimeSourceData` from
            `load_crime_inputs` to avoid reloading sources during
            `build_crime`.
        crime_client: Optional httpx.Client for police data outside London.
        neighbourhood_bin_path: Optional pre-built `neighbourhood.bin`
            (LCMN v1-v8) to copy and validate (mutually exclusive with
            `build_neighbourhood`). A matching `places.bin` in the same
            folder is copied too.
        build_neighbourhood: Build optional `neighbourhood.bin` from public
            London datasets over the union of walk, cycle, drive, and bus H3 hexes.
        neighbourhood_onspd_path: Optional ONSPD CSV/ZIP/Parquet path used
            when `build_neighbourhood` is True (falls back to
            `postcodes_path` when omitted).
        neighbourhood_osm_path: Optional OSM PBF/XML path used for amenities
            when `build_neighbourhood` is True (falls back to first `osm_path`
            when omitted).
        neighbourhood_ofsted_source: Optional Ofsted schools CSV path or URL
            when `build_neighbourhood` is True (school walk times are left
            empty when omitted).
        neighbourhood_council_tax_source: Optional MHCLG Council Tax ODS/CSV
            path or URL when `build_neighbourhood` is True.
        neighbourhood_no2_source: Optional Defra PCM NO2 CSV path or URL when
            `build_neighbourhood` is True.
        neighbourhood_pm25_source: Optional Defra PCM PM2.5 CSV path or URL
            when `build_neighbourhood` is True.
        neighbourhood_broadband_coverage_source: Optional Ofcom coverage
            ZIP/CSV path or URL when `build_neighbourhood` is True.
        neighbourhood_broadband_performance_source: Optional Ofcom performance
            ZIP/CSV path or URL when `build_neighbourhood` is True.
        neighbourhood_cache_dir: Optional local cache directory for remote
            neighbourhood downloads when `build_neighbourhood` is True.
        neighbourhood_client: Optional httpx.Client injected into
            `build_neighbourhood_snapshot` when `build_neighbourhood` is True.
        rent_trends: Optional borough rent changes from `fetch_rent_trends`.
        snapshot_id: Optional safe version slug; defaults to UTC `YYYY-MM-DD`.
        modes: Optional transit mode labels; derived from built routes if None.
        coverage_note: Optional human-readable manifest coverage summary.
        sources: Optional provenance key/value mapping for `manifest.json`.
        built_at_utc: Optional build timestamp (defaults to current UTC time).

    Returns:
        ValidatedSnapshot summary of the final files in `out_dir`.

    Raises:
        TypeError: If `osm_path` is a string/bytes or contains non-Path items.
        FileNotFoundError: If an OSM file path does not exist.
        CrimeSourceError: If a remote crime or population source fails.
        NeighbourhoodSourceError: If a remote neighbourhood source fails.
        ValueError: If options are invalid, conflicting, or any artefact fails
            validation.
    """
    # Validate timetable input combinations.
    has_archive = tfl_archive_path is not None or cif_archive_path is not None
    if stop_times_path is None and not has_archive:
        raise ValueError(
            "Provide --stop-times, or at least one of --tfl-archive and "
            "--cif-archive for timetable input"
        )
    if stop_times_path is not None and has_archive:
        raise ValueError(
            "--stop-times cannot be combined with --tfl-archive or --cif-archive"
        )
    if has_archive:
        if weekday is None or saturday is None:
            raise ValueError(
                "--tfl-archive and --cif-archive require both --weekday and "
                "--saturday (YYYY-MM-DD)"
            )
    elif weekday is not None or saturday is not None:
        raise ValueError(
            "--weekday and --saturday can only be used with --tfl-archive or "
            "--cif-archive"
        )

    if cif_archive_path is None:
        if cif_msn_path is not None:
            raise ValueError("--cif-msn can only be used with --cif-archive")
        if cif_bbox != DEFAULT_CIF_BBOX:
            raise ValueError("--no-cif-bbox can only be used with --cif-archive")

    if rail_gtfs_path is not None and (
        tfl_archive_path is None or cif_archive_path is not None
    ):
        raise ValueError(
            "--rail-gtfs requires --tfl-archive and cannot be combined with "
            "--cif-archive"
        )

    if (
        isinstance(min_hsp_services, bool)
        or not isinstance(min_hsp_services, int)
        or min_hsp_services < 1
    ):
        raise ValueError(
            f"min_hsp_services must be an integer >= 1, got {min_hsp_services!r}"
        )

    # Validate mutually exclusive walks inputs.
    if (osm_path is None) == (walks_bin_path is None):
        raise ValueError(
            "Provide exactly one of --osm or --walks-bin for walking-shed input"
        )

    # Validate optional cycling-shed inputs.
    if build_cycles and cycles_bin_path is not None:
        raise ValueError("--build-cycles cannot be combined with --cycles-bin")
    if build_cycles and osm_path is None:
        raise ValueError("--build-cycles requires --osm")
    if build_drives and drives_bin_path is not None:
        raise ValueError("--build-drives cannot be combined with --drives-bin")
    if build_drives and osm_path is None:
        raise ValueError("--build-drives requires --osm")

    # Validate optional bus inputs.
    if (buses_timetable_bin_path is None) != (buses_walks_bin_path is None):
        raise ValueError(
            "--buses-timetable-bin and --buses-walks-bin must be provided together"
        )
    if build_buses and buses_timetable_bin_path is not None:
        raise ValueError(
            "--build-buses cannot be combined with --buses-timetable-bin or "
            "--buses-walks-bin"
        )
    if build_buses and tfl_archive_path is None:
        raise ValueError("--build-buses requires --tfl-archive")
    if build_buses and osm_path is None:
        raise ValueError("--build-buses requires --osm")

    # Validate optional rents inputs.
    has_rents_build_inputs = any(
        p is not None for p in (postcodes_path, ons_rents_path, ppd_path)
    )
    if rents_bin_path is not None and has_rents_build_inputs:
        raise ValueError(
            "--rents-bin cannot be combined with --postcodes, --ons-rents, or --ppd"
        )
    if has_rents_build_inputs:
        if postcodes_path is None:
            raise ValueError("--ons-rents and --ppd require --postcodes")
        if ons_rents_path is None and ppd_path is None:
            raise ValueError(
                "--postcodes requires at least one of --ons-rents or --ppd"
            )

    # Validate optional crime inputs.
    if build_crime and crime_bin_path is not None:
        raise ValueError("--build-crime cannot be combined with --crime-bin")
    if (
        isinstance(crime_months, bool)
        or not isinstance(crime_months, int)
        or crime_months < 1
    ):
        raise ValueError(f"crime_months must be an integer >= 1, got {crime_months!r}")
    if not build_crime and (
        police_source is not None
        or population_source is not None
        or crime_cache_dir is not None
        or crime_months != DEFAULT_CRIME_MONTHS
        or crime_inputs is not None
    ):
        raise ValueError(
            "--police-source, --population-source, --crime-cache-dir, "
            "--crime-months, and crime_inputs require --build-crime"
        )

    # Validate optional neighbourhood inputs.
    if build_neighbourhood and neighbourhood_bin_path is not None:
        raise ValueError(
            "--build-neighbourhood cannot be combined with --neighbourhood-bin"
        )
    if not build_neighbourhood and any(
        val is not None
        for val in (
            neighbourhood_onspd_path,
            neighbourhood_osm_path,
            neighbourhood_ofsted_source,
            neighbourhood_council_tax_source,
            neighbourhood_no2_source,
            neighbourhood_pm25_source,
            neighbourhood_broadband_coverage_source,
            neighbourhood_broadband_performance_source,
            neighbourhood_cache_dir,
            neighbourhood_client,
        )
    ):
        raise ValueError(
            "--neighbourhood-onspd, --neighbourhood-osm, "
            "--neighbourhood-ofsted-csv, "
            "--neighbourhood-council-tax-source, --neighbourhood-no2-source, "
            "--neighbourhood-pm25-source, "
            "--neighbourhood-broadband-coverage-source, "
            "--neighbourhood-broadband-performance-source, "
            "--neighbourhood-cache-dir, and neighbourhood_client require "
            "--build-neighbourhood"
        )
    effective_nb_onspd = (
        neighbourhood_onspd_path
        if neighbourhood_onspd_path is not None
        else postcodes_path
    )
    if build_neighbourhood and effective_nb_onspd is None:
        explicit_onspd_sources = [
            flag
            for flag, val in (
                (
                    "--neighbourhood-council-tax-source",
                    neighbourhood_council_tax_source,
                ),
                (
                    "--neighbourhood-broadband-coverage-source",
                    neighbourhood_broadband_coverage_source,
                ),
                (
                    "--neighbourhood-broadband-performance-source",
                    neighbourhood_broadband_performance_source,
                ),
            )
            if val is not None
        ]
        if explicit_onspd_sources:
            raise ValueError(
                "--neighbourhood-onspd (or --postcodes) is required when "
                f"specifying {', '.join(explicit_onspd_sources)}"
            )

    timestamp = (
        datetime.now(UTC) if built_at_utc is None else built_at_utc.astimezone(UTC)
    )
    resolved_snapshot_id = validate_snapshot_id(
        timestamp.strftime("%Y-%m-%d") if snapshot_id is None else snapshot_id
    )
    if coverage_note is not None and not coverage_note.strip():
        raise ValueError("--coverage-note must be a non-empty string")
    if modes is not None:
        _derive_modes((), modes)
    cleaned_sources = _normalize_sources(sources)

    if out_dir.exists() and not out_dir.is_dir():
        raise ValueError(f"--out-dir exists and is not a directory: {out_dir}")

    target_outputs = [
        out_dir / filename for filename in (*SNAPSHOT_FILES, *_OPTIONAL_FILES)
    ]
    for target in target_outputs:
        if target.is_dir():
            raise ValueError(f"Output path is a directory: {target}")

    single_file_inputs: list[tuple[str, Path]] = []
    for label, path in (
        ("--stop-times", stop_times_path),
        ("--tfl-archive", tfl_archive_path),
        ("--cif-archive", cif_archive_path),
        ("--cif-msn", cif_msn_path),
        ("--rail-gtfs", rail_gtfs_path),
        ("--ejt", ejt_path),
        ("--tfl-operated", tfl_operated_path),
        ("--walks-bin", walks_bin_path),
        ("--cycles-bin", cycles_bin_path),
        ("--drives-bin", drives_bin_path),
        ("--buses-timetable-bin", buses_timetable_bin_path),
        ("--buses-walks-bin", buses_walks_bin_path),
        ("--postcodes", postcodes_path),
        ("--ons-rents", ons_rents_path),
        ("--ppd", ppd_path),
        ("--rents-bin", rents_bin_path),
        ("--crime-bin", crime_bin_path),
        ("--neighbourhood-bin", neighbourhood_bin_path),
        ("--neighbourhood-onspd", neighbourhood_onspd_path),
        ("--neighbourhood-osm", neighbourhood_osm_path),
    ):
        if path is not None:
            _require_input_file(path, label)
            single_file_inputs.append((label, path))

    osm_paths: tuple[Path, ...] | None = None
    if osm_path is not None:
        osm_paths = _normalize_osm_paths(osm_path)
        single_file_inputs.extend(("--osm", path) for path in osm_paths)

    if tfl_service_status_path is not None:
        resolved_status_files = _resolve_tabular_files(
            tfl_service_status_path, label="--tfl-service-status"
        )
        single_file_inputs.extend(
            ("--tfl-service-status", path) for path in resolved_status_files
        )

    if hsp_path is not None:
        resolved_hsp_files = _resolve_hsp_parquet_files(hsp_path)
        single_file_inputs.extend(("--hsp", path) for path in resolved_hsp_files)

    if build_crime:
        if police_source is not None and not _is_http_url(police_source):
            police_path = Path(police_source)
            if not police_path.exists():
                raise ValueError(f"--police-source does not exist: {police_path}")
            if police_path.is_dir():
                single_file_inputs.extend(
                    ("--police-source", path)
                    for path in sorted(police_path.rglob("*"))
                    if path.is_file() and path.suffix.lower() == ".csv"
                )
            elif police_path.is_file():
                single_file_inputs.append(("--police-source", police_path))
            else:
                raise ValueError(
                    f"--police-source is not a regular file or directory: {police_path}"
                )
        if population_source is not None and not _is_http_url(population_source):
            pop_path = Path(population_source)
            _require_input_file(pop_path, "--population-source")
            single_file_inputs.append(("--population-source", pop_path))
        if (
            crime_cache_dir is not None
            and crime_cache_dir.exists()
            and not crime_cache_dir.is_dir()
        ):
            raise ValueError(
                f"--crime-cache-dir must be a directory, got file: {crime_cache_dir}"
            )

    if build_neighbourhood:
        for label, src in (
            ("--neighbourhood-ofsted-csv", neighbourhood_ofsted_source),
            (
                "--neighbourhood-council-tax-source",
                neighbourhood_council_tax_source,
            ),
            ("--neighbourhood-no2-source", neighbourhood_no2_source),
            ("--neighbourhood-pm25-source", neighbourhood_pm25_source),
            (
                "--neighbourhood-broadband-coverage-source",
                neighbourhood_broadband_coverage_source,
            ),
            (
                "--neighbourhood-broadband-performance-source",
                neighbourhood_broadband_performance_source,
            ),
        ):
            if src is not None and not _is_http_url(src):
                src_path = Path(src)
                _require_input_file(src_path, label)
                single_file_inputs.append((label, src_path))
        if (
            neighbourhood_cache_dir is not None
            and neighbourhood_cache_dir.exists()
            and not neighbourhood_cache_dir.is_dir()
        ):
            raise ValueError(
                "--neighbourhood-cache-dir must be a directory, got file: "
                f"{neighbourhood_cache_dir}"
            )

    for target in target_outputs:
        for _, input_path in single_file_inputs:
            if _is_same_file(target, input_path):
                raise ValueError(
                    f"Output file {target} would overwrite input {input_path}"
                )

    out_dir.mkdir(parents=True, exist_ok=True)

    # Stage inside out_dir so os.replace stays atomic on the same filesystem.
    with tempfile.TemporaryDirectory(dir=out_dir, prefix=".snapshot-stage-") as tmp_str:
        stage_dir = Path(tmp_str)
        staged_delays = stage_dir / "delays.bin"
        staged_timetable = stage_dir / "timetable.bin"
        staged_stations = stage_dir / "stations.parquet"
        staged_walks = stage_dir / "h3_walks.bin"
        staged_cycles = stage_dir / SNAPSHOT_CYCLES_FILE
        staged_drives = stage_dir / SNAPSHOT_DRIVES_FILE
        staged_buses_timetable = stage_dir / SNAPSHOT_BUSES_TIMETABLE_FILE
        staged_buses_walks = stage_dir / SNAPSHOT_BUSES_WALKS_FILE
        staged_late = stage_dir / SNAPSHOT_LATE_FILE
        staged_rents = stage_dir / "rents.bin"
        staged_crime = stage_dir / SNAPSHOT_CRIME_FILE
        staged_neighbourhood = stage_dir / SNAPSHOT_NEIGHBOURHOOD_FILE
        staged_places = stage_dir / SNAPSHOT_PLACES_FILE
        staged_manifest = stage_dir / SNAPSHOT_MANIFEST_FILE

        # 1. Build empirical delay profiles before parsing timetables so
        # invalid delay inputs fail fast. Append fallbacks in step 2 once the
        # stop times show which modes run.
        has_delay_inputs = any(
            p is not None
            for p in (
                ejt_path,
                tfl_service_status_path,
                tfl_operated_path,
                tfl_statuses_path,
                tfl_arrivals_path,
                hsp_path,
            )
        )
        include_bus_delays = build_buses or buses_timetable_bin_path is not None
        base_delay_profiles: tuple[DelayProfile, ...] = ()
        if has_delay_inputs:
            delays_result = build_tfl_delays(
                out_path=staged_delays,
                ejt_path=ejt_path,
                tfl_service_status_path=tfl_service_status_path,
                tfl_operated_path=tfl_operated_path,
                tfl_statuses_path=tfl_statuses_path,
                tfl_arrivals_path=tfl_arrivals_path,
                hsp_path=hsp_path,
                min_hsp_services=min_hsp_services,
            )
            base_delay_profiles = delays_result.profiles

        # 2. Load stop times, write delays.bin with any Bus, Tram, River Bus,
        # or rail operator fallback profiles, and build timetable.bin.
        gtfs_lines: set[str] = set()
        if stop_times_path is not None:
            stop_times = pl.read_parquet(stop_times_path)
        else:
            assert weekday is not None
            assert saturday is not None
            tfl_stop_times = (
                build_tfl_stop_times(
                    tfl_archive_path,
                    weekday=weekday,
                    saturday=saturday,
                    include_trams=include_trams,
                    include_river_bus=include_river_bus,
                )
                if tfl_archive_path is not None
                else None
            )
            rail_stop_times = (
                build_rail_stop_times(
                    cif_archive_path,
                    weekday=weekday,
                    saturday=saturday,
                    msn=cif_msn_path,
                    bbox=cif_bbox,
                )
                if cif_archive_path is not None
                else None
            )
            if rail_gtfs_path is not None:
                rail_stop_times = build_gtfs_stop_times(
                    rail_gtfs_path,
                    weekday=weekday,
                    saturday=saturday,
                    tfl_stop_times=tfl_stop_times,
                )
                missing = _GTFS_RAIL_MODES - set(rail_stop_times["mode"])
                if missing:
                    raise ValueError(
                        f"--rail-gtfs has no {' or '.join(sorted(missing))} "
                        f"trains on {weekday} or {saturday}"
                    )
                gtfs_lines = set(rail_stop_times["line"])
            if tfl_stop_times is not None and rail_stop_times is not None:
                stop_times = merge_stop_times(tfl_stop_times, rail_stop_times)
            elif tfl_stop_times is not None:
                stop_times = tfl_stop_times
            else:
                assert rail_stop_times is not None
                stop_times = rail_stop_times
            if rail_gtfs_path is not None:
                change_mins = read_change_mins(rail_gtfs_path, tfl_stop_times)
                stop_times = stop_times.with_columns(
                    change_mins=pl.when(pl.col("line").is_in(gtfs_lines)).then(
                        pl.col("station_id").replace_strict(change_mins, default=None)
                    )
                )

        # Let build_timetable report a missing mode column.
        stop_time_modes = (
            set(stop_times["mode"]) if "mode" in stop_times.columns else set()
        )
        # Append Tram and River Bus last so Bus profile IDs do not depend on
        # which of those modes run.
        all_delay_profiles = base_delay_profiles
        if include_bus_delays:
            all_delay_profiles = append_bus_delay_profiles(all_delay_profiles)
        all_delay_profiles = append_tram_and_river_bus_delay_profiles(
            all_delay_profiles,
            include_trams="tram" in stop_time_modes,
            include_river_bus="river_bus" in stop_time_modes,
        )
        all_delay_profiles = append_rail_operator_delay_profiles(
            all_delay_profiles, gtfs_lines - {HIGH_SPEED_LINE}
        )
        staged_delays.write_bytes(serialize_delays(all_delay_profiles))
        delay_profile_map = {
            (profile.line, profile.window_mask): idx
            for idx, profile in enumerate(all_delay_profiles)
        }
        parsed_delays = parse_delays_binary(staged_delays.read_bytes())
        # Parse the pedestrian OSM graph once and reuse it across rail
        # transfers, walking sheds, and buses, then release it before building
        # cycle/drive graphs or downstream layers so peak RAM stays flat.
        walk_graph: WalkGraph | None = None
        buses_timetable_header: TimetableHeader | None = None
        buses_walks_table: WalksTable | None = None
        try:
            if osm_paths is not None:
                walk_graph = extract_walk_graph(osm_paths)

            timetable_bytes, stations_df = build_timetable(
                stop_times,
                delay_profiles=delay_profile_map,
                walk_graph=walk_graph,
            )
            staged_timetable.write_bytes(timetable_bytes)
            stations_df.write_parquet(staged_stations)
            # Of the rail inputs, only the GTFS feed includes the next
            # morning's trains. The Night Tube makes Fridays unlike other
            # weeknights.
            include_late = (
                rail_gtfs_path is not None
                and weekday is not None
                and weekday.weekday() < 4
            )
            if include_late:
                staged_late.write_bytes(
                    build_late_timetable(stop_times, walk_graph=walk_graph)
                )
            timetable_header = parse_timetable_binary(
                timetable_bytes,
                num_delay_profiles=parsed_delays.num_profiles,
                allowed_modes=_VALID_RAIL_ROUTE_MODES,
            )

            # 3. Build or copy and validate h3_walks.bin.
            if osm_paths is not None:
                walks_result = build_walks(
                    osm_path=osm_paths,
                    stations_path=staged_stations,
                    out_path=staged_walks,
                    walk_graph=walk_graph,
                )
                walks_table = walks_result.table
            else:
                assert walks_bin_path is not None
                shutil.copyfile(walks_bin_path, staged_walks)
                walks_table = read_walks_bin(staged_walks)
                if walks_table.num_stations > timetable_header.num_stops:
                    raise ValueError(
                        "Pre-built walks station count "
                        f"({walks_table.num_stations}) exceeds timetable "
                        f"stop count ({timetable_header.num_stops})"
                    )

            # 3b. Build or copy and validate optional bus timetable + walks
            # while the pedestrian OSM graph is already loaded.
            if build_buses:
                assert osm_paths is not None
                assert tfl_archive_path is not None
                assert weekday is not None
                assert saturday is not None
                buses_result = build_buses_snapshot(
                    bus_archive_path=tfl_archive_path,
                    weekday=weekday,
                    saturday=saturday,
                    rail_stop_times=stop_times,
                    base_walks=walks_table,
                    osm_path=osm_paths,
                    walk_graph=walk_graph,
                    delay_profiles=delay_profile_map,
                    timetable_out=staged_buses_timetable,
                    walks_out=staged_buses_walks,
                )
                buses_timetable_header = parse_timetable_binary(
                    buses_result.timetable_bytes,
                    num_delay_profiles=parsed_delays.num_profiles,
                    allowed_modes=_VALID_ROUTE_MODES,
                )
                buses_walks_table = buses_result.walks_table
            elif buses_timetable_bin_path is not None:
                assert buses_walks_bin_path is not None
                shutil.copyfile(buses_timetable_bin_path, staged_buses_timetable)
                shutil.copyfile(buses_walks_bin_path, staged_buses_walks)
                buses_timetable_header = parse_timetable_binary(
                    staged_buses_timetable.read_bytes(),
                    num_delay_profiles=parsed_delays.num_profiles,
                    allowed_modes=_VALID_ROUTE_MODES,
                )
                buses_walks_table = read_walks_bin(staged_buses_walks)
        finally:
            del walk_graph
            gc.collect()

        # 3c. Build or copy and validate optional h3_cycles.bin and
        # h3_drives.bin after freeing the pedestrian OSM graph.
        cycles_table: WalksTable | None = None
        if build_cycles:
            assert osm_paths is not None
            cycles_result = build_walks(
                osm_path=osm_paths,
                stations_path=staged_stations,
                out_path=staged_cycles,
                access_mode="cycle",
            )
            cycles_table = cycles_result.table
        elif cycles_bin_path is not None:
            shutil.copyfile(cycles_bin_path, staged_cycles)
            cycles_table = read_walks_bin(staged_cycles)
        drives_table: WalksTable | None = None
        if build_drives:
            assert osm_paths is not None
            drives_table = write_drives(osm_paths, staged_stations, staged_drives)
        elif drives_bin_path is not None:
            shutil.copyfile(drives_bin_path, staged_drives)
            drives_table = read_walks_bin(staged_drives)

        # Give areas that only cycling, driving or buses reach their own figures.
        map_hexes = set(walks_table.hex_h3_indices)
        for extra_table in (cycles_table, drives_table, buses_walks_table):
            if extra_table is not None:
                map_hexes.update(extra_table.hex_h3_indices)
        map_areas = pl.DataFrame(
            {"hex_h3": pl.Series(sorted(map_hexes), dtype=pl.UInt64)}
        )

        # 4. Build, copy, or emit 0-hex rents.bin.
        if postcodes_path is not None:
            rent_hex_filter = stage_dir / "rent_hex_filter.parquet"
            map_areas.write_parquet(rent_hex_filter)
            rents_result = build_rents_snapshot(
                postcodes_path=postcodes_path,
                out_path=staged_rents,
                ons_rents_path=ons_rents_path,
                ppd_path=ppd_path,
                hex_filter_path=rent_hex_filter,
            )
            rent_hexes = rents_result.total_hexes
        elif rents_bin_path is not None and trim_rents:
            rents_table = read_rents_bin(rents_bin_path).join(
                map_areas, on="hex_h3", how="semi", maintain_order="left"
            )
            write_rents_bin(rents_table, staged_rents)
            rent_hexes = rents_table.height
        elif rents_bin_path is not None:
            shutil.copyfile(rents_bin_path, staged_rents)
            rent_hexes = read_rents_bin(staged_rents).height
        else:
            write_rents_bin(pl.DataFrame(schema=RENTS_SCHEMA), staged_rents)
            rent_hexes = 0

        # 4b. Build or copy and validate optional crime.bin.
        crime_table: CrimeTable | None = None
        if build_crime:
            crime_result = build_crime_snapshot(
                out_path=staged_crime,
                target_hexes=map_hexes,
                police_source=(
                    police_source if police_source is not None else DEFAULT_POLICE_URL
                ),
                population_source=(
                    population_source
                    if population_source is not None
                    else DEFAULT_POPULATION_URL
                ),
                months=crime_months,
                cache_dir=crime_cache_dir,
                client=crime_client,
                preloaded_inputs=crime_inputs,
            )
            crime_table = crime_result.table
        elif crime_bin_path is not None:
            shutil.copyfile(crime_bin_path, staged_crime)
            crime_table = read_crime_bin(staged_crime)

        # 4c. Build or copy and validate optional neighbourhood.bin.
        neighbourhood_table: NeighbourhoodTable | None = None
        if build_neighbourhood:
            if (
                neighbourhood_osm_path is None
                and osm_paths is not None
                and len(osm_paths) > 1
            ):
                print(
                    f"warning: {len(osm_paths)} --osm extracts provided "
                    "without --neighbourhood-osm; using only the first "
                    f"extract ({osm_paths[0].name}) for neighbourhood "
                    "amenities",
                    file=sys.stderr,
                )
            effective_nb_osm = (
                neighbourhood_osm_path
                if neighbourhood_osm_path is not None
                else (osm_paths[0] if osm_paths is not None else None)
            )
            if effective_nb_onspd is not None:
                resolved_ct_source: str | Path | None = (
                    neighbourhood_council_tax_source
                    if neighbourhood_council_tax_source is not None
                    else DEFAULT_COUNCIL_TAX_URL
                )
                resolved_bb_cov_source: str | Path | None = (
                    neighbourhood_broadband_coverage_source
                    if neighbourhood_broadband_coverage_source is not None
                    else DEFAULT_BROADBAND_COVERAGE_URL
                )
                resolved_bb_perf_source: str | Path | None = (
                    neighbourhood_broadband_performance_source
                    if neighbourhood_broadband_performance_source is not None
                    else DEFAULT_BROADBAND_PERFORMANCE_URL
                )
            else:
                print(
                    "warning: --neighbourhood-onspd (and --postcodes) "
                    "omitted; skipping borough, outcode, council tax, "
                    "broadband, GP, and hospital layers in neighbourhood.bin",
                    file=sys.stderr,
                )
                resolved_ct_source = None
                resolved_bb_cov_source = None
                resolved_bb_perf_source = None

            nb_result = build_neighbourhood_snapshot(
                out_path=staged_neighbourhood,
                places_out_path=staged_places,
                target_hexes=map_hexes,
                council_tax_source=resolved_ct_source,
                onspd_path=effective_nb_onspd,
                osm_path=effective_nb_osm,
                ofsted_source=neighbourhood_ofsted_source,
                no2_source=(
                    neighbourhood_no2_source
                    if neighbourhood_no2_source is not None
                    else DEFAULT_NO2_URL
                ),
                pm25_source=(
                    neighbourhood_pm25_source
                    if neighbourhood_pm25_source is not None
                    else DEFAULT_PM25_URL
                ),
                broadband_coverage_source=resolved_bb_cov_source,
                broadband_performance_source=resolved_bb_perf_source,
                cache_dir=neighbourhood_cache_dir,
                client=neighbourhood_client,
            )
            neighbourhood_table = nb_result.table
        elif neighbourhood_bin_path is not None:
            shutil.copyfile(neighbourhood_bin_path, staged_neighbourhood)
            neighbourhood_table = read_neighbourhood_bin(staged_neighbourhood)
            prebuilt_places = neighbourhood_bin_path.with_name(SNAPSHOT_PLACES_FILE)
            places_bytes = _read_matching_places(neighbourhood_bin_path)
            if places_bytes is not None:
                staged_places.write_bytes(places_bytes)
            elif prebuilt_places.exists():
                print(
                    f"warning: leaving out {prebuilt_places}, which does not "
                    "match the neighbourhood.bin or manifest.json beside it",
                    file=sys.stderr,
                )

        # 5. Build manifest.json from counts parsed from written binaries.
        manifest_sources = dict(cleaned_sources)
        if crime_table is not None and "crime" not in manifest_sources:
            latest_crime_ym = (
                format_year_month(crime_table.latest_year_month)
                if crime_table.latest_year_month > 0
                else "none"
            )
            manifest_sources["crime"] = (
                f"data.police.uk + ONS Census 2021 TS001 "
                f"({crime_table.months_covered}m ending {latest_crime_ym})"
            )
        if neighbourhood_table is not None and "neighbourhood" not in manifest_sources:
            # A copied file doesn't say what it was built from, and naming the
            # wrong sources would make the website trust its gaps.
            manifest_sources["neighbourhood"] = (
                _format_neighbourhood_source_attribution(
                    _count_neighbourhood_layers(neighbourhood_table)
                )
                if neighbourhood_bin_path is None
                else f"local:{neighbourhood_bin_path.name}"
            )
        if rent_trends is not None and neighbourhood_table is not None:
            # Keep only councils on the map, as the rest of England would make
            # the manifest several times larger.
            on_map = {
                neighbourhood_table.string_table[index]
                for index in set(neighbourhood_table.borough_name_idx)
            }
            boroughs = {
                name: change
                for name, change in rent_trends["boroughs"].items()
                if name in on_map
            }
            rent_trends = {**rent_trends, "boroughs": boroughs} if boroughs else None
        if rent_trends is not None:
            manifest_sources.setdefault(
                "rent_trends",
                f"ONS Price Index of Private Rents to {rent_trends['month']}",
            )
        all_route_modes = set(timetable_header.route_modes)
        if buses_timetable_header is not None:
            all_route_modes.update(buses_timetable_header.route_modes)
        resolved_modes = _derive_modes(sorted(all_route_modes), modes)
        resolved_coverage = (
            coverage_note.strip()
            if coverage_note is not None
            else _default_coverage_note(
                resolved_modes,
                delay_profiles=parsed_delays.num_profiles,
                rent_hexes=rent_hexes,
            )
        )
        manifest = SnapshotManifest(
            schema_version=MANIFEST_SCHEMA_VERSION,
            snapshot_id=resolved_snapshot_id,
            built_at_utc=timestamp.strftime("%Y-%m-%dT%H:%M:%SZ"),
            modes=resolved_modes,
            coverage_note=resolved_coverage,
            stations=walks_table.num_stations,
            hexes=len(walks_table.hex_h3_indices),
            delay_profiles=parsed_delays.num_profiles,
            sources=manifest_sources,
            has_cycles=cycles_table is not None,
            has_drives=drives_table is not None,
            has_buses=buses_timetable_header is not None,
            has_late_trains=include_late,
            has_crime=crime_table is not None,
            has_neighbourhood=neighbourhood_table is not None,
            places_sha256=(
                hashlib.sha256(staged_places.read_bytes()).hexdigest()
                if staged_places.exists()
                else None
            ),
            rent_trends=rent_trends,
            station_areas=tuple(
                h3.latlng_to_cell(lat, lon, H3_RESOLUTION)
                for lat, lon in stations_df.select("lat", "lon").rows()
            ),
        )
        staged_manifest.write_text(
            json.dumps(manifest.to_dict(), indent=2) + "\n",
            encoding="utf-8",
        )

        # Validate the staged bundle completely before touching out_dir.
        staged_validated = validate_snapshot_dir(stage_dir)

        # Replace binary assets before manifest.json, then remove any stale
        # optional files when the new bundle omits them.
        for filename in _ordered_snapshot_files(staged_validated.files):
            os.replace(stage_dir / filename, out_dir / filename)
        for filename in _OPTIONAL_FILES:
            if filename not in staged_validated.files:
                (out_dir / filename).unlink(missing_ok=True)

    final_files = {
        filename: SnapshotFileInfo(
            filename=info.filename,
            path=out_dir / filename,
            size_bytes=info.size_bytes,
            sha256=info.sha256,
        )
        for filename, info in staged_validated.files.items()
    }
    return ValidatedSnapshot(
        snapshot_dir=out_dir,
        manifest=staged_validated.manifest,
        timetable=staged_validated.timetable,
        walks_num_stations=staged_validated.walks_num_stations,
        walks_num_hexes=staged_validated.walks_num_hexes,
        walks_num_edges=staged_validated.walks_num_edges,
        delays_num_profiles=staged_validated.delays_num_profiles,
        rents_num_hexes=staged_validated.rents_num_hexes,
        files=final_files,
        cycles_num_hexes=staged_validated.cycles_num_hexes,
        cycles_num_edges=staged_validated.cycles_num_edges,
        drives_num_hexes=staged_validated.drives_num_hexes,
        drives_num_edges=staged_validated.drives_num_edges,
        buses_timetable=staged_validated.buses_timetable,
        buses_num_stations=staged_validated.buses_num_stations,
        buses_num_hexes=staged_validated.buses_num_hexes,
        buses_num_edges=staged_validated.buses_num_edges,
        crime_num_hexes=staged_validated.crime_num_hexes,
        crime_served_hexes=staged_validated.crime_served_hexes,
        crime_months_covered=staged_validated.crime_months_covered,
        crime_latest_year_month=staged_validated.crime_latest_year_month,
        neighbourhood_num_hexes=staged_validated.neighbourhood_num_hexes,
        neighbourhood_served_hexes=staged_validated.neighbourhood_served_hexes,
        neighbourhood_borough_hexes=staged_validated.neighbourhood_borough_hexes,
        neighbourhood_council_tax_hexes=(
            staged_validated.neighbourhood_council_tax_hexes
        ),
        neighbourhood_park_hexes=staged_validated.neighbourhood_park_hexes,
        neighbourhood_supermarket_hexes=(
            staged_validated.neighbourhood_supermarket_hexes
        ),
        neighbourhood_gym_hexes=staged_validated.neighbourhood_gym_hexes,
        neighbourhood_broadband_hexes=staged_validated.neighbourhood_broadband_hexes,
        neighbourhood_air_quality_hexes=(
            staged_validated.neighbourhood_air_quality_hexes
        ),
        neighbourhood_school_hexes=staged_validated.neighbourhood_school_hexes,
        neighbourhood_gp_hexes=staged_validated.neighbourhood_gp_hexes,
        neighbourhood_hospital_hexes=staged_validated.neighbourhood_hospital_hexes,
    )


def _content_type_for_file(filename: str) -> str:
    """Return the HTTP Content-Type header for a snapshot artefact filename."""
    if filename == SNAPSHOT_MANIFEST_FILE:
        return MANIFEST_CONTENT_TYPE
    return BINARY_CONTENT_TYPE


def _upload_encoding(filename: str) -> str | None:
    """Return the HTTP Content-Encoding applied when uploading `filename`."""
    if filename.endswith(_COMPACT_SUFFIX) or filename in _BROTLI_BINARY_FILES:
        return "br" if COMPACT_BROTLI else "gzip"
    if filename not in (SNAPSHOT_PLACES_FILE, SNAPSHOT_MANIFEST_FILE):
        return "gzip"
    return None


def _compress_upload_payload(
    *,
    local_path: Path,
    expected_size: int,
    encoding: str,
    dest_path: Path,
) -> Path:
    """Compress one upload payload to `dest_path` after checking its size.

    Args:
        local_path: Source snapshot or staged compact file.
        expected_size: Validated byte length of `local_path`.
        encoding: Compression encoding ('br' or 'gzip').
        dest_path: Destination file path inside the publish temp directory.

    Returns:
        `dest_path` containing the compressed bytes.

    Raises:
        RuntimeError: If `local_path` changed size since validation.
    """
    data = local_path.read_bytes()
    if len(data) != expected_size:
        raise RuntimeError(
            f"Local file changed during publish for {local_path}: "
            f"validated {expected_size} bytes, now {len(data)} bytes"
        )
    if encoding == "br":
        compressed = brotli.compress(data, quality=BROTLI_QUALITY)
    else:
        compressed = gzip.compress(data, mtime=0)
    dest_path.write_bytes(compressed)
    return dest_path


def _target_prefixes(
    *,
    prefix: str,
    snapshot_id: str,
    update_latest: bool,
) -> tuple[tuple[str, str], ...]:
    """Return ordered `(base_key, cache_control)` publish targets."""
    clean_prefix = _normalize_prefix(prefix)
    if update_latest and snapshot_id == "latest":
        raise ValueError(
            "snapshotId cannot be 'latest' when --update-latest is enabled"
        )

    targets: list[tuple[str, str]] = [
        (f"{clean_prefix}/{snapshot_id}", IMMUTABLE_CACHE_CONTROL)
    ]
    if update_latest:
        targets.append((f"{clean_prefix}/latest", LATEST_CACHE_CONTROL))
    return tuple(targets)


def _stage_compact_files(
    validated: ValidatedSnapshot, stage_dir: Path
) -> dict[str, SnapshotFileInfo]:
    """Write the compact copies, and a manifest that says how to restore them.

    Args:
        validated: Snapshot to publish.
        stage_dir: Existing directory to write to.

    Returns:
        The new manifest and compact copies by filename, manifest first.

    Raises:
        RuntimeError: If a copy does not restore to the original.
    """
    listed: dict[str, Any] = {}
    payloads: dict[str, bytes] = {SNAPSHOT_MANIFEST_FILE: b""}
    for filename, compact_name in _COMPACT_NAMES.items():
        if filename not in validated.files:
            continue
        info = validated.files[filename]
        original = info.path.read_bytes()
        steps = compact_steps(original)
        payloads[compact_name] = compact_bytes(original, steps)
        if restore_bytes(payloads[compact_name], steps) != original:
            raise RuntimeError(f"Compact copy of {info.path} does not restore")
        listed[filename] = {"sha256": info.sha256, "steps": steps}
    manifest = json.loads(validated.files[SNAPSHOT_MANIFEST_FILE].path.read_bytes())
    manifest["compactFiles"] = listed
    payloads[SNAPSHOT_MANIFEST_FILE] = (json.dumps(manifest) + "\n").encode()

    files: dict[str, SnapshotFileInfo] = {}
    for filename, payload in payloads.items():
        path = stage_dir / filename
        path.write_bytes(payload)
        digest = hashlib.sha256(payload).hexdigest()
        files[filename] = SnapshotFileInfo(filename, path, len(payload), digest)
    return files


def _build_upload_plan(
    validated: ValidatedSnapshot,
    staged: Mapping[str, SnapshotFileInfo],
    *,
    prefix: str,
    update_latest: bool,
) -> tuple[PlannedUpload, ...]:
    """Construct the ordered R2 upload plan.

    Upload the originals, then manifest.json, then the compact copies. While
    `latest/` is being replaced, the manifest then always matches the original
    or the compact copy of each file that has one, and the website uses that
    copy. The other files hold figures by area, so newer ones do no harm.
    """
    targets = _target_prefixes(
        prefix=prefix,
        snapshot_id=validated.manifest.snapshot_id,
        update_latest=update_latest,
    )

    originals = _ordered_snapshot_files(validated.files)
    files = {name: validated.files[name] for name in originals} | dict(staged)
    plan: list[PlannedUpload] = []
    for base_key, cache_control in targets:
        for filename, info in files.items():
            plan.append(
                PlannedUpload(
                    filename=filename,
                    local_path=info.path,
                    key=f"{base_key}/{filename}",
                    size_bytes=info.size_bytes,
                    sha256=info.sha256,
                    content_type=_content_type_for_file(filename),
                    cache_control=cache_control,
                )
            )
    return tuple(plan)


def publish_snapshot(
    *,
    snapshot_dir: Path,
    prefix: str = DEFAULT_SNAPSHOT_PREFIX,
    update_latest: bool = False,
    dry_run: bool = False,
    store: R2Store | None = None,
) -> SnapshotPublishResult:
    """Validate and upload a snapshot directory to Cloudflare R2.

    Uploads the binary assets, compressed with gzip (or brotli for the compact
    copies plus `rents.bin`, `crime.bin`, and `neighbourhood.bin` when
    `COMPACT_BROTLI` is enabled), before `manifest.json` and verifies each
    object's remote byte length immediately via `head_content_length` so
    readers never observe a manifest pointing at missing or truncated binaries.
    Every brotli-encoded object is also verified inline via
    `head_content_encoding` and a `download_file` round-trip SHA-256 check
    before moving to the next target. When publishing a snapshot without an
    optional file, deletes any stale `h3_cycles.bin`, `h3_drives.bin`,
    `timetable_buses.bin`, `h3_walks_buses.bin`, `timetable_late.bin`,
    `crime.bin`, `neighbourhood.bin`, and `places.bin` objects under the target
    prefix(es) after all uploads and size checks complete. Compact copies go
    last, because the manifest works without them.

    Args:
        snapshot_dir: Directory containing the snapshot artefacts.
        prefix: R2 key prefix (default 'snapshots').
        update_latest: Also upload the bundle under `<prefix>/latest/` with
            short mutable cache headers (`public, max-age=300`).
        dry_run: Validate and return the upload plan without contacting R2 or
            requiring R2 credentials.
        store: Optional pre-built R2Store for dependency injection.

    Returns:
        SnapshotPublishResult describing the validated snapshot and uploads.

    Raises:
        ValueError: If validation, prefix, or R2 configuration fails.
        RuntimeError: If an uploaded object's remote size mismatches the local
            file size, a brotli round-trip check fails, or stale key deletion
            fails.
    """
    validated = validate_snapshot_dir(snapshot_dir)
    with tempfile.TemporaryDirectory() as temp_dir:
        plan = _build_upload_plan(
            validated,
            _stage_compact_files(validated, Path(temp_dir)),
            prefix=prefix,
            update_latest=update_latest,
        )
        if dry_run:
            return SnapshotPublishResult(
                snapshot=validated,
                uploads=plan,
                dry_run=True,
            )

        active_store = store if store is not None else R2Store.from_env()
        # R2 does not compress binary files, and browsers unpack gzip or brotli
        # as they download, so compress each distinct file once here across all
        # targets. C brotli.compress and zlib/gzip both release the GIL, so
        # compressing in threads hides the slow Brotli-11 work behind the
        # largest file. places.bin is a gzip file already.
        compression_jobs: dict[str, tuple[Path, int, str, Path]] = {}
        for item in plan:
            encoding = _upload_encoding(item.filename)
            if encoding is None:
                continue
            suffix = "br" if encoding == "br" else "gz"
            cache_key = f"{item.filename}.{suffix}"
            if cache_key not in compression_jobs:
                compression_jobs[cache_key] = (
                    item.local_path,
                    item.size_bytes,
                    encoding,
                    Path(temp_dir) / cache_key,
                )

        compressed_uploads: dict[str, Path] = {}
        if compression_jobs:
            # Start largest files first so long Brotli-11 jobs do not tail-wait.
            ordered_jobs = sorted(
                compression_jobs.items(),
                key=lambda entry: entry[1][1],
                reverse=True,
            )
            max_workers = min(len(ordered_jobs), os.cpu_count() or 4)
            with ThreadPoolExecutor(max_workers=max_workers) as pool:
                futures = {
                    cache_key: pool.submit(
                        _compress_upload_payload,
                        local_path=local_path,
                        expected_size=expected_size,
                        encoding=encoding,
                        dest_path=dest_path,
                    )
                    for cache_key, (
                        local_path,
                        expected_size,
                        encoding,
                        dest_path,
                    ) in ordered_jobs
                }
                for cache_key, future in futures.items():
                    compressed_uploads[cache_key] = future.result()

        verify_path = Path(temp_dir) / "verify.bin"
        for item in plan:
            expected_size = item.local_path.stat().st_size
            if expected_size != item.size_bytes:
                raise RuntimeError(
                    f"Local file changed during publish for {item.local_path}: "
                    f"validated {item.size_bytes} bytes, now {expected_size} bytes"
                )
            encoding = _upload_encoding(item.filename)
            upload_path = item.local_path
            if encoding is not None:
                suffix = "br" if encoding == "br" else "gz"
                upload_path = compressed_uploads[f"{item.filename}.{suffix}"]
                expected_size = upload_path.stat().st_size
            active_store.upload_file(
                upload_path,
                item.key,
                content_type=item.content_type,
                cache_control=item.cache_control,
                content_encoding=encoding,
            )
            remote_size = active_store.head_content_length(item.key)
            if remote_size != expected_size:
                raise RuntimeError(
                    f"Uploaded size mismatch for {item.key}: "
                    f"expected {expected_size} bytes, got {remote_size} bytes"
                )
            if encoding == "br":
                # Verify each published brotli object keeps its brotli header
                # in R2 and unpacks back through R2Store.download_file to the
                # exact local bytes before moving to the next target.
                remote_encoding = active_store.head_content_encoding(item.key)
                if remote_encoding != "br":
                    raise RuntimeError(
                        f"Brotli round-trip check failed for {item.key}: "
                        f"expected ContentEncoding 'br', got {remote_encoding!r}"
                    )
                try:
                    active_store.download_file(item.key, verify_path)
                except brotli.error as exc:
                    raise RuntimeError(
                        f"Brotli round-trip check failed for {item.key}: "
                        f"stored bytes failed brotli decompression: {exc}"
                    ) from exc
                actual_digest = hashlib.sha256(verify_path.read_bytes()).hexdigest()
                if actual_digest != item.sha256:
                    raise RuntimeError(
                        f"Brotli round-trip check failed for {item.key}: "
                        f"stored bytes unpack to {actual_digest}, expected "
                        f"{item.sha256}"
                    )

    targets = _target_prefixes(
        prefix=prefix,
        snapshot_id=validated.manifest.snapshot_id,
        update_latest=update_latest,
    )
    stale_keys = [
        f"{base_key}/{name}"
        for filename in _OPTIONAL_FILES
        if filename not in validated.files
        for base_key, _ in targets
        for name in (filename, _COMPACT_NAMES.get(filename))
        if name is not None
    ]
    if stale_keys:
        active_store.delete_keys(stale_keys)

    return SnapshotPublishResult(
        snapshot=validated,
        uploads=plan,
        dry_run=False,
    )


def _print_subparser_help(parser: argparse.ArgumentParser) -> int:
    """Print help for a subcommand group invoked without an action."""
    parser.print_help()
    return 0


def _run_snapshot_build(args: argparse.Namespace) -> int:
    """Execute the `commute-etl snapshot build` CLI subcommand.

    Args:
        args: Parsed argparse namespace for `snapshot build`.

    Returns:
        Exit status code (0 on success, 2 on input or validation error, 1 on
        HTTP, corrupt ZIP, or runtime failure).
    """
    try:
        parsed_sources = _parse_source_pairs(args.source)
        result = build_snapshot(
            out_dir=args.out_dir,
            stop_times_path=args.stop_times,
            tfl_archive_path=args.tfl_archive,
            include_trams=args.include_trams,
            include_river_bus=args.include_river_bus,
            cif_archive_path=args.cif_archive,
            cif_msn_path=args.cif_msn,
            cif_bbox=None if args.no_cif_bbox else DEFAULT_CIF_BBOX,
            rail_gtfs_path=args.rail_gtfs,
            weekday=args.weekday,
            saturday=args.saturday,
            ejt_path=args.ejt,
            tfl_service_status_path=args.tfl_service_status,
            tfl_operated_path=args.tfl_operated,
            tfl_statuses_path=args.tfl_statuses,
            tfl_arrivals_path=args.tfl_arrivals,
            hsp_path=args.hsp,
            min_hsp_services=args.min_hsp_services,
            osm_path=args.osm,
            walks_bin_path=args.walks_bin,
            cycles_bin_path=args.cycles_bin,
            build_cycles=args.build_cycles,
            drives_bin_path=args.drives_bin,
            build_drives=args.build_drives,
            build_buses=args.build_buses,
            buses_timetable_bin_path=args.buses_timetable_bin,
            buses_walks_bin_path=args.buses_walks_bin,
            postcodes_path=args.postcodes,
            ons_rents_path=args.ons_rents,
            ppd_path=args.ppd,
            rents_bin_path=args.rents_bin,
            crime_bin_path=args.crime_bin,
            build_crime=args.build_crime,
            police_source=args.police_source,
            population_source=args.population_source,
            crime_cache_dir=args.crime_cache_dir,
            crime_months=args.crime_months,
            neighbourhood_bin_path=args.neighbourhood_bin,
            build_neighbourhood=args.build_neighbourhood,
            neighbourhood_onspd_path=args.neighbourhood_onspd,
            neighbourhood_osm_path=args.neighbourhood_osm,
            neighbourhood_ofsted_source=args.neighbourhood_ofsted_csv,
            neighbourhood_council_tax_source=args.neighbourhood_council_tax_source,
            neighbourhood_no2_source=args.neighbourhood_no2_source,
            neighbourhood_pm25_source=args.neighbourhood_pm25_source,
            neighbourhood_broadband_coverage_source=(
                args.neighbourhood_broadband_coverage_source
            ),
            neighbourhood_broadband_performance_source=(
                args.neighbourhood_broadband_performance_source
            ),
            neighbourhood_cache_dir=args.neighbourhood_cache_dir,
            rent_trends=fetch_rent_trends() if args.build_rent_trends else None,
            snapshot_id=args.snapshot_id,
            modes=args.modes,
            coverage_note=args.coverage_note,
            sources=parsed_sources,
        )
    except (ValueError, OSError, pl.exceptions.PolarsError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    except (
        CrimeSourceError,
        NeighbourhoodSourceError,
        httpx.HTTPError,
        zipfile.BadZipFile,
        zlib.error,
        RuntimeError,
    ) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    access_summary = (
        f", {result.cycles_num_hexes} cycle hexes" if result.manifest.has_cycles else ""
    )
    if result.manifest.has_drives:
        access_summary += f", {result.drives_num_hexes} drive hexes"
    buses_summary = (
        f", {result.buses_num_stations - result.walks_num_stations} bus clusters "
        f"({result.buses_num_hexes} bus walk hexes)"
        if result.manifest.has_buses
        else ""
    )
    crime_summary = (
        f", {result.crime_served_hexes}/{result.crime_num_hexes} crime hexes"
        if result.manifest.has_crime
        else ""
    )
    neighbourhood_summary = (
        f", {result.neighbourhood_served_hexes}/"
        f"{result.neighbourhood_num_hexes} neighbourhood hexes"
        if result.manifest.has_neighbourhood
        else ""
    )
    print(
        f"Built snapshot {result.manifest.snapshot_id} -> {result.snapshot_dir}: "
        f"{result.manifest.stations} stations, {result.manifest.hexes} hexes, "
        f"{result.manifest.delay_profiles} delay profiles, "
        f"{result.rents_num_hexes} rent hexes{access_summary}{buses_summary}"
        f"{crime_summary}{neighbourhood_summary} ({result.total_bytes} bytes total)"
    )
    for filename in _ordered_snapshot_files(result.files):
        info = result.files[filename]
        print(f"  {filename}: {info.size_bytes} bytes sha256={info.sha256}")
    return 0


def _run_snapshot_publish(args: argparse.Namespace) -> int:
    """Execute the `commute-etl snapshot publish` CLI subcommand.

    Args:
        args: Parsed argparse namespace for `snapshot publish`.

    Returns:
        Exit status code (0 on success, 2 on validation error, 1 on upload
            verification error).
    """
    try:
        result = publish_snapshot(
            snapshot_dir=args.snapshot_dir,
            prefix=args.prefix,
            update_latest=args.update_latest,
            dry_run=args.dry_run,
        )
    except (ValueError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    except RuntimeError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    action = "Dry-run publish plan" if result.dry_run else "Published"
    print(
        f"{action} for snapshot {result.snapshot.manifest.snapshot_id} "
        f"({len(result.uploads)} objects):"
    )
    for item in result.uploads:
        print(
            f"  {item.key} ({item.size_bytes} bytes, sha256={item.sha256}, "
            f"Content-Type={item.content_type}, Cache-Control={item.cache_control})"
        )
    return 0


def register_snapshot_commands(subparsers: Any) -> None:
    """Register the `snapshot` subcommand group on the top-level CLI parser.

    Args:
        subparsers: Subparsers action from ArgumentParser.add_subparsers.
    """
    snapshot_parser = subparsers.add_parser(
        "snapshot",
        help="Build and publish complete routing snapshot bundles.",
        description=(
            "Build self-contained v1 snapshot directories (timetable.bin, "
            "delays.bin, h3_walks.bin, optional h3_cycles.bin, optional "
            "timetable_buses.bin and h3_walks_buses.bin, rents.bin, optional "
            "crime.bin, optional neighbourhood.bin, manifest.json) and "
            "publish them to Cloudflare R2."
        ),
    )
    snapshot_parser.set_defaults(
        handler=lambda _args: _print_subparser_help(snapshot_parser)
    )
    snapshot_subparsers = snapshot_parser.add_subparsers(dest="snapshot_command")

    build_parser = snapshot_subparsers.add_parser(
        "build",
        help="Build a complete v1 snapshot directory.",
        description=(
            "Build timetable.bin, delays.bin, h3_walks.bin, optional "
            "h3_cycles.bin, optional timetable_buses.bin and "
            "h3_walks_buses.bin, rents.bin, optional crime.bin, optional "
            "neighbourhood.bin, and manifest.json in one validated snapshot "
            "directory."
        ),
    )
    build_parser.add_argument(
        "--stop-times",
        type=Path,
        default=None,
        help=(
            "Pre-built stop-times Parquet from `commute-etl tfl timetable` or "
            "`commute-etl rail timetable` (mutually exclusive with archive "
            "inputs)."
        ),
    )
    build_parser.add_argument(
        "--tfl-archive",
        type=Path,
        default=None,
        help=(
            "TfL journey-planner-timetables.zip archive (may be combined "
            "with --cif-archive)."
        ),
    )
    build_parser.add_argument(
        "--include-trams",
        action=argparse.BooleanOptionalAction,
        default=True,
        help=(
            "Include London Trams (Tramlink) services when present in "
            "--tfl-archive (default: enabled)."
        ),
    )
    build_parser.add_argument(
        "--include-river-bus",
        action=argparse.BooleanOptionalAction,
        default=True,
        help=(
            "Include TfL River Bus (Thames Clippers) services when present in "
            "--tfl-archive (default: enabled)."
        ),
    )
    build_parser.add_argument(
        "--cif-archive",
        type=Path,
        default=None,
        help=(
            "National Rail ATOC CIF .zip archive or loose .MCA file (may be "
            "combined with --tfl-archive)."
        ),
    )
    build_parser.add_argument(
        "--cif-msn",
        type=Path,
        default=None,
        help=(
            "Optional ATOC Master Station Names (.MSN) file for --cif-archive "
            "(auto-discovered if omitted)."
        ),
    )
    build_parser.add_argument(
        "--no-cif-bbox",
        action="store_true",
        help=(
            "Disable the default London commuter-belt geographic bounding box "
            "for --cif-archive."
        ),
    )
    build_parser.add_argument(
        "--rail-gtfs",
        type=Path,
        default=None,
        help=(
            "Optional gb-transit gtfs-national-rail-only.zip to add the "
            "Elizabeth line, Overground and National Rail (requires "
            "--tfl-archive)."
        ),
    )
    build_parser.add_argument(
        "--weekday",
        type=_parse_iso_date,
        default=None,
        help=(
            "Ordinary weekday date (YYYY-MM-DD) when using --tfl-archive or "
            "--cif-archive."
        ),
    )
    build_parser.add_argument(
        "--saturday",
        type=_parse_iso_date,
        default=None,
        help=(
            "Ordinary Saturday date (YYYY-MM-DD) when using --tfl-archive or "
            "--cif-archive."
        ),
    )

    build_parser.add_argument(
        "--ejt",
        type=Path,
        default=None,
        help="Optional TfL EJT CSV/Parquet table for delays.bin.",
    )
    build_parser.add_argument(
        "--tfl-service-status",
        type=Path,
        default=None,
        help=(
            "Optional TfL Trains Service Status Messages CSV/Parquet file or "
            "directory for delays.bin."
        ),
    )
    build_parser.add_argument(
        "--tfl-operated",
        type=Path,
        default=None,
        help="Optional TfL Service Operated %% CSV/Parquet table for delays.bin.",
    )
    build_parser.add_argument(
        "--tfl-statuses",
        type=Path,
        default=None,
        help="Optional live TfL statuses Parquet file or directory.",
    )
    build_parser.add_argument(
        "--tfl-arrivals",
        type=Path,
        default=None,
        help="Optional live TfL arrivals Parquet file or directory.",
    )
    build_parser.add_argument(
        "--hsp",
        type=Path,
        default=None,
        help=(
            "Optional National Rail HSP serviceMetrics Parquet file or "
            "directory for delays.bin."
        ),
    )
    build_parser.add_argument(
        "--min-hsp-services",
        type=int,
        default=DEFAULT_MIN_HSP_SERVICES,
        help=(
            "Minimum distinct matched services per (operator, window) for "
            f"HSP profiles (default: {DEFAULT_MIN_HSP_SERVICES})."
        ),
    )

    walks_group = build_parser.add_mutually_exclusive_group(required=True)
    walks_group.add_argument(
        "--osm",
        type=Path,
        action="append",
        default=None,
        help=(
            "OSM PBF or XML file for building h3_walks.bin (repeatable for "
            "multiple extracts)."
        ),
    )
    walks_group.add_argument(
        "--walks-bin",
        type=Path,
        default=None,
        help="Pre-built h3_walks.bin (LCMW v1) to copy and validate.",
    )

    build_parser.add_argument(
        "--cycles-bin",
        type=Path,
        default=None,
        help="Optional pre-built h3_cycles.bin (LCMW v1) to copy and validate.",
    )
    build_parser.add_argument(
        "--build-cycles",
        action="store_true",
        help=(
            "Build optional h3_cycles.bin cycling access shed from --osm "
            "(mutually exclusive with --cycles-bin)."
        ),
    )
    build_parser.add_argument(
        "--drives-bin",
        type=Path,
        default=None,
        help="Optional pre-built h3_drives.bin (LCMW v1) to copy and validate.",
    )
    build_parser.add_argument(
        "--build-drives",
        action="store_true",
        help=(
            "Build optional h3_drives.bin drives to stations outside London from "
            "--osm (mutually exclusive with --drives-bin)."
        ),
    )
    build_parser.add_argument(
        "--build-buses",
        action="store_true",
        help=(
            "Build optional timetable_buses.bin and h3_walks_buses.bin from "
            "--tfl-archive (mutually exclusive with --buses-timetable-bin and "
            "--buses-walks-bin)."
        ),
    )
    build_parser.add_argument(
        "--buses-timetable-bin",
        type=Path,
        default=None,
        help=(
            "Optional pre-built timetable_buses.bin (LCMT v1) to copy and "
            "validate (must be paired with --buses-walks-bin)."
        ),
    )
    build_parser.add_argument(
        "--buses-walks-bin",
        type=Path,
        default=None,
        help=(
            "Optional pre-built h3_walks_buses.bin (LCMW v1) to copy and "
            "validate (must be paired with --buses-timetable-bin)."
        ),
    )

    build_parser.add_argument(
        "--postcodes",
        type=Path,
        default=None,
        help="Optional postcode lookup CSV/Parquet for building rents.bin.",
    )
    build_parser.add_argument(
        "--ons-rents",
        type=Path,
        default=None,
        help="Optional ONS Private Rental Market Statistics CSV/Parquet.",
    )
    build_parser.add_argument(
        "--ppd",
        type=Path,
        default=None,
        help="Optional HM Land Registry Price Paid Data CSV/Parquet.",
    )
    build_parser.add_argument(
        "--rents-bin",
        type=Path,
        default=None,
        help="Pre-built rents.bin (LCMR v1/v2/v3) to copy and validate.",
    )
    build_parser.add_argument(
        "--build-rent-trends",
        action="store_true",
        help="Add borough rent changes from the ONS rent index to manifest.json.",
    )
    build_parser.add_argument(
        "--crime-bin",
        type=Path,
        default=None,
        help="Optional pre-built crime.bin (LCMC v1) to copy and validate.",
    )
    build_parser.add_argument(
        "--build-crime",
        action="store_true",
        help=(
            "Build optional crime.bin from data.police.uk and ONS TS001 "
            "(mutually exclusive with --crime-bin)."
        ),
    )
    build_parser.add_argument(
        "--police-source",
        type=str,
        default=None,
        help="Optional Police UK URL, .zip, .csv, or dir for --build-crime.",
    )
    build_parser.add_argument(
        "--population-source",
        type=str,
        default=None,
        help="Optional ONS TS001 URL or .zip/.csv/.parquet for --build-crime.",
    )
    build_parser.add_argument(
        "--crime-cache-dir",
        type=Path,
        default=None,
        help="Optional cache dir for remote downloads during --build-crime.",
    )
    build_parser.add_argument(
        "--crime-months",
        type=int,
        default=DEFAULT_CRIME_MONTHS,
        help=(
            "Calendar months to aggregate for --build-crime "
            f"(default: {DEFAULT_CRIME_MONTHS})."
        ),
    )
    build_parser.add_argument(
        "--neighbourhood-bin",
        type=Path,
        default=None,
        help=(
            "Optional pre-built neighbourhood.bin (LCMN v1-v8) to copy and "
            "validate, with the matching places.bin beside it if there is one."
        ),
    )
    build_parser.add_argument(
        "--build-neighbourhood",
        action="store_true",
        help=(
            "Build optional neighbourhood.bin (LCMN v8) and places.bin from "
            "public London datasets (mutually exclusive with --neighbourhood-bin)."
        ),
    )
    build_parser.add_argument(
        "--neighbourhood-onspd",
        type=Path,
        default=None,
        help=(
            "Optional ONSPD CSV/ZIP/Parquet path for --build-neighbourhood "
            "(defaults to --postcodes when omitted)."
        ),
    )
    build_parser.add_argument(
        "--neighbourhood-osm",
        type=Path,
        default=None,
        help=(
            "Optional OSM PBF/XML path for --build-neighbourhood amenities "
            "(defaults to the first --osm extract when omitted)."
        ),
    )
    build_parser.add_argument(
        "--neighbourhood-ofsted-csv",
        type=str,
        default=None,
        help="Optional Ofsted schools CSV path or URL for --build-neighbourhood.",
    )
    build_parser.add_argument(
        "--neighbourhood-council-tax-source",
        type=str,
        default=None,
        help="Optional MHCLG Council Tax ODS/CSV or URL for --build-neighbourhood.",
    )
    build_parser.add_argument(
        "--neighbourhood-no2-source",
        type=str,
        default=None,
        help="Optional Defra PCM NO2 CSV or URL for --build-neighbourhood.",
    )
    build_parser.add_argument(
        "--neighbourhood-pm25-source",
        type=str,
        default=None,
        help="Optional Defra PCM PM2.5 CSV or URL for --build-neighbourhood.",
    )
    build_parser.add_argument(
        "--neighbourhood-broadband-coverage-source",
        type=str,
        default=None,
        help="Optional Ofcom coverage ZIP/CSV or URL for --build-neighbourhood.",
    )
    build_parser.add_argument(
        "--neighbourhood-broadband-performance-source",
        type=str,
        default=None,
        help="Optional Ofcom performance ZIP/CSV or URL for --build-neighbourhood.",
    )
    build_parser.add_argument(
        "--neighbourhood-cache-dir",
        type=Path,
        default=None,
        help="Optional cache dir for remote downloads during --build-neighbourhood.",
    )

    build_parser.add_argument(
        "--out-dir",
        type=Path,
        required=True,
        help="Output directory for the snapshot files.",
    )
    build_parser.add_argument(
        "--snapshot-id",
        type=str,
        default=None,
        help="Safe version slug (defaults to UTC YYYY-MM-DD).",
    )
    build_parser.add_argument(
        "--modes",
        nargs="+",
        default=None,
        help="Optional transit mode labels (derived from built routes by default).",
    )
    build_parser.add_argument(
        "--coverage-note",
        type=str,
        default=None,
        help="Optional human-readable coverage summary for manifest.json.",
    )
    build_parser.add_argument(
        "--source",
        action="append",
        default=None,
        metavar="KEY=VALUE",
        help="Repeatable provenance entry for manifest.json sources map.",
    )
    build_parser.set_defaults(handler=_run_snapshot_build)

    publish_parser = snapshot_subparsers.add_parser(
        "publish",
        help="Validate and publish a snapshot directory to Cloudflare R2.",
        description=(
            "Validate the snapshot files and upload them to Cloudflare R2 "
            "under <prefix>/<snapshotId>/ and optionally <prefix>/latest/."
        ),
    )
    publish_parser.add_argument(
        "--snapshot-dir",
        type=Path,
        required=True,
        help="Snapshot directory produced by `commute-etl snapshot build`.",
    )
    publish_parser.add_argument(
        "--prefix",
        type=str,
        default=DEFAULT_SNAPSHOT_PREFIX,
        help=f"R2 key prefix (default: {DEFAULT_SNAPSHOT_PREFIX}).",
    )
    publish_parser.add_argument(
        "--update-latest",
        action="store_true",
        help="Also publish the snapshot files to <prefix>/latest/ with short cache.",
    )
    publish_parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Validate and print planned R2 uploads without uploading.",
    )
    publish_parser.set_defaults(handler=_run_snapshot_publish)
