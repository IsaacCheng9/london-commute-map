"""Read contactless fares for stations beyond Zone 6 from TfL's fare finder.

Writes web/src/ui/outerFares.json. Run it again when fares change, usually each
March, with the National Rail feed that the snapshot is built from:

    python3 scripts/outer_fares.py --rail-feed nr.zip --cache fares-cache

TfL's API needs no key for modest use, so ask for one price at a time and less
than one a second. A full run takes over two hours, but answers are kept in the
cache folder, so it can be stopped and started again. Use an empty folder after
fares change.

Ask for three kinds of price, because TfL charges by where a trip starts and
ends, and sometimes by its route:

- To every station that a direct train reaches, each by itself. Fares by zone
  or by line do not fit well enough to fill any in.
- To the Tube through central London. Two stations stand for Zone 1. The other
  zones have no price of their own, as it often changes by station.
- To a few Tube stations that Zone 1's price does not fit, each by itself, and to
  Canary Wharf on the Elizabeth line, which has its own gates.

Read the trip back too, because its peak times often differ, and leave a price
out if it costs a different amount.
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import math
import re
import time
import urllib.error
import urllib.request
import zipfile
from collections import defaultdict
from collections.abc import Callable, Iterator
from datetime import date, timedelta
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[1]
_ZONES_FILE = _ROOT / "web/src/ui/fareZones.ts"
_OUTPUT = _ROOT / "web/src/ui/outerFares.json"
_API = "https://api.tfl.gov.uk/Stoppoint/{}/FareTo/{}"
_SECONDS_BETWEEN_REQUESTS = 1.2
_CHARING_CROSS = (51.5073, -0.12755)
# Contactless reaches about 70 km out, at Bletchley.
_MAX_KM = 75.0

# TfL knows these stations by another ID than the rail feed does.
_TFL_IDS = {
    "910GBUSHEY": "910GBUSHYDC",
    "910GVICTRIA": "910GVICTRIC",
    "910GWATFDJ": "910GWATFJDC",
}
# Only high-speed trains, which highSpeedFares.ts prices, and trains abroad use
# these platforms.
_LEFT_OUT = {"910GSTFODOM", "910GSTFORDI", "910GSTPANCI"}
_CANARY_WHARF = "910GCANWHRF"
_ZONE_1 = ("940GZZLUOXC", "940GZZLUBNK")
# National Rail serves the first four too, and that can make them cheaper than the
# rest of Zone 1. So can Barbican and Southwark, which outerFares.ts leaves out,
# as fewer people work there.
_TUBE_STATIONS = {
    "Farringdon": "940GZZLUFCN",
    "Liverpool Street": "940GZZLULVT",
    "Moorgate": "940GZZLUMGT",
    "Old Street": "940GZZLUODS",
    "Canary Wharf": "940GZZLUCYF",
    "Hammersmith": "940GZZLUHSD",
}
_TERMINALS = {
    "910GEUSTON",
    "910GFENCHRS",
    "910GKNGX",
    "910GLIVST",
    "910GLNDNBDE",
    "910GMARYLBN",
    "910GPADTON",
    "910GSTPX",
    "910GVICTRIA",
    "910GWATRLMN",
}
# Other routes that one direct train cannot take.
_NEEDS_CHANGE = re.compile(
    r"chang|Underground|Avoiding Zone 1 via|via Waterloo|Gatwick Express",
    re.IGNORECASE,
)
# Routes that change to the Tube in Zone 1, but not only on its edge.
_THROUGH_ZONE_1 = re.compile(
    r"^Via Zone 1|(Blackfriars|London Bridge|Victoria|Waterloo|St Pancras)"
)


class Option:
    """One price for a pair of stations, and the route that it is for."""

    def __init__(self, row: dict) -> None:
        self.route: str = row["routeDescription"]
        tickets = {
            ticket["ticketTime"]["type"].strip(): ticket
            for ticket in row["ticketsAvailable"]
            if ticket["ticketType"]["type"] == "Pay as you go"
        }
        self.price: str | None = None
        self.peaks = "never"
        if {"Peak", "Off Peak"} <= tickets.keys():
            peak = tickets["Peak"]
            prices = (peak["cost"], tickets["Off Peak"]["cost"])
            self.price = "/".join(f"{float(price):g}" for price in prices)
            times = peak["ticketTime"]["description"]
            found = ("am" * ("0630" in times)) + ("pm" * ("1600" in times))
            self.peaks = found or "never"


class FareFinder:
    """Cached reader for TfL's single fare finder."""

    def __init__(self, cache: Path) -> None:
        self._cache = cache
        self._cache.mkdir(parents=True, exist_ok=True)

    def get(self, start: str, end: str) -> list[Option] | None:
        """List the options between two stations, with the usual one first.

        Returns:
            Nothing in the list if contactless does not work there, or None if
            TfL does not know one of the stations.
        """
        start, end = (_TFL_IDS.get(stop, stop) for stop in (start, end))
        path = self._cache / f"{start}_{end}.json"
        if not path.exists():
            path.write_text(json.dumps(self._ask(_API.format(start, end))))
        sections = json.loads(path.read_text())
        if isinstance(sections, dict):
            return None
        return [Option(row) for section in sections for row in section["rows"]]

    def _ask(self, url: str) -> list | dict:
        """Ask TfL, waiting longer after each failure."""
        request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        for wait in (_SECONDS_BETWEEN_REQUESTS, 20, 60, 120):
            time.sleep(wait)
            try:
                with urllib.request.urlopen(request, timeout=40) as response:
                    return json.load(response)
            except urllib.error.HTTPError as exc:
                # TfL does not know this station.
                if exc.code == 404:
                    return {"error": 404}
                print(f"HTTP {exc.code} for {url}")
            except (OSError, ValueError) as exc:
                print(f"{exc} for {url}")
        raise SystemExit("TfL's fare finder is not answering. Try again later.")


