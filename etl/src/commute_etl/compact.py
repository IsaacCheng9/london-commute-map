"""Rewrite the largest snapshot files so that compression shrinks them further.

Store each monotonic offset, time, walk minute, or hexagon number as its
difference from an earlier one, which is usually small and often repeated. The
file keeps its length and layout, and `manifest.json` lists the steps that
restore it, so readers of the compact copy need not know the layout.
"""

import struct
from array import array

# Bytes to change in one column, as (start, end, width, back). Each value is
# `width` bytes and becomes its difference from the one `back` bytes before it.
type Step = tuple[int, int, int, int]

_ARRAY_TYPES = {1: "B", 2: "H", 4: "I", 8: "Q"}


def compact_steps(data: bytes) -> list[Step]:
    """Return the steps for a valid LCMT, LCMD or LCMW file's delta columns.

    engine/README.md describes the layouts. An LCMD file is too small to need
    any steps.
    """
    if data.startswith(b"LCMD"):
        return []
    if data.startswith(b"LCMT"):
        stops, routes, trips, route_stops, times, transfers, stop_routes = (
            struct.unpack_from("<7I", data, 8)
        )
        stop_route_offsets = 36
        stop_routes_start = stop_route_offsets + 4 * (stops + 1)
        route_stop_offsets = stop_routes_start + 2 * stop_routes
        route_trip_offsets = route_stop_offsets + 4 * (routes + 1)
        route_modes = route_trip_offsets + 4 * (routes + 1)
        trip_offsets = route_modes + 3 * routes + 2 * route_stops
        masks = trip_offsets + 4 * (trips + 1)
        arrivals = masks + 3 * trips
        departures = arrivals + 2 * times
        transfer_offsets = departures + 2 * times
        steps: list[Step] = [
            (stop_route_offsets + 4, stop_routes_start, 4, 4),
            (route_stop_offsets + 4, route_trip_offsets, 4, 4),
            (route_trip_offsets + 4, route_modes, 4, 4),
            (trip_offsets + 4, masks, 4, 4),
            (arrivals + 2, departures, 2, 2),
            # Compare with the arrival at the same stop, as most are equal.
            (departures, transfer_offsets, 2, 2 * times),
        ]
        # Transfer and name offset tables sit after departure_mins in full
        # LCMT files.
        transfer_to_stop = transfer_offsets + 4 * (stops + 1)
        stop_name_offsets = transfer_to_stop + 3 * transfers
        stop_names = stop_name_offsets + 4 * (stops + 1)
        if stop_names <= len(data):
            steps.append((transfer_offsets + 4, transfer_to_stop, 4, 4))
            steps.append((stop_name_offsets + 4, stop_names, 4, 4))
            (stop_names_len,) = struct.unpack_from("<I", data, stop_names - 4)
            route_name_offsets = stop_names + stop_names_len
            route_names = route_name_offsets + 4 * (routes + 1)
            if route_names <= len(data):
                steps.append((route_name_offsets + 4, route_names, 4, 4))
        return steps
    if data.startswith(b"LCMW"):
        hexes, stations, edges = struct.unpack_from("<3I", data, 8)
        station_offsets = 20 + 8 * hexes
        hex_ids = station_offsets + 4 * (stations + 1)
        walk_mins = hex_ids + 2 * edges
        return [
            (28, station_offsets, 8, 8),
            (station_offsets + 4, hex_ids, 4, 4),
            (hex_ids + 2, walk_mins, 2, 2),
            (walk_mins + 1, walk_mins + edges, 1, 1),
        ]
    raise ValueError(f"No compact form for a file starting {data[:4]!r}")


def compact_bytes(data: bytes, steps: list[Step]) -> bytes:
    """Return the compact form of a file."""
    out = bytearray(data)
    for start, end, width, back in steps:
        kind, mask = _ARRAY_TYPES[width], (1 << 8 * width) - 1
        values = array(kind, data[start:end])
        earlier = array(kind, data[start - back : end - back])
        pairs = zip(values, earlier, strict=True)
        out[start:end] = array(kind, [(a - b) & mask for a, b in pairs]).tobytes()
    return bytes(out)


def restore_bytes(data: bytes, steps: list[Step]) -> bytes:
    """Return the original of a compact file.

    Match `restoreCompactBytes` in web/src/worker/compactFiles.ts.
    """
    out = bytearray(data)
    for start, end, width, back in steps:
        kind, mask = _ARRAY_TYPES[width], (1 << 8 * width) - 1
        # Start from the first value referred to, which is already restored.
        values = array(kind, out[start - back : end])
        lag = back // width
        for i in range(lag, len(values)):
            values[i] = (values[i] + values[i - lag]) & mask
        out[start - back : end] = values.tobytes()
    return bytes(out)
