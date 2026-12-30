"""How full trains are between each pair of stations, for the map.

TfL publishes these figures once a year, so the site ships a small summary
instead of rebuilding it each week. See `Train Crowding` in the README.
"""

import argparse
import json
import re
import struct
import tempfile
from collections import defaultdict, deque
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from itertools import pairwise
from pathlib import Path

import duckdb
import httpx

CROWDING_PATH = Path(__file__).parents[3] / "web/src/ui/crowding.json"
YEAR = 2025
_URL = (
    "https://crowding.data.tfl.gov.uk/NUMBAT/"
    f"NUMBAT%20{YEAR}/NBT{YEAR % 100}{{day}}_Outputs.xlsx"
)

# Cover the hours that trips on the map can use, in minutes past midnight.
# Late Saturday runs past midnight and never overlaps the weekday hours.
STEP_MINS = 30
_WEEKDAY = (*range(360, 601, STEP_MINS), *range(960, 1291, STEP_MINS))
_SATURDAY = tuple(range(1350, 1561, STEP_MINS))
_DAYS = {"TWT": _WEEKDAY, "SAT": _SATURDAY}
_DAY_START_MINS = 300

# Name each of TfL's lines as the timetable does. Circle and Hammersmith & City
# trains share one set of figures.
_LINES = {
    "Bakerloo": "Bakerloo line",
    "Central": "Central line",
    "District": "District line",
    "Elizabeth Line": "Elizabeth line",
    "H&C and Circle": "Hammersmith & City line",
    "Jubilee": "Jubilee line",
    "LO Mildmay": "Mildmay",
    "LO Suffragette": "Suffragette",
    "LO Windrush": "Windrush",
    "Metropolitan": "Metropolitan line",
    "Northern": "Northern line",
    "Piccadilly": "Piccadilly line",
    "Victoria": "Victoria line",
    "Waterloo & City": "Waterloo & City line",
}
_SAME_FIGURES = {"Circle line": "Hammersmith & City line"}
# Leave out lines that mix long and short trains, because passengers per train
# can't be compared with one capacity. Trams have no figures, and Liberty has
# too few trains.
_SKIPPED_LINES = {"DLR", "LO Liberty", "LO Lioness", "LO Weaver", "London Trams"}

# With fewer trains in an hour, TfL's estimate can put one train's passengers
# in a quarter hour without a train, mostly around the first and last trains.
_MIN_TRAINS = 3

# The timetable uses other names for these stations.
_NAMES = {
    "Bank and Monument": "Bank",
    "Canary Wharf EL": "Canary Wharf (Elizabeth line)",
    "Edgware Road (Bak)": "Edgware Road (Bakerloo line)",
    "Edgware Road (DIS)": "Edgware Road (Circle line)",
    "Hammersmith (DIS)": "Hammersmith (District and Piccadilly)",
    "Hammersmith (H&C)": "Hammersmith (H&C and Circle Lines)",
    "Heathrow Terminals 123 LU": "Heathrow Terminals 2 & 3",
    "Kensington (Olympia)": "Kensington (Olympia)",
    "Shepherd's Bush LU": "Shepherd's Bush (Central Line)",
    "Shepherd's Bush NR": "Shepherd's Bush (Central Line)",
    "Woolwich EL": "Woolwich (Elizabeth line)",
}
_MONUMENT_LINES = {"District", "H&C and Circle"}
# These Elizabeth line stations are beyond the map's timetable.
_OFF_MAP = {
    "Brentwood",
    "Burnham",
    "Iver",
    "Langley",
    "Maidenhead",
    "Reading",
    "Shenfield",
    "Slough",
    "Taplow",
    "Twyford",
}
# One early train a day calls here, and TfL has no figures for it.
_NO_FIGURES = {"Battersea Park"}

type Hop = tuple[str, str]
type Patterns = Mapping[str, Iterable[Sequence[str]]]


@dataclass(frozen=True, slots=True)
class Link:
    """Passengers and trains from one station to the next in a day.

    Attributes:
        line: TfL's name for the line.
        node: TfL's code for the platforms at each end.
        hop: TfL's names for both stations.
        loads: Passengers in each quarter hour from 05:00.
        trains: Trains in each quarter hour from 05:00.
    """

    line: str
    node: str
    hop: Hop
    loads: Sequence[float]
    trains: Sequence[float]


def _key(name: str) -> str:
    return re.sub(r"[^a-z0-9]", "", name.lower().replace("&", "and"))


