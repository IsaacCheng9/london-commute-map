"""Council area rent changes from the ONS Price Index of Private Rents (PIPR)."""

import json
import re
import tempfile
import zipfile
import zlib
from collections.abc import Iterable, Sequence
from pathlib import Path
from typing import Any
from urllib.parse import quote
from xml.etree import ElementTree as ET

import httpx

from commute_etl.crime import GREATER_LONDON_LOCAL_AUTHORITIES
from commute_etl.housing_prep import (
    _parse_ons_rent_value,
    _read_xlsx_shared_strings,
    _read_xlsx_sheet_rows,
    _read_xlsx_sheet_targets,
    download_file,
    parse_ons_period,
)
from commute_etl.neighbourhood import _COUNCIL_CODE_RE, _canonicalize_borough_name

ONS_BASE_URL = "https://www.ons.gov.uk"
PIPR_DATASET_URI = (
    "/economy/inflationandpriceindices/datasets/"
    "priceindexofprivaterentsukmonthlypricestatistics"
)

_COLUMNS = ("Time period", "Area code", "Area name", "Index")
_MONTH_RE = re.compile(r"\d{4}-(?:0[1-9]|1[0-2])")
# ONS covers 32 boroughs, so far fewer means the layout or codes changed.
_MIN_BOROUGHS = 25
# Reject changes that point to a mistake in the source. London's highest so far
# are about 33% in a year (Brent, July 2024) and 49% in five.
_CHANGE_LIMITS = {"oneYearPct": (-50, 50), "fiveYearPct": (-50, 200)}
# The workbook is about 19 MB and normally arrives within seconds.
_MAX_DOWNLOAD_BYTES = 100_000_000
_DOWNLOAD_DEADLINE_S = 120.0


class RentTrendsSourceError(RuntimeError):
    """Raised when the ONS rent index cannot be downloaded or understood."""


def parse_rent_trends(raw: Any) -> dict[str, Any]:
    """Validate the `rentTrends` object stored in `manifest.json`.

    Args:
        raw: Decoded JSON value, such as `{"month": "2026-11", "boroughs":
            {"Camden": {"oneYearPct": 3.871, "fiveYearPct": 39.089}}}`.

    Returns:
        The same object, once checked.

    Raises:
        ValueError: If the month, a borough or a percentage is invalid.
    """
    if (
        not isinstance(raw, dict)
        or not isinstance(raw.get("month"), str)
        or not _MONTH_RE.fullmatch(raw["month"])
        or not isinstance(raw.get("boroughs"), dict)
        or not raw["boroughs"]
    ):
        raise ValueError("Invalid snapshot manifest: 'rentTrends' is malformed")
    for name, change in raw["boroughs"].items():
        if not isinstance(change, dict) or any(
            type(change.get(key)) not in (int, float) or not low <= change[key] <= high
            for key, (low, high) in _CHANGE_LIMITS.items()
        ):
            raise ValueError(
                f"Invalid snapshot manifest: 'rentTrends.boroughs.{name}' is malformed"
            )
    return raw


