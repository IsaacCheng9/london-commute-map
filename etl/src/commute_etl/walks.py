"""OSM footpath graph extraction and H3 Resolution-9 walking-shed ETL."""

import argparse
import heapq
import math
import os
import struct
import sys
import tempfile
import unicodedata
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import h3
import osmium
import polars as pl

WALKS_MAGIC = b"LCMW"
WALKS_VERSION = 1
WALKS_FLAGS = 0
WALKS_HEADER_STRUCT = struct.Struct("<4sHHIII")

H3_RESOLUTION = 9
MAX_HEXES = 65535
MAX_STATION_ID = 65535
MAX_WALK_MINS_LIMIT = 20
_MAX_U32 = 0xFFFF_FFFF
_MAX_U64 = 0xFFFF_FFFF_FFFF_FFFF
_EARTH_RADIUS_M = 6_371_008.8

DEFAULT_MAX_WALK_MINS = 20
DEFAULT_WALK_SPEED_KMH = 4.8
DEFAULT_STEPS_PENALTY = 1.25
DEFAULT_MAX_SNAP_M = 300.0

WALKABLE_HIGHWAYS: frozenset[str] = frozenset(
    {
        "footway",
        "pedestrian",
        "path",
        "steps",
        "living_street",
        "residential",
        "unclassified",
        "tertiary",
        "tertiary_link",
        "secondary",
        "secondary_link",
        "primary",
        "primary_link",
        "service",
        "track",
        "bridleway",
        "cycleway",
        "corridor",
    }
)

RESTRICTED_HIGHWAYS: frozenset[str] = frozenset(
    {
        "motorway",
        "motorway_link",
        "trunk",
        "trunk_link",
    }
)

_FORBIDDEN_ACCESS_VALUES: frozenset[str] = frozenset({"no", "private"})
_PERMITTED_FOOT_VALUES: frozenset[str] = frozenset({"yes", "designated", "permissive"})
_RESTRICTED_FOOT_ALLOW_VALUES: frozenset[str] = frozenset(
    {"yes", "designated", "sidewalk"}
)
_WALKABLE_SIDEWALK_VALUES: frozenset[str] = frozenset({"yes", "both", "left", "right"})

WALKS_PARQUET_SCHEMA: dict[str, pl.DataType] = {
    "station_id": pl.UInt16(),
    "hex_h3": pl.UInt64(),
    "walk_mins": pl.UInt8(),
}


@dataclass(frozen=True, slots=True)
class Station:
    """Station coordinate record used as a walking-shed origin."""

    station_id: int
    lat: float
    lon: float
    name: str | None = None


@dataclass(frozen=True, slots=True)
class WalkGraph:
    """Undirected pedestrian graph extracted from OSM ways.

    Attributes:
        coords: Mapping of OSM node ID to (lat, lon) in WGS84 degrees.
        adj: Undirected adjacency list mapping OSM node ID to a list of
            (neighbor_node_id, walk_seconds) pairs.
        ways_parsed: Count of walkable OSM ways contributing edges.
    """

    coords: dict[int, tuple[float, float]]
    adj: dict[int, list[tuple[int, float]]]
    ways_parsed: int


@dataclass(frozen=True, slots=True)
class WalksTable:
    """In-memory representation of an LCMW v1 station-to-H3 walking table.

    Attributes:
        hex_h3_indices: Strictly ascending unique H3 Resolution-9 integer
            indices (length <= 65535). Dense hex_id is 0..num_hexes.
        station_edge_offsets: CSR offsets into edge_hex_ids and edge_walk_mins
            of length num_stations + 1, starting at 0 and ending at num_edges.
        edge_hex_ids: Dense u16 hex_id targets sorted ascending within each
            station's CSR slice.
        edge_walk_mins: Whole walking minutes (0..=20) per edge.
    """

    hex_h3_indices: tuple[int, ...]
    station_edge_offsets: tuple[int, ...]
    edge_hex_ids: tuple[int, ...]
    edge_walk_mins: tuple[int, ...]

    @property
    def num_hexes(self) -> int:
        """Return the number of unique H3 Resolution-9 cells."""
        return len(self.hex_h3_indices)

    @property
    def num_stations(self) -> int:
        """Return the number of stations represented in the CSR offsets."""
        return max(0, len(self.station_edge_offsets) - 1)

    @property
    def num_edges(self) -> int:
        """Return the total number of (station, hex) walking edges."""
        return len(self.edge_hex_ids)

    def station_edges(self, station_id: int) -> list[tuple[int, int]]:
        """Return (hex_h3, walk_mins) pairs for a single station.

        Args:
            station_id: Zero-based station index.

        Returns:
            List of (h3_int, walk_mins) pairs ordered by ascending hex_id.

        Raises:
            IndexError: If station_id is outside 0..num_stations.
        """
        if station_id < 0 or station_id >= self.num_stations:
            raise IndexError(
                f"station_id {station_id} out of range 0..{self.num_stations}"
            )
        start = self.station_edge_offsets[station_id]
        end = self.station_edge_offsets[station_id + 1]
        return [
            (self.hex_h3_indices[self.edge_hex_ids[i]], self.edge_walk_mins[i])
            for i in range(start, end)
        ]

    def to_dataframe(self) -> pl.DataFrame:
        """Convert the CSR walking table into a flat Polars DataFrame.

        Returns:
            DataFrame with columns (station_id, hex_h3, walk_mins).
        """
        station_ids: list[int] = []
        hex_h3s: list[int] = []
        walk_mins: list[int] = []
        for sid in range(self.num_stations):
            start = self.station_edge_offsets[sid]
            end = self.station_edge_offsets[sid + 1]
            for idx in range(start, end):
                station_ids.append(sid)
                hex_h3s.append(self.hex_h3_indices[self.edge_hex_ids[idx]])
                walk_mins.append(self.edge_walk_mins[idx])
        if not station_ids:
            return pl.DataFrame(schema=WALKS_PARQUET_SCHEMA)
        return pl.DataFrame(
            {
                "station_id": station_ids,
                "hex_h3": hex_h3s,
                "walk_mins": walk_mins,
            },
            schema=WALKS_PARQUET_SCHEMA,
        )


