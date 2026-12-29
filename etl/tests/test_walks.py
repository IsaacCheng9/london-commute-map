"""Unit and integration tests for commute_etl.walks."""

import math
import os
import struct
from pathlib import Path

import h3
import polars as pl
import pytest

from commute_etl import walks


def _write_osm_xml(path: Path, body: str) -> Path:
    """Write a minimal OSM 0.6 XML document to path."""
    xml = (
        f'<?xml version="1.0" encoding="UTF-8"?>\n<osm version="0.6">\n{body}\n</osm>\n'
    )
    path.write_text(xml, encoding="utf-8")
    return path


def _offset_lat_m(lat: float, north_m: float) -> float:
    """Offset a latitude northwards by approximately north_m metres."""
    return lat + math.degrees(north_m / 6_371_008.8)


def _offset_lon_m(lat: float, lon: float, east_m: float) -> float:
    """Offset a longitude eastwards by approximately east_m metres."""
    return lon + math.degrees(east_m / (6_371_008.8 * math.cos(math.radians(lat))))


class TestTagFiltering:
    """Tests for OSM pedestrian tag filtering rules."""

    @pytest.mark.parametrize(
        "tags",
        [
            {"highway": "footway"},
            {"highway": "pedestrian"},
            {"highway": "path"},
            {"highway": "steps"},
            {"highway": "living_street"},
            {"highway": "residential"},
            {"highway": "unclassified"},
            {"highway": "tertiary"},
            {"highway": "tertiary_link"},
            {"highway": "secondary"},
            {"highway": "secondary_link"},
            {"highway": "primary"},
            {"highway": "primary_link"},
            {"highway": "service"},
            {"highway": "track"},
            {"highway": "bridleway"},
            {"highway": "cycleway"},
            {"highway": "corridor"},
            {"highway": "service", "access": "private", "foot": "permissive"},
            {"highway": "service", "access": "no", "foot": "yes"},
            {"highway": "path", "access": "private", "foot": "designated"},
            {"highway": "trunk", "foot": "yes"},
            {"highway": "trunk_link", "foot": "designated"},
            {"highway": "trunk", "foot": "sidewalk"},
            {"highway": "trunk", "sidewalk": "both"},
            {"highway": "motorway", "sidewalk": "left"},
        ],
    )
    def test_walkable_ways_included(self, tags: dict[str, str]) -> None:
        """Accept pedestrian-accessible highway tag combinations."""
        assert walks.is_walkable_way(tags) is True

    @pytest.mark.parametrize(
        "tags",
        [
            {},
            {"building": "yes"},
            {"highway": "construction"},
            {"highway": "footway", "foot": "no"},
            {"highway": "residential", "foot": "private"},
            {"highway": "service", "access": "private"},
            {"highway": "path", "access": "no"},
            {"highway": "motorway"},
            {"highway": "motorway_link"},
            {"highway": "trunk"},
            {"highway": "trunk_link"},
            {"highway": "trunk", "sidewalk": "no"},
            {"highway": "trunk", "foot": "no", "sidewalk": "both"},
            {"highway": "trunk", "access": "private", "sidewalk": "yes"},
        ],
    )
    def test_non_walkable_ways_excluded(self, tags: dict[str, str]) -> None:
        """Reject private, forbidden, motorway/trunk, and non-highway ways."""
        assert walks.is_walkable_way(tags) is False


