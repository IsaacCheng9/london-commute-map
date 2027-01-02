"""Build rents and sold prices from the newest release of each source.

The weekly refresh keeps the published figures if anything here fails.
"""

import csv
import tempfile
from collections.abc import Sequence
from concurrent.futures import ProcessPoolExecutor
from datetime import date
from multiprocessing import get_context
from pathlib import Path

import httpx
import polars as pl

from commute_etl.housing_prep import (
    download_file,
    prepare_ons_rents,
    prepare_onspd,
    prepare_ppd,
)
from commute_etl.rents import (
    RENT_BAND_COLUMNS,
    build_rents_snapshot,
    read_rents_bin,
)

# Check again by 2027-06-30: the weekly refresh still builds new rents
SALES_URL = "https://price-paid-data.publicdata.landregistry.gov.uk/pp-{year}.csv"
# Count back from the month of the latest sale, which is one to two months ago.
# January 2025 to October 2026 was the first window.
_WINDOW_MONTHS = 22
# That window has 324,000 sales in and around London. Far fewer means part of
# the data is missing, which prices borrowed from wider areas would hide.
_MIN_SALES = 250_000
# Nearly every area keeps its figures from week to week, and typical ones move
# by a few per cent a year.
_MIN_SHARE_KEPT = 0.95
_CHANGE_LIMITS = (0.8, 1.25)
# Each year is about 175 MB and normally arrives within a minute.
_MAX_DOWNLOAD_BYTES = 500_000_000
_DOWNLOAD_DEADLINE_S = 600.0


def _window_start(latest: date) -> date:
    """Return the first day of the window that ends in the month of `latest`."""
    month = latest.year * 12 + latest.month - _WINDOW_MONTHS
    return date(month // 12, month % 12 + 1, 1)


def download_sales(
    folder: Path, today: date, client: httpx.Client | None = None
) -> tuple[list[Path], date]:
    """Download the HM Land Registry sales that the window needs.

    Work back from this year, because the latest sale decides how many earlier
    years are needed. In the first weeks of a year its file is missing or
    empty, so the window then ends in the year before.

    Returns:
        One file for each year, and the date of the latest sale.

    Raises:
        httpx.HTTPError: If a file that should exist cannot be downloaded.
        ValueError: If neither this year nor last year has any sales.
    """
    paths: list[Path] = []
    latest: date | None = None
    year = today.year
    while latest is None or year >= _window_start(latest).year:
        path = folder / f"pp-{year}.csv"
        try:
            download_file(
                SALES_URL.format(year=year),
                path,
                client=client,
                max_bytes=_MAX_DOWNLOAD_BYTES,
                deadline_s=_DOWNLOAD_DEADLINE_S,
            )
        except httpx.HTTPStatusError as exc:
            # The site answers 403 for a file that does not exist.
            if year < today.year or exc.response.status_code not in (403, 404):
                raise
        else:
            paths.append(path)
            if latest is None:
                with path.open(encoding="utf-8", newline="") as handle:
                    days = {row[2][:10] for row in csv.reader(handle) if row}
                # Skip a mistyped future date, which would move the window.
                past = [day for day in days if day <= today.isoformat()]
                latest = date.fromisoformat(max(past)) if past else None
        if latest is None and year < today.year:
            raise ValueError(f"no sales in {year} or {today.year}")
        year -= 1
    return paths, latest


def _check_against_published(new: pl.DataFrame, old: pl.DataFrame) -> None:
    """Raise ValueError if figures have vanished or moved implausibly far."""
    both = old.join(new, on="hex_h3", how="left", suffix="_new")
    for column in (*RENT_BAND_COLUMNS, "median_price_k_gbp"):
        had = both.filter(pl.col(column) > 0)
        kept = had.filter(pl.col(f"{column}_new") > 0)
        if kept.height < had.height * _MIN_SHARE_KEPT:
            raise ValueError(
                f"only {kept.height:,} of {had.height:,} areas still have {column}"
            )
        change = (kept[f"{column}_new"] / kept[column]).median()
        low, high = _CHANGE_LIMITS
        if isinstance(change, float) and not low <= change <= high:
            raise ValueError(f"{column} is typically {change:.2f} times the last one")


def _build(
    out_path: Path,
    workbook: Path,
    onspd: Path,
    sales: Sequence[Path],
    latest_sale: date,
    published: Path | None,
    published_month: str,
    min_sales: int | None = None,
) -> str:
    """Build and check `out_path`, and describe its sources."""
    folder = sales[0].parent
    postcodes, rents, prices = (
        folder / f"{name}.parquet" for name in ("postcodes", "rents", "prices")
    )
    month = (prepare_ons_rents(workbook, rents).latest_period or "")[:7]
    if not month or month < published_month:
        raise ValueError(
            f"ONS rents end in {month or 'an unknown month'}, "
            f"before the published {published_month}"
        )
    old = read_rents_bin(published) if published is not None else None
    if old is not None:
        days = (latest_sale - date(1970, 1, 1)).days
        if not old.filter(pl.col("last_sold_days") > days).is_empty():
            raise ValueError(f"sales end on {latest_sale}, before the published ones")

    prepare_onspd(onspd, postcodes)
    since = _window_start(latest_sale)
    parts: list[pl.DataFrame] = []
    for path in sales:
        part = path.with_suffix(".parquet")
        prepare_ppd(part, raw_path=path, since_date=since, postcodes_path=postcodes)
        parts.append(pl.read_parquet(part))
    sold = pl.concat(parts).filter(pl.col("Date of Transfer") <= latest_sale)
    required_sales = _MIN_SALES if min_sales is None else min_sales
    if sold.height < required_sales:
        raise ValueError(f"only {sold.height:,} sales since {since}")
    sold.write_parquet(prices)

    build_rents_snapshot(
        postcodes_path=postcodes,
        out_path=out_path,
        ons_rents_path=rents,
        ppd_path=prices,
    )
    if old is not None:
        _check_against_published(read_rents_bin(out_path), old)
    return (
        f"ONS rents for {month} + {sold.height:,} HM Land Registry sales "
        f"from {since} to {latest_sale}"
    )


def build_newest_rents(
    out_path: Path,
    *,
    workbook: Path,
    onspd: Path,
    published: Path | None,
    published_month: str,
    today: date,
    client: httpx.Client | None = None,
    min_sales: int | None = None,
) -> str:
    """Build rents and sold prices for every area in and around London.

    Args:
        out_path: Where to write the `rents.bin`, which covers more areas than
            the map.
        workbook: ONS Price Index of Private Rents workbook.
        onspd: ONS Postcode Directory.
        published: The published `rents.bin` to check against, if any.
        published_month: Newest month of rents published, such as `2026-11`,
            or an empty string.
        today: Reference UTC date.
        client: Optional client to download with.
        min_sales: Optional minimum number of sales required in the window
            (defaults to `_MIN_SALES`).

    Returns:
        A description of the sources for `manifest.json`.

    Raises:
        Exception: If a source is missing, damaged, incomplete or older than
            the published one. `out_path` may then hold unchecked figures.
    """
    with tempfile.TemporaryDirectory(dir=out_path.parent) as tmp:
        sales, latest_sale = download_sales(Path(tmp), today, client)
        # Use another process, so that all of its memory is free again before
        # the refresh loads the streets and timetables.
        with ProcessPoolExecutor(1, mp_context=get_context("spawn")) as pool:
            return pool.submit(
                _build,
                out_path,
                workbook,
                onspd,
                sales,
                latest_sale,
                published,
                published_month,
                min_sales,
            ).result()
