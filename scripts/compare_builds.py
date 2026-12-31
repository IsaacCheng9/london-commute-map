"""Compare a new build with the live map, so that a bad one isn't published.

Work out journeys for both with the live site's engine, so that only the data
differs. To compare two folders of map data, run this from etl/:
    uv run python ../scripts/compare_builds.py <new folder> <live folder>
"""

import math
import sys
import tempfile
from itertools import product
from pathlib import Path

import polars as pl
from check_times import _ENGINE, _ENGINE_FILES, _collect, _run_engine

from commute_etl.crime import read_crime_bin
from commute_etl.neighbourhood import NO_DATA_U16, read_neighbourhood_bin
from commute_etl.rents import read_rents_bin
from commute_etl.walks import read_walks_bin

# Count a figure as changed if it moved by more than the first number, and by
# more than the second as a share of itself. Stop the build if a larger share
# of figures changed than the third number, or are gone than the fourth. Section
# 8 of docs/hosting.md has the real changes and deliberate faults behind these.
_LIMITS = {
    "journeys": (4, 0, 0.3, 0.02),
    "lines": (9, 0.8, 0.001, 1),
    "Saturday lines": (9, 0.8, 0.1, 1),  # One can close for work.
    "bus routes": (0, 0.5, 0.5, 0.1),
    "departures": (0, 0, 1, 0.12),
    "stations": (0, 0, 1, 0.02),
    "walks": (2, 0, 0.1, 0.02),
    "rents": (0, 0.2, 0.1, 0.05),
    "crime": (5, 0.5, 0.1, 0.05),
    "neighbourhood": (3, 0.2, 0.2, 0.05),
}
_COUNTED = ("lines", "Saturday lines", "bus routes", "departures", "stations")
# Leave out columns that differ in every build or that people don't see.
_SKIPPED = ("hex_h3", "price_sales_count", "last_sold_days", "hex_flags")

Build = dict[tuple[str, str], pl.DataFrame]


def _figures(keys: object, figures: object) -> pl.DataFrame:
    table = pl.DataFrame({"key": keys, "figure": figures})
    return table.cast({"key": pl.String, "figure": pl.Float64})


def read_build(folder: Path, engine: Path) -> tuple[Build, pl.DataFrame]:
    """Return a map's figures by kind and name, and the station near each area."""
    build: Build = {}
    # Simulate as many days as the map does for rail, so that luck moves little.
    ways = {"": (False, 0), " with buses": (True, 0), " on a slow day": (False, 100)}
    works = ("Bank", "Canary Wharf", "Victoria")
    trips = list(product(works, ("09:00", "18:00"), ways))
    queries = [
        {"work": work, "time": time, "buses": ways[way][0], "draws": ways[way][1]}
        for work, time, way in trips
    ]
    answer = _run_engine(folder, queries, engine)
    for (work, time, way), minutes in zip(trips, answer["minutes"], strict=True):
        name = f"To {work} by {time}" if time < "12" else f"From {work} at {time}"
        build["journeys", name + way] = _figures(list(minutes), list(minutes.values()))
    lines = _figures(list(answer["lines"]), list(answer["lines"].values()))
    is_bus = pl.col("key").str.starts_with("Bus ")
    is_saturday = pl.col("key").str.contains(", Saturday")
    trains = lines.filter(~is_bus)
    build["lines", "Weekday trains on each line"] = trains.filter(~is_saturday)
    build["Saturday lines", "Saturday trains on each line"] = trains.filter(is_saturday)
    build["bus routes", "Buses on each route"] = lines.filter(is_bus)
    build["departures", "Weekday departures"] = _figures(answer["trains"], 1)
    for name, file in (
        ("Cycle to a station", "h3_cycles.bin"),
        ("Drive to a station", "h3_drives.bin"),
        ("Walk to a stop", "h3_walks_buses.bin"),
        ("Walk to a station", "h3_walks.bin"),
    ):
        if (folder / file).exists():
            walks = read_walks_bin(folder / file).to_dataframe().sort("walk_mins")
            near = walks.unique("hex_h3", keep="first", maintain_order=True)
            build["walks", name] = _figures(near["hex_h3"], near["walk_mins"])
    # The last of these always exists, because the engine needs it.
    stops = pl.Series(answer["stops"])
    stations = stops.gather(walks["station_id"].unique()).unique()
    build["stations", "Stations"] = _figures(stations, 1)
    for kind, read in (
        ("rents", read_rents_bin),
        ("crime", read_crime_bin),
        ("neighbourhood", read_neighbourhood_bin),
    ):
        path = folder / f"{kind}.bin"
        table = read(path) if path.exists() else pl.DataFrame()
        table = table if isinstance(table, pl.DataFrame) else table.to_dataframe()
        if kind == "neighbourhood" and path.exists() and path.read_bytes()[4] < 5:
            # Before version 5, this was the nearest shop of any size, so don't
            # compare it with the nearest major supermarket.
            table = table.drop("supermarket_walk_mins")
        for column, dtype in table.schema.items():
            if column not in _SKIPPED and dtype.is_numeric():
                blank = 255 if (kind, dtype) == ("neighbourhood", pl.UInt8) else 0
                if column.endswith("_within_15_mins"):
                    blank = NO_DATA_U16  # Having no pubs nearby isn't a blank.
                known = table.filter(pl.col(column) != blank)
                name = column.removesuffix("_x10").replace("_", " ").capitalize()
                scale = 10 if column.endswith("_x10") else 1
                build[kind, name] = _figures(known["hex_h3"], known[column] / scale)
    places = _figures(near["hex_h3"], 0).select(
        "key", place=stops.gather(near["station_id"])
    )
    return build, places