def timetable_name(name: str, line: str, node: str, known: Mapping[str, str]) -> str:
    """Return the timetable's name for a station in TfL's crowding data.

    Args:
        name: TfL's name, such as `Balham LU`.
        line: TfL's name for the line.
        node: TfL's code for the platforms, which tells apart the two halves of
            Paddington.
        known: Timetable names on this line by simplified name.

    Returns:
        The timetable's name without its platform suffix.

    Raises:
        ValueError: If the timetable has no such station on this line.
    """
    if name == "Bank and Monument" and line in _MONUMENT_LINES:
        name = "Monument"
    elif node.startswith("PADu_HAM"):
        name = "Paddington (H&C Line)"
    elif name in _NAMES:
        name = _NAMES[name]
    else:
        # Drop the network, such as LU, and notes such as "(fast services)".
        name = re.sub(r" \(.*\)$", "", name)
        name = re.sub(r" (LU|LO|EL|NR|TfL)$", "", name)
    if name in _OFF_MAP:
        return name
    try:
        return known[_key(name)]
    except KeyError:
        raise ValueError(f"Unknown station on the {line}: {name}") from None


def _hourly_loads(links: Sequence[Link], times: Sequence[int]) -> list[int | None]:
    """Average passengers per train over the hour around each time.

    A quarter hour can hold few trains, so use a whole hour. Count in tens,
    which is as fine as these estimates deserve.
    """
    values: list[int | None] = []
    for time in times:
        first = (time - _DAY_START_MINS) // 15 - 2
        hour = slice(first, first + 4)
        trains = sum(sum(link.trains[hour]) for link in links)
        load = sum(sum(link.loads[hour]) for link in links)
        values.append(round(load / trains / 10) if trains >= _MIN_TRAINS else None)
    return values


def _shortest_path(hops: Iterable[Hop], start: str, end: str) -> list[Hop]:
    """Return the fewest hops from one station to another, or none."""
    onward = defaultdict(list)
    for a, b in hops:
        onward[a].append(b)
    paths = {start: []}
    queue = deque([start])
    while queue and end not in paths:
        a = queue.popleft()
        for b in onward[a]:
            if b not in paths:
                paths[b] = [*paths[a], (a, b)]
                queue.append(b)
    return paths.get(end, [])


def summarise(
    days: Sequence[tuple[Sequence[Link], Sequence[int]]], patterns: Patterns
) -> tuple[dict[str, dict[str, list[int | None]]], list[str]]:
    """Summarise crowding on every hop that the timetable's trains make.

    Args:
        days: Links for each kind of day, with the times to keep from it.
        patterns: Station names that each line's trains call at, in order.

    Returns:
        Passengers per train in tens at every time, by line and then hop, and
        any timetable hops that TfL has no figures for.

    Raises:
        ValueError: If a line or station is in only one of the two sources.
    """
    # Circle trains share figures with Hammersmith & City ones.
    stopping = {
        name: [
            stops
            for line in (
                name,
                *(k for k, same in _SAME_FIGURES.items() if same == name),
            )
            for stops in patterns.get(line, ())
        ]
        for name in _LINES.values()
    }
    known = {
        name: {_key(stop): stop for stops in lists for stop in stops}
        for name, lists in stopping.items()
    }

    lines: dict[str, dict[Hop, list[int | None]]] = {name: {} for name in stopping}
    for links, times in days:
        # Average platforms and branches that share a station name.
        grouped: defaultdict[tuple[str, Hop], list[Link]] = defaultdict(list)
        for link in links:
            if link.line in _SKIPPED_LINES:
                continue
            if link.line not in _LINES:
                raise ValueError(f"Unknown line: {link.line}")
            name = _LINES[link.line]
            a, b = (
                timetable_name(stop, link.line, node, known[name])
                for stop, node in zip(link.hop, link.node.split(">"), strict=True)
            )
            grouped[name, (a, b)].append(link)
        for (name, hop), group in grouped.items():
            lines[name].setdefault(hop, []).extend(_hourly_loads(group, times))

    covered = {stop for hops in lines.values() for hop in hops for stop in hop}
    called_at = {stop for names in known.values() for stop in names.values()}
    if unknown := called_at - covered - _NO_FIGURES:
        raise ValueError(f"No figures for these stations: {sorted(unknown)}")

    result: dict[str, dict[str, list[int | None]]] = {}
    missing: list[str] = []
    for name, hops in lines.items():
        rows = dict(hops)
        for hop in sorted({hop for stops in stopping[name] for hop in pairwise(stops)}):
            if hop in rows:
                continue
            # Fast trains skip stations, so use the busiest part of the way.
            path = [hops[part] for part in _shortest_path(hops, *hop)]
            if path:
                rows[hop] = [
                    max((value for value in values if value is not None), default=None)
                    for values in zip(*path, strict=True)
                ]
            else:
                missing.append(f"{name}: {hop[0]} to {hop[1]}")
        result[name] = {" > ".join(hop): rows[hop] for hop in sorted(rows)}
    return result, missing


