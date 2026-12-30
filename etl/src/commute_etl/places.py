"""Name the exact place behind each neighbourhood walking time (LCMP v1).

`places.bin` holds one gzipped table of places, plus an index into it for each
area and figure. It lists areas in the order of the `neighbourhood.bin` built
with it, and carries that file's SHA-256 so that a stale pair is never used.
"""

from __future__ import annotations

import gzip
import hashlib
import struct
import unicodedata
import zlib
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any, NamedTuple

PLACES_BIN_MAGIC = b"LCMP"
PLACES_BIN_VERSION = 1
# Magic, version, flags, areas, places, and neighbourhood.bin's SHA-256.
PLACES_HEADER_STRUCT = struct.Struct("<4sHHII32s")
MAX_PLACES_BYTES = 16 * 1024 * 1024

# Follow the order of the walking times in neighbourhood.bin.
PLACE_COLUMNS: tuple[str, ...] = (
    "park_walk_mins",
    "supermarket_walk_mins",
    "gym_walk_mins",
    "school_walk_mins",
    "gp_walk_mins",
    "hospital_walk_mins",
    "school_good_primary_walk_mins",
    "school_good_secondary_walk_mins",
    "school_outstanding_walk_mins",
    "school_outstanding_primary_walk_mins",
    "school_outstanding_secondary_walk_mins",
    "school_expected_walk_mins",
    "school_expected_primary_walk_mins",
    "school_expected_secondary_walk_mins",
)
# Store a school's phase as its position here, where 0 means unknown.
SCHOOL_PHASES: tuple[str, ...] = (
    "",
    "Primary",
    "Secondary",
    "All-through",
    "Sixth form",
    "Nursery",
    "Special",
    "Alternative provision",
)
_COORD_SCALE = 100_000
_MAX_NAME_BYTES = 255


class Place(NamedTuple):
    """One named place, with an empty name when its source gives none.

    `detail` is 0 except for schools, which store their minimum rating (1 for
    Expected standard, 2 for Good, 3 for Outstanding) plus 4 times their
    position in `SCHOOL_PHASES`.
    """

    lat: float
    lon: float
    name: str = ""
    detail: int = 0


def clean_name(raw: str | None) -> str:
    """Tidy an untrusted name into one short line of visible text.

    Drop control and formatting characters, because some reverse or hide the
    text around them, and limit the length to what the file can store.
    """
    text = unicodedata.normalize("NFC", raw or "")
    visible = "".join(
        " " if char.isspace() else char
        for char in text
        if char.isspace() or not unicodedata.category(char).startswith("C")
    )
    encoded = " ".join(visible.split()).encode("utf-8")[:_MAX_NAME_BYTES]
    return encoded.decode("utf-8", errors="ignore").strip()


def osm_place(lat: float, lon: float, tags: Any, *, is_park: bool = False) -> Place:
    """Build a place from OSM tags, falling back to its brand or operator.

    Skip the fallback for parks, whose operator is usually the council.
    """
    keys = ("name",) if is_park else ("name", "brand", "operator")
    names = (clean_name(tags.get(key)) for key in keys)
    return Place(lat, lon, next(filter(None, names), ""))


