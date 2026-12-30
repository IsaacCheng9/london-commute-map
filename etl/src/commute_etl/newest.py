"""Find the newest Ofsted school ratings and ONS postcode files.

Each release has a new address, so read the publisher's own list of files.
"""

import json
import logging
import re
import tempfile
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass
from datetime import date, datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlencode, urlsplit

import httpx

from commute_etl.housing_prep import download_file
from commute_etl.neighbourhood import NeighbourhoodSourceError

logger = logging.getLogger(__name__)

OFSTED_LIST_URL = (
    "https://www.gov.uk/api/content/government/statistical-data-sets/"
    "monthly-management-information-ofsteds-school-inspections-outcomes"
)
_ARCGIS_URL = "https://www.arcgis.com/sharing/rest"
# Anyone can publish on ArcGIS, so accept only the ONS account.
_ONS_ACCOUNT = "ONSGeography_data"
ONSPD_LIST_URL = f"{_ARCGIS_URL}/search?" + urlencode(
    {
        "q": f'title:"ONS Postcode Directory" AND owner:{_ONS_ACCOUNT}',
        "sortField": "created",
        "sortOrder": "desc",
        "num": 50,
        "f": "json",
    }
)

_OFSTED_TITLE_RE = re.compile(
    r"state-funded.schools\s+\S\s+latest inspections (?:as )?at (\d+ \w+ \d{4})",
    re.IGNORECASE,
)
# Match the whole title, because each release also has a user guide.
_ONSPD_TITLE_RE = re.compile(
    r"ONS Postcode Directory \((\w+ \d{4})\)(?: for the UK)?", re.IGNORECASE
)
_SOURCE_RE = re.compile(r"(https://\S+) \(as at (\d{4}-\d{2}-\d{2})\)")
# The lists are at most 1.6 MB and normally arrive within seconds.
_MAX_LIST_BYTES = 20_000_000
_LIST_DEADLINE_S = 60.0


@dataclass(frozen=True, slots=True)
class DataFile:
    """A published file and the date its figures describe."""

    url: str
    as_at: date

    def __str__(self) -> str:
        """Write the label that `manifest.json` stores."""
        return f"{self.url} (as at {self.as_at})"

    @classmethod
    def parse(cls, label: object) -> DataFile | None:
        """Read a label from `manifest.json`, or return None if it is not one."""
        match = _SOURCE_RE.fullmatch(label) if isinstance(label, str) else None
        try:
            return cls(match[1], date.fromisoformat(match[2])) if match else None
        except ValueError:
            return None


# Use these if the lists cannot be read and nothing newer has been published.
# Check again by 2027-06-30: the weekly refresh still finds newer files
KNOWN_OFSTED = DataFile(
    "https://assets.publishing.service.gov.uk/media/6b1824a4c1defdb83a50f5ca/"
    "Management_information_-_state-funded_schools_-_latest_inspections_"
    "as_at_30_November_2026.csv",
    date(2026, 11, 30),
)
KNOWN_ONSPD = DataFile(
    f"{_ARCGIS_URL}/content/items/c30935856807445cb57da840abf54b29/data",
    date(2026, 11, 1),
)


def _parse_date(text: str) -> date:
    """Read `30 Nov 2026`, `30 November 2026` or `November 2026`."""
    *day, month, year = text.split()
    return datetime.strptime(
        f"{day[0] if day else 1} {month[:3]} {year}", "%d %b %Y"
    ).date()


def _ofsted_files(listing: Any) -> Iterator[DataFile]:
    """List the CSVs of each state school's latest inspection."""
    for item in listing["details"]["attachments"]:
        match = _OFSTED_TITLE_RE.search(item["title"])
        if match and item.get("content_type") == "text/csv":
            yield DataFile(item["url"], _parse_date(match[1]))


def _onspd_files(listing: Any) -> Iterator[DataFile]:
    """List the ONS Postcode Directory archives."""
    for item in listing["results"]:
        match = _ONSPD_TITLE_RE.fullmatch(item["title"].strip())
        if match and item["owner"] == _ONS_ACCOUNT and item["type"] == "CSV Collection":
            url = f"{_ARCGIS_URL}/content/items/{item['id']}/data"
            yield DataFile(url, _parse_date(match[1]))