def _rows(feed: zipfile.ZipFile, name: str) -> Iterator[dict[str, str]]:
    with feed.open(f"{name}.txt") as file:
        yield from csv.DictReader(io.TextIOWrapper(file, "utf-8-sig"))


def _km_from_centre(lat: float, lon: float) -> float:
    lat_0, lon_0 = map(math.radians, _CHARING_CROSS)
    lat, lon = math.radians(lat), math.radians(lon)
    half = (
        math.sin((lat - lat_0) / 2) ** 2
        + math.cos(lat) * math.cos(lat_0) * math.sin((lon - lon_0) / 2) ** 2
    )
    return 2 * 6371 * math.asin(math.sqrt(half))


def read_direct_trains(
    path: Path,
) -> tuple[dict[str, str], dict[str, set[str]]]:
    """List stations near London and which ones a direct train links.

    Args:
        path: National Rail GTFS zip file.

    Returns:
        Name of each station with trains by ID, and the stations it is linked to
        in either direction on an ordinary Tuesday.
    """
    with zipfile.ZipFile(path) as feed:
        start = date.fromisoformat(next(_rows(feed, "feed_info"))["feed_start_date"])
        # Skip two weeks, as the feed often starts in a holiday.
        day = start + timedelta(days=14 + (1 - start.weekday()) % 7)
        key = day.strftime("%Y%m%d")
        running = {
            row["service_id"]
            for row in _rows(feed, "calendar")
            if row["tuesday"] == "1" and row["start_date"] <= key <= row["end_date"]
        }
        for row in _rows(feed, "calendar_dates"):
            if row["date"] == key:
                change = (
                    running.add if row["exception_type"] == "1" else running.discard
                )
                change(row["service_id"])
        train_routes = {
            row["route_id"] for row in _rows(feed, "routes") if row["route_type"] == "2"
        }
        trips = {
            row["trip_id"]
            for row in _rows(feed, "trips")
            if row["service_id"] in running and row["route_id"] in train_routes
        }
        names: dict[str, str] = {}
        parents: dict[str, str] = {}
        for row in _rows(feed, "stops"):
            parents[row["stop_id"]] = row["parent_station"] or row["stop_id"]
            near = _km_from_centre(float(row["stop_lat"]), float(row["stop_lon"]))
            if row["location_type"] == "1" and near <= _MAX_KM:
                names[row["stop_id"]] = row["stop_name"]
        calls: defaultdict[str, list[tuple[int, str, bool, bool]]] = defaultdict(list)
        for row in _rows(feed, "stop_times"):
            station = parents[row["stop_id"]]
            if (
                row["trip_id"] in trips
                and station in names
                and station not in _LEFT_OUT
            ):
                calls[row["trip_id"]].append(
                    (
                        int(row["stop_sequence"]),
                        station,
                        row["pickup_type"] != "1",
                        row["drop_off_type"] != "1",
                    )
                )
    links: defaultdict[str, set[str]] = defaultdict(set)
    for trip in {tuple(call[1:] for call in sorted(trip)) for trip in calls.values()}:
        for index, (start_id, picks_up, _) in enumerate(trip):
            for end_id, _, sets_down in trip[index + 1 :]:
                if picks_up and sets_down and start_id != end_id:
                    links[start_id].add(end_id)
                    links[end_id].add(start_id)
    return {station: names[station] for station in links}, links


def _name_key(name: str) -> str:
    """Match names as stationKey does in fareZones.ts."""
    name = re.sub(r"(\s*\([^()]*\))+$", "", name.lower())
    return re.sub(r"[^a-z0-9]", "", name.replace("&", "and"))


def _tidy_name(name: str) -> str:
    """Name a station as the map does, without 'London' before terminals."""
    name = re.sub(r"^London (?!Bridge|Fields|Road)", "", name)
    return name.removesuffix(" International") if "Pancras" in name else name


def read_inner_stations() -> set[str]:
    """Read which stations are in Zones 1-6 from fareZones.ts."""
    zones = re.findall(r'"([\d/]+)": `([^`]*)`', _ZONES_FILE.read_text())
    return {
        _name_key(name)
        for zone, names in zones
        if int(zone[0]) <= 6
        for name in names.split(";")
    }


