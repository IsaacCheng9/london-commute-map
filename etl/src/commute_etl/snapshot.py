"""Build, validate, and publish complete routing snapshot bundles to R2."""

import argparse
import hashlib
import json
import os
import re
import shutil
import struct
import sys
import tempfile
import zipfile
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any, TypedDict

import polars as pl

from commute_etl.delays import (
    _resolve_tabular_files,
    build_tfl_delays,
    parse_delays_binary,
    serialize_delays,
)
from commute_etl.r2 import R2Store
from commute_etl.rents import (
    RENTS_SCHEMA,
    _is_same_file,
    _parse_iso_date,
    build_rents_snapshot,
    read_rents_bin,
    write_rents_bin,
)
from commute_etl.timetable import (
    MAX_STOP_TIME_MINS,
    NO_DELAY_PROFILE,
    NOT_SERVED,
    build_timetable,
)
from commute_etl.transxchange import build_tfl_stop_times
from commute_etl.walks import build_walks, deserialize_walks_bin, read_walks_bin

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
SNAPSHOT_MANIFEST_FILE = "manifest.json"
SNAPSHOT_FILES: tuple[str, ...] = (*SNAPSHOT_BINARY_FILES, SNAPSHOT_MANIFEST_FILE)

BINARY_CONTENT_TYPE = "application/octet-stream"
MANIFEST_CONTENT_TYPE = "application/json; charset=utf-8"
IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable"
LATEST_CACHE_CONTROL = "public, max-age=300"
DEFAULT_SNAPSHOT_PREFIX = "snapshots"
DEFAULT_MODES: tuple[str, ...] = ("Tube", "DLR")

_MAX_STOPS = 65535
_MAX_ROUTES = 65535
_VALID_ROUTE_MODES: frozenset[int] = frozenset({0, 1, 2, 3, 4})

# Matches TransitMode in engine/router-core/src/snapshot.rs.
_ROUTE_MODE_DISPLAY_NAMES: dict[int, str] = {
    0: "Tube",
    1: "Elizabeth",
    2: "Overground",
    3: "DLR",
    4: "National Rail",
}
_MODE_DISPLAY_ORDER: tuple[str, ...] = (
    "Tube",
    "Elizabeth",
    "Overground",
    "DLR",
    "National Rail",
)


@dataclass(frozen=True, slots=True)
class TimetableHeader:
    """Validated counts and modes from an LCMT v1 `timetable.bin`."""

    num_stops: int
    num_routes: int
    num_trips: int
    num_route_stops: int
    num_stop_times: int
    num_transfers: int
    num_stop_routes: int
    route_modes: tuple[int, ...] = ()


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
    """Summary returned after validating all five files in a snapshot dir."""

    snapshot_dir: Path
    manifest: SnapshotManifest
    timetable: TimetableHeader
    walks_num_stations: int
    walks_num_hexes: int
    walks_num_edges: int
    delays_num_profiles: int
    rents_num_hexes: int
    files: dict[str, SnapshotFileInfo]

    @property
    def total_bytes(self) -> int:
        """Return total uncompressed byte size across all five files."""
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
) -> TimetableHeader:
    """Parse and validate an LCMT v1 `timetable.bin` payload.

    Enforces every invariant checked by `Timetable::from_bytes` and
    `Timetable::validate` in `engine/router-core/src/snapshot.rs`: header
    fields, exact byte length, CSR offsets, index bounds (`stop_routes`,
    `route_stops`, `transfer_to_stop`), `stop_routes` consistency, route mode
    codes, per-trip stop counts, stop-time range and monotonicity, UTF-8
    string tables, and optional delay profile bounds.

    Args:
        data: Raw bytes of `timetable.bin`.
        num_delay_profiles: Optional profile count from `delays.bin` used to
            verify every non-sentinel `trip_delay_profile_id` is in range.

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
        if mode not in _VALID_ROUTE_MODES:
            raise ValueError(
                f"Invalid LCMT route_mode[{route_idx}]={mode}: expected 0..=4"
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
    for idx in range(num_stops):
        start = stop_name_offsets[idx]
        end = stop_name_offsets[idx + 1]
        try:
            bytes(stop_names_bytes[start:end]).decode("utf-8")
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
    )


def validate_snapshot_dir(snapshot_dir: Path) -> ValidatedSnapshot:
    """Validate all five required artefacts in a snapshot directory.

    Checks file presence, parses and validates `timetable.bin` (LCMT v1),
    `delays.bin` (LCMD v1), `h3_walks.bin` (LCMW v1), `rents.bin` (LCMR v1/v2),
    and `manifest.json` (Schema v1), and verifies cross-file consistency:
      - `walks.num_stations <= timetable.num_stops`
      - `manifest.stations == walks.num_stations`
      - `manifest.hexes == len(walks.hex_h3_indices)`
      - `manifest.delay_profiles == delays.num_profiles`
      - Every `trip_delay_profile_id` in `timetable.bin` exists in `delays.bin`

    Args:
        snapshot_dir: Directory containing the five snapshot files.

    Returns:
        ValidatedSnapshot summary with per-file byte sizes and SHA-256 digests.

    Raises:
        ValueError: If any file is missing, invalid, or cross-file counts
            disagree.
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
        "(weekday morning, evening & late Saturday)"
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
    """Ensure a required input file exists and is not a directory."""
    if not path.exists():
        raise ValueError(f"{label} does not exist: {path}")
    if path.is_dir():
        raise ValueError(f"{label} is a directory, expected a file: {path}")