# Give the list, how to read it, and the last good file for each source.
_SOURCES: dict[str, tuple[str, Callable[[Any], Iterator[DataFile]], DataFile]] = {
    "ofsted": (OFSTED_LIST_URL, _ofsted_files, KNOWN_OFSTED),
    "onspd": (ONSPD_LIST_URL, _onspd_files, KNOWN_ONSPD),
}


def _is_trusted(name: str, url: str) -> bool:
    """Check that a link starts at the same site as the last good file.

    Lists and manifests could name any address. Leave redirects alone, because
    ArcGIS sends each download on to a storage site.
    """
    try:
        link, known = urlsplit(url), urlsplit(_SOURCES[name][2].url)
    except ValueError:
        return False
    return (link.scheme, link.netloc) == (known.scheme, known.netloc)


def find_newest(name: str, today: date, client: httpx.Client | None = None) -> DataFile:
    """Return the newest file in the list for `ofsted` or `onspd`.

    Raises:
        NeighbourhoodSourceError: If the list is unreadable or has no usable
            file.
    """
    list_url, read_files, _known = _SOURCES[name]
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "list.json"
        try:
            # Give up quickly, because there is a file to fall back on.
            download_file(
                list_url,
                path,
                force=True,
                timeout_s=30,
                max_retries=1,
                client=client,
                max_bytes=_MAX_LIST_BYTES,
                deadline_s=_LIST_DEADLINE_S,
            )
            # Skip a mistyped future date, which would hide every later file.
            files = [
                file
                for file in read_files(json.loads(path.read_bytes()))
                if file.as_at <= today and _is_trusted(name, file.url)
            ]
            return max(files, key=lambda file: file.as_at)
        except (
            httpx.HTTPError,
            AttributeError,
            LookupError,
            OSError,
            RuntimeError,
            TypeError,
            ValueError,
        ) as exc:
            raise NeighbourhoodSourceError(
                f"No usable file in {list_url}: {exc!r}"
            ) from exc


def resolve_newest[T](
    name: str,
    resolve: Callable[..., T],
    *,
    published: DataFile | None,
    today: date,
    client: httpx.Client | None = None,
    allow_known: bool = True,
) -> tuple[DataFile, T]:
    """Download the newest file, or the last good one if that is unusable.

    Args:
        name: `ofsted` or `onspd`.
        resolve: Downloads and checks the address given as `spec`.
        published: File behind the published snapshot, if known.
        today: Reference UTC date.
        client: Optional httpx.Client for dependency injection.
        allow_known: Whether the file in the code may stand in for an unknown
            published one, which could be newer.

    Returns:
        The file used, never older than the last good one, and what `resolve`
        returned for it.

    Raises:
        NeighbourhoodSourceError: If the last good file is unusable too, or
            unknown.
    """
    known = _SOURCES[name][2]
    # Prefer the published one on a tie, as it may be a corrected copy.
    good = max((published or known, known), key=lambda file: file.as_at)
    try:
        newest = find_newest(name, today, client)
        if newest.as_at < good.as_at:
            raise NeighbourhoodSourceError(f"The newest file listed is {newest}")
        if newest.url != good.url:
            return newest, resolve(spec=newest.url)
    except NeighbourhoodSourceError as exc:
        if published is None and not allow_known:
            raise
        logger.warning("Using the last good file, %s. %s", good, exc)
    return good, resolve(spec=good.url)


def published_files(manifest: object) -> dict[str, DataFile]:
    """Return the files that a published `manifest.json` names as sources."""
    sources = manifest.get("sources") if isinstance(manifest, Mapping) else None
    if not isinstance(sources, Mapping):
        return {}
    files = {name: DataFile.parse(sources.get(name)) for name in _SOURCES}
    return {
        name: file
        for name, file in files.items()
        if file is not None and _is_trusted(name, file.url)
    }