def compare(new: Build, live: Build, near: pl.DataFrame) -> tuple[bool, str]:
    """Return whether a build is within every limit, and what changed most."""
    rows = []
    for (kind, name), old in live.items():
        amount, part, most_changed, most_gone = _LIMITS[kind]
        now = new.get((kind, name), old.clear())
        both = old.join(now, on="key", how="left", suffix="_now")
        after = pl.col("figure_now")
        if "lines" in kind:  # Extra trains are fine, and a few come and go.
            both = both.with_columns(pl.min_horizontal(after.fill_null(0), "figure"))
        size = (after - pl.col("figure")).abs().fill_null(math.inf)
        moved = both.filter(size > pl.max_horizontal(amount, part * pl.col("figure")))
        gone = moved["figure_now"].null_count() / max(1, old.height)
        changed = moved.height / max(1, old.height) - gone
        examples = (
            moved.sort(size, "key", descending=True)
            .join(near, on="key", how="left", maintain_order="left")
            .with_columns(pl.col("place").fill_null(pl.col("key")))
            .filter(~pl.col("place").str.contains(r"^\d+$"))  # No station near.
            .unique("place", keep="first", maintain_order=True)
            .select("place", "figure", "figure_now")
        )
        shown = "; ".join(
            f"{place}: {was:g} to {'none' if to is None else f'{to:g}'}"
            for place, was, to in examples.head(3).iter_rows()
        )
        typical = [
            f"{t.height if kind in _COUNTED else t['figure'].median() or 0:,g}"
            for t in (old, now)
        ]
        over = max(changed / most_changed, gone / most_gone)
        label = f"**Too much: {name}**" if over > 1 else name
        cells = (label, *typical, f"{changed:.1%}", f"{gone:.1%}", shown)
        rows.append((over, f"| {' | '.join(cells)} |"))
    rows.sort(reverse=True)
    failed = sum(over > 1 for over, _ in rows)
    text = f"""### Changes from the live map

{failed} of {len(rows)} figures changed too much. 'Live' and 'New' are each one's
median, or the number of lines, routes, departures or stations. Examples are the
biggest changes, named after the nearest station.

| Figure | Live | New | Changed | Gone | Examples |
| --- | ---: | ---: | ---: | ---: | --- |
"""
    table = [row for over, row in rows[: max(8, failed)] if over]
    return not failed, text + "\n".join(table) + "\n"


def check(new: Path, live: Path) -> tuple[bool, str]:
    """Compare two folders of map data, using the live site's engine."""
    with tempfile.TemporaryDirectory() as engine:
        _collect(_ENGINE, _ENGINE_FILES, Path(engine))
        old, near = read_build(live, Path(engine))
        return compare(read_build(new, Path(engine))[0], old, near)


if __name__ == "__main__":
    passed, changes = check(Path(sys.argv[1]), Path(sys.argv[2]))
    print(changes)
    raise SystemExit(not passed)