@dataclass(frozen=True, slots=True)
class WalksComputeResult:
    """Result of computing H3 walking sheds for a set of stations."""

    table: WalksTable
    snapped_stations: int
    unsnapped_stations: int


@dataclass(frozen=True, slots=True)
class WalksBuildResult:
    """End-to-end summary of building and persisting an h3_walks.bin file."""

    table: WalksTable
    out_path: Path
    bytes_written: int
    parquet_path: Path | None
    graph_nodes: int
    graph_ways: int
    snapped_stations: int
    unsnapped_stations: int


def _validate_parameters(
    *,
    max_walk_mins: int = DEFAULT_MAX_WALK_MINS,
    walk_speed_kmh: float = DEFAULT_WALK_SPEED_KMH,
    max_snap_m: float = DEFAULT_MAX_SNAP_M,
    steps_penalty: float = DEFAULT_STEPS_PENALTY,
) -> None:
    """Validate walking-shed build parameters before parsing OSM data.

    Args:
        max_walk_mins: Maximum walking cutoff in minutes (0..=20).
        walk_speed_kmh: Pedestrian walking speed in km/h (> 0).
        max_snap_m: Maximum station-to-graph snap radius in metres (>= 0).
        steps_penalty: Multiplicative cost penalty on highway=steps (>= 1).

    Raises:
        ValueError: If any parameter is out of its valid domain.
    """
    if (
        isinstance(max_walk_mins, bool)
        or not isinstance(max_walk_mins, int)
        or max_walk_mins < 0
        or max_walk_mins > MAX_WALK_MINS_LIMIT
    ):
        raise ValueError(
            f"max_walk_mins must be an integer in 0..={MAX_WALK_MINS_LIMIT}, "
            f"got {max_walk_mins!r}"
        )
    if not math.isfinite(walk_speed_kmh) or walk_speed_kmh <= 0.0:
        raise ValueError(
            f"walk_speed_kmh must be a positive finite number, got {walk_speed_kmh!r}"
        )
    if not math.isfinite(max_snap_m) or max_snap_m < 0.0:
        raise ValueError(
            f"max_snap_m must be a non-negative finite number, got {max_snap_m!r}"
        )
    if not math.isfinite(steps_penalty) or steps_penalty < 1.0:
        raise ValueError(
            f"steps_penalty must be a finite number >= 1.0, got {steps_penalty!r}"
        )


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Compute great-circle distance in metres between two WGS84 points.

    Args:
        lat1: Latitude of first point in degrees.
        lon1: Longitude of first point in degrees.
        lat2: Latitude of second point in degrees.
        lon2: Longitude of second point in degrees.

    Returns:
        Geodesic distance in metres.
    """
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dphi = phi2 - phi1
    dlambda = math.radians(lon2 - lon1)
    sin_dphi = math.sin(dphi * 0.5)
    sin_dlambda = math.sin(dlambda * 0.5)
    a = (
        sin_dphi * sin_dphi
        + math.cos(phi1) * math.cos(phi2) * sin_dlambda * sin_dlambda
    )
    return 2.0 * _EARTH_RADIUS_M * math.asin(min(1.0, math.sqrt(a)))


def is_walkable_way(tags: Mapping[str, str] | Any) -> bool:
    """Return True if OSM way tags describe a pedestrian-accessible way.

    Excludes ways with foot=no/private, ways with access=no/private unless
    foot=yes/designated/permissive, and motorway/trunk classes unless explicit
    foot=yes/designated/sidewalk or a walkable sidewalk tag is present.

    Args:
        tags: Mapping or osmium TagList supporting .get(key).

    Returns:
        True when pedestrians may traverse the way, False otherwise.
    """
    highway = tags.get("highway")
    if highway is None:
        return False

    foot = tags.get("foot")
    if foot in _FORBIDDEN_ACCESS_VALUES:
        return False

    access = tags.get("access")
    if access in _FORBIDDEN_ACCESS_VALUES and foot not in _PERMITTED_FOOT_VALUES:
        return False

    if highway in RESTRICTED_HIGHWAYS:
        sidewalk = tags.get("sidewalk")
        return (
            foot in _RESTRICTED_FOOT_ALLOW_VALUES
            or sidewalk in _WALKABLE_SIDEWALK_VALUES
        )

    return highway in WALKABLE_HIGHWAYS


class _WalkGraphHandler(osmium.SimpleHandler):
    """Extract undirected pedestrian graph edges from one or more OSM files."""

    def __init__(
        self,
        walk_speed_mps: float,
        steps_penalty: float,
        *,
        deduplicate_ways: bool = False,
    ) -> None:
        super().__init__()
        self._walk_speed_mps = walk_speed_mps
        self._steps_penalty = steps_penalty
        self._seen_way_ids: set[int] | None = set() if deduplicate_ways else None
        self.coords: dict[int, tuple[float, float]] = {}
        self.adj: dict[int, list[tuple[int, float]]] = {}
        self.ways_parsed = 0

    def _add_edge(self, u: int, v: int, walk_s: float) -> bool:
        """Insert or improve undirected edge (u, v) without duplicating it.

        Returns True when a new edge is inserted or an existing edge's weight
        is strictly reduced, and False when an equal or faster edge already
        exists.
        """
        adj_u = self.adj.get(u)
        adj_v = self.adj.get(v)
        if adj_u is None:
            self.adj[u] = [(v, walk_s)]
            if adj_v is None:
                self.adj[v] = [(u, walk_s)]
            else:
                adj_v.append((u, walk_s))
            return True
        if adj_v is None:
            adj_u.append((v, walk_s))
            self.adj[v] = [(u, walk_s)]
            return True

        # Both endpoints already exist; scan the shorter adjacency list to
        # deduplicate overlapping extracts or parallel ways with zero extra
        # edge-set memory overhead.
        if len(adj_u) <= len(adj_v):
            short_adj, target_nbr, other_adj, other_nbr = adj_u, v, adj_v, u
        else:
            short_adj, target_nbr, other_adj, other_nbr = adj_v, u, adj_u, v

        for idx, (nbr, existing_s) in enumerate(short_adj):
            if nbr == target_nbr:
                if walk_s < existing_s:
                    short_adj[idx] = (target_nbr, walk_s)
                    for other_idx, (o_nbr, _) in enumerate(other_adj):
                        if o_nbr == other_nbr:
                            other_adj[other_idx] = (other_nbr, walk_s)
                            break
                    return True
                return False

        adj_u.append((v, walk_s))
        adj_v.append((u, walk_s))
        return True

    def way(self, w: Any) -> None:
        """Process one OSM way and add walkable consecutive node edges."""
        if not is_walkable_way(w.tags):
            return

        highway = w.tags.get("highway")
        multiplier = self._steps_penalty if highway == "steps" else 1.0
        added_edge = False

        prev_ref: int | None = None
        prev_lat = 0.0
        prev_lon = 0.0
        for node in w.nodes:
            if not node.location.valid():
                # Break chain so missing nodes do not add shortcut edges.
                prev_ref = None
                continue
            ref = int(node.ref)
            lat = float(node.location.lat)
            lon = float(node.location.lon)
            if prev_ref is not None and ref != prev_ref:
                dist_m = haversine_m(prev_lat, prev_lon, lat, lon)
                walk_s = (dist_m / self._walk_speed_mps) * multiplier
                if self._add_edge(prev_ref, ref, walk_s):
                    if prev_ref not in self.coords:
                        self.coords[prev_ref] = (prev_lat, prev_lon)
                    if ref not in self.coords:
                        self.coords[ref] = (lat, lon)
                    added_edge = True
            prev_ref = ref
            prev_lat = lat
            prev_lon = lon

        if added_edge:
            if self._seen_way_ids is None:
                self.ways_parsed += 1
            else:
                way_id = int(w.id)
                if way_id not in self._seen_way_ids:
                    self._seen_way_ids.add(way_id)
                    self.ways_parsed += 1


def _is_same_file(left: Path, right: Path) -> bool:
    """Return True if two paths name the same file, even before it exists.

    Compare file identity when both paths exist. When neither exists, compare
    their names ignoring case and Unicode normalisation, then their parents,
    because the filesystem may treat such names as aliases.

    Args:
        left: First path to compare.
        right: Second path to compare.

    Returns:
        True if writing to one path would replace the other.
    """
    left, right = left.resolve(), right.resolve()
    if left.exists() and right.exists():
        return left.samefile(right)
    if left.exists() or right.exists():
        return False
    left_name, right_name = (
        unicodedata.normalize("NFC", path.name.casefold()) for path in (left, right)
    )
    return left_name == right_name and _is_same_file(left.parent, right.parent)


def _normalize_osm_paths(osm_path: Path | Sequence[Path]) -> tuple[Path, ...]:
    """Validate and deduplicate one or more OSM input file paths.

    Preserves first-seen order and collapses duplicate references to the same
    underlying file (including symlinks, hardlinks, and relative path aliases).

    Args:
        osm_path: Single OSM file path or non-empty sequence of OSM file paths.

    Returns:
        Non-empty tuple of validated, deduplicated OSM file paths.

    Raises:
        TypeError: If osm_path is a string/bytes or contains non-Path entries.
        FileNotFoundError: If any OSM path does not exist.
        ValueError: If osm_path is empty, or any path is a directory or not a
            regular file.
    """
    if isinstance(osm_path, Path):
        candidates: tuple[Path, ...] = (osm_path,)
    elif isinstance(osm_path, (str, bytes)):
        raise TypeError("osm_path must be a Path or sequence of Path objects")
    else:
        candidates = tuple(osm_path)
        if not candidates:
            raise ValueError("At least one OSM file path is required")
        for item in candidates:
            if not isinstance(item, Path):
                raise TypeError(
                    f"OSM path entries must be Path objects, got {type(item).__name__}"
                )

    unique_paths: list[Path] = []
    seen_file_ids: set[tuple[int, int]] = set()
    for path in candidates:
        if not path.exists():
            raise FileNotFoundError(f"OSM file not found: {path}")
        if path.is_dir():
            raise ValueError(f"OSM path is a directory, expected a file: {path}")
        if not path.is_file():
            raise ValueError(f"OSM path is not a regular file: {path}")
        stat_result = path.stat()
        file_id = (stat_result.st_dev, stat_result.st_ino)
        if file_id not in seen_file_ids:
            seen_file_ids.add(file_id)
            unique_paths.append(path)

    return tuple(unique_paths)


def extract_walk_graph(
    osm_path: Path | Sequence[Path],
    *,
    walk_speed_kmh: float = DEFAULT_WALK_SPEED_KMH,
    steps_penalty: float = DEFAULT_STEPS_PENALTY,
) -> WalkGraph:
    """Extract a pedestrian routing graph from one or more OSM files.

    When multiple extracts are provided, duplicate references to the same
    underlying file are collapsed in first-seen order, OSM nodes are
    deduplicated by node ID, and undirected edges across overlapping extract
    borders are deduplicated while retaining the minimum walk time.

    Args:
        osm_path: Path to an .osm.pbf or .osm XML file, or a non-empty
            sequence of paths to merge into one graph.
        walk_speed_kmh: Walking speed in km/h (default 4.8).
        steps_penalty: Time multiplier applied to highway=steps ways.

    Returns:
        Undirected WalkGraph with node coordinates and weighted edge lists.

    Raises:
        TypeError: If osm_path is not a Path or sequence of Paths.
        FileNotFoundError: If any OSM file does not exist.
        ValueError: If osm_path is empty, contains a directory or non-regular
            file, or walk_speed_kmh/steps_penalty is invalid.
    """
    _validate_parameters(
        walk_speed_kmh=walk_speed_kmh,
        steps_penalty=steps_penalty,
    )
    osm_paths = _normalize_osm_paths(osm_path)

    walk_speed_mps = walk_speed_kmh * (1000.0 / 3600.0)
    handler = _WalkGraphHandler(
        walk_speed_mps=walk_speed_mps,
        steps_penalty=steps_penalty,
        deduplicate_ways=len(osm_paths) > 1,
    )
    for path in osm_paths:
        handler.apply_file(str(path), locations=True)
    return WalkGraph(
        coords=handler.coords,
        adj=handler.adj,
        ways_parsed=handler.ways_parsed,
    )


def load_stations(path: Path) -> list[Station]:
    """Load and validate stations from a CSV or Parquet file.

    Requires columns station_id (contiguous integers 0..N-1 within u16 bounds),
    lat (finite float in -90..90), and lon (finite float in -180..180), plus an
    optional name column.

    Args:
        path: Path to a .csv or .parquet stations file.

    Returns:
        List of Station records sorted by ascending station_id.

    Raises:
        FileNotFoundError: If path does not exist.
        ValueError: If the file extension, schema, or station values are
            invalid.
    """
    if not path.is_file():
        raise FileNotFoundError(f"Stations file not found: {path}")

    suffix = path.suffix.lower()
    if suffix == ".csv":
        try:
            df = pl.read_csv(path)
        except pl.exceptions.NoDataError as exc:
            raise ValueError("Stations file is empty") from exc
    elif suffix in {".parquet", ".pq"}:
        df = pl.read_parquet(path)
    else:
        raise ValueError(
            f"Unsupported stations file format {path.suffix!r}: "
            "expected .csv or .parquet"
        )

    required = {"station_id", "lat", "lon"}
    missing = required - set(df.columns)
    if missing:
        raise ValueError(f"Stations table missing required columns: {sorted(missing)}")

    if df.height == 0:
        return []

    if not df.schema["station_id"].is_integer():
        raise ValueError(
            f"station_id column must be an integer type, got {df.schema['station_id']}"
        )
    if not df.schema["lat"].is_numeric() or not df.schema["lon"].is_numeric():
        raise ValueError("lat and lon columns must be numeric types")

    has_name = "name" in df.columns
    stations: list[Station] = []
    seen_ids: set[int] = set()
    for row in df.iter_rows(named=True):
        raw_sid = row["station_id"]
        raw_lat = row["lat"]
        raw_lon = row["lon"]
        if raw_sid is None or raw_lat is None or raw_lon is None:
            raise ValueError("Stations table contains null station_id, lat, or lon")

        sid = int(raw_sid)
        if sid < 0 or sid > MAX_STATION_ID:
            raise ValueError(
                f"station_id {sid} out of valid u16 range 0..={MAX_STATION_ID}"
            )
        if sid in seen_ids:
            raise ValueError(f"Duplicate station_id {sid} in stations table")
        seen_ids.add(sid)

        lat = float(raw_lat)
        lon = float(raw_lon)
        if not math.isfinite(lat) or lat < -90.0 or lat > 90.0:
            raise ValueError(f"Invalid latitude {lat!r} for station_id {sid}")
        if not math.isfinite(lon) or lon < -180.0 or lon > 180.0:
            raise ValueError(f"Invalid longitude {lon!r} for station_id {sid}")

        name = None
        if has_name and row["name"] is not None:
            name = str(row["name"])
        stations.append(Station(station_id=sid, lat=lat, lon=lon, name=name))

    stations.sort(key=lambda s: s.station_id)
    for expected_id, station in enumerate(stations):
        if station.station_id != expected_id:
            raise ValueError(
                "station_id values must be contiguous 0..N-1; "
                f"expected {expected_id}, got {station.station_id}"
            )
    return stations


class _SpatialGridIndex:
    """Lightweight lat/lon bucket index for bounded nearest-node lookup.

    Partitions graph nodes into fixed angular cells so nearest-node snapping
    within max_snap_m runs in O(1) expected time with zero external
    dependencies.
    """

    def __init__(
        self,
        coords: Mapping[int, tuple[float, float]],
        max_snap_m: float,
    ) -> None:
        self._coords = coords
        self._cell_deg = math.degrees(max(max_snap_m, 1.0) / _EARTH_RADIUS_M)
        self._buckets: dict[tuple[int, int], list[int]] = {}
        inv_cell = 1.0 / self._cell_deg
        for node_id, (lat, lon) in coords.items():
            key = (math.floor(lat * inv_cell), math.floor(lon * inv_cell))
            self._buckets.setdefault(key, []).append(node_id)

    def find_nearest(
        self,
        lat: float,
        lon: float,
        max_snap_m: float,
    ) -> tuple[int, float] | None:
        """Find the closest graph node within max_snap_m metres.

        Args:
            lat: Query latitude in degrees.
            lon: Query longitude in degrees.
            max_snap_m: Inclusive maximum geodesic distance in metres.

        Returns:
            Tuple of (node_id, distance_m) for the nearest node, or None if no
            node lies within max_snap_m.
        """
        if not self._buckets:
            return None

        lat_deg_radius = math.degrees(max_snap_m / _EARTH_RADIUS_M)
        max_abs_lat = min(89.99, abs(lat) + lat_deg_radius)
        cos_lat = max(math.cos(math.radians(max_abs_lat)), 1e-6)
        lon_deg_radius = lat_deg_radius / cos_lat

        d_lat = max(1, math.ceil(lat_deg_radius / self._cell_deg))
        d_lon = max(1, math.ceil(lon_deg_radius / self._cell_deg))

        inv_cell = 1.0 / self._cell_deg
        center_lat = math.floor(lat * inv_cell)
        center_lon = math.floor(lon * inv_cell)

        best_node: int | None = None
        best_dist = max_snap_m

        for c_lat in range(center_lat - d_lat, center_lat + d_lat + 1):
            for c_lon in range(center_lon - d_lon, center_lon + d_lon + 1):
                bucket = self._buckets.get((c_lat, c_lon))
                if not bucket:
                    continue
                for node_id in bucket:
                    n_lat, n_lon = self._coords[node_id]
                    dist_m = haversine_m(lat, lon, n_lat, n_lon)
                    if dist_m <= best_dist and (
                        best_node is None
                        or dist_m < best_dist
                        or (dist_m == best_dist and node_id < best_node)
                    ):
                        best_dist = dist_m
                        best_node = node_id

        if best_node is None:
            return None
        return best_node, best_dist


def _dijkstra_bounded(
    adj: Mapping[int, list[tuple[int, float]]],
    start_node: int,
    initial_secs: float,
    max_walk_secs: float,
) -> dict[int, float]:
    """Run single-source Dijkstra pruned strictly at max_walk_secs.

    Args:
        adj: Undirected graph adjacency list with edge weights in seconds.
        start_node: Starting OSM node ID.
        initial_secs: Initial walking seconds to reach start_node from the
            station.
        max_walk_secs: Inclusive maximum walking duration in seconds.

    Returns:
        Mapping of reached node_id to minimum total walking seconds.
    """
    if initial_secs > max_walk_secs:
        return {}

    dist: dict[int, float] = {start_node: initial_secs}
    heap: list[tuple[float, int]] = [(initial_secs, start_node)]
    while heap:
        cur_secs, node = heapq.heappop(heap)
        if cur_secs > dist[node]:
            continue
        for neighbor, weight_s in adj.get(node, ()):
            next_secs = cur_secs + weight_s
            if next_secs <= max_walk_secs and next_secs < dist.get(neighbor, math.inf):
                dist[neighbor] = next_secs
                heapq.heappush(heap, (next_secs, neighbor))
    return dist


def compute_walks_table(
    graph: WalkGraph,
    stations: Sequence[Station],
    *,
    max_walk_mins: int = DEFAULT_MAX_WALK_MINS,
    walk_speed_kmh: float = DEFAULT_WALK_SPEED_KMH,
    max_snap_m: float = DEFAULT_MAX_SNAP_M,
) -> WalksComputeResult:
    """Compute bounded H3 Resolution-9 walking sheds for all stations.

    Snaps each station to the nearest node in graph within max_snap_m, runs
    bounded Dijkstra up to max_walk_mins including the initial snap walk time,
    projects reached nodes onto H3 Resolution-9 cells keeping the minimum walk
    time per (station, hex), and always includes each station's own H3 cell at
    0 minutes.

    Args:
        graph: Undirected pedestrian WalkGraph.
        stations: Sequence of stations with contiguous station_id 0..N-1.
        max_walk_mins: Inclusive walking-time cutoff in minutes (0..=20).
        walk_speed_kmh: Walking speed in km/h used for snap distance timing.
        max_snap_m: Maximum station-to-graph snap distance in metres.

    Returns:
        WalksComputeResult containing the validated WalksTable and snap stats.

    Raises:
        ValueError: If parameters, station ordering, or H3 hex count limits are
            violated.
    """
    _validate_parameters(
        max_walk_mins=max_walk_mins,
        walk_speed_kmh=walk_speed_kmh,
        max_snap_m=max_snap_m,
    )

    ordered_stations = sorted(stations, key=lambda s: s.station_id)
    for expected_id, station in enumerate(ordered_stations):
        if station.station_id != expected_id:
            raise ValueError(
                "station_id values must be contiguous 0..N-1; "
                f"expected {expected_id}, got {station.station_id}"
            )
        if station.station_id > MAX_STATION_ID:
            raise ValueError(
                f"station_id {station.station_id} exceeds u16 limit ({MAX_STATION_ID})"
            )

    walk_speed_mps = walk_speed_kmh * (1000.0 / 3600.0)
    max_walk_secs = max_walk_mins * 60.0
    grid = _SpatialGridIndex(graph.coords, max_snap_m)

    # Cache node_id -> H3 int across stations with overlapping sheds.
    node_h3_cache: dict[int, int] = {}
    per_station_hex_mins: list[dict[int, int]] = []
    all_hexes: set[int] = set()
    snapped_stations = 0
    unsnapped_stations = 0

    for station in ordered_stations:
        station_h3 = h3.str_to_int(
            h3.latlng_to_cell(station.lat, station.lon, H3_RESOLUTION)
        )
        hex_min_secs: dict[int, float] = {station_h3: 0.0}

        snapped = grid.find_nearest(station.lat, station.lon, max_snap_m)
        if snapped is None:
            unsnapped_stations += 1
        else:
            snapped_stations += 1
            snap_node, snap_dist_m = snapped
            snap_secs = snap_dist_m / walk_speed_mps
            reached = _dijkstra_bounded(
                graph.adj,
                snap_node,
                snap_secs,
                max_walk_secs,
            )
            for node_id, secs in reached.items():
                cell_int = node_h3_cache.get(node_id)
                if cell_int is None:
                    n_lat, n_lon = graph.coords[node_id]
                    cell_int = h3.str_to_int(
                        h3.latlng_to_cell(n_lat, n_lon, H3_RESOLUTION)
                    )
                    node_h3_cache[node_id] = cell_int
                prev_secs = hex_min_secs.get(cell_int)
                if prev_secs is None or secs < prev_secs:
                    hex_min_secs[cell_int] = secs

        rounded: dict[int, int] = {
            cell_int: min(max_walk_mins, max(0, round(secs / 60.0)))
            for cell_int, secs in hex_min_secs.items()
        }
        per_station_hex_mins.append(rounded)
        all_hexes.update(rounded)

    if len(all_hexes) > MAX_HEXES:
        raise ValueError(
            f"Unique H3 hex count {len(all_hexes)} exceeds u16 limit ({MAX_HEXES})"
        )

    hex_h3_indices = tuple(sorted(all_hexes))
    hex_to_id = {cell_int: idx for idx, cell_int in enumerate(hex_h3_indices)}

    offsets: list[int] = [0]
    edge_hex_ids: list[int] = []
    edge_walk_mins: list[int] = []
    for station_hexes in per_station_hex_mins:
        pairs = sorted(
            (hex_to_id[cell_int], mins) for cell_int, mins in station_hexes.items()
        )
        for hex_id, mins in pairs:
            edge_hex_ids.append(hex_id)
            edge_walk_mins.append(mins)
        offsets.append(len(edge_hex_ids))

    table = WalksTable(
        hex_h3_indices=hex_h3_indices,
        station_edge_offsets=tuple(offsets),
        edge_hex_ids=tuple(edge_hex_ids),
        edge_walk_mins=tuple(edge_walk_mins),
    )
    validate_walks_table(table)
    return WalksComputeResult(
        table=table,
        snapped_stations=snapped_stations,
        unsnapped_stations=unsnapped_stations,
    )


def validate_walks_table(table: WalksTable) -> None:
    """Validate all LCMW v1 structural, ordering, and range invariants.

    Args:
        table: WalksTable instance to validate.

    Raises:
        ValueError: If any header bound, CSR offset, sorting, or value range
            invariant is violated.
    """
    num_hexes = len(table.hex_h3_indices)
    if num_hexes > MAX_HEXES:
        raise ValueError(
            f"num_hexes {num_hexes} exceeds maximum supported u16 count ({MAX_HEXES})"
        )

    if len(table.station_edge_offsets) == 0:
        raise ValueError("station_edge_offsets must contain at least one element")
    num_stations = len(table.station_edge_offsets) - 1
    if num_stations > _MAX_U32:
        raise ValueError(f"num_stations {num_stations} exceeds u32 maximum")

    num_edges = len(table.edge_hex_ids)
    if num_edges != len(table.edge_walk_mins):
        raise ValueError(
            f"edge_hex_ids length ({num_edges}) does not match "
            f"edge_walk_mins length ({len(table.edge_walk_mins)})"
        )
    if num_edges > _MAX_U32:
        raise ValueError(f"num_edges {num_edges} exceeds u32 maximum")

    prev_h3 = -1
    for idx, h3_int in enumerate(table.hex_h3_indices):
        if h3_int < 0 or h3_int > _MAX_U64:
            raise ValueError(f"hex_h3_indices[{idx}]={h3_int} out of u64 range")
        if h3_int <= prev_h3:
            raise ValueError(
                "hex_h3_indices must be strictly ascending and unique "
                f"(index {idx}: {h3_int} <= {prev_h3})"
            )
        prev_h3 = h3_int

    offsets = table.station_edge_offsets
    if offsets[0] != 0:
        raise ValueError(f"station_edge_offsets[0] must be 0, got {offsets[0]}")
    if offsets[-1] != num_edges:
        raise ValueError(
            f"station_edge_offsets[-1] must equal num_edges ({num_edges}), "
            f"got {offsets[-1]}"
        )

    # Validate monotonicity before slicing edge arrays so every offset lies in
    # 0..=num_edges.
    for s in range(num_stations):
        start = offsets[s]
        end = offsets[s + 1]
        if end < start:
            raise ValueError(
                "station_edge_offsets must be monotonically non-decreasing "
                f"(station {s}: {start} > {end})"
            )

    for s in range(num_stations):
        start = offsets[s]
        end = offsets[s + 1]
        prev_hex_id = -1
        for edge_idx in range(start, end):
            hex_id = table.edge_hex_ids[edge_idx]
            if hex_id < 0 or hex_id >= num_hexes:
                raise ValueError(
                    f"edge_hex_ids[{edge_idx}]={hex_id} out of range 0..{num_hexes}"
                )
            if hex_id <= prev_hex_id:
                raise ValueError(
                    f"edge_hex_ids for station {s} must be strictly ascending "
                    f"(edge {edge_idx}: {hex_id} <= {prev_hex_id})"
                )
            prev_hex_id = hex_id

    for edge_idx, mins in enumerate(table.edge_walk_mins):
        if mins < 0 or mins > MAX_WALK_MINS_LIMIT:
            raise ValueError(
                f"edge_walk_mins[{edge_idx}]={mins} out of range "
                f"0..={MAX_WALK_MINS_LIMIT}"
            )


def serialize_walks_bin(table: WalksTable) -> bytes:
    """Serialize a WalksTable to the exact LCMW v1 binary format.

    Args:
        table: WalksTable to serialize.

    Returns:
        Raw little-endian bytes conforming to the LCMW v1 specification.

    Raises:
        ValueError: If table fails validation.
    """
    validate_walks_table(table)
    num_hexes = table.num_hexes
    num_stations = table.num_stations
    num_edges = table.num_edges

    header = WALKS_HEADER_STRUCT.pack(
        WALKS_MAGIC,
        WALKS_VERSION,
        WALKS_FLAGS,
        num_hexes,
        num_stations,
        num_edges,
    )
    hex_bytes = (
        struct.pack(f"<{num_hexes}Q", *table.hex_h3_indices) if num_hexes else b""
    )
    offset_bytes = struct.pack(
        f"<{num_stations + 1}I",
        *table.station_edge_offsets,
    )
    edge_hex_bytes = (
        struct.pack(f"<{num_edges}H", *table.edge_hex_ids) if num_edges else b""
    )
    edge_min_bytes = bytes(table.edge_walk_mins)
    return b"".join((header, hex_bytes, offset_bytes, edge_hex_bytes, edge_min_bytes))


def deserialize_walks_bin(data: bytes | bytearray | memoryview) -> WalksTable:
    """Parse and validate an LCMW v1 binary payload into a WalksTable.

    Args:
        data: Raw binary bytes of an h3_walks.bin file.

    Returns:
        Validated WalksTable decoded from data.

    Raises:
        ValueError: If header fields, byte length, or body invariants are
            invalid.
    """
    buf = memoryview(data)
    if len(buf) < WALKS_HEADER_STRUCT.size:
        raise ValueError(
            f"Truncated walks binary header: expected at least "
            f"{WALKS_HEADER_STRUCT.size} bytes, got {len(buf)}"
        )

    magic, version, flags, num_hexes, num_stations, num_edges = (
        WALKS_HEADER_STRUCT.unpack_from(buf, 0)
    )
    if magic != WALKS_MAGIC:
        raise ValueError(
            f"Invalid walks binary magic: expected {WALKS_MAGIC!r}, got {magic!r}"
        )
    if version != WALKS_VERSION:
        raise ValueError(
            f"Unsupported walks binary version: expected {WALKS_VERSION}, got {version}"
        )
    if flags != WALKS_FLAGS:
        raise ValueError(
            f"Unsupported walks binary flags: expected {WALKS_FLAGS}, got {flags}"
        )
    if num_hexes > MAX_HEXES:
        raise ValueError(
            f"num_hexes {num_hexes} exceeds maximum supported u16 count ({MAX_HEXES})"
        )

    expected_size = (
        WALKS_HEADER_STRUCT.size
        + num_hexes * 8
        + (num_stations + 1) * 4
        + num_edges * 2
        + num_edges
    )
    if len(buf) != expected_size:
        raise ValueError(
            f"Walks binary length mismatch: expected {expected_size} bytes, "
            f"got {len(buf)}"
        )

    pos = WALKS_HEADER_STRUCT.size
    if num_hexes:
        hex_h3_indices = struct.unpack_from(f"<{num_hexes}Q", buf, pos)
        pos += num_hexes * 8
    else:
        hex_h3_indices = ()

    station_edge_offsets = struct.unpack_from(f"<{num_stations + 1}I", buf, pos)
    pos += (num_stations + 1) * 4

    if num_edges:
        edge_hex_ids = struct.unpack_from(f"<{num_edges}H", buf, pos)
        pos += num_edges * 2
        edge_walk_mins = tuple(buf[pos : pos + num_edges])
    else:
        edge_hex_ids = ()
        edge_walk_mins = ()

    table = WalksTable(
        hex_h3_indices=hex_h3_indices,
        station_edge_offsets=station_edge_offsets,
        edge_hex_ids=edge_hex_ids,
        edge_walk_mins=edge_walk_mins,
    )
    validate_walks_table(table)
    return table


def write_walks_bin(table: WalksTable, path: Path) -> int:
    """Validate and atomically write a WalksTable in LCMW v1 binary format.

    Args:
        table: WalksTable to serialize and write.
        path: Destination path for h3_walks.bin.

    Returns:
        Total number of bytes written.

    Raises:
        ValueError: If table violates LCMW v1 invariants.
    """
    payload = serialize_walks_bin(table)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{path.name}.",
        suffix=".tmp",
        dir=path.parent,
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            fd = -1
            handle.write(payload)
        os.replace(tmp_path, path)
    except BaseException:
        if fd >= 0:
            os.close(fd)
        tmp_path.unlink(missing_ok=True)
        raise
    return len(payload)


def read_walks_bin(path: Path) -> WalksTable:
    """Read and validate an LCMW v1 h3_walks.bin file from disk.

    Args:
        path: Path to an h3_walks.bin file.

    Returns:
        Validated WalksTable decoded from the file.

    Raises:
        FileNotFoundError: If path does not exist.
        ValueError: If the binary contents are malformed or out of bounds.
    """
    return deserialize_walks_bin(path.read_bytes())


def write_walks_parquet(table: WalksTable, path: Path) -> int:
    """Write a WalksTable atomically as a ZSTD Parquet inspection file.

    Args:
        table: WalksTable to export with columns (station_id, hex_h3,
            walk_mins).
        path: Destination Parquet file path.

    Returns:
        Number of rows written.
    """
    validate_walks_table(table)
    df = table.to_dataframe()
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{path.name}.",
        suffix=".tmp",
        dir=path.parent,
    )
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        df.write_parquet(tmp_path, compression="zstd")
        os.replace(tmp_path, path)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise
    return df.height


def _validate_build_outputs(
    osm_paths: Sequence[Path],
    *,
    stations_path: Path,
    out_path: Path,
    parquet_out: Path | None,
) -> None:
    """Ensure output paths are valid and do not overwrite any input file."""
    if out_path.is_dir():
        raise ValueError(f"Output path is a directory: {out_path}")
    if parquet_out is not None:
        if parquet_out.is_dir():
            raise ValueError(f"Parquet output path is a directory: {parquet_out}")
        if _is_same_file(out_path, parquet_out):
            raise ValueError("Binary and Parquet output paths must be different")

    inputs = (*osm_paths, stations_path)
    for output in (out_path, parquet_out):
        if output is None:
            continue
        for source in inputs:
            if _is_same_file(output, source):
                raise ValueError(f"Output path {output} would overwrite input {source}")


def build_walks(
    osm_path: Path | Sequence[Path],
    stations_path: Path,
    out_path: Path,
    *,
    parquet_out: Path | None = None,
    max_walk_mins: int = DEFAULT_MAX_WALK_MINS,
    walk_speed_kmh: float = DEFAULT_WALK_SPEED_KMH,
    max_snap_m: float = DEFAULT_MAX_SNAP_M,
    steps_penalty: float = DEFAULT_STEPS_PENALTY,
) -> WalksBuildResult:
    """Build an LCMW v1 walking-shed snapshot from OSM and station inputs.

    Duplicate references to the same OSM file are collapsed in first-seen
    order, and overlapping extracts are merged without duplicating graph edges.

    Args:
        osm_path: Path to an .osm.pbf or .osm XML file, or a non-empty
            sequence of paths to merge.
        stations_path: Path to a stations CSV or Parquet file.
        out_path: Destination path for h3_walks.bin.
        parquet_out: Optional path for a (station_id, hex_h3, walk_mins) ZSTD
            Parquet export.
        max_walk_mins: Maximum walking cutoff in minutes (default 20, max 20).
        walk_speed_kmh: Walking speed in km/h (default 4.8).
        max_snap_m: Maximum station-to-graph snap radius in metres (default
            300.0).
        steps_penalty: Multiplicative penalty for highway=steps (default 1.25).

    Returns:
        WalksBuildResult summarising the generated snapshot and statistics.

    Raises:
        TypeError: If osm_path is not a Path or sequence of Paths.
        FileNotFoundError: If any OSM file or stations_path does not exist.
        ValueError: If parameters, inputs, output collisions, or output bounds
            are invalid.
    """
    _validate_parameters(
        max_walk_mins=max_walk_mins,
        walk_speed_kmh=walk_speed_kmh,
        max_snap_m=max_snap_m,
        steps_penalty=steps_penalty,
    )
    osm_paths = _normalize_osm_paths(osm_path)
    _validate_build_outputs(
        osm_paths,
        stations_path=stations_path,
        out_path=out_path,
        parquet_out=parquet_out,
    )
    stations = load_stations(stations_path)
    graph = extract_walk_graph(
        osm_paths,
        walk_speed_kmh=walk_speed_kmh,
        steps_penalty=steps_penalty,
    )
    computed = compute_walks_table(
        graph,
        stations,
        max_walk_mins=max_walk_mins,
        walk_speed_kmh=walk_speed_kmh,
        max_snap_m=max_snap_m,
    )
    bytes_written = write_walks_bin(computed.table, out_path)
    if parquet_out is not None:
        write_walks_parquet(computed.table, parquet_out)

    return WalksBuildResult(
        table=computed.table,
        out_path=out_path,
        bytes_written=bytes_written,
        parquet_path=parquet_out,
        graph_nodes=len(graph.coords),
        graph_ways=graph.ways_parsed,
        snapped_stations=computed.snapped_stations,
        unsnapped_stations=computed.unsnapped_stations,
    )


def _print_subparser_help(parser: argparse.ArgumentParser) -> int:
    """Print help for the walks group when invoked without a subcommand."""
    parser.print_help()
    return 0


def _run_walks_build_command(args: argparse.Namespace) -> int:
    """Handle the `commute-etl walks build` CLI subcommand.

    Args:
        args: Parsed argparse namespace for `walks build`.

    Returns:
        Exit status code (0 on success, 2 on input or validation error).
    """
    raw_osm = args.osm
    osm_arg: Path | Sequence[Path] = (
        raw_osm[0]
        if isinstance(raw_osm, list) and len(raw_osm) == 1
        else tuple(raw_osm)
        if isinstance(raw_osm, list)
        else raw_osm
    )
    try:
        result = build_walks(
            osm_path=osm_arg,
            stations_path=args.stations,
            out_path=args.out,
            parquet_out=args.parquet_out,
            max_walk_mins=args.max_walk_mins,
            walk_speed_kmh=args.walk_speed_kmh,
            max_snap_m=args.max_snap_m,
        )
    except (ValueError, FileNotFoundError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    summary = (
        f"Built walks snapshot {result.out_path} ({result.bytes_written} bytes): "
        f"{result.table.num_stations} stations "
        f"({result.snapped_stations} snapped, {result.unsnapped_stations} unsnapped), "
        f"{result.table.num_hexes} unique H3 hexes, "
        f"{result.table.num_edges} edges"
    )
    if result.parquet_path is not None:
        summary += f", parquet -> {result.parquet_path}"
    print(summary)
    return 0


def register_walks_commands(subparsers: Any) -> None:
    """Register the `walks` subcommand group on the top-level CLI parser.

    Args:
        subparsers: Subparsers action from ArgumentParser.add_subparsers.
    """
    walks_parser = subparsers.add_parser(
        "walks",
        help="Build OSM footpath H3 Resolution-9 walking-shed snapshots.",
        description="Build LCMW v1 H3 Resolution-9 walking-shed binary snapshots.",
    )
    walks_parser.set_defaults(handler=lambda _args: _print_subparser_help(walks_parser))
    walks_subparsers = walks_parser.add_subparsers(dest="walks_command")

    build_parser = walks_subparsers.add_parser(
        "build",
        help="Extract OSM footpaths and build an h3_walks.bin (LCMW v1) file.",
        description=(
            "Parse one or more OSM PBF or XML files, compute bounded "
            "multi-source walking sheds from stations onto H3 Resolution-9 "
            "cells, and write an LCMW v1 binary snapshot."
        ),
    )
    build_parser.add_argument(
        "--osm",
        type=Path,
        action="append",
        required=True,
        help=(
            "Path to an input .osm.pbf or .osm XML file "
            "(repeatable for multiple extracts)."
        ),
    )
    build_parser.add_argument(
        "--stations",
        type=Path,
        required=True,
        help="Path to stations CSV or Parquet table (station_id, lat, lon).",
    )
    build_parser.add_argument(
        "--out",
        type=Path,
        required=True,
        help="Output path for the LCMW v1 h3_walks.bin snapshot.",
    )
    build_parser.add_argument(
        "--parquet-out",
        type=Path,
        default=None,
        help=(
            "Optional path to also write a (station_id, hex_h3, walk_mins) "
            "ZSTD Parquet file."
        ),
    )
    build_parser.add_argument(
        "--max-walk-mins",
        type=int,
        default=DEFAULT_MAX_WALK_MINS,
        help=(
            "Maximum walking cutoff in minutes, up to 20 "
            f"(default: {DEFAULT_MAX_WALK_MINS})."
        ),
    )
    build_parser.add_argument(
        "--walk-speed-kmh",
        type=float,
        default=DEFAULT_WALK_SPEED_KMH,
        help=f"Pedestrian walking speed in km/h (default: {DEFAULT_WALK_SPEED_KMH}).",
    )
    build_parser.add_argument(
        "--max-snap-m",
        type=float,
        default=DEFAULT_MAX_SNAP_M,
        help=(
            "Maximum station-to-footpath snap radius in metres "
            f"(default: {DEFAULT_MAX_SNAP_M})."
        ),
    )
    build_parser.set_defaults(handler=_run_walks_build_command)