def build_snapshot(
    *,
    out_dir: Path,
    stop_times_path: Path | None = None,
    tfl_archive_path: Path | None = None,
    weekday: date | None = None,
    saturday: date | None = None,
    ejt_path: Path | None = None,
    tfl_service_status_path: Path | None = None,
    tfl_operated_path: Path | None = None,
    tfl_statuses_path: Path | None = None,
    tfl_arrivals_path: Path | None = None,
    osm_path: Path | None = None,
    walks_bin_path: Path | None = None,
    postcodes_path: Path | None = None,
    ons_rents_path: Path | None = None,
    ppd_path: Path | None = None,
    rents_bin_path: Path | None = None,
    snapshot_id: str | None = None,
    modes: Sequence[str] | None = None,
    coverage_note: str | None = None,
    sources: Mapping[str, str] | None = None,
    built_at_utc: datetime | None = None,
) -> ValidatedSnapshot:
    """Orchestrate building a complete self-contained v1 snapshot directory.

    Stages all intermediate files and final artefacts (`timetable.bin`,
    `delays.bin`, `h3_walks.bin`, `rents.bin`, `manifest.json`) in a temporary
    directory inside `out_dir`, validates the complete bundle, and atomically
    replaces the five output files so partial builds never corrupt `out_dir`.

    Manifest count semantics:
      - `stations`: distinct physical stations parsed from `h3_walks.bin`
        (`walks.num_stations`), matching entrance stops `0..stations-1` in
        `timetable.bin`.
      - `hexes`: unique H3 Res-9 cells parsed from `h3_walks.bin`
        (`len(walks.hex_h3_indices)`).
      - `delayProfiles`: number of delay profiles parsed from `delays.bin`.

    Args:
        out_dir: Destination directory for the five snapshot artefacts.
        stop_times_path: Pre-built stop-times Parquet from `tfl timetable`.
        tfl_archive_path: TfL TransXChange zip archive (mutually exclusive with
            `stop_times_path`; requires `weekday` and `saturday`).
        weekday: Ordinary weekday date for `tfl_archive_path`.
        saturday: Ordinary Saturday date for `tfl_archive_path`.
        ejt_path: Optional TfL EJT CSV/Parquet table for `delays.bin`.
        tfl_service_status_path: Optional TfL Trains Service Status Messages
            CSV/Parquet file or directory for `delays.bin`.
        tfl_operated_path: Optional TfL Service Operated % CSV/Parquet table
            for `delays.bin`.
        tfl_statuses_path: Optional live TfL statuses Parquet file or dir.
        tfl_arrivals_path: Optional live TfL arrivals Parquet file or dir.
        osm_path: OSM PBF/XML file for building `h3_walks.bin` (mutually
            exclusive with `walks_bin_path`).
        walks_bin_path: Pre-built `h3_walks.bin` to copy and validate.
        postcodes_path: Optional postcode lookup for building `rents.bin`.
        ons_rents_path: Optional ONS private rents table for `rents.bin`.
        ppd_path: Optional Land Registry PPD table for `rents.bin`.
        rents_bin_path: Pre-built `rents.bin` to copy and validate (mutually
            exclusive with `postcodes_path`/`ons_rents_path`/`ppd_path`).
        snapshot_id: Optional safe version slug; defaults to UTC `YYYY-MM-DD`.
        modes: Optional transit mode labels; derived from built routes if None.
        coverage_note: Optional human-readable manifest coverage summary.
        sources: Optional provenance key/value mapping for `manifest.json`.
        built_at_utc: Optional build timestamp (defaults to current UTC time).

    Returns:
        ValidatedSnapshot summary of the final files in `out_dir`.

    Raises:
        ValueError: If options are invalid, conflicting, or any artefact fails
            validation.
    """
    # Validate mutually exclusive timetable inputs.
    if (stop_times_path is None) == (tfl_archive_path is None):
        raise ValueError(
            "Provide exactly one of --stop-times or --tfl-archive for timetable input"
        )
    if tfl_archive_path is not None:
        if weekday is None or saturday is None:
            raise ValueError(
                "--tfl-archive requires both --weekday and --saturday (YYYY-MM-DD)"
            )
    elif weekday is not None or saturday is not None:
        raise ValueError("--weekday and --saturday can only be used with --tfl-archive")

    # Validate mutually exclusive walks inputs.
    if (osm_path is None) == (walks_bin_path is None):
        raise ValueError(
            "Provide exactly one of --osm or --walks-bin for walking-shed input"
        )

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

    target_outputs = [out_dir / filename for filename in SNAPSHOT_FILES]
    for target in target_outputs:
        if target.is_dir():
            raise ValueError(f"Output path is a directory: {target}")

    single_file_inputs: list[tuple[str, Path]] = []
    for label, path in (
        ("--stop-times", stop_times_path),
        ("--tfl-archive", tfl_archive_path),
        ("--ejt", ejt_path),
        ("--tfl-operated", tfl_operated_path),
        ("--osm", osm_path),
        ("--walks-bin", walks_bin_path),
        ("--postcodes", postcodes_path),
        ("--ons-rents", ons_rents_path),
        ("--ppd", ppd_path),
        ("--rents-bin", rents_bin_path),
    ):
        if path is not None:
            _require_input_file(path, label)
            single_file_inputs.append((label, path))

    if tfl_service_status_path is not None:
        resolved_status_files = _resolve_tabular_files(
            tfl_service_status_path, label="--tfl-service-status"
        )
        single_file_inputs.extend(
            ("--tfl-service-status", path) for path in resolved_status_files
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
        staged_rents = stage_dir / "rents.bin"
        staged_manifest = stage_dir / SNAPSHOT_MANIFEST_FILE

        # 1. Build or emit 0-profile delays.bin.
        has_delay_inputs = any(
            p is not None
            for p in (
                ejt_path,
                tfl_service_status_path,
                tfl_operated_path,
                tfl_statuses_path,
                tfl_arrivals_path,
            )
        )
        delay_profile_map: dict[tuple[str, int], int] | None = None
        if has_delay_inputs:
            delays_result = build_tfl_delays(
                out_path=staged_delays,
                ejt_path=ejt_path,
                tfl_service_status_path=tfl_service_status_path,
                tfl_operated_path=tfl_operated_path,
                tfl_statuses_path=tfl_statuses_path,
                tfl_arrivals_path=tfl_arrivals_path,
            )
            delay_profile_map = {
                (profile.line, profile.window_mask): idx
                for idx, profile in enumerate(delays_result.profiles)
            }
        else:
            staged_delays.write_bytes(serialize_delays(()))
        parsed_delays = parse_delays_binary(staged_delays.read_bytes())

        # 2. Load stop times and build timetable.bin + intermediate stations.
        if stop_times_path is not None:
            stop_times = pl.read_parquet(stop_times_path)
        else:
            assert tfl_archive_path is not None
            assert weekday is not None
            assert saturday is not None
            stop_times = build_tfl_stop_times(
                tfl_archive_path,
                weekday=weekday,
                saturday=saturday,
            )
        timetable_bytes, stations_df = build_timetable(
            stop_times,
            delay_profiles=delay_profile_map,
        )
        staged_timetable.write_bytes(timetable_bytes)
        stations_df.write_parquet(staged_stations)
        timetable_header = parse_timetable_binary(
            timetable_bytes,
            num_delay_profiles=parsed_delays.num_profiles,
        )

        # 3. Build or copy and validate h3_walks.bin.
        if osm_path is not None:
            walks_result = build_walks(
                osm_path=osm_path,
                stations_path=staged_stations,
                out_path=staged_walks,
            )
            walks_table = walks_result.table
        else:
            assert walks_bin_path is not None
            shutil.copyfile(walks_bin_path, staged_walks)
            walks_table = read_walks_bin(staged_walks)
            if walks_table.num_stations > timetable_header.num_stops:
                raise ValueError(
                    f"Pre-built walks station count ({walks_table.num_stations}) "
                    f"exceeds timetable stop count ({timetable_header.num_stops})"
                )

        # 4. Build, copy, or emit 0-hex rents.bin.
        if postcodes_path is not None:
            rents_result = build_rents_snapshot(
                postcodes_path=postcodes_path,
                out_path=staged_rents,
                ons_rents_path=ons_rents_path,
                ppd_path=ppd_path,
                hex_filter_path=staged_walks,
            )
            rent_hexes = rents_result.total_hexes
        elif rents_bin_path is not None:
            shutil.copyfile(rents_bin_path, staged_rents)
            rent_hexes = read_rents_bin(staged_rents).height
        else:
            write_rents_bin(pl.DataFrame(schema=RENTS_SCHEMA), staged_rents)
            rent_hexes = 0

        # 5. Build manifest.json from counts parsed from written binaries.
        resolved_modes = _derive_modes(timetable_header.route_modes, modes)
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
            sources=cleaned_sources,
        )
        staged_manifest.write_text(
            json.dumps(manifest.to_dict(), indent=2) + "\n",
            encoding="utf-8",
        )

        # Validate the staged bundle completely before touching out_dir.
        staged_validated = validate_snapshot_dir(stage_dir)

        # Replace binary assets before manifest.json.
        for filename in SNAPSHOT_FILES:
            os.replace(stage_dir / filename, out_dir / filename)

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
    )