class TestOsmExtraction:
    """Tests for real pyosmium parsing of synthetic OSM XML fixtures."""

    def test_extract_walk_graph_filters_ways_and_applies_steps_penalty(
        self,
        tmp_path: Path,
    ) -> None:
        """Parse synthetic OSM XML, filter ways, and penalise highway=steps."""
        base_lat, base_lon = 51.5308, -0.1238
        lat_160m = _offset_lat_m(base_lat, 160.0)
        lon_160m = _offset_lon_m(base_lat, base_lon, 160.0)
        lat_320m = _offset_lat_m(base_lat, 320.0)

        osm_path = _write_osm_xml(
            tmp_path / "fixture.osm",
            f"""
            <node id="1" lat="{base_lat:.7f}" lon="{base_lon:.7f}"/>
            <node id="2" lat="{lat_160m:.7f}" lon="{base_lon:.7f}"/>
            <node id="3" lat="{base_lat:.7f}" lon="{lon_160m:.7f}"/>
            <node id="4" lat="{lat_320m:.7f}" lon="{base_lon:.7f}"/>
            <node id="5" lat="{lat_320m:.7f}" lon="{lon_160m:.7f}"/>
            <node id="6" lat="{lat_160m:.7f}" lon="{lon_160m:.7f}"/>

            <!-- Included: standard footway (160 m => 120 s at 4.8 km/h). -->
            <way id="100">
              <nd ref="1"/>
              <nd ref="2"/>
              <tag k="highway" v="footway"/>
            </way>

            <!-- Included: steps (160 m => 120 * 1.25 = 150 s at 4.8 km/h). -->
            <way id="101">
              <nd ref="1"/>
              <nd ref="3"/>
              <tag k="highway" v="steps"/>
            </way>

            <!-- Excluded: foot=no on residential road. -->
            <way id="102">
              <nd ref="2"/>
              <nd ref="4"/>
              <tag k="highway" v="residential"/>
              <tag k="foot" v="no"/>
            </way>

            <!-- Excluded: motorway without foot/sidewalk permission. -->
            <way id="103">
              <nd ref="4"/>
              <nd ref="5"/>
              <tag k="highway" v="motorway"/>
            </way>

            <!-- Included: private service road with foot=permissive. -->
            <way id="104">
              <nd ref="3"/>
              <nd ref="6"/>
              <tag k="highway" v="service"/>
              <tag k="access" v="private"/>
              <tag k="foot" v="permissive"/>
            </way>
            """,
        )

        graph = walks.extract_walk_graph(osm_path)

        assert graph.ways_parsed == 3
        assert set(graph.coords) == {1, 2, 3, 6}
        assert 4 not in graph.coords
        assert 5 not in graph.coords

        adj_1 = dict(graph.adj[1])
        assert set(adj_1) == {2, 3}
        # 160 m at 4.8 km/h (80 m/min = 4/3 m/s) is 120 seconds.
        assert adj_1[2] == pytest.approx(120.0, rel=1e-3)
        # Steps apply the 1.25x penalty => 150 seconds.
        assert adj_1[3] == pytest.approx(150.0, rel=1e-3)
        assert adj_1[3] / adj_1[2] == pytest.approx(1.25, rel=1e-3)
        # Undirected symmetry.
        assert dict(graph.adj[2])[1] == pytest.approx(adj_1[2])
        assert dict(graph.adj[3])[1] == pytest.approx(adj_1[3])

    def test_extract_walk_graph_breaks_chain_on_missing_node(
        self,
        tmp_path: Path,
    ) -> None:
        """Do not create shortcut edges across undefined intermediate nodes."""
        osm_path = _write_osm_xml(
            tmp_path / "missing_node.osm",
            """
            <node id="1" lat="51.5308" lon="-0.1238"/>
            <node id="3" lat="51.5320" lon="-0.1238"/>
            <way id="200">
              <nd ref="1"/>
              <nd ref="999"/>
              <nd ref="3"/>
              <tag k="highway" v="footway"/>
            </way>
            """,
        )

        graph = walks.extract_walk_graph(osm_path)
        assert graph.ways_parsed == 0
        assert graph.coords == {}
        assert graph.adj == {}

    def test_extract_walk_graph_missing_file_raises(self, tmp_path: Path) -> None:
        """Raise FileNotFoundError when the OSM path does not exist."""
        with pytest.raises(FileNotFoundError, match="OSM file not found"):
            walks.extract_walk_graph(tmp_path / "does_not_exist.osm")


