"""Unit and integration tests for commute_etl.walks."""

import math
import os
import struct
from collections.abc import Collection, Mapping, Sequence
from pathlib import Path

import h3
import polars as pl
import pytest

from commute_etl import cli, walks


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


def _graph(
    coords: Mapping[int, tuple[float, float]],
    adj: Mapping[int, Sequence[tuple[int, float]]],
    street_nodes: Collection[int] = (),
) -> walks.WalkGraph:
    """Build a graph from the place of each node and the links from it."""
    return walks.pack_walk_graph(
        pl.DataFrame(
            [
                (node, lat, lon, node in street_nodes)
                for node, (lat, lon) in coords.items()
            ],
            schema={
                "id": pl.Int64,
                "lat": pl.Float64,
                "lon": pl.Float64,
                "street": pl.Boolean,
            },
            orient="row",
        ),
        pl.DataFrame(
            [(start, *link) for start, links in adj.items() for link in links],
            schema={"start": pl.Int64, "end": pl.Int64, "secs": pl.Float64},
            orient="row",
        ),
        ways_parsed=1,
    )


def _links(graph: walks.WalkGraph) -> dict[int, list[tuple[int, float]]]:
    """List the links from each node, by OSM node ID."""
    ids = graph.points["id"].to_list()
    return {
        node: [
            (ids[graph.neighbours[link]], graph.secs[link])
            for link in range(graph.offsets[i], graph.offsets[i + 1])
        ]
        for i, node in enumerate(ids)
    }