def serialize_places(
    columns: Mapping[str, Sequence[Place | None]], neighbourhood_bytes: bytes
) -> bytes:
    """Serialise the place behind each walking time into `places.bin`.

    Args:
        columns: Place for each area, or None, for each of `PLACE_COLUMNS`.
        neighbourhood_bytes: The `neighbourhood.bin` built from the same
            lookup, in the same area order.

    Returns:
        Gzipped LCMP bytes, which are the same on every run.

    Raises:
        ValueError: If the columns differ in length or list too many places.
    """
    rows = [columns[name] for name in PLACE_COLUMNS]
    num_hexes = len(rows[0])
    if any(len(row) != num_hexes for row in rows):
        raise ValueError("LCMP columns differ in length")
    places = sorted({place for row in rows for place in row if place is not None})
    if len(places) > 0xFFFF:
        raise ValueError(f"LCMP cannot index {len(places)} places")
    index: dict[Place | None, int] = {
        place: position for position, place in enumerate(places, start=1)
    }
    index[None] = 0

    out = bytearray(
        PLACES_HEADER_STRUCT.pack(
            PLACES_BIN_MAGIC,
            PLACES_BIN_VERSION,
            0,
            num_hexes,
            len(places),
            hashlib.sha256(neighbourhood_bytes).digest(),
        )
    )
    for row in rows:
        out += struct.pack(f"<{num_hexes}H", *(index[place] for place in row))
    for coords in ([place.lat for place in places], [place.lon for place in places]):
        out += struct.pack(
            f"<{len(places)}i", *(round(coord * _COORD_SCALE) for coord in coords)
        )
    out += bytes(place.detail for place in places)
    for place in places:
        encoded = place.name.encode("utf-8")
        out.append(len(encoded))
        out += encoded
    # Compress here because R2 serves binary files as they are.
    return gzip.compress(bytes(out), mtime=0)


def parse_places(
    data: bytes, neighbourhood_bytes: bytes
) -> dict[str, tuple[Place | None, ...]]:
    """Parse and check a `places.bin` against its `neighbourhood.bin`.

    Args:
        data: Gzipped bytes of `places.bin`.
        neighbourhood_bytes: Bytes of the `neighbourhood.bin` it names.

    Returns:
        Place for each area, or None, for each of `PLACE_COLUMNS`.

    Raises:
        ValueError: If the file is malformed, or was built with a different
            `neighbourhood.bin`.
    """
    try:
        # Stop early on a small file that expands into a huge one.
        inflater = zlib.decompressobj(wbits=31)
        raw = inflater.decompress(data, MAX_PLACES_BYTES)
        if not inflater.eof or inflater.unused_data:
            raise ValueError("LCMP data is truncated, too large or has extra bytes")
        magic, version, flags, num_hexes, num_places, digest = (
            PLACES_HEADER_STRUCT.unpack_from(raw)
        )
        if (magic, version, flags) != (PLACES_BIN_MAGIC, PLACES_BIN_VERSION, 0):
            raise ValueError(f"Unsupported LCMP header: {magic!r} v{version}")
        if digest != hashlib.sha256(neighbourhood_bytes).digest():
            raise ValueError("places.bin belongs to a different neighbourhood.bin")
        offset = PLACES_HEADER_STRUCT.size
        rows = []
        for _ in PLACE_COLUMNS:
            rows.append(struct.unpack_from(f"<{num_hexes}H", raw, offset))
            offset += 2 * num_hexes
        lats = struct.unpack_from(f"<{num_places}i", raw, offset)
        lons = struct.unpack_from(f"<{num_places}i", raw, offset + 4 * num_places)
        details = struct.unpack_from(f"<{num_places}B", raw, offset + 8 * num_places)
        offset += 9 * num_places
        places: list[Place | None] = [None]
        for lat, lon, detail in zip(lats, lons, details, strict=True):
            end = offset + 1 + raw[offset]
            name = raw[offset + 1 : end].decode("utf-8")
            places.append(Place(lat / _COORD_SCALE, lon / _COORD_SCALE, name, detail))
            offset = end
        if offset != len(raw):
            raise ValueError("LCMP length does not match its header")
        return {
            column: tuple(places[position] for position in row)
            for column, row in zip(PLACE_COLUMNS, rows, strict=True)
        }
    except (struct.error, zlib.error, IndexError, UnicodeDecodeError) as exc:
        raise ValueError(f"Malformed LCMP data: {exc}") from exc


def read_matching_places(neighbourhood_path: Path, places_path: Path) -> bytes | None:
    """Return a pre-built `places.bin`, or None when it is missing or stale."""
    try:
        data = places_path.read_bytes()
        parse_places(data, neighbourhood_path.read_bytes())
    except OSError, ValueError:
        return None
    return data