def read_links(path: Path) -> list[Link]:
    """Read one of TfL's NUMBAT workbooks.

    Args:
        path: Workbook with `Link_Loads` and `Link_Frequencies` sheets.

    Returns:
        Every link in the workbook.
    """
    with duckdb.connect() as db:
        db.execute("INSTALL excel; LOAD excel")
        # Skip the two rows of hour numbers above the headings.
        loads, trains = (
            {
                row[0]: row
                for row in db.execute(
                    "SELECT * FROM read_xlsx(?, sheet = ?, range = 'A3:DI5000', "
                    "all_varchar = true, header = true, stop_at_empty = true)",
                    [str(path), sheet],
                ).fetchall()
            }
            for sheet in ("Link_Loads", "Link_Frequencies")
        )
    return [
        Link(
            line=row[1],
            node=key.split("@")[0],
            hop=(row[6], row[9]),
            loads=[float(value or 0) for value in row[17:]],
            trains=[float(value or 0) for value in trains[key][17:]],
        )
        for key, row in loads.items()
    ]


def read_patterns(data: bytes) -> dict[str, set[tuple[str, ...]]]:
    """Read the stations each line's trains call at from `timetable.bin`.

    Args:
        data: File in the LCMT layout described in `engine/README.md`.

    Returns:
        Each distinct list of station names, by line.
    """
    stops, routes, trips, route_stops, stop_times, transfers, stop_routes = (
        struct.unpack_from("<7I", data, 8)
    )
    position = 36

    def take(code: str, count: int) -> tuple[int, ...]:
        nonlocal position
        layout = struct.Struct(f"<{count}{code}")
        values = layout.unpack_from(data, position)
        position += layout.size
        return values

    def take_names(count: int) -> list[str]:
        nonlocal position
        offsets = take("I", count + 1)
        text = data[position : position + offsets[-1]]
        position += offsets[-1]
        return [text[a:b].decode() for a, b in pairwise(offsets)]

    position += 4 * (stops + 1) + 2 * stop_routes
    stop_offsets = take("I", routes + 1)
    position += 4 * (routes + 1) + 3 * routes
    called_at = take("H", route_stops)
    position += 4 * (trips + 1) + 3 * trips + 4 * stop_times
    position += 4 * (stops + 1) + 3 * transfers
    # Names end with the lines at the platform, such as "Bank (Northern)".
    names = [re.sub(r" \([^()]+\)$", "", name) for name in take_names(stops)]
    patterns: defaultdict[str, set[tuple[str, ...]]] = defaultdict(set)
    for route, (a, b) in zip(take_names(routes), pairwise(stop_offsets), strict=True):
        patterns[route.split(" to ")[0]].add(tuple(names[i] for i in called_at[a:b]))
    return dict(patterns)


def main(argv: Sequence[str] | None = None) -> None:
    """Download TfL's latest figures and rewrite the map's crowding file."""
    parser = argparse.ArgumentParser(description=main.__doc__)
    parser.add_argument("timetable", type=Path, help="path to timetable.bin")
    parser.add_argument("--out", type=Path, default=CROWDING_PATH)
    args = parser.parse_args(argv)

    patterns = read_patterns(args.timetable.read_bytes())
    days = []
    with tempfile.TemporaryDirectory() as folder:
        for day, times in _DAYS.items():
            path = Path(folder, f"{day}.xlsx")
            response = httpx.get(_URL.format(day=day), timeout=120)
            path.write_bytes(response.raise_for_status().content)
            days.append((read_links(path), times))
    lines, missing = summarise(days, patterns)
    times = [time for _, day_times in days for time in day_times]
    summary = {"year": YEAR, "times": times, "lines": lines}
    args.out.write_text(json.dumps(summary, separators=(",", ":")) + "\n")
    print(f"Wrote {sum(map(len, lines.values()))} hops to {args.out}")
    print("No figures for these hops:", *missing, sep="\n  ")


if __name__ == "__main__":
    main()
