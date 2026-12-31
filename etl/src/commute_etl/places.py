"""Name the places behind each neighbourhood walking time (LCMP v3).

`places.bin` holds one gzipped table of places, from which the website finds
the nearest three of each kind. Parks need their boundaries for that, so it
also holds each area's nearest three. It lists areas in the order of the
`neighbourhood.bin` built with it, and carries that file's SHA-256 so that a
stale pair is never used.
The manifest carries the SHA-256 of `places.bin` itself, because two builds can
have the same walking times but different names.
"""

from __future__ import annotations

import gzip
import hashlib
import struct
import unicodedata
import zlib
from typing import Any, NamedTuple

PLACES_BIN_MAGIC = b"LCMP"
PLACES_BIN_VERSION = 3
# Magic, version, flags, areas, places, and neighbourhood.bin's SHA-256.
PLACES_HEADER_STRUCT = struct.Struct("<4sHHII32s")
MAX_PLACES_BYTES = 16 * 1024 * 1024

# Follow the order of the walking times in neighbourhood.bin. Each place in the
# table has a bit for every one that it counts for, by position here.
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
    "convenience_walk_mins",
)
# Versions 1 and 2 have one place for each area and walking time instead.
_NUM_COLUMNS_BY_VERSION = {1: 14, 2: 15}
NUM_NEAREST = 3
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
# OpenStreetMap's own precision, so that a walk is the same from the file.
_COORD_DECIMALS = 7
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

    def rounded(self) -> Place:
        """Move the place to where `places.bin` will say that it is."""
        lat, lon = (round(coord, _COORD_DECIMALS) for coord in self[:2])
        return self._replace(lat=lat, lon=lon)


class PlaceTable(NamedTuple):
    """Every place, by the walking times it counts for, and the nearest parks.

    `kinds` has a list for each of `PLACE_COLUMNS` except the parks. Among
    places at one point, such as schools with one postcode, the last is the
    nearest. `parks` has up to `NUM_NEAREST` for each area, nearest first, each
    with its walking minutes.
    """

    kinds: dict[str, list[Place]]
    parks: list[list[tuple[int, Place]]]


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


def serialize_places(table: PlaceTable, neighbourhood_bytes: bytes) -> bytes:
    """Serialise places into `places.bin`.

    Args:
        table: Places found for the areas of `neighbourhood_bytes`, in order.
        neighbourhood_bytes: The `neighbourhood.bin` built from the same
            places.

    Returns:
        Gzipped LCMP bytes, which are the same on every run.

    Raises:
        ValueError: If there are too many places.
    """
    kinds: dict[Place, int] = {}
    # Start with the longest list, as it has every school in its first order.
    for name in sorted(table.kinds, key=lambda name: -len(table.kinds[name])):
        for place in reversed(table.kinds[name]):
            kinds[place] = kinds.get(place, 0) | 1 << PLACE_COLUMNS.index(name)
    for nearest in table.parks:
        for _, park in nearest:
            kinds.setdefault(park, 0)
    # Keep the order of places at one point, so that the nearest comes first.
    places = sorted(kinds, key=lambda place: place[:2])
    if len(places) > 0xFFFF:
        raise ValueError(f"LCMP cannot index {len(places)} places")
    index = {place: position for position, place in enumerate(places, start=1)}

    num_hexes = len(table.parks)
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
    positions: list[int] = []
    minutes: list[int] = []
    for nearest in table.parks:
        # Some areas have fewer parks in range.
        gap = [0] * (NUM_NEAREST - len(nearest))
        positions += [*(index[park] for _, park in nearest), *gap]
        minutes += [*(mins for mins, _ in nearest), *gap]
    out += struct.pack(f"<{len(positions)}H", *positions) + bytes(minutes)
    for coords in ([place.lat for place in places], [place.lon for place in places]):
        out += struct.pack(
            f"<{len(places)}i",
            *(round(coord * 10**_COORD_DECIMALS) for coord in coords),
        )
    out += bytes(place.detail for place in places)
    out += struct.pack(f"<{len(places)}H", *(kinds[place] for place in places))
    for place in places:
        encoded = place.name.encode("utf-8")
        out.append(len(encoded))
        out += encoded
    # Compress here because R2 serves binary files as they are.
    return gzip.compress(bytes(out), mtime=0)


def parse_places(data: bytes, neighbourhood_bytes: bytes) -> PlaceTable:
    """Parse and check a `places.bin` against its `neighbourhood.bin`.

    Args:
        data: Gzipped bytes of `places.bin`.
        neighbourhood_bytes: Bytes of the `neighbourhood.bin` it names.

    Returns:
        The places in the file. Versions 1 and 2 are checked too, but give no
        kinds and no parks for any area, because only the website still reads
        them.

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
        is_older = version in _NUM_COLUMNS_BY_VERSION
        if (magic, flags) != (PLACES_BIN_MAGIC, 0) or not (
            is_older or version == PLACES_BIN_VERSION
        ):
            raise ValueError(f"Unsupported LCMP header: {magic!r} v{version}")
        if digest != hashlib.sha256(neighbourhood_bytes).digest():
            raise ValueError("places.bin belongs to a different neighbourhood.bin")
        offset = PLACES_HEADER_STRUCT.size

        def read(count: int, code: str) -> tuple[int, ...]:
            nonlocal offset
            values = struct.unpack_from(f"<{count}{code}", raw, offset)
            offset += struct.calcsize(f"<{count}{code}")
            return values

        per_hex = _NUM_COLUMNS_BY_VERSION.get(version, NUM_NEAREST)
        positions = read(num_hexes * per_hex, "H")
        minutes = () if is_older else read(num_hexes * per_hex, "B")
        lats, lons = read(num_places, "i"), read(num_places, "i")
        details = read(num_places, "B")
        kinds = (0,) * num_places if is_older else read(num_places, "H")
        places: list[Place] = []
        for lat, lon, detail in zip(lats, lons, details, strict=True):
            end = offset + 1 + raw[offset]
            name = raw[offset + 1 : end].decode("utf-8")
            lat, lon = (coord / 10**_COORD_DECIMALS for coord in (lat, lon))
            places.append(Place(lat, lon, name, detail))
            offset = end
        if offset != len(raw):
            raise ValueError("LCMP length does not match its header")
        if max(positions, default=0) > num_places:
            raise ValueError("LCMP lists a place that it does not have")
        if is_older:
            return PlaceTable({}, [[] for _ in range(num_hexes)])
        return PlaceTable(
            {
                # The first at one point is the nearest, so put it last.
                name: [
                    place
                    for place, kind in zip(places[::-1], kinds[::-1], strict=True)
                    if kind >> bit & 1
                ]
                for bit, name in enumerate(PLACE_COLUMNS)
                if name != "park_walk_mins"
            },
            [
                [
                    (minutes[i], places[positions[i] - 1])
                    for i in range(start, start + NUM_NEAREST)
                    if positions[i]
                ]
                for start in range(0, len(positions), NUM_NEAREST)
            ],
        )
    except (struct.error, zlib.error, IndexError, UnicodeDecodeError) as exc:
        raise ValueError(f"Malformed LCMP data: {exc}") from exc