def pick_train_fare(options: list[Option]) -> Option | None:
    """Choose the price for one direct train, or None if it is not clear."""
    others = options[1:]
    clear = all(_NEEDS_CHANGE.search(option.route) for option in others)
    return options[0] if clear else None


def pick_tube_fare(options: list[Option]) -> Option | None:
    """Choose the price for a change to the Tube at a station in Zone 1."""
    through = [
        option
        for option in options[1:]
        if _THROUGH_ZONE_1.search(option.route) and "Avoiding" not in option.route
    ] or options[:1]
    same = len({(option.price, option.peaks) for option in through}) == 1
    return through[0] if same else None


def read_fare(
    finder: FareFinder,
    station: str,
    end: str,
    pick: Callable[[list[Option]], Option | None],
) -> str | None:
    """Read one price that is the same both ways.

    Args:
        finder: Fare finder to ask.
        station: ID of the outer station.
        end: ID of the other station.
        pick: Function that chooses between routes.

    Returns:
        Price and peak times such as "13.5/10 am ampm", for trips away from the
        outer station and then back to it. None if there is no clear price.
    """
    both = [finder.get(station, end), finder.get(end, station)]
    away, home = (pick(options) if options else None for options in both)
    if not away or not home or not away.price or away.price != home.price:
        return None
    return f"{away.price} {away.peaks} {home.peaks}"


def _group(prices: dict[str, str]) -> dict[str, str]:
    """List station names by price, with the dearest first."""
    names: defaultdict[str, list[str]] = defaultdict(list)
    for name, price in sorted(prices.items()):
        names[price].append(name)
    ordered = sorted(names, key=lambda price: (-float(price.split("/")[0]), price))
    return {price: "; ".join(names[price]) for price in ordered}


def build_station(
    finder: FareFinder, station: str, ends: set[str], names: dict[str, str]
) -> dict:
    """Read every price for one station.

    Args:
        finder: Fare finder to ask.
        station: ID of the outer station.
        ends: IDs of the National Rail stations to price.
        names: Station names by ID.

    Returns:
        Entry for outerFares.json.
    """

    def costs_the_same(end: str) -> bool:
        """Return whether every route costs the same, both ways."""
        both = finder.get(station, end), finder.get(end, station)
        return all(options and len(options) == 1 for options in both)

    fares: defaultdict[str, dict[str, str]] = defaultdict(dict)
    for end in sorted(ends):
        if fare := read_fare(finder, station, end, pick_train_fare):
            kind = "trains" if costs_the_same(end) else "direct"
            fares[kind][_tidy_name(names[end])] = fare
    for name, stop in _TUBE_STATIONS.items():
        if fare := read_fare(finder, station, stop, pick_tube_fare):
            fares["tubeStations"][name] = fare
    entry: dict = {kind: _group(prices) for kind, prices in fares.items()}
    zone_1 = {read_fare(finder, station, stop, pick_tube_fare) for stop in _ZONE_1}
    if len(zone_1) == 1 and (fare := zone_1.pop()):
        entry["tubeZone1"] = fare
        if all(costs_the_same(stop) for stop in _ZONE_1):
            entry["anyRoute"] = True
    if fare := read_fare(finder, station, _CANARY_WHARF, pick_train_fare):
        entry["canaryWharf"] = fare
    return entry


def main() -> None:
    """Read the fares and write the data file."""
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--rail-feed", type=Path, required=True)
    parser.add_argument("--cache", type=Path, required=True)
    args = parser.parse_args()

    names, links = read_direct_trains(args.rail_feed)
    inner = read_inner_stations()
    finder = FareFinder(args.cache)
    outer, closed, unknown = [], [], []
    for station, name in sorted(names.items(), key=lambda item: item[1]):
        shares_name = name in ("Rainham (Kent)", "St Margarets (Herts)")
        in_zones = _name_key(_tidy_name(name)) in inner and not shares_name
        # The map joins King's Cross and St Pancras, so their names differ.
        if in_zones or station in _TERMINALS:
            continue
        options = finder.get(station, _ZONE_1[0])
        if options is None:
            unknown.append(station)
            print(f"TfL does not know {name} ({station})")
        else:
            (outer if options else closed).append(station)
    print(f"{len(outer)} stations take contactless and {len(closed)} do not")

    stations = {}
    for index, station in enumerate(outer):
        # Fares are the same both ways, so ask for a pair of outer stations once.
        ends = links[station] - {*closed, *unknown, *outer[:index]}
        if not links[station] & _TERMINALS:
            # Branch lines need one change to reach London.
            ends |= {
                end
                for change in links[station] & set(outer)
                for end in links[change] & _TERMINALS
            }
        stations[names[station]] = build_station(finder, station, ends, names)
        print(names[station])
    data = {
        "source": "https://tfl.gov.uk/fares/find-fares/tube-and-rail-fares/single-fare-finder",
        "readOn": date.today().isoformat(),
        "noContactless": "; ".join(names[station] for station in closed),
        "stations": stations,
    }
    _OUTPUT.write_text(json.dumps(data, indent=1, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
