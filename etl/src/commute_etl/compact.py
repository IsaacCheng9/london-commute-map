"""Rewrite the largest snapshot files so that gzip shrinks them further.

Store each time or hexagon number as its difference from an earlier one, which
is usually small and often repeated. The file keeps its length and layout, and
`manifest.json` lists the steps that restore it, so readers of the compact copy
need not know the layout.
"""

import struct
from array import array

# Bytes to change in one column, as (start, end, width, back). Each value is
# `width` bytes and becomes its difference from the one `back` bytes before it.
type Step = tuple[int, int, int, int]

_ARRAY_TYPES = {2: "H", 4: "I", 8: "Q"}


def compact_steps(data: bytes) -> list[Step]:
    """Return the steps for a valid LCMT, LCMD or LCMW file's largest columns.

    engine/README.md describes the layouts. An LCMD file is too small to need
    any steps.
    """
    if data.startswith(b"LCMD"):
        return []
    if data.startswith(b"LCMT"):
        stops, routes, trips, route_stops, times, _, stop_routes = struct.unpack_from(
            "<7I", data, 8
        )
        trip_offsets = (
            36 + 4 * (stops + 1) + 2 * stop_routes + 11 * routes + 8 + 2 * route_stops
        )
        masks = trip_offsets + 4 * (trips + 1)
        arrivals = masks + 3 * trips
        departures = arrivals + 2 * times
        return [
            (trip_offsets + 4, masks, 4, 4),
            (arrivals + 2, departures, 2, 2),
            # Compare with the arrival at the same stop, as most are equal.
            (departures, departures + 2 * times, 2, 2 * times),
        ]
    if data.startswith(b"LCMW"):
        hexes, stations, edges = struct.unpack_from("<3I", data, 8)
        station_offsets = 20 + 8 * hexes
        hex_ids = station_offsets + 4 * (stations + 1)
        return [
            (28, station_offsets, 8, 8),
            (station_offsets + 4, hex_ids, 4, 4),
            (hex_ids + 2, hex_ids + 2 * edges, 2, 2),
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