def _content_type_for_file(filename: str) -> str:
    """Return the HTTP Content-Type header for a snapshot artefact filename."""
    if filename == SNAPSHOT_MANIFEST_FILE:
        return MANIFEST_CONTENT_TYPE
    return BINARY_CONTENT_TYPE


def _build_upload_plan(
    validated: ValidatedSnapshot,
    *,
    prefix: str,
    update_latest: bool,
) -> tuple[PlannedUpload, ...]:
    """Construct the ordered R2 upload plan (binaries before manifest.json)."""
    clean_prefix = _normalize_prefix(prefix)
    snapshot_id = validated.manifest.snapshot_id
    if update_latest and snapshot_id == "latest":
        raise ValueError(
            "snapshotId cannot be 'latest' when --update-latest is enabled"
        )

    targets: list[tuple[str, str]] = [
        (f"{clean_prefix}/{snapshot_id}", IMMUTABLE_CACHE_CONTROL)
    ]
    if update_latest:
        targets.append((f"{clean_prefix}/latest", LATEST_CACHE_CONTROL))

    plan: list[PlannedUpload] = []
    for base_key, cache_control in targets:
        for filename in SNAPSHOT_FILES:
            info = validated.files[filename]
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

    Uploads the four binary assets before `manifest.json` and verifies each
    object's remote byte length immediately via `head_content_length` so
    readers never observe a manifest pointing at missing or truncated binaries.

    Args:
        snapshot_dir: Directory containing the five snapshot artefacts.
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
            file size.
    """
    validated = validate_snapshot_dir(snapshot_dir)
    plan = _build_upload_plan(
        validated,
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
    for item in plan:
        expected_size = item.local_path.stat().st_size
        if expected_size != item.size_bytes:
            raise RuntimeError(
                f"Local file changed during publish for {item.local_path}: "
                f"validated {item.size_bytes} bytes, now {expected_size} bytes"
            )
        active_store.upload_file(
            item.local_path,
            item.key,
            content_type=item.content_type,
            cache_control=item.cache_control,
        )
        remote_size = active_store.head_content_length(item.key)
        if remote_size != expected_size:
            raise RuntimeError(
                f"Uploaded size mismatch for {item.key}: "
                f"expected {expected_size} bytes, got {remote_size} bytes"
            )

    return SnapshotPublishResult(
        snapshot=validated,
        uploads=plan,
        dry_run=False,
    )


def _print_subparser_help(parser: argparse.ArgumentParser) -> int:
    """Print help for a subcommand group invoked without an action."""
    parser.print_help()
    return 0


class _OptionalDelayPaths(TypedDict, total=False):
    """Optional TfL performance delay inputs forwarded when set on CLI."""

    tfl_service_status_path: Path
    tfl_operated_path: Path


def _run_snapshot_build(args: argparse.Namespace) -> int:
    """Execute the `commute-etl snapshot build` CLI subcommand.

    Args:
        args: Parsed argparse namespace for `snapshot build`.

    Returns:
        Exit status code (0 on success, 2 on input or validation error).
    """
    try:
        parsed_sources = _parse_source_pairs(args.source)
        extra_delay_paths: _OptionalDelayPaths = {}
        if args.tfl_service_status is not None:
            extra_delay_paths["tfl_service_status_path"] = args.tfl_service_status
        if args.tfl_operated is not None:
            extra_delay_paths["tfl_operated_path"] = args.tfl_operated
        result = build_snapshot(
            out_dir=args.out_dir,
            stop_times_path=args.stop_times,
            tfl_archive_path=args.tfl_archive,
            weekday=args.weekday,
            saturday=args.saturday,
            ejt_path=args.ejt,
            tfl_statuses_path=args.tfl_statuses,
            tfl_arrivals_path=args.tfl_arrivals,
            osm_path=args.osm,
            walks_bin_path=args.walks_bin,
            postcodes_path=args.postcodes,
            ons_rents_path=args.ons_rents,
            ppd_path=args.ppd,
            rents_bin_path=args.rents_bin,
            snapshot_id=args.snapshot_id,
            modes=args.modes,
            coverage_note=args.coverage_note,
            sources=parsed_sources,
            **extra_delay_paths,
        )
    except (ValueError, OSError, zipfile.BadZipFile, pl.exceptions.PolarsError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    print(
        f"Built snapshot {result.manifest.snapshot_id} -> {result.snapshot_dir}: "
        f"{result.manifest.stations} stations, {result.manifest.hexes} hexes, "
        f"{result.manifest.delay_profiles} delay profiles, "
        f"{result.rents_num_hexes} rent hexes ({result.total_bytes} bytes total)"
    )
    for filename in SNAPSHOT_FILES:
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
            "delays.bin, h3_walks.bin, rents.bin, manifest.json) and publish "
            "them to Cloudflare R2."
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
            "Build timetable.bin, delays.bin, h3_walks.bin, rents.bin, and "
            "manifest.json in one validated snapshot directory."
        ),
    )
    timetable_group = build_parser.add_mutually_exclusive_group(required=True)
    timetable_group.add_argument(
        "--stop-times",
        type=Path,
        default=None,
        help="Pre-built stop-times Parquet from `commute-etl tfl timetable`.",
    )
    timetable_group.add_argument(
        "--tfl-archive",
        type=Path,
        default=None,
        help="TfL journey-planner-timetables.zip archive.",
    )
    build_parser.add_argument(
        "--weekday",
        type=_parse_iso_date,
        default=None,
        help="Ordinary weekday date (YYYY-MM-DD) when using --tfl-archive.",
    )
    build_parser.add_argument(
        "--saturday",
        type=_parse_iso_date,
        default=None,
        help="Ordinary Saturday date (YYYY-MM-DD) when using --tfl-archive.",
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

    walks_group = build_parser.add_mutually_exclusive_group(required=True)
    walks_group.add_argument(
        "--osm",
        type=Path,
        default=None,
        help="OSM PBF or XML file for building h3_walks.bin.",
    )
    walks_group.add_argument(
        "--walks-bin",
        type=Path,
        default=None,
        help="Pre-built h3_walks.bin (LCMW v1) to copy and validate.",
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
        help="Pre-built rents.bin (LCMR v1/v2) to copy and validate.",
    )

    build_parser.add_argument(
        "--out-dir",
        type=Path,
        required=True,
        help="Output directory for the five snapshot files.",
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
            "Validate all five snapshot files and upload them to Cloudflare R2 "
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
        help="Also publish all five files to <prefix>/latest/ with short cache.",
    )
    publish_parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Validate and print planned R2 uploads without uploading.",
    )
    publish_parser.set_defaults(handler=_run_snapshot_publish)