def compute_rent_trends(rows: Iterable[Sequence[str]]) -> dict[str, Any]:
    """Work out one-year and five-year rent changes for each English council.

    Match each London borough by its ONS code, then by name, so a renamed one
    or a replaced code still resolves. Take other councils by code, under the
    name ONS gives them, which matches the council tax table. Leave out any
    without an index for all three months rather than showing an older figure
    as current. Keep three decimal places, because the website rounds to whole
    percentages and rounding 2.468 to 2.5 first would show 3% instead of 2%.

    Args:
        rows: Rows of the PIPR table, including any title rows above it.

    Returns:
        Newest month and percentage changes, as stored in `manifest.json`.

    Raises:
        RentTrendsSourceError: If the table is not recognised, covers too few
            boroughs, or repeats a borough and month.
        ValueError: If a change is too large to be real.
    """
    columns: list[int] | None = None
    index: dict[str, dict[int, float]] = {}
    for row in rows:
        if columns is None:
            if all(name in row for name in _COLUMNS):
                columns = [row.index(name) for name in _COLUMNS]
            continue
        if len(row) <= max(columns):
            continue
        period, code, name, raw_value = (row[column] for column in columns)
        borough = _canonicalize_borough_name(code) or _canonicalize_borough_name(name)
        value = _parse_ons_rent_value(raw_value)
        if borough is None and _COUNCIL_CODE_RE.fullmatch(code):
            borough = name.strip()
        if not borough or value is None:
            continue
        try:
            month = parse_ons_period(period)
        except ValueError as exc:
            raise RentTrendsSourceError(f"Unreadable ONS month: {exc}") from exc
        series = index.setdefault(borough, {})
        month_number = month.year * 12 + month.month - 1
        # Extra rows, such as one per bedroom count, make the right one unclear.
        if month_number in series:
            raise RentTrendsSourceError(f"ONS repeats {borough} in {month:%Y-%m}")
        series[month_number] = value

    latest = max((max(series) for series in index.values()), default=0)
    boroughs = {
        borough: {
            "oneYearPct": round((series[latest] / series[latest - 12] - 1) * 100, 3),
            "fiveYearPct": round((series[latest] / series[latest - 60] - 1) * 100, 3),
        }
        for borough, series in sorted(index.items())
        if {latest, latest - 12, latest - 60} <= series.keys()
    }
    in_london = len(GREATER_LONDON_LOCAL_AUTHORITIES & boroughs.keys())
    if in_london < _MIN_BOROUGHS:
        raise RentTrendsSourceError(
            f"ONS rent index covers {in_london} London boroughs, "
            f"expected at least {_MIN_BOROUGHS}"
        )
    return parse_rent_trends(
        {"month": f"{latest // 12}-{latest % 12 + 1:02d}", "boroughs": boroughs}
    )


def _read_pipr_rows(path: Path) -> list[list[str]]:
    """Read the first sheet with the expected columns, skipping cover sheets."""
    with zipfile.ZipFile(path) as archive:
        strings = _read_xlsx_shared_strings(archive)
        for _name, member in _read_xlsx_sheet_targets(archive):
            rows = _read_xlsx_sheet_rows(archive, member, strings)
            if any(set(_COLUMNS) <= set(row) for row in rows[:20]):
                return rows
    raise ValueError(f"no sheet has the columns {', '.join(_COLUMNS)}")


def fetch_rent_trends(
    client: httpx.Client | None = None, *, workbook_path: Path | None = None
) -> dict[str, Any]:
    """Download the newest PIPR workbook and work out the rent changes.

    ONS puts each release at a new address, so follow its dataset listing
    (newest first) to find the file.

    Args:
        client: Optional httpx.Client for dependency injection.
        workbook_path: Where to keep the workbook, which holds typical rents
            too. It stays there even if the changes cannot be worked out.

    Returns:
        Newest month and percentage changes, as stored in `manifest.json`.

    Raises:
        RentTrendsSourceError: If any download or the workbook is unusable.
    """
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "download"

        def download(address: str, path: Path = path) -> Path:
            url = f"{ONS_BASE_URL}{address}"
            # Give up quickly, because callers can reuse published figures.
            download_file(
                url,
                path,
                force=True,
                timeout_s=60,
                max_retries=1,
                client=client,
                max_bytes=_MAX_DOWNLOAD_BYTES,
                deadline_s=_DOWNLOAD_DEADLINE_S,
            )
            return path

        try:
            listing = json.loads(download(f"{PIPR_DATASET_URI}/data").read_bytes())
            release = str(listing["datasets"][0]["uri"])
            if not release.startswith(f"{PIPR_DATASET_URI}/"):
                raise ValueError(f"unexpected release address {release!r}")
            details = json.loads(download(f"{quote(release)}/data").read_bytes())
            workbook = f"{release}/{details['downloads'][0]['file']}"
            return compute_rent_trends(
                _read_pipr_rows(
                    download(f"/file?uri={quote(workbook)}", workbook_path or path)
                )
            )
        except RentTrendsSourceError:
            raise
        except (
            httpx.HTTPError,
            httpx.InvalidURL,
            LookupError,
            OSError,
            RuntimeError,
            TypeError,
            ValueError,
            ET.ParseError,
            zipfile.BadZipFile,
            zlib.error,
        ) as exc:
            raise RentTrendsSourceError(
                f"Could not read the ONS rent index: {exc}"
            ) from exc
