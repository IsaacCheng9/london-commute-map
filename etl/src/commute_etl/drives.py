"""Estimate drives to the car parks at stations outside London."""

from collections.abc import Sequence
from dataclasses import replace
from itertools import accumulate
from pathlib import Path

import h3
import osmium
from osmium.osm import Node, Way

from commute_etl.map_area import in_london
from commute_etl.roads import NO_PUBLIC_ACCESS
from commute_etl.walks import (
    _HOME_HIGHWAYS,
    H3_RESOLUTION,
    Station,
    WalksTable,
    compute_walks_table,
    extract_walk_graph,
    haversine_m,
    load_stations,
    write_walks_bin,
)

# Further away, a car park usually serves something else.
MAX_CAR_PARK_M = 150.0
# Past this, most car parks for customers belong to shops and pubs.
MAX_CUSTOMER_CAR_PARK_M = 50.0
# These are for a few minutes or for residents, not for a day at work.
_NOT_CAR_PARKS = ("street_side", "lane", "layby")


def find_car_parks(
    osm_paths: Sequence[Path], stations: Sequence[Station]
) -> tuple[dict[int, Station], set[str]]:
    """Find the nearest public car park to each station outside London.

    Returns:
        Each such station ID with its car park as a place to start from, and the
        H3 cells that a residential street runs through.
    """
    outside = [s for s in stations if not in_london(s.lat, s.lon)]
    # Look for stations in the cells around a car park, not through all of them.
    near: dict[str, list[Station]] = {}
    for station in outside:
        cell = h3.latlng_to_cell(station.lat, station.lon, H3_RESOLUTION)
        for neighbour in h3.grid_disk(cell, 2):
            near.setdefault(neighbour, []).append(station)
    best: dict[int, tuple[float, Station]] = {}
    home_cells: set[str] = set()
    for path in osm_paths:
        for item in (
            osmium.FileProcessor(path)
            .with_locations()
            .with_filter(osmium.filter.KeyFilter("amenity", "highway"))
        ):
            is_car_park = (
                item.tags.get("amenity") == "parking"
                and item.tags.get("access") not in NO_PUBLIC_ACCESS
                and item.tags.get("parking") not in _NOT_CAR_PARKS
            )
            is_home = item.tags.get("highway") in _HOME_HIGHWAYS
            if not isinstance(item, (Node, Way)) or not (is_car_park or is_home):
                continue
            limit_m = (
                MAX_CUSTOMER_CAR_PARK_M
                if item.tags.get("access") == "customers"
                else MAX_CAR_PARK_M
            )
            nodes = [item] if isinstance(item, Node) else item.nodes
            for node in nodes:
                if not node.location.valid():
                    continue
                lat, lon = node.location.lat, node.location.lon
                cell = h3.latlng_to_cell(lat, lon, H3_RESOLUTION)
                if is_home:
                    home_cells.add(cell)
                    continue
                for station in near.get(cell, ()):
                    metres = haversine_m(station.lat, station.lon, lat, lon)
                    closest = best.get(station.station_id, (limit_m,))[0]
                    if metres <= min(limit_m, closest):
                        spot = replace(station, lat=lat, lon=lon)
                        best[station.station_id] = metres, spot
    return {sid: spot for sid, (_, spot) in sorted(best.items())}, home_cells


def write_drives(
    osm_paths: Sequence[Path], stations_path: Path, out_path: Path
) -> WalksTable:
    """Write h3_drives.bin, with no rows for stations without a car park.

    Each time is the drive from an area's typical street at morning peak speeds,
    plus 5 minutes to park and walk in. The website uses it for the drive home
    too, as it does with cycling, though one-way streets can make that differ.

    Raises:
        ValueError: If no station has a car park, as with the wrong street map.
    """
    stations = load_stations(stations_path)
    car_parks, home_cells = find_car_parks(osm_paths, stations)
    if not car_parks:
        raise ValueError("--osm has no car parks at stations outside London")
    graph = extract_walk_graph(
        osm_paths, access_mode="drive", built_up_cells=home_cells
    )
    starts = [replace(s, station_id=i) for i, s in enumerate(car_parks.values())]
    table = compute_walks_table(graph, starts, access_mode="drive").table
    counts = [0] * len(stations)
    for index, station_id in enumerate(car_parks):
        first, end = table.station_edge_offsets[index : index + 2]
        counts[station_id] = end - first
    table = replace(table, station_edge_offsets=tuple(accumulate(counts, initial=0)))
    write_walks_bin(table, out_path)
    return table