class TestDijkstraAndH3Projection:
    """Tests for snapping, bounded Dijkstra, and H3 Res-9 aggregation."""

    def test_shortest_path_cutoff_snap_time_and_isolated_station(self) -> None:
        """Verify shortest paths, cutoff, snap time, and isolated fallback."""
        # Build a synthetic road network around King's Cross with station 0
        # and node 1 on opposite sides of an H3 Res-9 boundary (about 240 m
        # apart). Node 2 is +5 min east, node 3 has a slow direct edge (+12
        # min) beaten by node 1 -> 2 -> 3 (+8 min), and node 4 is +25 min
        # away so it exceeds the 20-minute cutoff and is pruned.
        cell_a = h3.latlng_to_cell(51.5308, -0.1238, 9)
        cell_b = next(c for c in h3.grid_ring(cell_a, 1))
        a_lat, a_lon = h3.cell_to_latlng(cell_a)
        b_lat, b_lon = h3.cell_to_latlng(cell_b)
        # Move each point 15% towards the shared edge so they remain in
        # distinct cells while sitting ~240 m apart (< 300 m snap radius).
        st0_lat = a_lat + 0.15 * (b_lat - a_lat)
        st0_lon = a_lon + 0.15 * (b_lon - a_lon)
        n1_lat = b_lat + 0.15 * (a_lat - b_lat)
        n1_lon = b_lon + 0.15 * (a_lon - b_lon)
        snap_dist_m = walks.haversine_m(st0_lat, st0_lon, n1_lat, n1_lon)
        assert 150.0 < snap_dist_m < 290.0
        expected_snap_secs = snap_dist_m / (4.8 * 1000.0 / 3600.0)

        n2_lat, n2_lon = n1_lat, _offset_lon_m(n1_lat, n1_lon, 500.0)
        n3_lat, n3_lon = _offset_lat_m(n1_lat, 500.0), n1_lon
        n4_lat, n4_lon = _offset_lat_m(n1_lat, 2000.0), n1_lon

        # Station 1 is far away (~5 km east) with no road node within 300 m.
        st1_lat, st1_lon = st0_lat, _offset_lon_m(st0_lat, st0_lon, 5000.0)

        graph = walks.WalkGraph(
            coords={
                1: (n1_lat, n1_lon),
                2: (n2_lat, n2_lon),
                3: (n3_lat, n3_lon),
                4: (n4_lat, n4_lon),
            },
            adj={
                1: [(2, 300.0), (3, 720.0), (4, 1500.0)],
                2: [(1, 300.0), (3, 180.0)],
                3: [(1, 720.0), (2, 180.0)],
                4: [(1, 1500.0)],
            },
            ways_parsed=4,
        )
        stations = [
            walks.Station(station_id=0, lat=st0_lat, lon=st0_lon, name="Origin"),
            walks.Station(station_id=1, lat=st1_lat, lon=st1_lon, name="Isolated"),
        ]

        result = walks.compute_walks_table(
            graph,
            stations,
            max_walk_mins=20,
            walk_speed_kmh=4.8,
            max_snap_m=300.0,
        )

        assert result.snapped_stations == 1
        assert result.unsnapped_stations == 1

        st0_h3 = h3.str_to_int(h3.latlng_to_cell(st0_lat, st0_lon, 9))
        n1_h3 = h3.str_to_int(h3.latlng_to_cell(n1_lat, n1_lon, 9))
        n2_h3 = h3.str_to_int(h3.latlng_to_cell(n2_lat, n2_lon, 9))
        n3_h3 = h3.str_to_int(h3.latlng_to_cell(n3_lat, n3_lon, 9))
        n4_h3 = h3.str_to_int(h3.latlng_to_cell(n4_lat, n4_lon, 9))
        st1_h3 = h3.str_to_int(h3.latlng_to_cell(st1_lat, st1_lon, 9))

        # Ensure fixture points land in distinct H3 Res-9 cells.
        assert len({st0_h3, n1_h3, n2_h3, n3_h3, n4_h3, st1_h3}) == 6

        st0_edges = dict(result.table.station_edges(0))
        assert st0_edges[st0_h3] == 0
        # Walk times include the initial snap walk time to node 1.
        assert st0_edges[n1_h3] == round(expected_snap_secs / 60.0)
        assert st0_edges[n2_h3] == round((expected_snap_secs + 300.0) / 60.0)
        # Shortest path 1 -> 2 -> 3 adds 480 s, not direct 720 s edge.
        assert st0_edges[n3_h3] == round((expected_snap_secs + 480.0) / 60.0)
        # Node 4 exceeds the 20-minute cutoff and is pruned.
        assert n4_h3 not in st0_edges

        # Isolated station still emits its own H3 cell at 0 minutes.
        st1_edges = dict(result.table.station_edges(1))
        assert st1_edges == {st1_h3: 0}

    def test_h3_projection_deduplicates_multiple_nodes_to_minimum_minutes(
        self,
    ) -> None:
        """Deduplicate multiple nodes in one H3 Res-9 cell to minimum time."""
        base_lat, base_lon = 51.5074, -0.1278
        # Two nodes 500 m north separated by only 5 m: guaranteed same H3 hex.
        target_lat = _offset_lat_m(base_lat, 500.0)
        n_fast_lat, n_fast_lon = target_lat, base_lon
        n_slow_lat, n_slow_lon = _offset_lat_m(target_lat, 5.0), base_lon

        fast_h3 = h3.str_to_int(h3.latlng_to_cell(n_fast_lat, n_fast_lon, 9))
        slow_h3 = h3.str_to_int(h3.latlng_to_cell(n_slow_lat, n_slow_lon, 9))
        base_h3 = h3.str_to_int(h3.latlng_to_cell(base_lat, base_lon, 9))
        assert fast_h3 == slow_h3
        assert fast_h3 != base_h3

        # Also place another node 5 m from the station inside base_h3 with
        # a 3-minute detour; station's own cell must stay at 0 minutes.
        n_same_as_station = (_offset_lat_m(base_lat, 5.0), base_lon)
        assert h3.str_to_int(h3.latlng_to_cell(*n_same_as_station, 9)) == base_h3

        graph = walks.WalkGraph(
            coords={
                1: (base_lat, base_lon),
                2: (n_fast_lat, n_fast_lon),
                3: (n_slow_lat, n_slow_lon),
                4: n_same_as_station,
            },
            adj={
                1: [(2, 180.0), (3, 720.0), (4, 180.0)],
                2: [(1, 180.0)],
                3: [(1, 720.0)],
                4: [(1, 180.0)],
            },
            ways_parsed=3,
        )
        stations = [walks.Station(station_id=0, lat=base_lat, lon=base_lon)]

        result = walks.compute_walks_table(graph, stations)

        assert result.table.num_hexes == 2
        assert result.table.num_edges == 2
        edges = dict(result.table.station_edges(0))
        assert edges[base_h3] == 0
        # Minimum of 180 s (3 min) and 720 s (12 min) is 3 min.
        assert edges[fast_h3] == 3

    def test_empty_stations_produces_valid_empty_table(self) -> None:
        """Handle an empty station list cleanly without error."""
        graph = walks.WalkGraph(coords={}, adj={}, ways_parsed=0)
        result = walks.compute_walks_table(graph, [])

        assert result.table.num_stations == 0
        assert result.table.num_hexes == 0
        assert result.table.num_edges == 0
        assert result.table.station_edge_offsets == (0,)
        assert result.snapped_stations == 0
        assert result.unsnapped_stations == 0

    @pytest.mark.parametrize(
        (
            "max_walk_mins",
            "walk_speed_kmh",
            "max_snap_m",
            "steps_penalty",
            "match",
        ),
        [
            (-1, 4.8, 300.0, 1.25, "max_walk_mins"),
            (21, 4.8, 300.0, 1.25, "max_walk_mins"),
            (True, 4.8, 300.0, 1.25, "max_walk_mins"),
            (20, 0.0, 300.0, 1.25, "walk_speed_kmh"),
            (20, -4.8, 300.0, 1.25, "walk_speed_kmh"),
            (20, math.nan, 300.0, 1.25, "walk_speed_kmh"),
            (20, math.inf, 300.0, 1.25, "walk_speed_kmh"),
            (20, 4.8, -1.0, 1.25, "max_snap_m"),
            (20, 4.8, math.nan, 1.25, "max_snap_m"),
            (20, 4.8, math.inf, 1.25, "max_snap_m"),
            (20, 4.8, 300.0, 0.99, "steps_penalty"),
            (20, 4.8, 300.0, 0.0, "steps_penalty"),
            (20, 4.8, 300.0, math.nan, "steps_penalty"),
            (20, 4.8, 300.0, math.inf, "steps_penalty"),
        ],
    )
    def test_validate_parameters_rejects_invalid_values(
        self,
        max_walk_mins: int,
        walk_speed_kmh: float,
        max_snap_m: float,
        steps_penalty: float,
        match: str,
    ) -> None:
        """Reject invalid walk cutoff, speed, snap radius, and steps penalty."""
        with pytest.raises(ValueError, match=match):
            walks._validate_parameters(
                max_walk_mins=max_walk_mins,
                walk_speed_kmh=walk_speed_kmh,
                max_snap_m=max_snap_m,
                steps_penalty=steps_penalty,
            )

    def test_dijkstra_bounded_returns_empty_when_initial_exceeds_cutoff(
        self,
    ) -> None:
        """Return no reached nodes when snap_secs exceeds max_walk_secs."""
        adj = {1: [(2, 30.0)], 2: [(1, 30.0)]}
        assert walks._dijkstra_bounded(adj, 1, 61.0, 60.0) == {}

    def test_build_walks_emits_only_origin_hex_when_snap_exceeds_cutoff(
        self,
        tmp_path: Path,
    ) -> None:
        """Keep only the station cell when snap walk time exceeds cutoff."""
        cell_a = h3.latlng_to_cell(51.5308, -0.1238, 9)
        cell_b = next(c for c in h3.grid_ring(cell_a, 1))
        a_lat, a_lon = h3.cell_to_latlng(cell_a)
        b_lat, b_lon = h3.cell_to_latlng(cell_b)
        st_lat = a_lat + 0.15 * (b_lat - a_lat)
        st_lon = a_lon + 0.15 * (b_lon - a_lon)
        n1_lat = b_lat + 0.15 * (a_lat - b_lat)
        n1_lon = b_lon + 0.15 * (a_lon - b_lon)
        n2_lat = _offset_lat_m(n1_lat, 100.0)
        snap_dist_m = walks.haversine_m(st_lat, st_lon, n1_lat, n1_lon)
        # About 240 m snap takes about 180 s at 4.8 km/h, exceeding 1 min.
        assert 150.0 < snap_dist_m < 290.0

        osm_path = _write_osm_xml(
            tmp_path / "snap_exceeds.osm",
            f"""
            <node id="1" lat="{n1_lat:.7f}" lon="{n1_lon:.7f}"/>
            <node id="2" lat="{n2_lat:.7f}" lon="{n1_lon:.7f}"/>
            <way id="10">
              <nd ref="1"/>
              <nd ref="2"/>
              <tag k="highway" v="footway"/>
            </way>
            """,
        )
        stations_path = tmp_path / "stations.csv"
        stations_path.write_text(
            f"station_id,lat,lon\n0,{st_lat:.7f},{st_lon:.7f}\n",
            encoding="utf-8",
        )
        out_bin = tmp_path / "h3_walks.bin"

        result = walks.build_walks(
            osm_path=osm_path,
            stations_path=stations_path,
            out_path=out_bin,
            max_walk_mins=1,
            walk_speed_kmh=4.8,
            max_snap_m=300.0,
        )

        st_h3 = h3.str_to_int(h3.latlng_to_cell(st_lat, st_lon, 9))
        n1_h3 = h3.str_to_int(h3.latlng_to_cell(n1_lat, n1_lon, 9))
        assert st_h3 != n1_h3
        assert result.snapped_stations == 1
        assert result.unsnapped_stations == 0
        assert dict(result.table.station_edges(0)) == {st_h3: 0}