def _main_nodes(graph: walks.WalkGraph) -> set[int]:
    """Find the OSM node IDs in the largest connected part of a graph."""
    flags = walks._largest_scc(graph)
    return {node for node, main in zip(graph.points["id"], flags, strict=True) if main}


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
            {"highway": "service", "access": "discouraged", "foot": "yes"},
            {"highway": "path", "access": "discouraged", "foot": "designated"},
            {"highway": "service", "access": "discouraged", "foot": "permissive"},
            {"highway": "footway", "tunnel": "yes", "foot": "yes"},
            {"highway": "trunk", "foot": "yes"},
            {"highway": "trunk_link", "foot": "designated"},
            {"highway": "trunk", "foot": "sidewalk"},
            {"highway": "trunk", "sidewalk": "both"},
            {"highway": "motorway", "sidewalk": "left"},
            {"highway": "trunk", "sidewalk:left": "separate", "sidewalk:right": "yes"},
            {"highway": "trunk", "sidewalk:left": "yes", "sidewalk:right": "no"},
            {"highway": "trunk", "sidewalk:both": "yes"},
            {"highway": "trunk", "maxspeed": "20 mph"},
            {"highway": "trunk", "maxspeed": "30 mph"},
            {"highway": "trunk", "maxspeed": "40 mph"},
            {"highway": "trunk_link", "maxspeed": "30 mph"},
            {"highway": "trunk", "sidewalk:both": "separate"},
            {"highway": "trunk", "sidewalk:right": "separate", "maxspeed": "70 mph"},
            {"highway": "trunk", "motorroad": "yes", "foot": "yes"},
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
            {"highway": "footway", "foot": "discouraged"},
            {"highway": "primary", "sidewalk": "both", "foot": "discouraged"},
            {"highway": "trunk", "maxspeed": "30 mph", "foot": "discouraged"},
            {
                "highway": "primary",
                "tunnel": "yes",
                "sidewalk": "both",
                "foot": "discouraged",
                "bicycle": "discouraged",
            },
            {"highway": "residential", "foot": "private"},
            {"highway": "service", "access": "private"},
            {"highway": "service", "access": "discouraged"},
            {"highway": "primary", "access": "discouraged"},
            {"highway": "path", "access": "no"},
            {"highway": "motorway"},
            {"highway": "motorway_link"},
            {"highway": "trunk"},
            {"highway": "trunk_link"},
            {"highway": "trunk", "sidewalk": "no"},
            {"highway": "trunk", "foot": "no", "sidewalk": "both"},
            {"highway": "trunk", "access": "private", "sidewalk": "yes"},
            {"highway": "trunk", "access": "discouraged", "sidewalk": "yes"},
            {"highway": "trunk", "motorroad": "yes", "sidewalk": "separate"},
            {"highway": "trunk", "motorroad": "yes", "maxspeed": "40 mph"},
            {"highway": "trunk", "sidewalk:both": "no", "maxspeed": "30 mph"},
            {"highway": "trunk", "foot": "use_sidepath", "maxspeed": "30 mph"},
            {"highway": "trunk", "maxspeed": "50 mph"},
            {"highway": "trunk_link", "maxspeed": "60 mph"},
            {"highway": "motorway", "maxspeed": "30 mph"},
        ],
    )
    def test_non_walkable_ways_excluded(self, tags: dict[str, str]) -> None:
        """Reject forbidden, discouraged, motorway/trunk, non-highway ways."""
        assert walks.is_walkable_way(tags) is False

    def test_rotherhithe_tunnel_excluded_while_foot_tunnels_stay_walkable(
        self,
    ) -> None:
        """Exclude Rotherhithe Tunnel; keep genuine foot tunnels walkable."""
        rotherhithe_tunnel = {
            "highway": "primary",
            "tunnel": "yes",
            "ref": "A101",
            "sidewalk": "both",
            "foot": "discouraged",
            "bicycle": "discouraged",
        }
        greenwich_foot_tunnel = {
            "highway": "footway",
            "tunnel": "yes",
            "foot": "yes",
        }

        assert walks.is_walkable_way(rotherhithe_tunnel) is False
        assert walks.is_cyclable_way(rotherhithe_tunnel) is False
        assert walks.is_walkable_way(greenwich_foot_tunnel) is True
        assert walks.is_walkable_way({"highway": "primary"}) is True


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
        assert set(graph.points["id"]) == {1, 2, 3, 6}
        assert 4 not in graph.points["id"]
        assert 5 not in graph.points["id"]

        adj_1 = dict(_links(graph)[1])
        assert set(adj_1) == {2, 3}
        # 160 m at 4.8 km/h (80 m/min = 4/3 m/s) is 120 seconds.
        assert adj_1[2] == pytest.approx(120.0, rel=1e-3)
        # Steps apply the 1.25x penalty => 150 seconds.
        assert adj_1[3] == pytest.approx(150.0, rel=1e-3)
        assert adj_1[3] / adj_1[2] == pytest.approx(1.25, rel=1e-3)
        # Undirected symmetry.
        assert dict(_links(graph)[2])[1] == pytest.approx(adj_1[2])
        assert dict(_links(graph)[3])[1] == pytest.approx(adj_1[3])

    @pytest.mark.parametrize("access_mode", ["walk", "cycle"])
    def test_extract_walk_graph_marks_streets_that_homes_front(
        self,
        tmp_path: Path,
        access_mode: walks.AccessMode,
    ) -> None:
        """Mark usable streets, but not tracks, private streets or bypasses."""
        ways = [
            ("residential", ""),
            ("primary", ""),
            ("service", ""),
            ("track", ""),
            ("residential", '<tag k="access" v="private"/>'),
            ("trunk", '<tag k="maxspeed" v="30 mph"/>'),
            ("trunk", '<tag k="maxspeed" v="40 mph"/>'),
        ]
        body = "".join(
            f"""
            <node id="{i}" lat="51.53" lon="-0.12{i}"/>
            <node id="{i + 10}" lat="51.54" lon="-0.12{i}"/>
            <way id="{i}">
              <nd ref="{i}"/><nd ref="{i + 10}"/>
              <tag k="highway" v="{highway}"/>{tag}
            </way>"""
            for i, (highway, tag) in enumerate(ways, 1)
        )
        osm_path = _write_osm_xml(tmp_path / "streets.osm", body)

        graph = walks.extract_walk_graph(osm_path, access_mode=access_mode)

        bypass = {7, 17} if access_mode == "cycle" else set()
        assert (
            set(graph.points.filter("street")["id"]) == {1, 11, 2, 12, 6, 16} | bypass
        )
        assert set(graph.points["id"]) == {
            *(1, 11, 2, 12, 3, 13, 4, 14),
            *(6, 16, 7, 17),
        }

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
        assert graph.points.is_empty()
        assert _links(graph) == {}

    def test_extract_walk_graph_triangle_loop_insertion_branches(
        self,
        tmp_path: Path,
    ) -> None:
        """Cover all _add_edge insertion branches with a three-way triangle."""
        n1 = (51.5308, -0.1238)
        n2 = (51.5322, -0.1238)
        n3 = (51.5308, -0.1215)

        # Way 10 inserts (1, 2) with both endpoints unseen.
        # Way 11 inserts (3, 2) with unseen u=3 connecting to existing v=2.
        # Way 12 inserts (1, 3) between two already-present nodes.
        osm_path = _write_osm_xml(
            tmp_path / "triangle.osm",
            f"""
            <node id="1" lat="{n1[0]:.7f}" lon="{n1[1]:.7f}"/>
            <node id="2" lat="{n2[0]:.7f}" lon="{n2[1]:.7f}"/>
            <node id="3" lat="{n3[0]:.7f}" lon="{n3[1]:.7f}"/>
            <way id="10">
              <nd ref="1"/>
              <nd ref="2"/>
              <tag k="highway" v="footway"/>
            </way>
            <way id="11">
              <nd ref="3"/>
              <nd ref="2"/>
              <tag k="highway" v="footway"/>
            </way>
            <way id="12">
              <nd ref="1"/>
              <nd ref="3"/>
              <tag k="highway" v="footway"/>
            </way>
            """,
        )

        graph = walks.extract_walk_graph(osm_path)

        walk_speed_mps = walks.DEFAULT_WALK_SPEED_KMH * (1000.0 / 3600.0)
        w12 = walks.haversine_m(*n1, *n2) / walk_speed_mps
        w23 = walks.haversine_m(*n2, *n3) / walk_speed_mps
        w13 = walks.haversine_m(*n1, *n3) / walk_speed_mps

        assert graph.ways_parsed == 3
        assert set(graph.points["id"]) == {1, 2, 3}
        assert len(_links(graph)[1]) == 2
        assert len(_links(graph)[2]) == 2
        assert len(_links(graph)[3]) == 2
        assert dict(_links(graph)[1]) == pytest.approx({2: w12, 3: w13})
        assert dict(_links(graph)[2]) == pytest.approx({1: w12, 3: w23})
        assert dict(_links(graph)[3]) == pytest.approx({2: w23, 1: w13})

    def test_extract_walk_graph_improves_edge_when_u_has_higher_degree(
        self,
        tmp_path: Path,
    ) -> None:
        """Improve (u, v) weight on both ends when deg(u) > deg(v)."""
        base_lat, base_lon = 51.5308, -0.1238
        n1 = (base_lat, base_lon)
        n2 = (_offset_lat_m(base_lat, 160.0), base_lon)
        n3 = (base_lat, _offset_lon_m(base_lat, base_lon, 160.0))
        n4 = (_offset_lat_m(base_lat, -160.0), base_lon)

        # Give node 1 degree 3 before re-encountering (1, 2) via a faster
        # footway so _add_edge(1, 2, ...) takes the len(adj_u) > len(adj_v)
        # branch and updates both adjacency lists without duplicates.
        osm_path = _write_osm_xml(
            tmp_path / "higher_degree_u.osm",
            f"""
            <node id="1" lat="{n1[0]:.7f}" lon="{n1[1]:.7f}"/>
            <node id="2" lat="{n2[0]:.7f}" lon="{n2[1]:.7f}"/>
            <node id="3" lat="{n3[0]:.7f}" lon="{n3[1]:.7f}"/>
            <node id="4" lat="{n4[0]:.7f}" lon="{n4[1]:.7f}"/>
            <way id="10">
              <nd ref="1"/>
              <nd ref="3"/>
              <tag k="highway" v="footway"/>
            </way>
            <way id="11">
              <nd ref="1"/>
              <nd ref="4"/>
              <tag k="highway" v="footway"/>
            </way>
            <way id="12">
              <nd ref="1"/>
              <nd ref="2"/>
              <tag k="highway" v="steps"/>
            </way>
            <way id="13">
              <nd ref="1"/>
              <nd ref="2"/>
              <tag k="highway" v="footway"/>
            </way>
            """,
        )

        graph = walks.extract_walk_graph(osm_path)

        assert graph.ways_parsed == 4
        assert len(_links(graph)[1]) == 3
        assert len(_links(graph)[2]) == 1
        assert len({nbr for nbr, _ in _links(graph)[1]}) == 3
        assert len({nbr for nbr, _ in _links(graph)[2]}) == 1
        # Footway takes 120 s (replacing the 150 s steps edge on both ends).
        assert dict(_links(graph)[1]) == pytest.approx(
            {2: 120.0, 3: 120.0, 4: 120.0},
            rel=1e-3,
        )
        assert _links(graph)[2] == [(1, pytest.approx(120.0, rel=1e-3))]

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

        graph = _graph(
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
        # The station's own cell has no street, so use the walk to the first.
        assert st0_edges[st0_h3] == round(expected_snap_secs / 60.0)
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

    @staticmethod
    def _mins_to_streets(
        street_secs: Sequence[float],
        *,
        front_homes: int = 0,
        unlinked: int = 0,
        isolated_station: bool = False,
    ) -> int | None:
        """Return the walk to a cell whose streets are these seconds away.

        Args:
            street_secs: Seconds from the station to each street in the cell.
            front_homes: How many of the last of them are streets that homes
                front, rather than footpaths.
            unlinked: Paths to add to the cell that no street leads to.
            isolated_station: Whether the station only has a separate path to
                the first street, as at Heathrow.
        """
        lat, lon = h3.cell_to_latlng(h3.latlng_to_cell(51.5119, -0.1278, 9))
        station = _offset_lat_m(lat, -2000.0), lon
        coords = {0: station} | {
            i: (_offset_lat_m(lat, 5.0 * i), lon)
            for i in range(1, len(street_secs) + unlinked + 1)
        }
        adj: dict[int, list[tuple[int, float]]] = {
            0: [(i, secs) for i, secs in enumerate(street_secs, 1)]
        }
        adj |= {i: [(0, secs)] for i, secs in adj[0]}
        if isolated_station:
            # Link the other streets to each other, but not to the station.
            others = range(2, len(street_secs) + 1)
            adj = {0: adj[0][:1], 1: adj[1]}
            adj |= {i: [(j, 1.0) for j in others if j != i] for i in others}
        last = len(street_secs) + 1
        graph = _graph(
            coords=coords,
            adj=adj,
            street_nodes=range(last - front_homes, last),
        )
        table = walks.compute_walks_table(graph, [walks.Station(0, *station)]).table
        cell = h3.str_to_int(h3.latlng_to_cell(lat, lon, 9))
        assert {h3.latlng_to_cell(*coords[i], 9) for i in coords if i} == {
            h3.int_to_str(cell)
        }
        return dict(table.station_edges(0)).get(cell)

    def test_each_cell_uses_the_walk_from_its_typical_street(self) -> None:
        """Use the median street, whichever one is closest or in the middle."""
        # The first is nearest the middle, but is a long way round.
        assert self._mins_to_streets([1560, 240, 660, 720, 780]) == 12

    def test_footpaths_do_not_outvote_streets_that_homes_front(self) -> None:
        """Use only the streets once a cell has three points on them."""
        park_paths = [1800, 1860, 1920, 1980, 2040]
        assert self._mins_to_streets([*park_paths, 660, 720], front_homes=2) == 31
        secs = [*park_paths, 660, 720, 780]
        assert self._mins_to_streets(secs, front_homes=3) == 12
        # Homes past the limit are too far, however close the paths are.
        secs = [600, 600, 600, 600, 2760, 2820, 2880]
        assert self._mins_to_streets(secs, front_homes=3) is None

    def test_streets_past_the_limit_count_towards_the_median(self) -> None:
        """Drop a cell once most of its streets are over 45 minutes away."""
        assert self._mins_to_streets([2400, 2460, 2640, 2760, 2820]) == 44
        assert self._mins_to_streets([2400, 2460, 2760, 2820, 2880]) is None
        # Take the lower of two middle streets, so half in reach is enough.
        assert self._mins_to_streets([2400, 2460, 2760, 2820]) == 41

    def test_paths_without_a_street_do_not_count_towards_the_median(self) -> None:
        """Ignore paths that no walk could reach, such as private gardens."""
        assert self._mins_to_streets([600, 660, 720], unlinked=6) == 11

    def test_station_away_from_the_streets_keeps_the_cells_it_reaches(self) -> None:
        """Leave out streets that a station's separate paths never join."""
        streets = [600, 0, 0, 0, 0]
        assert self._mins_to_streets(streets, isolated_station=True) == 10
        assert (
            self._mins_to_streets(streets, front_homes=4, isolated_station=True) == 10
        )

    def test_station_cell_keeps_its_own_walk_when_another_is_closer(self) -> None:
        """Give a station's own cell its real walk, however close others are."""
        own = h3.latlng_to_cell(51.5119, -0.1278, 9)
        lat, lon = h3.cell_to_latlng(own)
        station = (_offset_lat_m(lat, -120.0), lon)
        other = (_offset_lat_m(lat, -400.0), lon)
        own_id = h3.str_to_int(own)
        assert h3.latlng_to_cell(*station, 9) == own
        assert h3.latlng_to_cell(*other, 9) != own

        def own_mins(other_secs: float, mode: walks.AccessMode = "walk") -> int:
            graph = _graph(
                coords={1: station, 2: (lat, lon), 3: other, 4: (lat, lon)},
                adj={
                    1: [(2, 240.0), (3, other_secs), (4, 240.0)],
                    2: [(1, 240.0)],
                    3: [(1, other_secs)],
                    4: [(1, 240.0)],
                },
            )
            stations = [walks.Station(0, *station)]
            table = walks.compute_walks_table(graph, stations, access_mode=mode).table
            return dict(table.station_edges(0))[own_id]

        assert own_mins(300.0) == 4
        assert own_mins(180.0) == 4
        # Cycling adds two minutes to lock up.
        assert own_mins(180.0, "cycle") == 6

    def test_empty_stations_produces_valid_empty_table(self) -> None:
        """Handle an empty station list cleanly without error."""
        graph = _graph({}, {})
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
            (46, 4.8, 300.0, 1.25, "max_walk_mins"),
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

    def test_validate_parameters_accepts_walk_cutoff_bounds(self) -> None:
        """Accept 0 to 45 minutes for walks and 0 to 30 for cycling."""
        walks._validate_parameters(max_walk_mins=0)
        walks._validate_parameters(max_walk_mins=45)
        walks._validate_parameters(max_walk_mins=30, access_mode="cycle")
        with pytest.raises(ValueError, match="max_walk_mins"):
            walks._validate_parameters(max_walk_mins=31, access_mode="cycle")

    @pytest.mark.parametrize(
        ("access_mode", "expected"),
        [
            # 30.4 minutes must not round down into the website's 30 default.
            ("walk", {1680.0: 28, 1800.0: 30, 1824.0: 31, 2700.0: 45}),
            ("cycle", {1680.0: 30}),
        ],
    )
    def test_default_cutoff_is_45_mins_walking_and_30_cycling(
        self,
        access_mode: walks.AccessMode,
        expected: dict[float, int],
    ) -> None:
        """Stop at each mode's limit and keep walks over 30 above 30."""
        base_lat, base_lon = 51.5308, -0.1238
        edge_secs = [1680.0, 1800.0, 1824.0, 2700.0, 2760.0]
        lats = [_offset_lat_m(base_lat, 800.0 * i) for i in range(1, 6)]

        graph = _graph(
            coords={
                1: (base_lat, base_lon),
                **{i: (lat, base_lon) for i, lat in enumerate(lats, start=2)},
            },
            adj={
                1: list(enumerate(edge_secs, start=2)),
                **{i: [(1, secs)] for i, secs in enumerate(edge_secs, start=2)},
            },
        )
        stations = [walks.Station(station_id=0, lat=base_lat, lon=base_lon)]

        result = walks.compute_walks_table(graph, stations, access_mode=access_mode)

        edges = dict(result.table.station_edges(0))
        mins_by_secs = {
            secs: edges[cell]
            for secs, lat in zip(edge_secs, lats, strict=True)
            if (cell := h3.str_to_int(h3.latlng_to_cell(lat, base_lon, 9))) in edges
        }
        assert mins_by_secs == expected

    def test_dijkstra_bounded_returns_empty_when_initial_exceeds_cutoff(
        self,
    ) -> None:
        """Return no reached nodes when snap_secs exceeds max_walk_secs."""
        point = (51.5, -0.1)
        graph = _graph({1: point, 2: point}, {1: [(2, 30.0)], 2: [(1, 30.0)]})
        assert walks._dijkstra_bounded(graph, 0, 61.0, 60.0) == {}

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
        assert dict(result.table.station_edges(0)) == {st_h3: 1}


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
            edge_walk_mins=(0, 7, 0, 30),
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
        assert unpacked_edge_walk_mins == (0, 7, 0, 30)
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

        # Walk minutes == 45 is accepted (inclusive limit).
        max_mins = b"".join(
            (
                struct.pack("<4sHHIII", b"LCMW", 1, 0, 2, 1, 2),
                struct.pack("<2Q", 100, 200),
                struct.pack("<2I", 0, 2),
                struct.pack("<2H", 0, 1),
                bytes((0, 45)),
            )
        )
        assert walks.deserialize_walks_bin(max_mins).edge_walk_mins == (0, 45)

        # Walk minutes exceeding 45.
        bad_mins = b"".join(
            (
                struct.pack("<4sHHIII", b"LCMW", 1, 0, 2, 1, 2),
                struct.pack("<2Q", 100, 200),
                struct.pack("<2I", 0, 2),
                struct.pack("<2H", 0, 1),
                bytes((0, 46)),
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


class TestMultiOsmExtracts:
    """Tests for merging multiple OSM extracts and repeated --osm CLI usage."""

    def test_disjoint_extracts_build_full_sheds_for_london_and_commuter_belt(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """Snap and route stations across two disjoint regional OSM extracts."""
        # Two short streets are too few homes to map otherwise.
        monkeypatch.setattr(walks, "_MIN_HOME_CELLS", 1)
        # Station 0: King's Cross (Greater London).
        ldn_lat, ldn_lon = 51.5308, -0.1238
        ldn_north = _offset_lat_m(ldn_lat, 400.0)  # 5 min at 4.8 km/h.
        london_osm = _write_osm_xml(
            tmp_path / "greater_london.osm",
            f"""
            <node id="1" lat="{ldn_lat:.7f}" lon="{ldn_lon:.7f}"/>
            <node id="2" lat="{ldn_north:.7f}" lon="{ldn_lon:.7f}"/>
            <way id="10">
              <nd ref="1"/>
              <nd ref="2"/>
              <tag k="highway" v="footway"/>
            </way>
            """,
        )

        # Station 1: Hatfield (commuter belt outside Greater London).
        hat_lat, hat_lon = 51.7636, -0.2165
        hat_north = _offset_lat_m(hat_lat, 800.0)  # 10 min at 4.8 km/h.
        east_osm = _write_osm_xml(
            tmp_path / "east_of_england.osm",
            f"""
            <node id="101" lat="{hat_lat:.7f}" lon="{hat_lon:.7f}"/>
            <node id="102" lat="{hat_north:.7f}" lon="{hat_lon:.7f}"/>
            <way id="20">
              <nd ref="101"/>
              <nd ref="102"/>
              <tag k="highway" v="residential"/>
            </way>
            """,
        )

        stations_path = tmp_path / "stations.csv"
        stations_path.write_text(
            "station_id,lat,lon,name\n"
            f"0,{ldn_lat:.7f},{ldn_lon:.7f},Kings Cross\n"
            f"1,{hat_lat:.7f},{hat_lon:.7f},Hatfield\n",
            encoding="utf-8",
        )

        # Single London extract leaves Hatfield unsnapped (origin hex only).
        single_res = walks.build_walks(
            osm_path=london_osm,
            stations_path=stations_path,
            out_path=tmp_path / "single.bin",
        )
        assert single_res.snapped_stations == 1
        assert single_res.unsnapped_stations == 1

        # Merging both extracts snaps and routes both stations into one binary.
        out_bin = tmp_path / "merged.bin"
        merged_res = walks.build_walks(
            osm_path=[london_osm, east_osm],
            stations_path=stations_path,
            out_path=out_bin,
        )
        assert merged_res.snapped_stations == 2
        assert merged_res.unsnapped_stations == 0
        assert merged_res.graph_nodes == 4
        assert merged_res.graph_ways == 2

        table = walks.read_walks_bin(out_bin)
        ldn_origin_h3 = h3.str_to_int(h3.latlng_to_cell(ldn_lat, ldn_lon, 9))
        ldn_north_h3 = h3.str_to_int(h3.latlng_to_cell(ldn_north, ldn_lon, 9))
        hat_origin_h3 = h3.str_to_int(h3.latlng_to_cell(hat_lat, hat_lon, 9))
        hat_north_h3 = h3.str_to_int(h3.latlng_to_cell(hat_north, hat_lon, 9))

        assert dict(table.station_edges(0)) == {ldn_origin_h3: 0, ldn_north_h3: 5}
        assert dict(table.station_edges(1)) == {hat_origin_h3: 0, hat_north_h3: 10}

    def test_first_extract_decides_where_a_shared_point_is(
        self, tmp_path: Path
    ) -> None:
        """Keep the first file's position when two files disagree."""
        lat, lon = 51.5308, -0.1238
        paths = [
            _write_osm_xml(
                tmp_path / f"{metres}.osm",
                f"""
                <node id="1" lat="{lat:.7f}" lon="{lon:.7f}"/>
                <node id="2" lat="{_offset_lat_m(lat, metres):.7f}" lon="{lon:.7f}"/>
                <way id="10">
                  <nd ref="1"/><nd ref="2"/>
                  <tag k="highway" v="footway"/>
                </way>
                """,
            )
            for metres in (100.0, 200.0)
        ]
        for order, metres in ((paths, 100.0), (paths[::-1], 200.0)):
            graph = walks.extract_walk_graph(order)
            assert graph.points["lat"][1] == pytest.approx(_offset_lat_m(lat, metres))

    def test_overlapping_extracts_deduplicate_edges_and_match_single_extract(
        self,
        tmp_path: Path,
    ) -> None:
        """Deduplicate shared border nodes/ways and match a combined extract."""
        base_lat, base_lon = 51.3762, -0.0982  # Croydon border area.
        n1 = (base_lat, base_lon)
        n2 = (_offset_lat_m(base_lat, 240.0), base_lon)  # 3 min north.
        n3 = (_offset_lat_m(base_lat, 480.0), base_lon)  # 6 min north.
        n4 = (_offset_lat_m(base_lat, 720.0), base_lon)  # 9 min north.
        n5 = (base_lat, _offset_lon_m(base_lat, base_lon, 400.0))  # 5 min east.
        n6 = (_offset_lat_m(base_lat, 720.0), _offset_lon_m(base_lat, base_lon, 400.0))
        n7 = (
            _offset_lat_m(base_lat, 480.0),
            _offset_lon_m(base_lat, base_lon, -240.0),
        )

        nodes_xml = {
            1: f'<node id="1" lat="{n1[0]:.7f}" lon="{n1[1]:.7f}"/>',
            2: f'<node id="2" lat="{n2[0]:.7f}" lon="{n2[1]:.7f}"/>',
            3: f'<node id="3" lat="{n3[0]:.7f}" lon="{n3[1]:.7f}"/>',
            4: f'<node id="4" lat="{n4[0]:.7f}" lon="{n4[1]:.7f}"/>',
            5: f'<node id="5" lat="{n5[0]:.7f}" lon="{n5[1]:.7f}"/>',
            6: f'<node id="6" lat="{n6[0]:.7f}" lon="{n6[1]:.7f}"/>',
            7: f'<node id="7" lat="{n7[0]:.7f}" lon="{n7[1]:.7f}"/>',
        }

        # Way 100 (1-2-3) is fully duplicated across both extracts.
        # Way 104 (7-3-4) crosses the border with opposite ends clipped:
        # extract A has nodes 7 and 3 without 4, while extract B has nodes 3
        # and 4 without 7, and neither segment appears in any other way.
        extract_a = _write_osm_xml(
            tmp_path / "extract_a.osm",
            f"""
            {nodes_xml[1]}
            {nodes_xml[2]}
            {nodes_xml[3]}
            {nodes_xml[5]}
            {nodes_xml[7]}
            <way id="100">
              <nd ref="1"/>
              <nd ref="2"/>
              <nd ref="3"/>
              <tag k="highway" v="footway"/>
            </way>
            <way id="104">
              <nd ref="7"/>
              <nd ref="3"/>
              <nd ref="4"/>
              <tag k="highway" v="footway"/>
            </way>
            <way id="102">
              <nd ref="1"/>
              <nd ref="5"/>
              <tag k="highway" v="footway"/>
            </way>
            """,
        )
        extract_b = _write_osm_xml(
            tmp_path / "extract_b.osm",
            f"""
            {nodes_xml[1]}
            {nodes_xml[2]}
            {nodes_xml[3]}
            {nodes_xml[4]}
            {nodes_xml[6]}
            <way id="100">
              <nd ref="1"/>
              <nd ref="2"/>
              <nd ref="3"/>
              <tag k="highway" v="footway"/>
            </way>
            <way id="104">
              <nd ref="7"/>
              <nd ref="3"/>
              <nd ref="4"/>
              <tag k="highway" v="footway"/>
            </way>
            <way id="103">
              <nd ref="4"/>
              <nd ref="6"/>
              <tag k="highway" v="footway"/>
            </way>
            """,
        )
        combined = _write_osm_xml(
            tmp_path / "combined.osm",
            f"""
            {nodes_xml[1]}
            {nodes_xml[2]}
            {nodes_xml[3]}
            {nodes_xml[4]}
            {nodes_xml[5]}
            {nodes_xml[6]}
            {nodes_xml[7]}
            <way id="100">
              <nd ref="1"/>
              <nd ref="2"/>
              <nd ref="3"/>
              <tag k="highway" v="footway"/>
            </way>
            <way id="104">
              <nd ref="7"/>
              <nd ref="3"/>
              <nd ref="4"/>
              <tag k="highway" v="footway"/>
            </way>
            <way id="102">
              <nd ref="1"/>
              <nd ref="5"/>
              <tag k="highway" v="footway"/>
            </way>
            <way id="103">
              <nd ref="4"/>
              <nd ref="6"/>
              <tag k="highway" v="footway"/>
            </way>
            """,
        )

        g_merged = walks.extract_walk_graph([extract_a, extract_b])
        g_reversed = walks.extract_walk_graph([extract_b, extract_a])
        g_combined = walks.extract_walk_graph(combined)

        assert g_merged.points.equals(g_combined.points)
        assert g_reversed.points.equals(g_combined.points)
        assert g_combined.ways_parsed == 4
        assert g_merged.ways_parsed == 4
        assert g_reversed.ways_parsed == 4
        assert set(dict(_links(g_merged)[3])) == {2, 4, 7}

        # Verify zero duplicate neighbor entries and exact edge-weight parity.
        for graph in (g_merged, g_reversed, g_combined):
            for node_id, edges in _links(graph).items():
                neighbors = [nbr for nbr, _ in edges]
                assert len(neighbors) == len(set(neighbors)), (
                    f"duplicate edges on node {node_id}"
                )
        for node_id, expected_edges in _links(g_combined).items():
            expected_map = dict(expected_edges)
            assert dict(_links(g_merged)[node_id]) == pytest.approx(expected_map)
            assert dict(_links(g_reversed)[node_id]) == pytest.approx(expected_map)

        # Verify bit-for-bit identical LCMW binary output across all variants.
        stations_path = tmp_path / "stations.csv"
        stations_path.write_text(
            f"station_id,lat,lon\n0,{n1[0]:.7f},{n1[1]:.7f}\n",
            encoding="utf-8",
        )
        bin_merged = tmp_path / "merged.bin"
        bin_reversed = tmp_path / "reversed.bin"
        bin_combined = tmp_path / "combined.bin"

        res_merged = walks.build_walks(
            [extract_a, extract_b], stations_path, bin_merged
        )
        res_reversed = walks.build_walks(
            [extract_b, extract_a], stations_path, bin_reversed
        )
        res_combined = walks.build_walks(combined, stations_path, bin_combined)

        assert res_merged.table == res_combined.table
        assert res_reversed.table == res_combined.table
        assert bin_merged.read_bytes() == bin_combined.read_bytes()
        assert bin_reversed.read_bytes() == bin_combined.read_bytes()

    def test_parallel_ways_between_same_nodes_keep_minimum_weight(
        self,
        tmp_path: Path,
    ) -> None:
        """Retain the faster edge when two ways connect the same node pair."""
        base_lat, base_lon = 51.5308, -0.1238
        north_lat = _offset_lat_m(base_lat, 160.0)
        nodes = (
            f'<node id="1" lat="{base_lat:.7f}" lon="{base_lon:.7f}"/>\n'
            f'<node id="2" lat="{north_lat:.7f}" lon="{base_lon:.7f}"/>\n'
        )
        steps_osm = _write_osm_xml(
            tmp_path / "steps.osm",
            f'{nodes}<way id="10"><nd ref="1"/><nd ref="2"/>'
            '<tag k="highway" v="steps"/></way>',
        )
        ramp_osm = _write_osm_xml(
            tmp_path / "ramp.osm",
            f'{nodes}<way id="11"><nd ref="1"/><nd ref="2"/>'
            '<tag k="highway" v="footway"/></way>',
        )

        for pair in ([steps_osm, ramp_osm], [ramp_osm, steps_osm]):
            graph = walks.extract_walk_graph(pair)
            assert graph.ways_parsed == 2
            assert len(_links(graph)[1]) == 1
            assert len(_links(graph)[2]) == 1
            # Footway takes 120 s (vs 150 s with steps penalty).
            assert _links(graph)[1][0] == (2, pytest.approx(120.0, rel=1e-3))
            assert _links(graph)[2][0] == (1, pytest.approx(120.0, rel=1e-3))

    def test_duplicate_file_paths_are_deduplicated_before_parsing(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """Collapse identical resolved OSM files so each extract parses once."""
        base_lat, base_lon = 51.5308, -0.1238
        north_lat = _offset_lat_m(base_lat, 160.0)
        osm_a = _write_osm_xml(
            tmp_path / "london.osm",
            f"""
            <node id="1" lat="{base_lat:.7f}" lon="{base_lon:.7f}"/>
            <node id="2" lat="{north_lat:.7f}" lon="{base_lon:.7f}"/>
            <way id="10">
              <nd ref="1"/>
              <nd ref="2"/>
              <tag k="highway" v="footway"/>
            </way>
            """,
        )
        osm_symlink = tmp_path / "london_link.osm"
        osm_symlink.symlink_to(osm_a)
        osm_hardlink = tmp_path / "london_hardlink.osm"
        osm_hardlink.hardlink_to(osm_a)
        subdir = tmp_path / "subdir"
        subdir.mkdir()
        osm_parent_alias = subdir / ".." / "london.osm"
        assert osm_hardlink.resolve() != osm_a.resolve()
        assert str(osm_parent_alias) != str(osm_a)

        parsed_files: list[str] = []
        orig_apply = walks._WalkGraphHandler.apply_file

        def spy_apply(
            self: walks._WalkGraphHandler,
            filename: str,
            *args: object,
            **kwargs: object,
        ) -> None:
            parsed_files.append(filename)
            orig_apply(self, filename, *args, **kwargs)  # type: ignore[arg-type]

        monkeypatch.setattr(walks._WalkGraphHandler, "apply_file", spy_apply)

        graph = walks.extract_walk_graph(
            [osm_a, osm_symlink, osm_hardlink, osm_parent_alias]
        )
        assert parsed_files == [str(osm_a)]
        assert graph.ways_parsed == 1
        assert len(_links(graph)[1]) == 1

    def test_cli_repeated_osm_flag_builds_merged_snapshot(
        self,
        tmp_path: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """Accept repeatable --osm flags in `commute-etl walks build`."""
        monkeypatch.setattr(walks, "_MIN_HOME_CELLS", 1)
        monkeypatch.setattr(cli, "load_dotenv", lambda: None)
        ldn_lat, ldn_lon = 51.5308, -0.1238
        ldn_north = _offset_lat_m(ldn_lat, 400.0)
        osm_a = _write_osm_xml(
            tmp_path / "a.osm",
            f"""
            <node id="1" lat="{ldn_lat:.7f}" lon="{ldn_lon:.7f}"/>
            <node id="2" lat="{ldn_north:.7f}" lon="{ldn_lon:.7f}"/>
            <way id="10"><nd ref="1"/><nd ref="2"/><tag k="highway" v="footway"/></way>
            """,
        )
        hat_lat, hat_lon = 51.7636, -0.2165
        hat_north = _offset_lat_m(hat_lat, 400.0)
        osm_b = _write_osm_xml(
            tmp_path / "b.osm",
            f"""
            <node id="101" lat="{hat_lat:.7f}" lon="{hat_lon:.7f}"/>
            <node id="102" lat="{hat_north:.7f}" lon="{hat_lon:.7f}"/>
            <way id="20">
              <nd ref="101"/>
              <nd ref="102"/>
              <tag k="highway" v="residential"/>
            </way>
            """,
        )
        stations_csv = tmp_path / "stations.csv"
        stations_csv.write_text(
            "station_id,lat,lon,name\n"
            f"0,{ldn_lat:.7f},{ldn_lon:.7f},Kings Cross\n"
            f"1,{hat_lat:.7f},{hat_lon:.7f},Hatfield\n",
            encoding="utf-8",
        )
        out_bin = tmp_path / "h3_walks.bin"
        out_pq = tmp_path / "h3_walks.parquet"

        exit_code = cli.main(
            [
                "walks",
                "build",
                "--osm",
                str(osm_a),
                "--osm",
                str(osm_b),
                "--stations",
                str(stations_csv),
                "--out",
                str(out_bin),
                "--parquet-out",
                str(out_pq),
            ]
        )

        assert exit_code == 0
        output = capsys.readouterr().out
        assert "2 stations (2 snapped, 0 unsnapped)" in output
        assert out_bin.is_file()
        assert out_pq.is_file()
        table = walks.read_walks_bin(out_bin)
        assert table.num_stations == 2
        assert len(table.station_edges(0)) == 2
        assert len(table.station_edges(1)) == 2

    def test_open_country_is_only_mapped_around_london_stations(
        self, tmp_path: Path
    ) -> None:
        """Keep London whole, but only places with homes elsewhere."""

        def walk_north(
            lat: float, lon: float, road: str, mapped_cells: Sequence[int] = ()
        ) -> tuple[set[int], int]:
            """Map a station on a 2 km road, and find an area well along it."""
            nodes = [_offset_lat_m(lat, 100.0 * step) for step in range(21)]
            osm = _write_osm_xml(
                tmp_path / "road.osm",
                "".join(
                    f'<node id="{i}" lat="{at:.7f}" lon="{lon}"/>'
                    for i, at in enumerate(nodes, 1)
                )
                + '<way id="1">'
                + "".join(f'<nd ref="{i}"/>' for i in range(1, len(nodes) + 1))
                + f'<tag k="highway" v="{road}"/></way>',
            )
            table = walks.compute_walks_table(
                walks.extract_walk_graph(osm),
                [walks.Station(0, lat, lon)],
                mapped_cells=mapped_cells,
            ).table
            along = h3.str_to_int(h3.latlng_to_cell(nodes[12], lon, 9))
            return set(table.hex_h3_indices), along

        london = (51.5308, -0.1238)
        hatfield = (51.7636, -0.2165)
        mapped, along = walk_north(*london, "tertiary")
        assert along in mapped
        mapped, along = walk_north(*hatfield, "residential")
        assert along in mapped
        mapped, along = walk_north(*hatfield, "tertiary")
        station = h3.str_to_int(h3.latlng_to_cell(*hatfield, 9))
        assert mapped == {station}
        # Keep the walk to a bus from an area that a London station put there.
        mapped, _ = walk_north(*hatfield, "tertiary", mapped_cells=[along, 1])
        assert mapped == {station, along}

        # A lone lane in a field is not a place to live, but a village is.
        lane, *around = h3.grid_disk(h3.latlng_to_cell(*hatfield, 9), 1)
        assert walks._cells_to_map([], [], {lane, around[0]}) == set()
        assert h3.str_to_int(lane) in walks._cells_to_map(
            [], [], {lane, around[0], around[1]}
        )

    def test_multi_osm_error_paths(
        self,
        tmp_path: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """Reject empty lists, missing files, directories, and output collisions."""
        monkeypatch.setattr(cli, "load_dotenv", lambda: None)
        osm_a = _write_osm_xml(
            tmp_path / "a.osm",
            """
            <node id="1" lat="51.5308" lon="-0.1238"/>
            <node id="2" lat="51.5322" lon="-0.1238"/>
            <way id="10"><nd ref="1"/><nd ref="2"/><tag k="highway" v="footway"/></way>
            """,
        )
        osm_b = _write_osm_xml(
            tmp_path / "b.osm",
            """
            <node id="3" lat="51.7636" lon="-0.2165"/>
            <node id="4" lat="51.7650" lon="-0.2165"/>
            <way id="20"><nd ref="3"/><nd ref="4"/><tag k="highway" v="footway"/></way>
            """,
        )
        osm_b_bytes = osm_b.read_bytes()
        stations_csv = tmp_path / "stations.csv"
        stations_csv.write_text(
            "station_id,lat,lon\n0,51.5308,-0.1238\n",
            encoding="utf-8",
        )
        out_bin = tmp_path / "h3_walks.bin"

        # Empty sequence of OSM paths.
        with pytest.raises(ValueError, match="At least one OSM file path"):
            walks.extract_walk_graph([])
        with pytest.raises(ValueError, match="At least one OSM file path"):
            walks.build_walks([], stations_csv, out_bin)

        # Bare string and sequences containing non-Path items are rejected.
        with pytest.raises(TypeError, match="Path"):
            walks.extract_walk_graph(str(osm_a))  # type: ignore[arg-type]
        with pytest.raises(TypeError, match="Path"):
            walks.extract_walk_graph([osm_a, str(osm_b)])  # type: ignore[arg-type]

        # One missing file among multiple.
        missing_osm = tmp_path / "missing.osm"
        with pytest.raises(FileNotFoundError, match="OSM file not found"):
            walks.build_walks([osm_a, missing_osm], stations_csv, out_bin)

        # Directory passed as one --osm input.
        osm_dir = tmp_path / "osm_dir"
        osm_dir.mkdir()
        with pytest.raises(ValueError, match="directory"):
            walks.build_walks([osm_a, osm_dir], stations_csv, out_bin)

        # Non-regular file (FIFO) passed as one --osm input.
        if hasattr(os, "mkfifo"):
            fifo_path = tmp_path / "extract.fifo"
            os.mkfifo(fifo_path)
            with pytest.raises(ValueError, match="not a regular file"):
                walks.extract_walk_graph([osm_a, fifo_path])

        # Binary output colliding with second --osm input (and via symlink).
        with pytest.raises(ValueError, match="overwrite input"):
            walks.build_walks([osm_a, osm_b], stations_csv, osm_b)

        osm_b_link = tmp_path / "b_link.osm"
        osm_b_link.symlink_to(osm_b)
        with pytest.raises(ValueError, match="overwrite input"):
            walks.build_walks([osm_a, osm_b], stations_csv, osm_b_link)

        # Parquet output colliding with second --osm input.
        with pytest.raises(ValueError, match="overwrite input"):
            walks.build_walks(
                [osm_a, osm_b],
                stations_csv,
                out_bin,
                parquet_out=osm_b,
            )

        # Binary output colliding with Parquet output or stations input.
        with pytest.raises(ValueError, match="must be different"):
            walks.build_walks(
                [osm_a, osm_b],
                stations_csv,
                out_bin,
                parquet_out=out_bin,
            )
        with pytest.raises(ValueError, match="overwrite input"):
            walks.build_walks([osm_a, osm_b], stations_csv, stations_csv)

        # Output path is a directory.
        out_dir = tmp_path / "out_dir"
        out_dir.mkdir()
        with pytest.raises(ValueError, match="directory"):
            walks.build_walks([osm_a, osm_b], stations_csv, out_dir)
        with pytest.raises(ValueError, match="directory"):
            walks.build_walks(
                [osm_a, osm_b],
                stations_csv,
                out_bin,
                parquet_out=out_dir,
            )

        # CLI returns exit code 2 cleanly for directory, missing file, and collision.
        for bad_argv, expected_err in (
            (
                [
                    "walks",
                    "build",
                    "--osm",
                    str(osm_a),
                    "--osm",
                    str(missing_osm),
                    "--stations",
                    str(stations_csv),
                    "--out",
                    str(out_bin),
                ],
                "OSM file not found",
            ),
            (
                [
                    "walks",
                    "build",
                    "--osm",
                    str(osm_a),
                    "--osm",
                    str(osm_dir),
                    "--stations",
                    str(stations_csv),
                    "--out",
                    str(out_bin),
                ],
                "directory",
            ),
            (
                [
                    "walks",
                    "build",
                    "--osm",
                    str(osm_a),
                    "--osm",
                    str(osm_b),
                    "--stations",
                    str(stations_csv),
                    "--out",
                    str(osm_b),
                ],
                "overwrite input",
            ),
        ):
            code = cli.main(bad_argv)
            assert code == 2
            assert expected_err in capsys.readouterr().err

        # Input file contents remained untouched across all collision attempts.
        assert osm_b.read_bytes() == osm_b_bytes


class TestCycleMode:
    """Tests for OSM bicycle-network extraction, one-way handling, and timing."""

    @pytest.mark.parametrize(
        "tags",
        [
            {"highway": "cycleway"},
            {"highway": "residential"},
            {"highway": "living_street"},
            {"highway": "unclassified"},
            {"highway": "tertiary"},
            {"highway": "tertiary_link"},
            {"highway": "secondary"},
            {"highway": "secondary_link"},
            {"highway": "primary"},
            {"highway": "primary_link"},
            {"highway": "trunk"},
            {"highway": "trunk_link"},
            {"highway": "service"},
            {"highway": "track"},
            {"highway": "bridleway"},
            {"highway": "path", "bicycle": "yes"},
            {"highway": "footway", "bicycle": "designated"},
            {"highway": "pedestrian", "bicycle": "permissive"},
            {"highway": "footway", "segregated": "yes"},
            {"highway": "path", "segregated": "yes"},
            {"highway": "service", "access": "private", "bicycle": "permissive"},
            {"highway": "cycleway", "access": "no", "bicycle": "yes"},
            {"highway": "service", "access": "discouraged", "bicycle": "yes"},
            {"highway": "cycleway", "access": "discouraged", "bicycle": "designated"},
            {"highway": "primary", "access": "discouraged", "bicycle": "permissive"},
        ],
    )
    def test_cyclable_ways_included(self, tags: dict[str, str]) -> None:
        """Accept bicycle-routable highway tag combinations."""
        assert walks.is_cyclable_way(tags) is True

    @pytest.mark.parametrize(
        "tags",
        [
            {},
            {"building": "yes"},
            {"highway": "motorway"},
            {"highway": "motorway_link"},
            {"highway": "motorway", "bicycle": "yes"},
            {"highway": "steps"},
            {"highway": "steps", "bicycle": "yes"},
            {"highway": "bus_guideway"},
            {"highway": "raceway"},
            {"highway": "proposed"},
            {"highway": "construction"},
            {"highway": "corridor"},
            {"highway": "footway"},
            {"highway": "path"},
            {"highway": "pedestrian"},
            {"highway": "residential", "bicycle": "no"},
            {"highway": "cycleway", "bicycle": "private"},
            {"highway": "primary", "bicycle": "discouraged"},
            {"highway": "cycleway", "bicycle": "discouraged"},
            {
                "highway": "primary",
                "tunnel": "yes",
                "sidewalk": "both",
                "foot": "discouraged",
                "bicycle": "discouraged",
            },
            {"highway": "footway", "bicycle": "dismount"},
            {"highway": "footway", "bicycle": "dismount", "segregated": "yes"},
            {"highway": "footway", "bicycle": "discouraged", "segregated": "yes"},
            {"highway": "service", "access": "private"},
            {"highway": "service", "access": "discouraged"},
            {"highway": "primary", "access": "discouraged"},
            {"highway": "track", "access": "no"},
            {"highway": "footway", "access": "private", "segregated": "yes"},
            {"highway": "footway", "access": "discouraged", "segregated": "yes"},
        ],
    )
    def test_non_cyclable_ways_excluded(self, tags: dict[str, str]) -> None:
        """Reject motorways, steps, forbidden, discouraged, bare footways."""
        assert walks.is_cyclable_way(tags) is False

    def test_cycle_oneway_reverse_dijkstra_directionality(
        self,
        tmp_path: Path,
    ) -> None:
        """Model home->station travel via reversed edges on one-way streets."""
        base_lat, base_lon = 51.5308, -0.1238
        # Five isolated pairs separated by ~5 km so stations never cross-snap.
        p1_a = (base_lat, base_lon)
        p1_b = (_offset_lat_m(base_lat, 500.0), base_lon)

        p2_lat = _offset_lat_m(base_lat, 5000.0)
        p2_a = (p2_lat, base_lon)
        p2_b = (_offset_lat_m(p2_lat, 500.0), base_lon)

        p3_lon = _offset_lon_m(base_lat, base_lon, 5000.0)
        p3_a = (base_lat, p3_lon)
        p3_b = (_offset_lat_m(base_lat, 500.0), p3_lon)

        p4_a = (p2_lat, p3_lon)
        p4_b = (_offset_lat_m(p2_lat, 500.0), p3_lon)

        p5_lat = _offset_lat_m(base_lat, 10000.0)
        p5_a = (p5_lat, base_lon)
        p5_b = (_offset_lat_m(p5_lat, 500.0), base_lon)

        osm_path = _write_osm_xml(
            tmp_path / "oneway_cycle.osm",
            f"""
            <!-- Pair 1: oneway=yes (1 -> 2), home 1 to station 2. -->
            <node id="1" lat="{p1_a[0]:.7f}" lon="{p1_a[1]:.7f}"/>
            <node id="2" lat="{p1_b[0]:.7f}" lon="{p1_b[1]:.7f}"/>
            <way id="10">
              <nd ref="1"/><nd ref="2"/>
              <tag k="highway" v="residential"/>
              <tag k="oneway" v="yes"/>
            </way>

            <!-- Pair 2: oneway=-1 (4 -> 3), home 4 to station 3. -->
            <node id="3" lat="{p2_a[0]:.7f}" lon="{p2_a[1]:.7f}"/>
            <node id="4" lat="{p2_b[0]:.7f}" lon="{p2_b[1]:.7f}"/>
            <way id="20">
              <nd ref="3"/><nd ref="4"/>
              <tag k="highway" v="residential"/>
              <tag k="oneway" v="-1"/>
            </way>

            <!-- Pair 3: oneway=yes with oneway:bicycle=no (two-way for bikes). -->
            <node id="5" lat="{p3_a[0]:.7f}" lon="{p3_a[1]:.7f}"/>
            <node id="6" lat="{p3_b[0]:.7f}" lon="{p3_b[1]:.7f}"/>
            <way id="30">
              <nd ref="5"/><nd ref="6"/>
              <tag k="highway" v="residential"/>
              <tag k="oneway" v="yes"/>
              <tag k="oneway:bicycle" v="no"/>
            </way>

            <!-- Pair 4: oneway=yes with contraflow cycleway:left=opposite_lane. -->
            <node id="7" lat="{p4_a[0]:.7f}" lon="{p4_a[1]:.7f}"/>
            <node id="8" lat="{p4_b[0]:.7f}" lon="{p4_b[1]:.7f}"/>
            <way id="40">
              <nd ref="7"/><nd ref="8"/>
              <tag k="highway" v="tertiary"/>
              <tag k="oneway" v="1"/>
              <tag k="cycleway:left" v="opposite_lane"/>
            </way>

            <!-- Pair 5: oneway=true with contraflow cycleway=opposite. -->
            <node id="9" lat="{p5_a[0]:.7f}" lon="{p5_a[1]:.7f}"/>
            <node id="10" lat="{p5_b[0]:.7f}" lon="{p5_b[1]:.7f}"/>
            <way id="50">
              <nd ref="9"/><nd ref="10"/>
              <tag k="highway" v="residential"/>
              <tag k="oneway" v="true"/>
              <tag k="cycleway" v="opposite"/>
            </way>
            """,
        )

        graph = walks.extract_walk_graph(osm_path, access_mode="cycle")
        assert graph.ways_parsed == 5

        # Reverse Dijkstra edges:
        # Pair 1 (oneway=yes, 1->2): edge 2 -> 1 only.
        assert [nbr for nbr, _ in _links(graph).get(2, ())] == [1]
        assert _links(graph).get(1, []) == []

        # Pair 2 (oneway=-1, 4->3): edge 3 -> 4 only.
        assert [nbr for nbr, _ in _links(graph).get(3, ())] == [4]
        assert _links(graph).get(4, []) == []

        # Pairs 3, 4, 5: contraflow/exemption -> bidirectional edges.
        for u, v in [(5, 6), (7, 8), (9, 10)]:
            assert [nbr for nbr, _ in _links(graph)[u]] == [v]
            assert [nbr for nbr, _ in _links(graph)[v]] == [u]

        # End-to-end check on Pairs 1-3: link the six test nodes through a
        # distant hub (15 km south, > 60 min at 15 km/h) so all six sit in the
        # largest SCC and snap cleanly without creating a <30 min detour.
        hub_coord = (_offset_lat_m(base_lat, -15000.0), base_lon)
        hub_id = 999
        scc_coords = {
            node: (lat, lon)
            for node, lat, lon in graph.points.select("id", "lat", "lon").iter_rows()
        } | {hub_id: hub_coord}
        scc_adj = _links(graph)
        scc_adj[hub_id] = []
        for nid in (1, 2, 3, 4, 5, 6):
            dist_s = walks.haversine_m(*scc_coords[nid], *hub_coord) / (
                walks.DEFAULT_CYCLE_SPEED_KMH * 1000.0 / 3600.0
            )
            scc_adj.setdefault(nid, []).append((hub_id, dist_s))
            scc_adj[hub_id].append((nid, dist_s))
        scc_graph = _graph(
            coords=scc_coords,
            adj=scc_adj,
        )

        h3_1 = h3.str_to_int(h3.latlng_to_cell(*p1_a, 9))
        h3_2 = h3.str_to_int(h3.latlng_to_cell(*p1_b, 9))
        h3_3 = h3.str_to_int(h3.latlng_to_cell(*p2_a, 9))
        h3_4 = h3.str_to_int(h3.latlng_to_cell(*p2_b, 9))
        h3_5 = h3.str_to_int(h3.latlng_to_cell(*p3_a, 9))
        h3_6 = h3.str_to_int(h3.latlng_to_cell(*p3_b, 9))

        stations = [
            walks.Station(0, *p1_b, "StationAt2"),
            walks.Station(1, *p1_a, "StationAt1"),
            walks.Station(2, *p2_a, "StationAt3"),
            walks.Station(3, *p2_b, "StationAt4"),
            walks.Station(4, *p3_a, "StationAt5"),
            walks.Station(5, *p3_b, "StationAt6"),
        ]
        res = walks.compute_walks_table(scc_graph, stations, access_mode="cycle")
        assert res.snapped_stations == 6
        assert res.unsnapped_stations == 0

        # 500 m at 15 km/h = 2 min ride + 2 min default lock overhead = 4 min.
        assert dict(res.table.station_edges(0)) == {h3_2: 2, h3_1: 4}
        assert dict(res.table.station_edges(1)) == {h3_1: 2}
        assert dict(res.table.station_edges(2)) == {h3_3: 2, h3_4: 4}
        assert dict(res.table.station_edges(3)) == {h3_4: 2}
        assert dict(res.table.station_edges(4)) == {h3_5: 2, h3_6: 4}
        assert dict(res.table.station_edges(5)) == {h3_6: 2, h3_5: 4}

    @pytest.mark.parametrize(
        ("tags", "expected"),
        [
            ({"highway": "residential"}, (True, True)),
            ({"highway": "residential", "oneway": "yes"}, (True, False)),
            ({"highway": "residential", "oneway": "1"}, (True, False)),
            ({"highway": "residential", "oneway": "true"}, (True, False)),
            ({"highway": "residential", "oneway": "-1"}, (False, True)),
            ({"highway": "residential", "oneway": "reverse"}, (False, True)),
            (
                {"highway": "residential", "oneway": "yes", "oneway:bicycle": "no"},
                (True, True),
            ),
            (
                {"highway": "residential", "oneway": "yes", "cycleway": "opposite"},
                (True, True),
            ),
            (
                {
                    "highway": "residential",
                    "oneway": "1",
                    "cycleway:left": "opposite_lane",
                },
                (True, True),
            ),
            (
                {
                    "highway": "residential",
                    "oneway": "yes",
                    "cycleway:right": "opposite_track",
                },
                (True, True),
            ),
            (
                {
                    "highway": "residential",
                    "oneway": "yes",
                    "cycleway:both": "opposite",
                },
                (True, True),
            ),
            ({"highway": "cycleway", "oneway:bicycle": "yes"}, (True, False)),
            ({"highway": "cycleway", "oneway:bicycle": "1"}, (True, False)),
            ({"highway": "cycleway", "oneway:bicycle": "true"}, (True, False)),
            ({"highway": "cycleway", "oneway:bicycle": "-1"}, (False, True)),
            ({"highway": "cycleway", "oneway:bicycle": "reverse"}, (False, True)),
            (
                {
                    "highway": "residential",
                    "oneway": "yes",
                    "cycleway": "opposite",
                    "oneway:bicycle": "yes",
                },
                (True, False),
            ),
            (
                {
                    "highway": "residential",
                    "oneway": "-1",
                    "oneway:bicycle": "yes",
                },
                (True, False),
            ),
            (
                {
                    "highway": "residential",
                    "oneway": "yes",
                    "oneway:bicycle": "-1",
                },
                (False, True),
            ),
            (
                {
                    "highway": "residential",
                    "oneway": "yes",
                    "cycleway": "opposite",
                    "oneway:bicycle": "reverse",
                },
                (False, True),
            ),
        ],
    )
    def test_cycle_way_directions_oneway_bicycle_overrides(
        self,
        tags: dict[str, str],
        expected: tuple[bool, bool],
    ) -> None:
        """Resolve oneway:bicycle forward/reverse flags and tag precedence."""
        assert walks._cycle_way_directions(tags) == expected

    @pytest.mark.parametrize(
        ("extra_tags", "allow_forward", "allow_backward"),
        [
            ({"oneway:bicycle": "yes"}, True, False),
            ({"oneway:bicycle": "1"}, True, False),
            ({"oneway:bicycle": "true"}, True, False),
            (
                {"oneway": "yes", "cycleway": "opposite", "oneway:bicycle": "yes"},
                True,
                False,
            ),
            ({"oneway": "-1", "oneway:bicycle": "yes"}, True, False),
            ({"oneway:bicycle": "-1"}, False, True),
            ({"oneway:bicycle": "reverse"}, False, True),
            ({"oneway": "yes", "oneway:bicycle": "-1"}, False, True),
            (
                {
                    "oneway": "yes",
                    "cycleway": "opposite",
                    "oneway:bicycle": "reverse",
                },
                False,
                True,
            ),
        ],
    )
    def test_oneway_bicycle_end_to_end_reverse_dijkstra_orientation(
        self,
        tmp_path: Path,
        extra_tags: dict[str, str],
        allow_forward: bool,
        allow_backward: bool,
    ) -> None:
        """Verify reverse-Dijkstra edges and sheds for oneway:bicycle tags."""
        base_lat, base_lon = 51.5308, -0.1238
        n1 = (base_lat, base_lon)
        n2 = (_offset_lat_m(base_lat, 500.0), base_lon)
        # Distant hub 8 km east (> 30 min at 15 km/h) keeps {1, 2, 3} in one
        # SCC without adding a reachable shortcut within the 30-minute cutoff.
        n3 = (base_lat, _offset_lon_m(base_lat, base_lon, 8000.0))
        tag_xml = "\n".join(
            f'<tag k="{k}" v="{v}"/>'
            for k, v in {"highway": "residential", **extra_tags}.items()
        )

        # First verify exact reverse-Dijkstra adjacency on the bare way 1 -> 2.
        bare_osm = _write_osm_xml(
            tmp_path / "bare.osm",
            f"""
            <node id="1" lat="{n1[0]:.7f}" lon="{n1[1]:.7f}"/>
            <node id="2" lat="{n2[0]:.7f}" lon="{n2[1]:.7f}"/>
            <way id="10">
              <nd ref="1"/><nd ref="2"/>
              {tag_xml}
            </way>
            """,
        )
        bare_graph = walks.extract_walk_graph(bare_osm, access_mode="cycle")
        assert bare_graph.ways_parsed == 1
        assert [nbr for nbr, _ in _links(bare_graph).get(2, ())] == (
            [1] if allow_forward else []
        )
        assert [nbr for nbr, _ in _links(bare_graph).get(1, ())] == (
            [2] if allow_backward else []
        )

        # Now verify end-to-end compute_walks_table orientation in cycle mode.
        scc_osm = _write_osm_xml(
            tmp_path / "scc.osm",
            f"""
            <node id="1" lat="{n1[0]:.7f}" lon="{n1[1]:.7f}"/>
            <node id="2" lat="{n2[0]:.7f}" lon="{n2[1]:.7f}"/>
            <node id="3" lat="{n3[0]:.7f}" lon="{n3[1]:.7f}"/>
            <way id="10">
              <nd ref="1"/><nd ref="2"/>
              {tag_xml}
            </way>
            <way id="11">
              <nd ref="2"/><nd ref="3"/><nd ref="1"/>
              <tag k="highway" v="residential"/>
            </way>
            """,
        )
        scc_graph = walks.extract_walk_graph(scc_osm, access_mode="cycle")
        stations = [
            walks.Station(0, *n2, "StationAt2"),
            walks.Station(1, *n1, "StationAt1"),
        ]
        res = walks.compute_walks_table(scc_graph, stations, access_mode="cycle")
        assert res.snapped_stations == 2
        assert res.unsnapped_stations == 0

        h3_1 = h3.str_to_int(h3.latlng_to_cell(*n1, 9))
        h3_2 = h3.str_to_int(h3.latlng_to_cell(*n2, 9))
        assert dict(res.table.station_edges(0)) == (
            {h3_2: 2, h3_1: 4} if allow_forward else {h3_2: 2}
        )
        assert dict(res.table.station_edges(1)) == (
            {h3_1: 2, h3_2: 4} if allow_backward else {h3_1: 2}
        )

    def test_cycle_snaps_to_largest_scc_skipping_isolated_island(
        self,
        tmp_path: Path,
    ) -> None:
        """Skip a nearer 2-node island in cycle mode and snap to the main SCC."""
        base_lat, base_lon = 51.5308, -0.1238
        # Isolated 2-node island 10 m north of the station.
        isl_1 = (_offset_lat_m(base_lat, 10.0), base_lon)
        isl_2 = (_offset_lat_m(base_lat, 20.0), base_lon)
        # Main 4-node SCC loop starting 40 m south of the station.
        main_1 = (_offset_lat_m(base_lat, -40.0), base_lon)
        main_2 = (_offset_lat_m(base_lat, -540.0), base_lon)
        main_3 = (
            _offset_lat_m(base_lat, -540.0),
            _offset_lon_m(base_lat, base_lon, 500.0),
        )
        main_4 = (base_lat, _offset_lon_m(base_lat, base_lon, 500.0))

        osm_path = _write_osm_xml(
            tmp_path / "island_vs_main.osm",
            f"""
            <node id="10" lat="{isl_1[0]:.7f}" lon="{isl_1[1]:.7f}"/>
            <node id="11" lat="{isl_2[0]:.7f}" lon="{isl_2[1]:.7f}"/>
            <node id="1" lat="{main_1[0]:.7f}" lon="{main_1[1]:.7f}"/>
            <node id="2" lat="{main_2[0]:.7f}" lon="{main_2[1]:.7f}"/>
            <node id="3" lat="{main_3[0]:.7f}" lon="{main_3[1]:.7f}"/>
            <node id="4" lat="{main_4[0]:.7f}" lon="{main_4[1]:.7f}"/>
            <way id="100">
              <nd ref="10"/><nd ref="11"/>
              <tag k="highway" v="cycleway"/>
            </way>
            <way id="200">
              <nd ref="1"/><nd ref="2"/><nd ref="3"/><nd ref="4"/><nd ref="1"/>
              <tag k="highway" v="residential"/>
            </way>
            """,
        )

        stations = [walks.Station(0, base_lat, base_lon, "Station")]
        h3_2 = h3.str_to_int(h3.latlng_to_cell(*main_2, 9))
        h3_3 = h3.str_to_int(h3.latlng_to_cell(*main_3, 9))
        h3_4 = h3.str_to_int(h3.latlng_to_cell(*main_4, 9))

        cycle_graph = walks.extract_walk_graph(osm_path, access_mode="cycle")
        assert _main_nodes(cycle_graph) == {1, 2, 3, 4}
        cycle_res = walks.compute_walks_table(
            cycle_graph, stations, access_mode="cycle"
        )
        assert cycle_res.snapped_stations == 1
        assert cycle_res.unsnapped_stations == 0
        cycle_edges = dict(cycle_res.table.station_edges(0))
        assert {h3_2, h3_3, h3_4}.issubset(cycle_edges)

        # Walk mode skips the island too.
        walk_graph = walks.extract_walk_graph(osm_path, access_mode="walk")
        walk_res = walks.compute_walks_table(walk_graph, stations, access_mode="walk")
        walk_edges = dict(walk_res.table.station_edges(0))
        assert {h3_2, h3_3, h3_4}.issubset(walk_edges)

    def test_cycle_never_snaps_to_a_path_cut_off_from_the_streets(self) -> None:
        """Leave a station out when only a cut-off path is close enough."""
        lat, lon = 51.5308, -0.1238
        coords = {
            # A cut-off path beside the station, and streets 1 km away.
            10: (_offset_lat_m(lat, 10.0), lon),
            11: (_offset_lat_m(lat, 20.0), lon),
            **{i: (_offset_lat_m(lat, -1000.0 - 300.0 * i), lon) for i in range(3)},
        }
        adj = {10: [(11, 60.0)], 11: [(10, 60.0)], 0: [(1, 60.0)], 2: [(1, 60.0)]}
        adj[1] = [(0, 60.0), (2, 60.0)]
        result = walks.compute_walks_table(
            _graph(coords, adj),
            [walks.Station(0, lat, lon, "Station")],
            access_mode="cycle",
        )
        assert result.unsnapped_stations == 1

    def test_walk_prefers_streets_to_an_isolated_platform(self) -> None:
        """Reach the streets, but keep the only path when none are close."""
        lat, lon = 51.5308, -0.1238
        far = _offset_lat_m(lat, 5000.0)
        coords = {
            # A platform beside each station.
            10: (_offset_lat_m(lat, 10.0), lon),
            11: (_offset_lat_m(lat, 20.0), lon),
            20: (_offset_lat_m(far, 10.0), lon),
            21: (_offset_lat_m(far, 600.0), lon),
            # Streets that start 40 m from the first station only.
            **{i: (_offset_lat_m(lat, -40.0 - 300.0 * i), lon) for i in range(3)},
        }
        adj = {
            a: [(b, 60.0)]
            for a, b in ((10, 11), (11, 10), (20, 21), (21, 20), (0, 1), (2, 1))
        }
        adj[1] = [(0, 60.0), (2, 60.0)]
        graph = _graph(coords, adj)
        stations = [walks.Station(0, lat, lon, "A"), walks.Station(1, far, lon, "B")]
        street = h3.str_to_int(h3.latlng_to_cell(*coords[2], 9))
        past_platform = h3.str_to_int(h3.latlng_to_cell(*coords[21], 9))

        table = walks.compute_walks_table(graph, stations).table
        assert street in dict(table.station_edges(0))
        assert past_platform in dict(table.station_edges(1))

    @pytest.mark.parametrize("bearing", range(0, 360, 45))
    def test_nearest_point_looks_the_full_distance_in_every_direction(
        self, bearing: int
    ) -> None:
        """Find a street just inside the limit, but not one just outside it."""
        lat, lon = 51.5308, -0.1238
        north, east = math.cos(math.radians(bearing)), math.sin(math.radians(bearing))

        def nearest(*metres: float) -> tuple[int, float] | None:
            points = pl.DataFrame(
                {
                    "lat": [_offset_lat_m(lat, north * m) for m in metres],
                    "lon": [_offset_lon_m(lat, lon, east * m) for m in metres],
                    "point": range(len(metres)),
                    "main": True,
                }
            )
            return walks._nearest_point(points.sort("lat"), lat, lon, 300.0)

        assert nearest(299.0) == (0, pytest.approx(299.0, abs=0.1))
        assert nearest(301.0) is None
        assert nearest(299.0, 200.0, 250.0) == (1, pytest.approx(200.0, abs=0.1))
        # Take the lowest number when two are equally close.
        assert nearest(200.0, 200.0) == (0, pytest.approx(200.0, abs=0.1))

    def test_cycle_snaps_to_largest_scc_skipping_oneway_dead_end(
        self,
        tmp_path: Path,
    ) -> None:
        """Skip a nearer one-way dead end and snap to the main cycling SCC."""
        base_lat, base_lon = 51.5308, -0.1238
        # Exit-only node 10 sits 10 m north of the station; oneway=yes leads
        # from 10 -> 1 so reverse Dijkstra has no outgoing edges from 10.
        dead_end = (_offset_lat_m(base_lat, 10.0), base_lon)
        main_1 = (_offset_lat_m(base_lat, -40.0), base_lon)
        main_2 = (_offset_lat_m(base_lat, -540.0), base_lon)
        main_3 = (base_lat, _offset_lon_m(base_lat, base_lon, 500.0))

        osm_path = _write_osm_xml(
            tmp_path / "dead_end_vs_main.osm",
            f"""
            <node id="10" lat="{dead_end[0]:.7f}" lon="{dead_end[1]:.7f}"/>
            <node id="1" lat="{main_1[0]:.7f}" lon="{main_1[1]:.7f}"/>
            <node id="2" lat="{main_2[0]:.7f}" lon="{main_2[1]:.7f}"/>
            <node id="3" lat="{main_3[0]:.7f}" lon="{main_3[1]:.7f}"/>
            <way id="100">
              <nd ref="10"/><nd ref="1"/>
              <tag k="highway" v="residential"/>
              <tag k="oneway" v="yes"/>
            </way>
            <way id="200">
              <nd ref="1"/><nd ref="2"/><nd ref="3"/><nd ref="1"/>
              <tag k="highway" v="residential"/>
            </way>
            """,
        )

        graph = walks.extract_walk_graph(osm_path, access_mode="cycle")
        # Confirm node 10 is a reverse-Dijkstra dead end excluded from the SCC.
        assert _links(graph).get(10, []) == []
        assert _main_nodes(graph) == {1, 2, 3}

        stations = [walks.Station(0, base_lat, base_lon, "Station")]
        res = walks.compute_walks_table(graph, stations, access_mode="cycle")
        assert res.snapped_stations == 1
        assert res.unsnapped_stations == 0

        h3_2 = h3.str_to_int(h3.latlng_to_cell(*main_2, 9))
        h3_3 = h3.str_to_int(h3.latlng_to_cell(*main_3, 9))
        edges = dict(res.table.station_edges(0))
        assert h3_2 in edges
        assert h3_3 in edges

    def test_largest_scc_nodes_handles_deep_cycle_without_recursion(self) -> None:
        """Traverse graphs deeper than Python's recursion limit iteratively."""
        n = 2500
        coords = {i: (51.5, -0.1) for i in range(n)}
        adj: dict[int, list[tuple[int, float]]] = {
            i: [((i + 1) % n, 1.0)] for i in range(n)
        }
        # Add a disconnected 2-node island to confirm only the main SCC wins.
        coords[10_000] = (51.5, -0.1)
        coords[10_001] = (51.5, -0.1)
        adj[10_000] = [(10_001, 1.0)]
        adj[10_001] = [(10_000, 1.0)]

        graph = _graph(coords, adj)
        assert _main_nodes(graph) == set(range(n))
        assert _main_nodes(_graph({}, {})) == set()

    def test_largest_scc_nodes_breaks_size_ties_by_lowest_node_id(self) -> None:
        """Select the equal-sized SCC with the lowest minimum node ID."""
        # Insert the higher-ID component first so Tarjan visits it first.
        high_first = _graph(
            coords={
                10: (51.5, -0.1),
                11: (51.5, -0.1),
                2: (51.5, -0.1),
                3: (51.5, -0.1),
            },
            adj={
                10: [(11, 1.0)],
                11: [(10, 1.0)],
                2: [(3, 1.0)],
                3: [(2, 1.0)],
            },
        )
        assert _main_nodes(high_first) == {2, 3}

        low_first = _graph(
            coords={
                2: (51.5, -0.1),
                3: (51.5, -0.1),
                10: (51.5, -0.1),
                11: (51.5, -0.1),
            },
            adj=_links(high_first),
        )
        assert _main_nodes(low_first) == {2, 3}

        # A one-way link finishes the higher pair first.
        linked = _graph(
            dict.fromkeys((2, 3, 10, 11), (51.5, -0.1)),
            _links(high_first) | {2: [(10, 1.0), (3, 1.0)]},
        )
        assert _main_nodes(linked) == {2, 3}

    def test_cycle_snap_timing_uses_cycle_speed(self) -> None:
        """Time station-to-graph snapping at cycle speed rather than walk speed."""
        # Start at the H3 cell centre so a 250 m step lands in a distinct hex.
        base_lat, base_lon = h3.cell_to_latlng(h3.latlng_to_cell(51.5308, -0.1238, 9))
        # Place the nearest graph node roughly 250 m north of the station
        # (within the 300 m snap limit). At 15 km/h (250 m/min) snap time is
        # 1.0 min plus 2.0 min default cycle overhead = 3 min (vs 5 min at
        # 4.8 km/h).
        n1 = (_offset_lat_m(base_lat, 250.0), base_lon)
        n2 = (_offset_lat_m(base_lat, 750.0), base_lon)

        station_h3 = h3.str_to_int(h3.latlng_to_cell(base_lat, base_lon, 9))
        h3_n1 = h3.str_to_int(h3.latlng_to_cell(*n1, 9))
        h3_n2 = h3.str_to_int(h3.latlng_to_cell(*n2, 9))
        assert len({station_h3, h3_n1, h3_n2}) == 3

        # 500 m ride between n1 and n2 at 15 km/h = 120 s (2 min).
        graph = _graph(
            coords={1: n1, 2: n2},
            adj={1: [(2, 120.0)], 2: [(1, 120.0)]},
        )
        stations = [walks.Station(0, base_lat, base_lon, "Station")]

        res = walks.compute_walks_table(graph, stations, access_mode="cycle")
        assert res.snapped_stations == 1
        assert res.unsnapped_stations == 0
        # n1: 1 min snap + 2 min overhead = 3 min.
        # n2: 1 min snap + 2 min overhead + 2 min ride = 5 min.
        assert dict(res.table.station_edges(0)) == {
            station_h3: 3,
            h3_n1: 3,
            h3_n2: 5,
        }

    def test_build_walks_cycle_mode_timing_overhead_filtering_and_lcmw_roundtrip(
        self,
        tmp_path: Path,
    ) -> None:
        """Verify 15 km/h timing, 2m lock overhead, tag filtering, and LCMW v1."""
        base_lat, base_lon = 51.5308, -0.1238
        n_500m = (_offset_lat_m(base_lat, 500.0), base_lon)  # 2m ride + 2m = 4m.
        n_1000m = (base_lat, _offset_lon_m(base_lat, base_lon, 1000.0))  # 4m + 2m = 6m.
        n_7500m = (
            _offset_lat_m(base_lat, -7500.0),
            base_lon,
        )  # 30m + 2m = 32m -> pruned.
        n_steps = (base_lat, _offset_lon_m(base_lat, base_lon, -500.0))  # excluded.
        n_foot_only = (
            _offset_lat_m(base_lat, 500.0),
            _offset_lon_m(base_lat, base_lon, 500.0),
        )
        n_foot_bike = (
            _offset_lat_m(base_lat, -500.0),
            _offset_lon_m(base_lat, base_lon, 500.0),
        )

        osm_path = _write_osm_xml(
            tmp_path / "cycle_e2e.osm",
            f"""
            <node id="1" lat="{base_lat:.7f}" lon="{base_lon:.7f}"/>
            <node id="2" lat="{n_500m[0]:.7f}" lon="{n_500m[1]:.7f}"/>
            <node id="3" lat="{n_1000m[0]:.7f}" lon="{n_1000m[1]:.7f}"/>
            <node id="4" lat="{n_7500m[0]:.7f}" lon="{n_7500m[1]:.7f}"/>
            <node id="5" lat="{n_steps[0]:.7f}" lon="{n_steps[1]:.7f}"/>
            <node id="6" lat="{n_foot_only[0]:.7f}" lon="{n_foot_only[1]:.7f}"/>
            <node id="7" lat="{n_foot_bike[0]:.7f}" lon="{n_foot_bike[1]:.7f}"/>

            <way id="100">
              <nd ref="1"/><nd ref="2"/>
              <tag k="highway" v="cycleway"/>
            </way>
            <way id="101">
              <nd ref="1"/><nd ref="3"/>
              <tag k="highway" v="residential"/>
            </way>
            <way id="102">
              <nd ref="1"/><nd ref="4"/>
              <tag k="highway" v="secondary"/>
            </way>
            <way id="103">
              <nd ref="1"/><nd ref="5"/>
              <tag k="highway" v="steps"/>
            </way>
            <way id="104">
              <nd ref="1"/><nd ref="6"/>
              <tag k="highway" v="footway"/>
            </way>
            <way id="105">
              <nd ref="1"/><nd ref="7"/>
              <tag k="highway" v="footway"/>
              <tag k="bicycle" v="yes"/>
            </way>
            """,
        )
        stations_path = tmp_path / "stations.csv"
        stations_path.write_text(
            f"station_id,lat,lon\n0,{base_lat:.7f},{base_lon:.7f}\n",
            encoding="utf-8",
        )
        out_bin = tmp_path / "h3_cycles.bin"

        result = walks.build_walks(
            osm_path=osm_path,
            stations_path=stations_path,
            out_path=out_bin,
            access_mode="cycle",
        )

        # Only cycleway, residential, secondary, and footway+bicycle=yes parsed.
        assert result.graph_ways == 4
        raw = out_bin.read_bytes()
        magic, version, flags = struct.unpack_from("<4sHH", raw, 0)
        assert (magic, version, flags) == (b"LCMW", 1, 0)
        decoded = walks.read_walks_bin(out_bin)
        assert decoded == result.table

        h3_origin = h3.str_to_int(h3.latlng_to_cell(base_lat, base_lon, 9))
        h3_500m = h3.str_to_int(h3.latlng_to_cell(*n_500m, 9))
        h3_1000m = h3.str_to_int(h3.latlng_to_cell(*n_1000m, 9))
        h3_7500m = h3.str_to_int(h3.latlng_to_cell(*n_7500m, 9))
        h3_steps = h3.str_to_int(h3.latlng_to_cell(*n_steps, 9))
        h3_foot_only = h3.str_to_int(h3.latlng_to_cell(*n_foot_only, 9))
        h3_foot_bike = h3.str_to_int(h3.latlng_to_cell(*n_foot_bike, 9))

        edges = dict(decoded.station_edges(0))
        # The two minutes to lock up apply beside the station too.
        assert edges[h3_origin] == 2
        assert edges[h3_500m] == 4
        assert edges[h3_1000m] == 6
        assert h3_foot_bike in edges
        assert h3_7500m not in edges
        assert h3_steps not in edges
        assert h3_foot_only not in edges

        # Zero overhead reaches the 7500 m node at exactly 30 minutes.
        zero_oh_bin = tmp_path / "h3_cycles_zero_oh.bin"
        res_zero = walks.build_walks(
            osm_path=osm_path,
            stations_path=stations_path,
            out_path=zero_oh_bin,
            access_mode="cycle",
            access_overhead_mins=0.0,
        )
        edges_zero = dict(res_zero.table.station_edges(0))
        assert edges_zero[h3_500m] == 2
        assert edges_zero[h3_1000m] == 4
        assert edges_zero[h3_7500m] == 30

    def test_cycle_overhead_exceeding_max_walk_mins_emits_only_origin_hex(
        self,
    ) -> None:
        """Emit only the station's cell when cycle overhead exceeds cutoff."""
        base_lat, base_lon = 51.5308, -0.1238
        n_near = (_offset_lat_m(base_lat, 500.0), base_lon)
        station_h3 = h3.str_to_int(h3.latlng_to_cell(base_lat, base_lon, 9))
        near_h3 = h3.str_to_int(h3.latlng_to_cell(*n_near, 9))
        assert station_h3 != near_h3

        # 30 s edge would be reachable within max_walk_mins=1 without overhead.
        graph = _graph(
            coords={1: (base_lat, base_lon), 2: n_near},
            adj={1: [(2, 30.0)], 2: [(1, 30.0)]},
        )
        stations = [walks.Station(0, base_lat, base_lon, "Station")]

        # Default cycle access_overhead_mins is 2.0 > max_walk_mins=1.
        res = walks.compute_walks_table(
            graph,
            stations,
            max_walk_mins=1,
            access_mode="cycle",
        )
        assert res.snapped_stations == 1
        assert res.unsnapped_stations == 0
        assert dict(res.table.station_edges(0)) == {station_h3: 1}

    @pytest.mark.parametrize(
        ("kwargs", "match"),
        [
            ({"access_mode": "swim"}, "access_mode"),
            ({"access_overhead_mins": -0.5}, "access_overhead_mins"),
            ({"access_overhead_mins": math.nan}, "access_overhead_mins"),
            ({"access_overhead_mins": math.inf}, "access_overhead_mins"),
            ({"access_overhead_mins": True}, "access_overhead_mins"),
        ],
    )
    def test_validate_parameters_rejects_invalid_access_mode_and_overhead(
        self,
        kwargs: dict[str, object],
        match: str,
    ) -> None:
        """Reject unsupported access_mode and invalid access_overhead_mins."""
        with pytest.raises(ValueError, match=match):
            walks._validate_parameters(**kwargs)  # type: ignore[arg-type]


def test_compute_walks_between_times_real_streets_both_ways() -> None:
    """Add the walk to the nearest street at each end, and leave out far places."""
    # Points 1 and 3 are close, but the only street between them goes by 2.
    graph = _graph(
        {1: (51.5, -0.1), 2: (51.52, -0.1), 3: (51.5005, -0.1)},
        {
            1: [(2, 300.0)],
            2: [(1, 300.0), (3, 240.0)],
            3: [(2, 240.0)],
        },
    )
    places = [(51.5, -0.1), (51.52, -0.1), (51.5005, -0.1), (51.52, -0.0995), (52, 0)]
    speed_mps = walks.DEFAULT_WALK_SPEED_KMH / 3.6
    aside = walks.haversine_m(*places[1], *places[3]) / speed_mps

    found = walks.compute_walks_between(graph, places, places, 9)

    assert found[0] == pytest.approx({0: 0, 1: 300, 2: 540, 3: 300 + aside})
    assert found[2] == pytest.approx({0: 540, 1: 240, 2: 0, 3: 240 + aside})
    assert found[3][0] == pytest.approx(found[0][3])
    assert found[4] == {}
    assert 2 not in walks.compute_walks_between(graph, places, places, 8)[0]