class TestBinaryFormat:
    """Tests for LCMW v1 binary encoding, exact byte layout, and validation."""

    def test_lcmw_exact_byte_layout_and_roundtrip(self, tmp_path: Path) -> None:
        """Verify LCMW v1 raw struct layout and round-trip read/write."""
        h3_cells = sorted(
            [
                h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9)),
                h3.str_to_int(h3.latlng_to_cell(51.5350, -0.1200, 9)),
                h3.str_to_int(h3.latlng_to_cell(51.5250, -0.1300, 9)),
            ]
        )
        table = walks.WalksTable(
            hex_h3_indices=tuple(h3_cells),
            station_edge_offsets=(0, 2, 2, 4),
            edge_hex_ids=(0, 2, 1, 2),
            edge_walk_mins=(0, 7, 0, 20),
        )

        bin_path = tmp_path / "h3_walks.bin"
        bytes_written = walks.write_walks_bin(table, bin_path)
        raw = bin_path.read_bytes()

        expected_size = 20 + 3 * 8 + (3 + 1) * 4 + 4 * 2 + 4 * 1
        assert bytes_written == expected_size
        assert len(raw) == expected_size

        # Unpack header directly via struct.unpack_from.
        magic, version, flags, num_hexes, num_stations, num_edges = struct.unpack_from(
            "<4sHHIII", raw, 0
        )
        assert magic == b"LCMW"
        assert version == 1
        assert flags == 0
        assert num_hexes == 3
        assert num_stations == 3
        assert num_edges == 4

        # Unpack body sections directly at their exact byte offsets.
        pos = 20
        unpacked_hexes = struct.unpack_from("<3Q", raw, pos)
        assert unpacked_hexes == tuple(h3_cells)
        pos += 24

        unpacked_offsets = struct.unpack_from("<4I", raw, pos)
        assert unpacked_offsets == (0, 2, 2, 4)
        pos += 16

        unpacked_edge_hex_ids = struct.unpack_from("<4H", raw, pos)
        assert unpacked_edge_hex_ids == (0, 2, 1, 2)
        pos += 8

        unpacked_edge_walk_mins = struct.unpack_from("<4B", raw, pos)
        assert unpacked_edge_walk_mins == (0, 7, 0, 20)
        assert pos + 4 == len(raw)

        # Round-trip via read_walks_bin.
        decoded = walks.read_walks_bin(bin_path)
        assert decoded == table

    def test_lcmw_v1_matches_rust_shared_golden_file(self) -> None:
        """Verify Python LCMW v1 encode/decode matches the Rust golden file."""
        golden = (
            Path(__file__).parents[2] / "engine/router-core/tests/golden/walks_v1.bin"
        )
        golden_bytes = golden.read_bytes()
        expected = walks.WalksTable(
            hex_h3_indices=(
                0x0891_94AD_1683_FFFF,
                0x0891_94AD_229B_FFFF,
                0x0891_95DA_4D8F_FFFF,
            ),
            station_edge_offsets=(0, 2, 2, 3),
            edge_hex_ids=(0, 2, 1),
            edge_walk_mins=(0, 12, 20),
        )

        assert walks.deserialize_walks_bin(golden_bytes) == expected
        assert walks.serialize_walks_bin(expected) == golden_bytes

    def test_empty_table_binary_roundtrip(self, tmp_path: Path) -> None:
        """Round-trip an empty 0-station table (24 bytes total)."""
        empty = walks.WalksTable(
            hex_h3_indices=(),
            station_edge_offsets=(0,),
            edge_hex_ids=(),
            edge_walk_mins=(),
        )
        bin_path = tmp_path / "empty.bin"
        written = walks.write_walks_bin(empty, bin_path)
        assert written == 24
        assert walks.read_walks_bin(bin_path) == empty

    def test_deserialize_rejects_corrupted_binaries(self) -> None:
        """Reject invalid magic, version, flags, lengths, and bounds."""
        valid = walks.WalksTable(
            hex_h3_indices=(100, 200),
            station_edge_offsets=(0, 2),
            edge_hex_ids=(0, 1),
            edge_walk_mins=(0, 15),
        )
        valid_bytes = walks.serialize_walks_bin(valid)

        # Truncated header.
        with pytest.raises(ValueError, match="Truncated"):
            walks.deserialize_walks_bin(valid_bytes[:10])

        # Wrong magic.
        bad_magic = b"NOPE" + valid_bytes[4:]
        with pytest.raises(ValueError, match="magic"):
            walks.deserialize_walks_bin(bad_magic)

        # Unsupported version.
        bad_version = struct.pack("<4sHHIII", b"LCMW", 2, 0, 2, 1, 2) + valid_bytes[20:]
        with pytest.raises(ValueError, match="version"):
            walks.deserialize_walks_bin(bad_version)

        # Unsupported flags.
        bad_flags = struct.pack("<4sHHIII", b"LCMW", 1, 1, 2, 1, 2) + valid_bytes[20:]
        with pytest.raises(ValueError, match="flags"):
            walks.deserialize_walks_bin(bad_flags)

        # num_hexes exceeds 65535.
        too_many_hexes = struct.pack("<4sHHIII", b"LCMW", 1, 0, 65536, 0, 0)
        with pytest.raises(ValueError, match="65535"):
            walks.deserialize_walks_bin(too_many_hexes)

        # Truncated body.
        with pytest.raises(ValueError, match="length mismatch"):
            walks.deserialize_walks_bin(valid_bytes[:-1])

        # Trailing garbage byte.
        with pytest.raises(ValueError, match="length mismatch"):
            walks.deserialize_walks_bin(valid_bytes + b"\x00")

        # Unsorted hex_h3_indices.
        unsorted_hexes = b"".join(
            (
                struct.pack("<4sHHIII", b"LCMW", 1, 0, 2, 1, 2),
                struct.pack("<2Q", 200, 100),
                struct.pack("<2I", 0, 2),
                struct.pack("<2H", 0, 1),
                bytes((0, 15)),
            )
        )
        with pytest.raises(ValueError, match="strictly ascending"):
            walks.deserialize_walks_bin(unsorted_hexes)

        # station_edge_offsets[0] != 0.
        nonzero_start = b"".join(
            (
                struct.pack("<4sHHIII", b"LCMW", 1, 0, 2, 1, 2),
                struct.pack("<2Q", 100, 200),
                struct.pack("<2I", 1, 2),
                struct.pack("<2H", 0, 1),
                bytes((0, 15)),
            )
        )
        with pytest.raises(ValueError, match=r"station_edge_offsets\[0\]"):
            walks.deserialize_walks_bin(nonzero_start)

        # station_edge_offsets[-1] != num_edges.
        bad_end = b"".join(
            (
                struct.pack("<4sHHIII", b"LCMW", 1, 0, 2, 2, 2),
                struct.pack("<2Q", 100, 200),
                struct.pack("<3I", 0, 1, 1),
                struct.pack("<2H", 0, 1),
                bytes((0, 15)),
            )
        )
        with pytest.raises(ValueError, match=r"station_edge_offsets\[-1\]"):
            walks.deserialize_walks_bin(bad_end)

        # Non-monotonic station_edge_offsets within num_edges bounds.
        non_monotonic_in_bounds = b"".join(
            (
                struct.pack("<4sHHIII", b"LCMW", 1, 0, 2, 3, 2),
                struct.pack("<2Q", 100, 200),
                struct.pack("<4I", 0, 2, 1, 2),
                struct.pack("<2H", 0, 1),
                bytes((0, 15)),
            )
        )
        with pytest.raises(ValueError, match="monotonically non-decreasing"):
            walks.deserialize_walks_bin(non_monotonic_in_bounds)

        # Non-monotonic station_edge_offsets exceeding num_edges.
        non_monotonic_oob = b"".join(
            (
                struct.pack("<4sHHIII", b"LCMW", 1, 0, 2, 2, 2),
                struct.pack("<2Q", 100, 200),
                struct.pack("<3I", 0, 5, 2),
                struct.pack("<2H", 0, 1),
                bytes((0, 15)),
            )
        )
        with pytest.raises(ValueError, match="monotonically non-decreasing"):
            walks.deserialize_walks_bin(non_monotonic_oob)

        # Out-of-bounds edge_hex_id (>= num_hexes).
        oob_hex_id = b"".join(
            (
                struct.pack("<4sHHIII", b"LCMW", 1, 0, 2, 1, 2),
                struct.pack("<2Q", 100, 200),
                struct.pack("<2I", 0, 2),
                struct.pack("<2H", 0, 2),
                bytes((0, 15)),
            )
        )
        with pytest.raises(ValueError, match="edge_hex_ids"):
            walks.deserialize_walks_bin(oob_hex_id)

        # Unsorted edge_hex_ids within one station slice.
        unsorted_edges = b"".join(
            (
                struct.pack("<4sHHIII", b"LCMW", 1, 0, 2, 1, 2),
                struct.pack("<2Q", 100, 200),
                struct.pack("<2I", 0, 2),
                struct.pack("<2H", 1, 0),
                bytes((0, 15)),
            )
        )
        with pytest.raises(ValueError, match="strictly ascending"):
            walks.deserialize_walks_bin(unsorted_edges)

        # Walk minutes exceeding 20.
        bad_mins = b"".join(
            (
                struct.pack("<4sHHIII", b"LCMW", 1, 0, 2, 1, 2),
                struct.pack("<2Q", 100, 200),
                struct.pack("<2I", 0, 2),
                struct.pack("<2H", 0, 1),
                bytes((0, 21)),
            )
        )
        with pytest.raises(ValueError, match="edge_walk_mins"):
            walks.deserialize_walks_bin(bad_mins)

    def test_atomic_write_cleans_up_temp_file_on_failure(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """Preserve target and remove temp files when os.replace fails."""
        table = walks.WalksTable(
            hex_h3_indices=(100,),
            station_edge_offsets=(0, 1),
            edge_hex_ids=(0,),
            edge_walk_mins=(0,),
        )
        target_bin = tmp_path / "h3_walks.bin"
        target_bin.write_bytes(b"existing-content")

        def fail_replace(_src: Path | str, _dst: Path | str) -> None:
            raise OSError("simulated atomic replace failure")

        monkeypatch.setattr(os, "replace", fail_replace)

        with pytest.raises(OSError, match="simulated atomic replace failure"):
            walks.write_walks_bin(table, target_bin)

        assert target_bin.read_bytes() == b"existing-content"
        assert list(tmp_path.iterdir()) == [target_bin]

        target_pq = tmp_path / "h3_walks.parquet"
        with pytest.raises(OSError, match="simulated atomic replace failure"):
            walks.write_walks_parquet(table, target_pq)

        assert not target_pq.exists()
        assert list(tmp_path.iterdir()) == [target_bin]


class TestLoadStationsAndEndToEnd:
    """Tests for CSV/Parquet station loading and end-to-end build_walks."""

    def test_load_stations_csv_and_parquet(self, tmp_path: Path) -> None:
        """Load unsorted CSV and Parquet stations sorted by station_id."""
        csv_path = tmp_path / "stations.csv"
        csv_path.write_text(
            "station_id,lat,lon,name\n"
            "1,51.5155,-0.0722,Liverpool Street\n"
            "0,51.5308,-0.1238,Kings Cross\n",
            encoding="utf-8",
        )
        from_csv = walks.load_stations(csv_path)
        assert from_csv == [
            walks.Station(0, 51.5308, -0.1238, "Kings Cross"),
            walks.Station(1, 51.5155, -0.0722, "Liverpool Street"),
        ]

        pq_path = tmp_path / "stations.parquet"
        pl.DataFrame(
            {
                "station_id": [1, 0],
                "lat": [51.5155, 51.5308],
                "lon": [-0.0722, -0.1238],
            }
        ).write_parquet(pq_path)
        from_pq = walks.load_stations(pq_path)
        assert from_pq == [
            walks.Station(0, 51.5308, -0.1238, None),
            walks.Station(1, 51.5155, -0.0722, None),
        ]

    def test_load_stations_missing_file_raises(self, tmp_path: Path) -> None:
        """Raise FileNotFoundError when the stations file does not exist."""
        with pytest.raises(FileNotFoundError, match="Stations file not found"):
            walks.load_stations(tmp_path / "missing_stations.csv")

    def test_load_stations_zero_row_tables_return_empty(
        self,
        tmp_path: Path,
    ) -> None:
        """Return an empty list for valid 0-row CSV and Parquet tables."""
        empty_csv = tmp_path / "empty_rows.csv"
        empty_csv.write_text("station_id,lat,lon\n", encoding="utf-8")
        assert walks.load_stations(empty_csv) == []

        empty_pq = tmp_path / "empty_rows.parquet"
        pl.DataFrame(
            schema={"station_id": pl.Int64(), "lat": pl.Float64(), "lon": pl.Float64()}
        ).write_parquet(empty_pq)
        assert walks.load_stations(empty_pq) == []

    @pytest.mark.parametrize(
        ("filename", "content", "match"),
        [
            ("stations.json", "[]", "Unsupported stations file format"),
            ("empty.csv", "", "Stations file is empty"),
            ("missing.csv", "station_id,lat\n0,51.5\n", "missing required columns"),
            (
                "null_id.csv",
                "station_id,lat,lon\n0,51.5,-0.1\n,51.6,-0.1\n",
                "null",
            ),
            (
                "null_lat.csv",
                "station_id,lat,lon\n0,51.5,-0.1\n1,,-0.1\n",
                "null",
            ),
            (
                "null_lon.csv",
                "station_id,lat,lon\n0,51.5,-0.1\n1,51.6,\n",
                "null",
            ),
            (
                "duplicate.csv",
                "station_id,lat,lon\n0,51.5,-0.1\n0,51.6,-0.1\n",
                "Duplicate station_id",
            ),
            (
                "gap.csv",
                "station_id,lat,lon\n0,51.5,-0.1\n2,51.6,-0.1\n",
                "contiguous",
            ),
            (
                "bad_lat.csv",
                "station_id,lat,lon\n0,95.0,-0.1\n",
                "Invalid latitude",
            ),
            (
                "bad_lon_high.csv",
                "station_id,lat,lon\n0,51.5,185.0\n",
                "Invalid longitude",
            ),
            (
                "bad_lon_low.csv",
                "station_id,lat,lon\n0,51.5,-181.0\n",
                "Invalid longitude",
            ),
        ],
    )
    def test_load_stations_validation_errors(
        self,
        tmp_path: Path,
        filename: str,
        content: str,
        match: str,
    ) -> None:
        """Reject empty files, bad formats, nulls, duplicates, and bad coords."""
        path = tmp_path / filename
        path.write_text(content, encoding="utf-8")
        with pytest.raises(ValueError, match=match):
            walks.load_stations(path)

    def test_build_walks_end_to_end_with_parquet_export(self, tmp_path: Path) -> None:
        """Run full build_walks pipeline producing LCMW v1 and Parquet."""
        base_lat, base_lon = 51.5308, -0.1238
        north_lat = _offset_lat_m(base_lat, 400.0)  # 5 min walk at 4.8 km/h.
        osm_path = _write_osm_xml(
            tmp_path / "london_mini.osm",
            f"""
            <node id="10" lat="{base_lat:.7f}" lon="{base_lon:.7f}"/>
            <node id="11" lat="{north_lat:.7f}" lon="{base_lon:.7f}"/>
            <way id="1">
              <nd ref="10"/>
              <nd ref="11"/>
              <tag k="highway" v="footway"/>
            </way>
            """,
        )
        stations_path = tmp_path / "stations.csv"
        stations_path.write_text(
            f"station_id,lat,lon,name\n0,{base_lat:.7f},{base_lon:.7f},Kings Cross\n",
            encoding="utf-8",
        )
        out_bin = tmp_path / "out" / "h3_walks.bin"
        out_pq = tmp_path / "out" / "h3_walks.parquet"

        result = walks.build_walks(
            osm_path=osm_path,
            stations_path=stations_path,
            out_path=out_bin,
            parquet_out=out_pq,
        )

        assert out_bin.is_file()
        assert out_pq.is_file()
        assert result.bytes_written == out_bin.stat().st_size
        assert result.snapped_stations == 1
        assert result.unsnapped_stations == 0
        assert result.graph_nodes == 2
        assert result.graph_ways == 1

        decoded = walks.read_walks_bin(out_bin)
        assert decoded == result.table
        assert decoded.num_stations == 1
        assert decoded.num_hexes == 2

        df = pl.read_parquet(out_pq)
        assert df.schema == walks.WALKS_PARQUET_SCHEMA
        assert df.height == decoded.num_edges
        rows = {(r["station_id"], r["hex_h3"]): r["walk_mins"] for r in df.to_dicts()}
        h3_origin = h3.str_to_int(h3.latlng_to_cell(base_lat, base_lon, 9))
        h3_north = h3.str_to_int(h3.latlng_to_cell(north_lat, base_lon, 9))
        assert rows[(0, h3_origin)] == 0
        assert rows[(0, h3_north)] == 5
