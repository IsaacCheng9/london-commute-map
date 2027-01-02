"""Download and tidy ONS rents, ONSPD postcodes, and HM Land Registry PPD."""

import argparse
import csv
import io
import math
import posixpath
import re
import sys
import tempfile
import time
import urllib.parse
import xml.etree.ElementTree as ET
import zipfile
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
import polars as pl

from commute_etl.http import (
    RETRYABLE_STATUS_CODES,
    _compute_delay,
    _default_jitter,
    _parse_retry_after,
)
from commute_etl.rents import (
    _ISO_DATE_RE,
    _LSOA_COLUMN_CANDIDATES,
    _MSOA_COLUMN_CANDIDATES,
    BEDROOM_RENT_COLUMNS,
    ONS_SUPPRESSED_MARKERS,
    PPD_HEADERLESS_COLUMNS,
    _is_parquet_path,
    _is_same_file,
    _parse_iso_date,
    _read_tabular,
    _resolve_column,
    _resolve_lad_column,
    _staged_output,
    _write_parquet_atomic,
    normalize_postcode,
)

DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)

DEFAULT_DOWNLOAD_TIMEOUT_S = 120.0
DEFAULT_DOWNLOAD_CHUNK_BYTES = 1024 * 1024
DEFAULT_MAX_HEADER_SCAN_ROWS = 60

PPD_OUTPUT_SCHEMA: dict[str, pl.DataType] = {
    "Price": pl.Int64(),
    "Postcode": pl.Utf8(),
    "Date of Transfer": pl.Date(),
    "PPD Category Type": pl.Utf8(),
    "Record Status": pl.Utf8(),
}

_FOOTNOTE_RE = re.compile(r"\[[^\]]*\]")
_UNIT_RE = re.compile(
    r"\(\s*"
    r"(?:"
    r"(?:\u00a3|gbp|pounds?)"
    r"(?:\s*(?:/|\s)\s*(?:per\s+(?:calendar\s+)?month|month|pcm|monthly))?"
    r"|"
    r"(?:per\s+(?:calendar\s+)?month|pcm)"
    r")"
    r"\s*\)",
    re.IGNORECASE,
)
_TRAILING_PERIOD_UNIT_RE = re.compile(
    r"\s+per\s+(?:calendar\s+)?month$",
    re.IGNORECASE,
)
_WHITESPACE_RE = re.compile(r"\s+")
_POSTCODE_AREA_RE = re.compile(r"^([A-Z]+)")
_EXCEL_EPOCH = date(1899, 12, 30)

_MONTH_NUMBERS: dict[str, int] = {
    "jan": 1,
    "january": 1,
    "feb": 2,
    "february": 2,
    "mar": 3,
    "march": 3,
    "apr": 4,
    "april": 4,
    "may": 5,
    "jun": 6,
    "june": 6,
    "jul": 7,
    "july": 7,
    "aug": 8,
    "august": 8,
    "sep": 9,
    "sept": 9,
    "september": 9,
    "oct": 10,
    "october": 10,
    "nov": 11,
    "november": 11,
    "dec": 12,
    "december": 12,
}

_MONTH_PATTERN = "|".join(sorted(_MONTH_NUMBERS, key=len, reverse=True))
_ISO_DATE_OR_TIMESTAMP_RE = re.compile(
    r"^(\d{4}-\d{2}-\d{2})"
    r"(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$"
)
_ISO_YEAR_MONTH_RE = re.compile(r"^(\d{4})[-/](\d{1,2})$")
_UK_DMY_RE = re.compile(r"^(\d{1,2})/(\d{1,2})/(\d{4})$")
_MONTH_YEAR_RE = re.compile(
    rf"^({_MONTH_PATTERN})[\s\-/]+(\d{{2}}|\d{{4}})$",
    re.IGNORECASE,
)
_YEAR_MONTH_NAME_RE = re.compile(
    rf"^(\d{{4}})[\s\-/]+({_MONTH_PATTERN})$",
    re.IGNORECASE,
)
_QUARTER_RE = re.compile(
    r"^(?:(\d{4})\s*q([1-4])|q([1-4])\s*(\d{4}))$",
    re.IGNORECASE,
)
_YEAR_ONLY_RE = re.compile(r"^(\d{4})$")
_RANGE_SPLIT_RE = re.compile(r"\s+(?:to|-)\s+", re.IGNORECASE)
_YE_PREFIX_RE = re.compile(
    r"^(?:ye|year\s+ending|12\s+months\s+(?:to|ending))\s+",
    re.IGNORECASE,
)

_ONS_AREA_EXACT_CANDIDATES: tuple[str, ...] = (
    "area_code",
    "area code",
    "lsoa21cd",
    "lsoa21",
    "lsoa code",
    "lsoa11cd",
    "lsoa11",
    "lsoa",
    "msoa21cd",
    "msoa21",
    "msoa code",
    "msoa11cd",
    "msoa11",
    "msoa",
    "ladcd",
    "lad code",
    "la code",
    "local authority code",
    "oslaua",
    "lad",
    "geography code",
    "geo code",
)

_ONS_PERIOD_CANDIDATES: tuple[str, ...] = (
    "time period",
    "time_period",
    "period",
    "reference period",
    "reference_period",
    "date",
    "month",
    "year_month",
    "year month",
    "period_end",
    "period end",
)

_ONS_CATEGORY_CANDIDATES: tuple[str, ...] = (
    "bedroom category",
    "bedroom_category",
    "room category",
    "room_category",
    "property type",
    "property_type",
    "category",
)

_ONS_ALL_CATEGORY_VALUES: frozenset[str] = frozenset(
    {
        "all categories",
        "all",
        "all property types",
        "all bedrooms",
        "overall",
    }
)

_ONS_1BED_CATEGORY_VALUES: frozenset[str] = frozenset(
    {
        "one bedroom",
        "1 bedroom",
        "one bed",
        "1 bed",
        "1bed",
    }
)

_ONS_2BED_CATEGORY_VALUES: frozenset[str] = frozenset(
    {
        "two bedrooms",
        "two bedroom",
        "2 bedrooms",
        "2 bedroom",
        "two bed",
        "2 bed",
        "2bed",
    }
)

_ONS_3BED_CATEGORY_VALUES: frozenset[str] = frozenset(
    {
        "three bedrooms",
        "three bedroom",
        "3 bedrooms",
        "3 bedroom",
        "three bed",
        "3 bed",
        "3bed",
        "three or more bedrooms",
        "3 or more bedrooms",
        "three or more bed",
        "3 or more bed",
        "3+ bedrooms",
        "3+ bedroom",
        "3+ bed",
        "3+bed",
    }
)

_BED_1_RE = re.compile(r"\b(?:one\s+bed(?:room)?s?|1\s*bed(?:room)?s?)\b")
_BED_2_RE = re.compile(r"\b(?:two\s+bed(?:room)?s?|2\s*bed(?:room)?s?)\b")
_BED_3_EXACT_RE = re.compile(r"\b(?:three\s+bed(?:room)?s?|3\s*bed(?:room)?s?)\b")
_BED_3_PLUS_RE = re.compile(
    r"(?:\b(?:three|3)\s+or\s+more\s+bed(?:room)?s?\b|\b3\+\s*bed(?:room)?s?\b)"
)
_BED_4_RE = re.compile(
    r"(?:\b(?:four|4)\s+or\s+more\s+bed(?:room)?s?\b|"
    r"\b(?:four|4)\+?\s*bed(?:room)?s?\b)"
)
_BREAKDOWN_HEADER_RE = re.compile(
    r"(?:"
    r"\b(?:one|two|three|four)\s+(?:or\s+more\s+)?bed(?:room)?s?\b|"
    r"\b[1-4]\+?\s*(?:or\s+more\s+)?bed(?:room)?s?\b|"
    r"\b(?:room|studio|detached|semi\s+detached|terraced|flat|maisonette)\b"
    r")"
)
_ALLOWED_BED_HEADER_TOKENS: frozenset[str] = frozenset(
    {
        "median",
        "rental",
        "price",
        "average",
        "monthly",
        "private",
        "rent",
        "rents",
        "gbp",
        "pcm",
    }
)

_RENT_DISQUALIFIERS: tuple[str, ...] = (
    "index",
    "change",
    "count",
    "%",
    "percent",
    "quartile",
    "rank",
    "sample",
    "code",
    "name",
    "period",
    "date",
    "month",
    "year",
    "region",
)

_RENT_DISQUALIFIER_RE = re.compile(
    "|".join(
        rf"\b{re.escape(token)}\b" if token.isalpha() else re.escape(token)
        for token in _RENT_DISQUALIFIERS
    )
)

_PARQUET_MAGIC = b"PAR1"
_URL_FILENAME_QUERY_PARAMS: tuple[str, ...] = ("uri", "filename", "file")
_KNOWN_DOWNLOAD_EXTENSIONS: frozenset[str] = frozenset(
    {".xlsx", ".xls", ".csv", ".zip", ".parquet", ".pq", ".tsv", ".txt", ".gz"}
)


@dataclass(frozen=True, slots=True)
class BBox:
    """Geographic bounding box in WGS84 degrees."""

    min_lat: float
    max_lat: float
    min_lon: float
    max_lon: float


# Cover London and commuter towns up to about 60 km from Charing Cross, such as
# Southend and Reading.
DEFAULT_LONDON_BBOX = BBox(
    min_lat=50.9,
    max_lat=52.1,
    min_lon=-1.1,
    max_lon=0.8,
)


@dataclass(frozen=True, slots=True)
class DownloadResult:
    """Summary of a streaming HTTP file download."""

    url: str
    path: Path
    bytes_written: int
    skipped: bool


@dataclass(frozen=True, slots=True)
class OnsPrepResult:
    """Summary of preparing a tidy ONS private rents table."""

    raw_path: Path
    out_path: Path
    sheet_name: str | None
    area_column: str
    rent_column: str
    period_column: str | None
    latest_period: str | None
    rows_written: int
    bedroom_columns: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class OnspdPrepResult:
    """Summary of preparing a filtered ONSPD postcode lookup Parquet."""

    raw_path: Path
    out_path: Path
    files_read: int
    rows_scanned: int
    rows_written: int
    bbox: BBox
    lsoa_column: str
    msoa_column: str | None
    lad_column: str | None


@dataclass(frozen=True, slots=True)
class PpdPrepResult:
    """Summary of preparing a filtered HM Land Registry PPD Parquet."""

    raw_path: Path
    out_path: Path
    rows_scanned: int
    rows_written: int
    since_date: date | None
    filtered_by_postcodes: bool


@dataclass(frozen=True, slots=True)
class _OnsHeaderMatch:
    """Resolved header layout within an ONS spreadsheet or CSV."""

    header_row_idx: int
    headers: tuple[str, ...]
    area_idx: int
    rent_idx: int
    rent_priority: int
    period_idx: int | None
    category_idx: int | None
    bed_indices: tuple[tuple[str, int], ...] = ()


def parse_bbox(value: str) -> BBox:
    """Parse a comma-separated WGS84 bounding box string.

    Expects four finite floats in `MIN_LAT,MIN_LON,MAX_LAT,MAX_LON` order.

    Args:
        value: Raw bounding box string (e.g. '50.9,-1.1,52.1,0.8').

    Returns:
        Validated BBox instance.

    Raises:
        ValueError: If value does not contain four valid coordinates with
            min_lat < max_lat and min_lon < max_lon within WGS84 bounds.
    """
    parts = [part.strip() for part in value.split(",")]
    if len(parts) != 4:
        raise ValueError(
            f"Invalid bbox {value!r}: expected MIN_LAT,MIN_LON,MAX_LAT,MAX_LON"
        )
    try:
        min_lat, min_lon, max_lat, max_lon = (float(part) for part in parts)
    except ValueError as exc:
        raise ValueError(
            f"Invalid bbox {value!r}: coordinates must be numeric"
        ) from exc

    coords = (min_lat, min_lon, max_lat, max_lon)
    if not all(math.isfinite(coord) for coord in coords):
        raise ValueError(f"Invalid bbox {value!r}: coordinates must be finite")
    if not (-90.0 <= min_lat < max_lat <= 90.0):
        raise ValueError(
            f"Invalid bbox latitude range [{min_lat}, {max_lat}]: "
            "expected -90 <= min_lat < max_lat <= 90"
        )
    if not (-180.0 <= min_lon < max_lon <= 180.0):
        raise ValueError(
            f"Invalid bbox longitude range [{min_lon}, {max_lon}]: "
            "expected -180 <= min_lon < max_lon <= 180"
        )
    return BBox(min_lat=min_lat, max_lat=max_lat, min_lon=min_lon, max_lon=max_lon)


def _parse_bbox_arg(value: str) -> BBox:
    """Parse a CLI --bbox argument into a validated BBox."""
    try:
        return parse_bbox(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(str(exc)) from exc


def _validate_output_path(out_path: Path, *inputs: Path | None) -> None:
    """Reject directory outputs or outputs that would overwrite an input.

    Args:
        out_path: Proposed destination path.
        *inputs: Input file paths that must not be overwritten.

    Raises:
        ValueError: If out_path is a directory or aliases any input.
    """
    if out_path.is_dir():
        raise ValueError(f"Output path is a directory: {out_path}")
    for source in inputs:
        if source is not None and _is_same_file(out_path, source):
            raise ValueError(f"Output path would overwrite an input: {out_path}")


def _write_table_atomic(df: pl.DataFrame, path: Path) -> None:
    """Write a DataFrame atomically as ZSTD Parquet or CSV based on suffix.

    Args:
        df: DataFrame to write.
        path: Destination path (.parquet/.pq for ZSTD Parquet, else CSV).
    """
    if _is_parquet_path(path):
        _write_parquet_atomic(df, path)
        return
    with _staged_output(path) as tmp_path:
        df.write_csv(tmp_path)


def download_file(
    url: str,
    dest: Path,
    *,
    force: bool = False,
    timeout_s: float = DEFAULT_DOWNLOAD_TIMEOUT_S,
    max_retries: int = 3,
    base_backoff_s: float = 0.5,
    max_backoff_s: float = 30.0,
    chunk_size: int = DEFAULT_DOWNLOAD_CHUNK_BYTES,
    client: httpx.Client | None = None,
    sleep: Callable[[float], None] | None = None,
    jitter: Callable[[float], float] = _default_jitter,
    now: Callable[[], datetime] | None = None,
    max_bytes: int | None = None,
    deadline_s: float | None = None,
    headers: Mapping[str, str] | None = None,
) -> DownloadResult:
    """Stream an HTTP(S) resource to disk atomically with polite retries.

    Skips downloading when dest already exists unless force is True. Retries
    on HTTP 429 (honouring Retry-After), retryable 5xx statuses, and
    httpx.TransportError, cleaning up staged temp files on any error.

    Args:
        url: HTTP or HTTPS URL to fetch.
        dest: Destination file path.
        force: Re-download even when dest already exists.
        timeout_s: Request timeout in seconds.
        max_retries: Maximum retry attempts after the initial try.
        base_backoff_s: Base exponential backoff delay in seconds.
        max_backoff_s: Maximum backoff or Retry-After delay in seconds.
        chunk_size: Streaming read chunk size in bytes.
        client: Optional pre-configured httpx.Client (e.g. with MockTransport).
        sleep: Callable used to pause between retry attempts.
        jitter: Callable applying jitter to exponential backoff delays.
        now: Optional UTC clock callable used when parsing HTTP-date headers.
        max_bytes: Optional largest response body to accept.
        deadline_s: Optional limit on the whole download, including retries. A
            stalled read can overrun it by up to the request timeout.
        headers: Optional extra request headers.

    Returns:
        DownloadResult with target path, byte count, and skip indicator.

    Raises:
        ValueError: If URL, destination, or numeric parameters are invalid.
        httpx.HTTPStatusError: On non-retryable HTTP errors or exhausted
            retries.
        httpx.TransportError: After exhausting retries on transport failures.
        RuntimeError: If the download passes `max_bytes` or `deadline_s`.
    """
    cleaned_url = url.strip()
    parsed = urllib.parse.urlparse(cleaned_url)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ValueError(
            f"Unsupported download URL {cleaned_url!r}: expected http(s)://"
        )
    if dest.is_dir():
        raise ValueError(f"Download destination is a directory: {dest}")
    if timeout_s <= 0:
        raise ValueError("timeout_s must be positive")
    if chunk_size <= 0:
        raise ValueError("chunk_size must be positive")
    if max_retries < 0:
        raise ValueError("max_retries must be non-negative")
    if base_backoff_s < 0:
        raise ValueError("base_backoff_s must be non-negative")
    if max_backoff_s < 0:
        raise ValueError("max_backoff_s must be non-negative")

    if dest.exists() and not force:
        return DownloadResult(
            url=cleaned_url,
            path=dest,
            bytes_written=dest.stat().st_size,
            skipped=True,
        )

    clock = now if now is not None else lambda: datetime.now(UTC)
    wait = sleep if sleep is not None else time.sleep
    owns_client = client is None
    active_client = (
        httpx.Client(
            follow_redirects=True,
            timeout=httpx.Timeout(timeout_s),
            headers={"User-Agent": DEFAULT_USER_AGENT},
        )
        if client is None
        else client
    )
    request_headers = {"User-Agent": DEFAULT_USER_AGENT, **(headers or {})}
    started = time.monotonic()

    def check_deadline(delay: float = 0.0) -> None:
        if deadline_s is not None and (time.monotonic() - started + delay > deadline_s):
            raise RuntimeError(f"{cleaned_url} took longer than {deadline_s:g} s")

    try:
        for attempt in range(max_retries + 1):
            try:
                with active_client.stream(
                    "GET", cleaned_url, headers=request_headers
                ) as response:
                    if response.status_code in RETRYABLE_STATUS_CODES:
                        if attempt == max_retries:
                            response.raise_for_status()
                        retry_after_s = _parse_retry_after(
                            response.headers.get("Retry-After"),
                            clock,
                        )
                        delay = _compute_delay(
                            attempt,
                            base_backoff_s,
                            max_backoff_s,
                            retry_after_s,
                            jitter,
                        )
                        check_deadline(delay)
                        wait(delay)
                        continue

                    response.raise_for_status()
                    bytes_written = 0
                    with (
                        _staged_output(dest) as tmp_path,
                        tmp_path.open("wb") as handle,
                    ):
                        # Full chunks can take hours to fill on a slow server,
                        # so check the deadline on each read instead.
                        for chunk in response.iter_bytes(
                            chunk_size=chunk_size if deadline_s is None else None
                        ):
                            check_deadline()
                            bytes_written += len(chunk)
                            if max_bytes is not None and bytes_written > max_bytes:
                                raise RuntimeError(
                                    f"{cleaned_url} is larger than {max_bytes:,} bytes"
                                )
                            handle.write(chunk)
                    return DownloadResult(
                        url=cleaned_url,
                        path=dest,
                        bytes_written=bytes_written,
                        skipped=False,
                    )
            except httpx.TransportError:
                if attempt == max_retries:
                    raise
                delay = _compute_delay(
                    attempt,
                    base_backoff_s,
                    max_backoff_s,
                    None,
                    jitter,
                )
                check_deadline(delay)
                wait(delay)
                continue
    finally:
        if owns_client:
            active_client.close()

    raise RuntimeError("Download loop exited unexpectedly")


def _extract_safe_filename(raw_path: str) -> str:
    """Return a sanitised basename from a URL path or query parameter value."""
    unquoted = urllib.parse.unquote(raw_path).replace("\\", "/")
    candidate = posixpath.basename(unquoted).strip()
    if not candidate or candidate in {".", ".."} or "\x00" in candidate:
        return ""
    return candidate


def _filename_from_url(url: str, fallback: str) -> str:
    """Derive a safe local filename with an extension from an HTTP(S) URL.

    Checks `uri`, `filename`, and `file` query parameters first for a filename
    with a known extension (handling ONS `/file?uri=.../pipr.xlsx` links),
    then inspects the URL path basename. Falls back to `fallback` when no
    usable extension is found (e.g. ArcGIS `/items/<id>/data` endpoints).
    """
    parsed = urllib.parse.urlparse(url.strip())
    query_params = urllib.parse.parse_qs(parsed.query)
    lowered_params = {key.lower(): values for key, values in query_params.items()}
    for param_name in _URL_FILENAME_QUERY_PARAMS:
        for value in lowered_params.get(param_name, ()):
            inner_path = urllib.parse.urlparse(value).path
            candidate = _extract_safe_filename(inner_path)
            if not candidate:
                continue
            stem, ext = posixpath.splitext(candidate)
            if stem and ext.lower() in _KNOWN_DOWNLOAD_EXTENSIONS:
                return candidate

    candidate = _extract_safe_filename(parsed.path)
    if candidate:
        stem, ext = posixpath.splitext(candidate)
        if stem and len(ext) > 1 and any(ch.isalpha() for ch in ext[1:]):
            return candidate
    return fallback


def _has_parquet_magic(path: Path) -> bool:
    """Return True when path has the Parquet 'PAR1' header and footer magic."""
    try:
        with path.open("rb") as handle:
            if handle.read(len(_PARQUET_MAGIC)) != _PARQUET_MAGIC:
                return False
            handle.seek(0, io.SEEK_END)
            if handle.tell() < len(_PARQUET_MAGIC) * 3:
                return False
            handle.seek(-len(_PARQUET_MAGIC), io.SEEK_END)
            return handle.read(len(_PARQUET_MAGIC)) == _PARQUET_MAGIC
    except OSError:
        return False


def _read_parquet_file(path: Path) -> pl.DataFrame:
    """Read a Parquet file directly regardless of its filename suffix."""
    try:
        return pl.read_parquet(path.absolute(), glob=False)
    except (pl.exceptions.NoDataError, pl.exceptions.ComputeError) as exc:
        reason = str(exc).partition("\n")[0]
        raise ValueError(f"Could not read {path}: {reason}") from exc


def _local_name(tag: str) -> str:
    """Strip an optional Clark-notation XML namespace prefix from a tag."""
    if "}" in tag:
        return tag.rsplit("}", 1)[1]
    return tag


def _col_ref_to_index(cell_ref: str) -> int:
    """Convert an Excel A1 cell reference (e.g. 'AB12') to a 0-based col."""
    index = 0
    for ch in cell_ref:
        if ch.isalpha():
            index = index * 26 + (ord(ch.upper()) - ord("A") + 1)
        else:
            break
    return max(0, index - 1)


def _extract_ooxml_text(container: ET.Element) -> str:
    """Extract visible text from an OOXML <si> or <is> string element.

    Reads direct <t> children and <r>/<t> rich-text runs while ignoring
    phonetic <rPh> elements.
    """
    parts: list[str] = []
    for child in container:
        name = _local_name(child.tag)
        if name == "t":
            if child.text:
                parts.append(child.text)
        elif name == "r":
            for run_child in child:
                if _local_name(run_child.tag) == "t" and run_child.text:
                    parts.append(run_child.text)
    return "".join(parts)


def _resolve_zip_member(archive: zipfile.ZipFile, target: str) -> str | None:
    """Find a member inside a zip archive with case-insensitive fallback."""
    normalised = posixpath.normpath(target.lstrip("/"))
    names = archive.namelist()
    if normalised in names:
        return normalised
    lookup = {name.lower(): name for name in names}
    return lookup.get(normalised.lower())


def _read_xlsx_shared_strings(archive: zipfile.ZipFile) -> list[str]:
    """Parse xl/sharedStrings.xml from an OOXML workbook if present."""
    member = _resolve_zip_member(archive, "xl/sharedStrings.xml")
    if member is None:
        return []
    strings: list[str] = []
    with archive.open(member, "r") as stream:
        for _event, elem in ET.iterparse(stream, events=("end",)):
            if _local_name(elem.tag) == "si":
                strings.append(_extract_ooxml_text(elem))
                elem.clear()
    return strings


def _read_xlsx_sheet_targets(archive: zipfile.ZipFile) -> list[tuple[str, str]]:
    """Return (sheet_name, zip_member_path) pairs in workbook tab order."""
    workbook_member = _resolve_zip_member(archive, "xl/workbook.xml")
    if workbook_member is None:
        raise ValueError("Workbook is missing xl/workbook.xml")

    rel_targets: dict[str, str] = {}
    rels_member = _resolve_zip_member(archive, "xl/_rels/workbook.xml.rels")
    if rels_member is not None:
        with archive.open(rels_member, "r") as stream:
            rels_root = ET.parse(stream).getroot()
        for rel in rels_root:
            if _local_name(rel.tag) != "Relationship":
                continue
            rel_id = rel.attrib.get("Id")
            target = rel.attrib.get("Target")
            if rel_id and target:
                if target.startswith("/"):
                    resolved = posixpath.normpath(target.lstrip("/"))
                elif target.lower().startswith("xl/"):
                    resolved = posixpath.normpath(target)
                else:
                    resolved = posixpath.normpath(posixpath.join("xl", target))
                rel_targets[rel_id] = resolved

    with archive.open(workbook_member, "r") as stream:
        wb_root = ET.parse(stream).getroot()

    sheets: list[tuple[str, str]] = []
    sheet_idx = 0
    for elem in wb_root.iter():
        if _local_name(elem.tag) != "sheet":
            continue
        sheet_idx += 1
        name = elem.attrib.get("name", f"Sheet{sheet_idx}")
        rel_id: str | None = None
        for attr_key, attr_val in elem.attrib.items():
            if _local_name(attr_key) == "id":
                rel_id = attr_val
                break
        target_path = (
            rel_targets.get(rel_id)
            if rel_id is not None
            else f"xl/worksheets/sheet{sheet_idx}.xml"
        )
        if target_path is None:
            target_path = f"xl/worksheets/sheet{sheet_idx}.xml"
        member = _resolve_zip_member(archive, target_path)
        if member is not None:
            sheets.append((name, member))

    if not sheets:
        raise ValueError("Workbook contains no readable worksheet entries")
    return sheets


def _row_ref_to_number(cell_ref: str) -> int | None:
    """Extract the 1-based row number from an Excel A1 cell reference."""
    digits = "".join(ch for ch in cell_ref if ch.isdigit())
    if not digits:
        return None
    row_num = int(digits)
    return row_num if row_num > 0 else None


def _read_xlsx_sheet_rows(
    archive: zipfile.ZipFile,
    member: str,
    shared_strings: Sequence[str],
    *,
    max_rows: int | None = None,
) -> list[list[str]]:
    """Parse rows of string cell values from an OOXML worksheet XML member.

    Supports shared strings (`t="s"`), inline strings (`t="inlineStr"`),
    formula string caches (`t="str"`), booleans (`t="b"`), error cells
    (`t="e"`), and numeric cells (`t="n"` or omitted). Preserves gaps across
    omitted XML `<row r="...">` numbers as empty separator rows.

    Args:
        archive: Open ZipFile for the .xlsx workbook.
        member: Worksheet XML path inside archive.
        shared_strings: Parsed shared string lookup table.
        max_rows: Optional limit on the number of worksheet rows to read.

    Returns:
        List of rows, each represented as a dense list of cell strings.

    Raises:
        ValueError: If a shared string index is malformed or out of bounds.
    """
    rows: list[list[str]] = []
    prev_row_num = 0
    with archive.open(member, "r") as stream:
        for _event, elem in ET.iterparse(stream, events=("end",)):
            if _local_name(elem.tag) != "row":
                continue

            raw_r = elem.attrib.get("r")
            row_num: int | None = None
            if raw_r:
                try:
                    parsed_r = int(raw_r)
                except ValueError:
                    parsed_r = 0
                if parsed_r > 0:
                    row_num = parsed_r

            row_cells: dict[int, str] = {}
            next_col = 0
            for cell in elem:
                if _local_name(cell.tag) != "c":
                    continue
                ref = cell.attrib.get("r", "")
                if row_num is None and ref:
                    row_num = _row_ref_to_number(ref)
                if ref and ref[0].isalpha():
                    col_idx = _col_ref_to_index(ref)
                else:
                    col_idx = next_col
                next_col = col_idx + 1

                cell_type = cell.attrib.get("t", "n")
                value = ""
                if cell_type == "inlineStr":
                    for child in cell:
                        if _local_name(child.tag) == "is":
                            value = _extract_ooxml_text(child)
                            break
                else:
                    raw_v: str | None = None
                    for child in cell:
                        if _local_name(child.tag) == "v":
                            raw_v = child.text
                            break
                    if raw_v is not None:
                        if cell_type == "s":
                            try:
                                ss_idx = int(raw_v)
                                if ss_idx < 0:
                                    raise IndexError(ss_idx)
                                value = shared_strings[ss_idx]
                            except (ValueError, IndexError) as exc:
                                raise ValueError(
                                    f"Invalid sharedStrings index {raw_v!r} in {member}"
                                ) from exc
                        elif cell_type == "b":
                            value = "TRUE" if raw_v == "1" else "FALSE"
                        else:
                            value = raw_v

                row_cells[col_idx] = value

            if row_cells:
                width = max(row_cells) + 1
                dense = [row_cells.get(idx, "") for idx in range(width)]
            else:
                dense = []

            if row_num is not None and prev_row_num > 0 and row_num > prev_row_num + 1:
                # Insert one empty separator row so omitted blank XML rows do
                # not make a title row appear adjacent to a header row, without
                # materialising millions of empty rows on sparse sheets.
                rows.append([])
                if max_rows is not None and len(rows) >= max_rows:
                    elem.clear()
                    break

            rows.append(dense)
            prev_row_num = (
                row_num
                if row_num is not None and row_num > prev_row_num
                else prev_row_num + 1
            )
            elem.clear()

            if max_rows is not None and len(rows) >= max_rows:
                break

    return rows


def _normalise_header_label(label: str) -> str:
    """Normalise a spreadsheet header cell for alias matching."""
    cleaned = _FOOTNOTE_RE.sub("", label)
    cleaned = _WHITESPACE_RE.sub(" ", cleaned).strip().lower()
    return cleaned


def _strip_header_units(normalised: str) -> str:
    """Remove trailing currency/unit tags from a normalised header label."""
    stripped = _UNIT_RE.sub("", normalised)
    stripped = stripped.replace("\u00a3", "").strip(" -:")
    stripped = _WHITESPACE_RE.sub(" ", stripped).strip()
    stripped = _TRAILING_PERIOD_UNIT_RE.sub("", stripped)
    return stripped.strip(" -:")


def _match_ons_area_column(headers: Sequence[str]) -> int | None:
    """Find the best ONS area code column index in a candidate header row."""
    normalised = [_normalise_header_label(h) for h in headers]
    stripped = [_strip_header_units(h) for h in normalised]

    for candidate in _ONS_AREA_EXACT_CANDIDATES:
        for idx, (norm, base) in enumerate(zip(normalised, stripped, strict=True)):
            if norm == candidate or base == candidate:
                return idx

    lad_match = _resolve_lad_column(headers)
    if lad_match is not None:
        return headers.index(lad_match)
    return None


def _match_ons_period_column(headers: Sequence[str]) -> int | None:
    """Find the time period column index in a candidate header row, if any."""
    for candidate in _ONS_PERIOD_CANDIDATES:
        for idx, header in enumerate(headers):
            norm = _normalise_header_label(header)
            base = _strip_header_units(norm)
            if norm == candidate or base == candidate:
                return idx
    return None


def _match_ons_category_column(headers: Sequence[str]) -> int | None:
    """Find a bedroom/property category column index, if present."""
    for candidate in _ONS_CATEGORY_CANDIDATES:
        for idx, header in enumerate(headers):
            norm = _normalise_header_label(header)
            base = _strip_header_units(norm)
            if norm == candidate or base == candidate:
                return idx
    return None


def _clean_header_words(base: str) -> str:
    """Replace underscores and hyphens with spaces for token matching."""
    return _WHITESPACE_RE.sub(" ", base.replace("_", " ").replace("-", " ")).strip()


def _score_rent_header(header: str) -> int | None:
    """Rank how strongly a header names an overall/median ONS rent column.

    Higher scores are preferred. Returns None for non-rent, bedroom-specific,
    or disqualified columns (indices, counts, percentage changes, quartiles).
    """
    norm = _normalise_header_label(header)
    base = _strip_header_units(norm)
    if not base:
        return None
    clean = _clean_header_words(base)
    if _RENT_DISQUALIFIER_RE.search(clean) is not None:
        return None

    if base == "median_rent_gbp":
        return 100
    if "all categories" in clean and "median" in clean:
        return 95
    if clean in {"all categories", "all categories rent", "all property types"}:
        return 90
    if _BREAKDOWN_HEADER_RE.search(clean) is not None:
        return None
    if clean in {
        "median monthly rent",
        "median rent",
        "median rental price",
        "median",
    }:
        return 85
    if ("all categories" in clean or "all property types" in clean) and (
        "rent" in clean or "price" in clean
    ):
        return 82
    if clean in {
        "rental price",
        "average rental price",
        "monthly rent",
        "private rent",
        "rent",
    }:
        return 75
    if "median" in clean and ("rent" in clean or "price" in clean):
        return 70
    if "rental price" in clean or "monthly rent" in clean:
        return 60
    return None


def _score_bedroom_header(header: str) -> tuple[str, int] | None:
    """Classify a wide ONS header as a 1-bed, 2-bed, or 3-bed rent column.

    Never maps 4-bedroom or 'four or more bedrooms' columns into 3-bed.

    Returns:
        Tuple `(canonical_column_name, priority_score)` or None.
    """
    norm = _normalise_header_label(header)
    base = _strip_header_units(norm)
    if not base:
        return None
    if base in BEDROOM_RENT_COLUMNS:
        return (base, 100)

    clean = _clean_header_words(base)
    if _RENT_DISQUALIFIER_RE.search(clean) is not None:
        return None
    if _BED_4_RE.search(clean) is not None:
        return None

    matches: list[tuple[str, re.Pattern[str], int]] = []
    if _BED_1_RE.search(clean) is not None:
        matches.append(("median_rent_1bed_gbp", _BED_1_RE, 0))
    if _BED_2_RE.search(clean) is not None:
        matches.append(("median_rent_2bed_gbp", _BED_2_RE, 0))
    if _BED_3_PLUS_RE.search(clean) is not None:
        matches.append(("median_rent_3bed_gbp", _BED_3_PLUS_RE, -2))
    elif _BED_3_EXACT_RE.search(clean) is not None:
        matches.append(("median_rent_3bed_gbp", _BED_3_EXACT_RE, 0))

    if len(matches) != 1:
        return None

    band_col, pattern, plus_penalty = matches[0]
    remainder = _WHITESPACE_RE.sub(" ", pattern.sub(" ", clean)).strip()
    rem_tokens = [tok for tok in remainder.split() if tok]
    if any(tok not in _ALLOWED_BED_HEADER_TOKENS for tok in rem_tokens):
        return None

    if "median" in rem_tokens:
        score = 95
    elif any(tok in rem_tokens for tok in ("rent", "rents", "rental", "price")):
        score = 85
    else:
        score = 80
    return (band_col, score + plus_penalty)


def _match_ons_bedroom_columns(
    headers: Sequence[str],
    *,
    excluded: set[int],
) -> tuple[tuple[str, int], ...]:
    """Locate optional wide 1-bed, 2-bed, and 3-bed rent column indices."""
    best_by_band: dict[str, tuple[int, int]] = {}
    for idx, header in enumerate(headers):
        if idx in excluded:
            continue
        scored = _score_bedroom_header(header)
        if scored is None:
            continue
        band_col, score = scored
        prev = best_by_band.get(band_col)
        if prev is None or score > prev[1]:
            best_by_band[band_col] = (idx, score)

    return tuple(
        (band_col, best_by_band[band_col][0])
        for band_col in BEDROOM_RENT_COLUMNS
        if band_col in best_by_band
    )


def _match_ons_category_band(category_norm: str) -> str | None:
    """Map a normalised long-format ONS category value to a rent band column."""
    clean = _clean_header_words(category_norm)
    if category_norm in _ONS_ALL_CATEGORY_VALUES or clean in _ONS_ALL_CATEGORY_VALUES:
        return "median_rent_gbp"
    if clean in _ONS_1BED_CATEGORY_VALUES:
        return "median_rent_1bed_gbp"
    if clean in _ONS_2BED_CATEGORY_VALUES:
        return "median_rent_2bed_gbp"
    if clean in _ONS_3BED_CATEGORY_VALUES:
        return "median_rent_3bed_gbp"
    return None


def _match_ons_rent_column(
    headers: Sequence[str],
    *,
    rent_column: str | None = None,
) -> tuple[int, int] | None:
    """Locate the target rent column and its priority score."""
    if rent_column is not None:
        target_norm = _normalise_header_label(rent_column)
        target_base = _strip_header_units(target_norm)
        for idx, header in enumerate(headers):
            norm = _normalise_header_label(header)
            base = _strip_header_units(norm)
            if norm == target_norm or (target_base and base == target_base):
                return (idx, 200)
        return None

    best: tuple[int, int] | None = None
    for idx, header in enumerate(headers):
        score = _score_rent_header(header)
        if score is None:
            continue
        if best is None or score > best[1]:
            best = (idx, score)
    return best


def _combine_grouped_super_header(
    rows: Sequence[Sequence[str]],
    header_row_idx: int,
) -> tuple[str, ...]:
    """Merge an ONS grouped super-header row when sub-headers repeat.

    ONS summary sheets sometimes place category labels (e.g. 'All categories',
    'One bedroom') in the row immediately above repeated 'Count'/'Median'
    sub-headers. Forward-fill that super-header only when sub-headers contain
    duplicate non-empty labels and the row above has labels beyond column 0.
    """
    raw_headers = [cell.strip() for cell in rows[header_row_idx]]
    non_empty = [_normalise_header_label(h) for h in raw_headers if h]
    label_counts: dict[str, int] = {}
    for label in non_empty:
        label_counts[label] = label_counts.get(label, 0) + 1
    repeated_labels = {label for label, count in label_counts.items() if count > 1}
    if header_row_idx == 0 or not repeated_labels:
        return tuple(raw_headers)

    above = [cell.strip() for cell in rows[header_row_idx - 1]]
    if len(above) <= 1 or not any(above[1:]):
        return tuple(raw_headers)

    width = max(len(raw_headers), len(above))
    padded_headers = raw_headers + [""] * (width - len(raw_headers))
    padded_above = above + [""] * (width - len(above))

    combined: list[str] = []
    current_group = ""
    for idx in range(width):
        if padded_above[idx]:
            current_group = padded_above[idx]
        sub = padded_headers[idx]
        sub_norm = _normalise_header_label(sub) if sub else ""
        if current_group and sub and sub_norm in repeated_labels:
            combined.append(f"{current_group} - {sub}")
        else:
            combined.append(sub or current_group)
    return tuple(combined)


def _find_ons_header(
    rows: Sequence[Sequence[str]],
    *,
    rent_column: str | None = None,
    max_scan_rows: int = DEFAULT_MAX_HEADER_SCAN_ROWS,
) -> _OnsHeaderMatch | None:
    """Scan leading rows to locate the real ONS header row above preambles."""
    limit = min(len(rows), max_scan_rows)
    for row_idx in range(limit):
        row = rows[row_idx]
        if sum(1 for cell in row if cell.strip()) < 2:
            continue
        headers = _combine_grouped_super_header(rows, row_idx)
        area_idx = _match_ons_area_column(headers)
        if area_idx is None:
            continue
        rent_match = _match_ons_rent_column(headers, rent_column=rent_column)
        if rent_match is None:
            continue
        rent_idx, rent_priority = rent_match
        if rent_idx == area_idx:
            continue
        period_idx = _match_ons_period_column(headers)
        if period_idx in {area_idx, rent_idx}:
            period_idx = None
        category_idx = _match_ons_category_column(headers)
        if category_idx in {area_idx, rent_idx, period_idx}:
            category_idx = None
        excluded = {area_idx, rent_idx}
        if period_idx is not None:
            excluded.add(period_idx)
        if category_idx is not None:
            excluded.add(category_idx)
        bed_indices = (
            ()
            if rent_column is not None
            else _match_ons_bedroom_columns(headers, excluded=excluded)
        )
        return _OnsHeaderMatch(
            header_row_idx=row_idx,
            headers=headers,
            area_idx=area_idx,
            rent_idx=rent_idx,
            rent_priority=rent_priority,
            period_idx=period_idx,
            category_idx=category_idx,
            bed_indices=bed_indices,
        )
    return None


def _parse_ons_rent_value(raw: str) -> float | None:
    """Parse a raw ONS rent cell string into a positive GBP float or None."""
    cleaned = raw.strip()
    if not cleaned:
        return None
    cleaned = cleaned.replace("\u00a3", "").replace(",", "").strip()
    upper = cleaned.upper()
    if upper in ONS_SUPPRESSED_MARKERS:
        return None
    try:
        value = float(cleaned)
    except ValueError:
        return None
    if not math.isfinite(value) or value <= 0.0:
        return None
    return value


def _expand_two_digit_year(year_text: str) -> int:
    """Expand a 2-digit or 4-digit year string into a 4-digit year."""
    year = int(year_text)
    if len(year_text) == 2:
        return 1900 + year if year >= 70 else 2000 + year
    return year


def _parse_single_period_date(text: str) -> date | None:
    """Parse a single ONS period token into a comparable date."""
    cleaned = _WHITESPACE_RE.sub(" ", text.strip())
    if not cleaned:
        return None

    # Handle standalone ISO dates and timestamps.
    iso_match = _ISO_DATE_OR_TIMESTAMP_RE.fullmatch(cleaned)
    if iso_match is not None:
        try:
            parsed = date.fromisoformat(iso_match.group(1))
        except ValueError:
            return None
        return parsed if parsed.year >= 1000 else None

    # Handle YYYY-MM / YYYY/MM.
    ym_match = _ISO_YEAR_MONTH_RE.fullmatch(cleaned)
    if ym_match is not None:
        year, month = int(ym_match.group(1)), int(ym_match.group(2))
        if 1000 <= year <= 2999 and 1 <= month <= 12:
            return date(year, month, 1)
        return None

    # Handle UK DD/MM/YYYY.
    dmy_match = _UK_DMY_RE.fullmatch(cleaned)
    if dmy_match is not None:
        day, month, year = (
            int(dmy_match.group(1)),
            int(dmy_match.group(2)),
            int(dmy_match.group(3)),
        )
        try:
            return date(year, month, day)
        except ValueError:
            return None

    # Handle 'Jan-25', 'January 2025', 'Sept 2024'.
    my_match = _MONTH_YEAR_RE.fullmatch(cleaned)
    if my_match is not None:
        month = _MONTH_NUMBERS[my_match.group(1).lower()]
        year = _expand_two_digit_year(my_match.group(2))
        return date(year, month, 1)

    # Handle '2025 Jan', '2025-January'.
    ymn_match = _YEAR_MONTH_NAME_RE.fullmatch(cleaned)
    if ymn_match is not None:
        year = int(ymn_match.group(1))
        month = _MONTH_NUMBERS[ymn_match.group(2).lower()]
        return date(year, month, 1)

    # Handle '2025 Q1', 'Q1 2025'.
    q_match = _QUARTER_RE.fullmatch(cleaned)
    if q_match is not None:
        year = int(q_match.group(1) or q_match.group(4))
        quarter = int(q_match.group(2) or q_match.group(3))
        return date(year, quarter * 3, 1)

    # Handle bare 4-digit year.
    year_match = _YEAR_ONLY_RE.fullmatch(cleaned)
    if year_match is not None:
        year = int(year_match.group(1))
        if 1900 <= year <= 2100:
            return date(year, 12, 31)
        return None

    # Handle Excel 1900 serial date numbers (roughly 1954-2119).
    try:
        serial = float(cleaned)
    except ValueError:
        return None
    if math.isfinite(serial) and 20_000.0 <= serial <= 80_000.0:
        return _EXCEL_EPOCH + timedelta(days=int(serial))
    return None


def parse_ons_period(raw: str) -> date:
    """Parse an ONS period string or Excel date serial into a sortable date.

    Handles ISO dates, YYYY-MM, 'Jan-25' / 'January 2025', quarters, rolling
    12-month ranges (taking the end date), and Excel serial date numbers.

    Args:
        raw: Raw period cell string from an ONS table.

    Returns:
        Comparable date representing the period (or range end).

    Raises:
        ValueError: If raw cannot be parsed as a recognised period format.
    """
    cleaned = _FOOTNOTE_RE.sub("", raw)
    cleaned = _WHITESPACE_RE.sub(" ", cleaned).strip()
    cleaned = _YE_PREFIX_RE.sub("", cleaned).strip()
    if not cleaned:
        raise ValueError("Empty ONS period value")

    direct = _parse_single_period_date(cleaned)
    if direct is not None:
        return direct

    parts = _RANGE_SPLIT_RE.split(cleaned)
    if len(parts) == 2:
        end_date = _parse_single_period_date(parts[1])
        if end_date is not None:
            return end_date

    raise ValueError(f"Unrecognised ONS time period format: {raw!r}")


def _tidy_ons_rows(
    rows: Sequence[Sequence[str]],
    header: _OnsHeaderMatch,
    *,
    source_label: str,
    explicit_rent_column: bool = False,
) -> tuple[pl.DataFrame, str | None, tuple[str, ...]]:
    """Convert raw ONS rows below header into a tidy DataFrame.

    Filters suppressed rents, extracts optional 1-bed/2-bed/3-bed bands from
    either wide columns or long-format bedroom category rows, selects the
    latest valid period per (area_code, band) for multi-period time series,
    and aggregates ties with the median.
    """
    data_rows = rows[header.header_row_idx + 1 :]
    observations: list[tuple[str, str, float, str | None]] = []
    detected_beds: list[str] = []

    if header.bed_indices:
        # Wide format with overall rent plus detected bedroom columns.
        wide_cols: list[tuple[str, int]] = [
            ("median_rent_gbp", header.rent_idx),
            *header.bed_indices,
        ]
        detected_beds = [col for col, _idx in header.bed_indices]
        raw_wide: list[tuple[str, str, float, str | None, str | None]] = []
        for row in data_rows:
            if header.area_idx >= len(row):
                continue
            area_code = row[header.area_idx].strip().upper()
            if not area_code:
                continue
            period_raw = (
                row[header.period_idx].strip()
                if header.period_idx is not None and header.period_idx < len(row)
                else None
            )
            category_raw = (
                _normalise_header_label(row[header.category_idx])
                if header.category_idx is not None and header.category_idx < len(row)
                else None
            )
            for col_name, col_idx in wide_cols:
                if col_idx >= len(row):
                    continue
                rent_val = _parse_ons_rent_value(row[col_idx])
                if rent_val is None:
                    continue
                raw_wide.append(
                    (area_code, col_name, rent_val, period_raw, category_raw)
                )

        if header.category_idx is not None:
            all_cat_wide = [
                rec
                for rec in raw_wide
                if rec[4] is not None
                and _match_ons_category_band(rec[4]) == "median_rent_gbp"
            ]
            if all_cat_wide:
                raw_wide = all_cat_wide
        observations = [
            (area_code, col_name, rent_val, period_raw)
            for area_code, col_name, rent_val, period_raw, _cat in raw_wide
        ]
    else:
        raw_single: list[tuple[str, float, str | None, str | None]] = []
        for row in data_rows:
            if header.area_idx >= len(row) or header.rent_idx >= len(row):
                continue
            area_code = row[header.area_idx].strip().upper()
            if not area_code:
                continue
            rent_val = _parse_ons_rent_value(row[header.rent_idx])
            if rent_val is None:
                continue
            period_raw = (
                row[header.period_idx].strip()
                if header.period_idx is not None and header.period_idx < len(row)
                else None
            )
            category_raw = (
                _normalise_header_label(row[header.category_idx])
                if header.category_idx is not None and header.category_idx < len(row)
                else None
            )
            raw_single.append((area_code, rent_val, period_raw, category_raw))

        if header.category_idx is not None and not explicit_rent_column:
            mapped: list[tuple[str, str, float, str | None]] = []
            seen_beds: set[str] = set()
            for area_code, rent_val, period_raw, cat_raw in raw_single:
                band = (
                    _match_ons_category_band(cat_raw) if cat_raw is not None else None
                )
                if band is not None:
                    mapped.append((area_code, band, rent_val, period_raw))
                    if band in BEDROOM_RENT_COLUMNS:
                        seen_beds.add(band)
            if mapped:
                observations = mapped
                detected_beds = [
                    col for col in BEDROOM_RENT_COLUMNS if col in seen_beds
                ]
            else:
                observations = [
                    (area_code, "median_rent_gbp", rent_val, period_raw)
                    for area_code, rent_val, period_raw, _cat in raw_single
                ]
        else:
            if header.category_idx is not None:
                all_cat = [
                    rec
                    for rec in raw_single
                    if rec[3] is not None
                    and _match_ons_category_band(rec[3]) == "median_rent_gbp"
                ]
                if all_cat:
                    raw_single = all_cat
            observations = [
                (area_code, "median_rent_gbp", rent_val, period_raw)
                for area_code, rent_val, period_raw, _cat in raw_single
            ]

    output_rent_cols = ("median_rent_gbp", *detected_beds)
    output_schema: dict[str, pl.DataType] = {
        "area_code": pl.Utf8(),
        **{col: pl.Float64() for col in output_rent_cols},
    }

    if not observations:
        return (pl.DataFrame(schema=output_schema), None, tuple(detected_beds))

    latest_period_label: str | None = None
    if header.period_idx is not None:
        parsed_obs: list[tuple[str, str, float, date]] = []
        for area_code, col_name, rent_val, period_raw in observations:
            if not period_raw:
                continue
            try:
                period_date = parse_ons_period(period_raw)
            except ValueError as exc:
                raise ValueError(
                    f"ONS input {source_label} has unparsable period "
                    f"in '{header.headers[header.period_idx]}': {period_raw!r}"
                ) from exc
            parsed_obs.append((area_code, col_name, rent_val, period_date))

        if not parsed_obs:
            return (pl.DataFrame(schema=output_schema), None, tuple(detected_beds))

        max_date_by_key: dict[tuple[str, str], date] = {}
        global_max_date = parsed_obs[0][3]
        for area_code, col_name, _rent, period_date in parsed_obs:
            key = (area_code, col_name)
            prev = max_date_by_key.get(key)
            if prev is None or period_date > prev:
                max_date_by_key[key] = period_date
            if period_date > global_max_date:
                global_max_date = period_date

        latest_period_label = global_max_date.isoformat()
        filtered_obs = [
            (area_code, col_name, rent_val)
            for area_code, col_name, rent_val, period_date in parsed_obs
            if period_date == max_date_by_key[(area_code, col_name)]
        ]
    else:
        filtered_obs = [
            (area_code, col_name, rent_val)
            for area_code, col_name, rent_val, _period in observations
        ]

    # Aggregate ties per (area_code, band) using the median, then pivot cleanly.
    long_df = (
        pl.DataFrame(
            {
                "area_code": pl.Series(
                    "area_code", [obs[0] for obs in filtered_obs], dtype=pl.Utf8
                ),
                "_band": pl.Series(
                    "_band", [obs[1] for obs in filtered_obs], dtype=pl.Utf8
                ),
                "_rent": pl.Series(
                    "_rent", [obs[2] for obs in filtered_obs], dtype=pl.Float64
                ),
            }
        )
        .group_by(["area_code", "_band"])
        .agg(pl.col("_rent").median().alias("_rent"))
    )

    result_df = long_df.select("area_code").unique().sort("area_code")
    for col_name in output_rent_cols:
        band_df = long_df.filter(pl.col("_band") == col_name).select(
            "area_code", pl.col("_rent").alias(col_name)
        )
        result_df = result_df.join(band_df, on="area_code", how="left")

    # Ensure canonical output ordering and Float64 dtypes.
    result_df = result_df.select(
        pl.col("area_code").cast(pl.Utf8),
        *(pl.col(col).cast(pl.Float64) for col in output_rent_cols),
    ).sort("area_code")

    return (result_df, latest_period_label, tuple(detected_beds))


def _sheet_name_bonus(sheet_name: str, preamble_text: str = "") -> int:
    """Compute a tie-breaking score bonus from tab name and preamble title."""
    lower = sheet_name.strip().lower()
    preamble_lower = preamble_text.lower()
    bonus = 0
    if any(token in lower for token in ("all categories", "summary", "median")):
        bonus += 10
    if any(token in lower for token in ("rental price", "price", "time series")):
        bonus += 5
    if any(
        token in lower
        for token in ("contents", "notes", "cover", "metadata", "index", "change")
    ):
        bonus -= 20
    if "all categories" in preamble_lower or "all property types" in preamble_lower:
        bonus += 8
    return bonus


def _load_ons_rows_from_xlsx(
    path: Path,
    *,
    sheet_name: str | None = None,
    rent_column: str | None = None,
) -> tuple[str, list[list[str]], _OnsHeaderMatch]:
    """Select and parse the matching worksheet from an ONS .xlsx workbook."""
    try:
        with zipfile.ZipFile(path, "r") as archive:
            shared_strings = _read_xlsx_shared_strings(archive)
            targets = _read_xlsx_sheet_targets(archive)

            if sheet_name is not None:
                wanted = sheet_name.strip().lower()
                matched_target = next(
                    (
                        (name, member)
                        for name, member in targets
                        if name == sheet_name or name.strip().lower() == wanted
                    ),
                    None,
                )
                if matched_target is None:
                    available = ", ".join(name for name, _ in targets)
                    raise ValueError(
                        f"Sheet {sheet_name!r} not found in {path} "
                        f"(available: {available})"
                    )
                chosen_name, chosen_member = matched_target
                rows = _read_xlsx_sheet_rows(archive, chosen_member, shared_strings)
                header = _find_ons_header(rows, rent_column=rent_column)
                if header is None:
                    raise ValueError(
                        f"Could not detect ONS area code and rent columns in "
                        f"sheet {chosen_name!r} of {path}"
                    )
                return (chosen_name, rows, header)

            best_choice: tuple[int, str, str, _OnsHeaderMatch] | None = None
            for name, member in targets:
                preview_rows = _read_xlsx_sheet_rows(
                    archive,
                    member,
                    shared_strings,
                    max_rows=DEFAULT_MAX_HEADER_SCAN_ROWS,
                )
                header = _find_ons_header(preview_rows, rent_column=rent_column)
                if header is None:
                    continue
                preamble = " ".join(
                    cell.strip()
                    for row in preview_rows[: header.header_row_idx]
                    for cell in row
                    if cell.strip()
                )
                score = (
                    header.rent_priority
                    + len(header.bed_indices)
                    + _sheet_name_bonus(name, preamble)
                )
                if best_choice is None or score > best_choice[0]:
                    best_choice = (score, name, member, header)

            if best_choice is None:
                available = ", ".join(name for name, _ in targets)
                raise ValueError(
                    f"Could not find an ONS rent worksheet in {path} "
                    f"(checked sheets: {available})"
                )

            _score, chosen_name, chosen_member, header = best_choice
            full_rows = _read_xlsx_sheet_rows(archive, chosen_member, shared_strings)
            return (chosen_name, full_rows, header)
    except (zipfile.BadZipFile, ET.ParseError) as exc:
        raise ValueError(f"Could not read workbook {path}: {exc}") from exc


def _load_ons_rows_from_csv(
    path: Path,
    *,
    rent_column: str | None = None,
) -> tuple[list[list[str]], _OnsHeaderMatch]:
    """Read an ONS CSV (skipping preamble rows) and detect its header."""
    try:
        with path.open("r", encoding="utf-8-sig", newline="") as handle:
            rows = list(csv.reader(handle))
    except (csv.Error, UnicodeDecodeError) as exc:
        raise ValueError(f"Could not read ONS CSV {path}: {exc}") from exc

    header = _find_ons_header(rows, rent_column=rent_column)
    if header is None:
        raise ValueError(f"Could not detect ONS area code and rent columns in {path}")
    return (rows, header)


def prepare_ons_rents(
    raw_path: Path,
    out_path: Path,
    *,
    sheet_name: str | None = None,
    rent_column: str | None = None,
) -> OnsPrepResult:
    """Tidy an ONS private rent .xlsx workbook or CSV into area_code + rent.

    Automatically skips ONS metadata preamble rows, handles both multi-period
    PIPR time-series tables (retaining the latest valid period per area code)
    and PRMS summary tables (preferring 'All categories' / overall median rent
    or the explicit rent_column override), and writes a tidy Parquet or CSV
    directly accepted by `commute-etl rents build --ons-rents`.

    Args:
        raw_path: Path to an ONS .xlsx workbook, .csv, or .parquet file.
        out_path: Destination .parquet/.pq or .csv path.
        sheet_name: Optional .xlsx worksheet name override.
        rent_column: Optional rent column header override.

    Returns:
        OnsPrepResult describing the selected columns and row count.

    Raises:
        FileNotFoundError: If raw_path does not exist.
        ValueError: If raw_path is malformed, missing required columns, or
            aliases out_path.
    """
    if not raw_path.exists():
        raise FileNotFoundError(f"No such file: {raw_path}")
    if raw_path.is_dir():
        raise ValueError(f"Expected an ONS input file, got a directory: {raw_path}")
    _validate_output_path(out_path, raw_path)

    suffix = raw_path.suffix.lower()
    selected_sheet: str | None = None
    is_xlsx = suffix == ".xlsx" or (
        not _is_parquet_path(raw_path) and zipfile.is_zipfile(raw_path)
    )
    is_parquet = _is_parquet_path(raw_path) or (
        not is_xlsx and _has_parquet_magic(raw_path)
    )
    if is_xlsx:
        selected_sheet, rows, header = _load_ons_rows_from_xlsx(
            raw_path,
            sheet_name=sheet_name,
            rent_column=rent_column,
        )
    elif is_parquet:
        df_raw = _read_parquet_file(raw_path)
        rows = [
            list(df_raw.columns),
            *(
                ["" if cell is None else str(cell) for cell in row]
                for row in df_raw.iter_rows()
            ),
        ]
        found = _find_ons_header(rows, rent_column=rent_column, max_scan_rows=1)
        if found is None:
            raise ValueError(
                f"Could not detect ONS area code and rent columns in {raw_path}"
            )
        header = found
    else:
        rows, header = _load_ons_rows_from_csv(raw_path, rent_column=rent_column)

    tidy_df, latest_period, bedroom_columns = _tidy_ons_rows(
        rows,
        header,
        source_label=str(raw_path),
        explicit_rent_column=rent_column is not None,
    )
    _write_table_atomic(tidy_df, out_path)

    period_col_name = (
        header.headers[header.period_idx] if header.period_idx is not None else None
    )
    return OnsPrepResult(
        raw_path=raw_path,
        out_path=out_path,
        sheet_name=selected_sheet,
        area_column=header.headers[header.area_idx],
        rent_column=header.headers[header.rent_idx],
        period_column=period_col_name,
        latest_period=latest_period,
        rows_written=tidy_df.height,
        bedroom_columns=bedroom_columns,
    )


def _select_onspd_zip_members(archive: zipfile.ZipFile) -> list[str]:
    """Locate ONSPD postcode CSV member(s) inside an archive without dups.

    Prefers a single Data/ONSPD_*.csv extract over Data/multi_csv/*.csv when
    both are bundled in the same release archive.
    """
    csv_members = [
        info.filename
        for info in archive.infolist()
        if not info.is_dir()
        and info.filename.lower().endswith(".csv")
        and not info.filename.startswith("__MACOSX/")
        and not posixpath.basename(info.filename).startswith("._")
    ]
    if not csv_members:
        raise ValueError("ONSPD zip archive contains no CSV files")

    main_data = sorted(
        name
        for name in csv_members
        if _is_direct_child_of(name, "data")
        and posixpath.basename(name).lower().startswith("onspd_")
    )
    if main_data:
        return main_data

    multi_csv = sorted(
        name
        for name in csv_members
        if "multi_csv" in {part.lower() for part in posixpath.dirname(name).split("/")}
    )
    if multi_csv:
        return multi_csv

    any_data = sorted(
        name
        for name in csv_members
        if "data" in {part.lower() for part in posixpath.dirname(name).split("/")}
    )
    if any_data:
        return any_data

    non_docs = sorted(
        name
        for name in csv_members
        if "documents" not in {part.lower() for part in name.split("/")}
    )
    if non_docs:
        return non_docs

    return sorted(csv_members)


def _is_direct_child_of(member_path: str, directory_name: str) -> bool:
    """Return True when member_path sits directly inside directory_name."""
    parts = [part.lower() for part in member_path.strip("/").split("/") if part]
    return len(parts) >= 2 and parts[-2] == directory_name.lower()


def _canonical_lsoa_name(col_name: str) -> str:
    """Map a resolved LSOA column alias to lsoa21cd or lsoa11cd."""
    if col_name.strip().lower() in {"lsoa11cd", "lsoa11"}:
        return "lsoa11cd"
    return "lsoa21cd"


def _canonical_msoa_name(col_name: str) -> str:
    """Map a resolved MSOA column alias to msoa21cd or msoa11cd."""
    if col_name.strip().lower() in {"msoa11cd", "msoa11"}:
        return "msoa11cd"
    return "msoa21cd"


def _resolve_onspd_columns(
    columns: Sequence[str],
    source_label: str,
) -> tuple[str, str, str, str, str | None, str | None, str | None]:
    """Resolve required and optional ONSPD columns from a header sequence."""
    pc_col = _resolve_column(columns, ("pcds", "postcode", "pcd", "pcd8", "pcd7"))
    lat_col = _resolve_column(columns, ("lat", "latitude"))
    lon_col = _resolve_column(columns, ("lon", "long", "longitude", "lng"))
    lsoa_col = _resolve_column(columns, _LSOA_COLUMN_CANDIDATES)
    msoa_col = _resolve_column(columns, _MSOA_COLUMN_CANDIDATES)
    lad_col = _resolve_lad_column(columns)
    doterm_col = _resolve_column(columns, ("doterm",))

    missing: list[str] = []
    if pc_col is None:
        missing.append("postcode/pcds")
    if lat_col is None:
        missing.append("lat")
    if lon_col is None:
        missing.append("lon/long")
    if lsoa_col is None:
        missing.append("lsoa21cd/lsoa11cd")
    if missing:
        raise ValueError(
            f"ONSPD input {source_label} missing required columns: {', '.join(missing)}"
        )
    assert pc_col is not None
    assert lat_col is not None
    assert lon_col is not None
    assert lsoa_col is not None
    return (pc_col, lat_col, lon_col, lsoa_col, msoa_col, lad_col, doterm_col)


def _stream_onspd_csv_rows(
    text_stream: io.TextIOBase,
    *,
    bbox: BBox,
    source_label: str,
    seen_postcodes: set[str],
    out_postcodes: list[str],
    out_lats: list[float],
    out_lons: list[float],
    out_lsoas: list[str | None],
    out_msoas: list[str | None],
    out_lads: list[str | None],
) -> tuple[int, str, str | None, str | None]:
    """Stream-filter one ONSPD CSV file into column lists without full RAM."""
    reader = csv.reader(text_stream)
    header_row = next(reader, None)
    if header_row is None:
        raise ValueError(f"ONSPD CSV {source_label} is empty")

    (
        pc_col,
        lat_col,
        lon_col,
        lsoa_col,
        msoa_col,
        lad_col,
        doterm_col,
    ) = _resolve_onspd_columns(header_row, source_label)

    idx_by_name = {col: idx for idx, col in enumerate(header_row)}
    pc_idx = idx_by_name[pc_col]
    lat_idx = idx_by_name[lat_col]
    lon_idx = idx_by_name[lon_col]
    lsoa_idx = idx_by_name[lsoa_col]
    msoa_idx = idx_by_name[msoa_col] if msoa_col is not None else None
    lad_idx = idx_by_name[lad_col] if lad_col is not None else None
    doterm_idx = idx_by_name[doterm_col] if doterm_col is not None else None

    min_lat = bbox.min_lat
    max_lat = bbox.max_lat
    min_lon = bbox.min_lon
    max_lon = bbox.max_lon
    required_width = max(pc_idx, lat_idx, lon_idx, lsoa_idx) + 1

    scanned = 0
    for row in reader:
        if not row:
            continue
        scanned += 1
        if len(row) < required_width:
            continue
        if doterm_idx is not None and doterm_idx < len(row) and row[doterm_idx].strip():
            continue

        try:
            lat = float(row[lat_idx].strip())
            lon = float(row[lon_idx].strip())
        except ValueError:
            continue
        if not (
            math.isfinite(lat)
            and math.isfinite(lon)
            and min_lat <= lat <= max_lat
            and min_lon <= lon <= max_lon
        ):
            continue

        raw_pc = row[pc_idx].strip().upper()
        pc_norm = normalize_postcode(raw_pc)
        if not pc_norm or pc_norm in seen_postcodes:
            continue
        seen_postcodes.add(pc_norm)

        lsoa_val = row[lsoa_idx].strip().upper() or None
        msoa_val = (
            (row[msoa_idx].strip().upper() or None)
            if msoa_idx is not None and msoa_idx < len(row)
            else None
        )
        lad_val = (
            (row[lad_idx].strip().upper() or None)
            if lad_idx is not None and lad_idx < len(row)
            else None
        )

        out_postcodes.append(raw_pc)
        out_lats.append(lat)
        out_lons.append(lon)
        out_lsoas.append(lsoa_val)
        out_msoas.append(msoa_val)
        out_lads.append(lad_val)

    return (
        scanned,
        _canonical_lsoa_name(lsoa_col),
        _canonical_msoa_name(msoa_col) if msoa_col is not None else None,
        lad_col.strip().lower() if lad_col is not None else None,
    )


def prepare_onspd(
    raw_path: Path,
    out_path: Path,
    *,
    bbox: BBox = DEFAULT_LONDON_BBOX,
) -> OnspdPrepResult:
    """Extract and filter live ONSPD postcodes within bbox to ZSTD Parquet.

    Streams CSV members directly from ONSPD .zip archives (auto-detecting
    Data/ONSPD_*.csv or Data/multi_csv/*.csv without unpacking gigabytes to
    disk) or reads a local ONSPD .csv / .parquet file. Drops terminated
    postcodes (non-blank doterm) and postcodes outside bbox.

    Args:
        raw_path: Path to an ONSPD .zip archive, .csv, or .parquet file.
        out_path: Destination Parquet (or CSV) file path.
        bbox: WGS84 bounding box (defaults to Greater London & commuter belt).

    Returns:
        OnspdPrepResult with scan/write counts and resolved geography columns.

    Raises:
        FileNotFoundError: If raw_path does not exist.
        ValueError: If raw_path is malformed, missing required columns, or
            aliases out_path.
    """
    if not raw_path.exists():
        raise FileNotFoundError(f"No such file: {raw_path}")
    if raw_path.is_dir():
        raise ValueError(f"Expected an ONSPD input file, got a directory: {raw_path}")
    _validate_output_path(out_path, raw_path)

    suffix = raw_path.suffix.lower()
    is_zip = suffix == ".zip" or (
        not _is_parquet_path(raw_path) and zipfile.is_zipfile(raw_path)
    )
    is_parquet = _is_parquet_path(raw_path) or (
        not is_zip and _has_parquet_magic(raw_path)
    )

    if is_parquet:
        df_raw = _read_parquet_file(raw_path)
        (
            pc_col,
            lat_col,
            lon_col,
            lsoa_col,
            msoa_col,
            lad_col,
            doterm_col,
        ) = _resolve_onspd_columns(df_raw.columns, str(raw_path))

        lsoa_out = _canonical_lsoa_name(lsoa_col)
        msoa_out = _canonical_msoa_name(msoa_col) if msoa_col is not None else None
        lad_out = lad_col.strip().lower() if lad_col is not None else None

        def _coord_expr(col_name: str) -> pl.Expr:
            if df_raw.schema[col_name].is_numeric():
                return pl.col(col_name).cast(pl.Float64, strict=False)
            return (
                pl.col(col_name)
                .cast(pl.Utf8)
                .str.strip_chars()
                .cast(pl.Float64, strict=False)
            )

        def _geo_expr(col_name: str, alias: str) -> pl.Expr:
            cleaned = (
                pl.col(col_name).cast(pl.Utf8).str.strip_chars().str.to_uppercase()
            )
            return (
                pl.when(cleaned.str.len_chars() > 0)
                .then(cleaned)
                .otherwise(None)
                .alias(alias)
            )

        pc_clean = pl.col(pc_col).cast(pl.Utf8).str.strip_chars().str.to_uppercase()
        pc_norm = pc_clean.str.replace_all(r"\s+", "")

        select_exprs: list[pl.Expr] = [
            pc_clean.alias("postcode"),
            pc_norm.alias("_pc_norm"),
            _coord_expr(lat_col).alias("lat"),
            _coord_expr(lon_col).alias("lon"),
            _geo_expr(lsoa_col, lsoa_out),
        ]
        if msoa_col is not None and msoa_out is not None:
            select_exprs.append(_geo_expr(msoa_col, msoa_out))
        if lad_col is not None and lad_out is not None:
            select_exprs.append(_geo_expr(lad_col, lad_out))
        if doterm_col is not None:
            select_exprs.append(
                pl.col(doterm_col)
                .cast(pl.Utf8)
                .fill_null("")
                .str.strip_chars()
                .alias("_doterm")
            )

        predicate = (
            (pl.col("_pc_norm").str.len_chars() > 0)
            & pl.col("lat").is_finite()
            & pl.col("lon").is_finite()
            & (pl.col("lat") >= bbox.min_lat)
            & (pl.col("lat") <= bbox.max_lat)
            & (pl.col("lon") >= bbox.min_lon)
            & (pl.col("lon") <= bbox.max_lon)
        )
        if doterm_col is not None:
            predicate = predicate & (pl.col("_doterm") == "")

        keep_cols = ["postcode", "lat", "lon", lsoa_out]
        if msoa_out is not None:
            keep_cols.append(msoa_out)
        if lad_out is not None:
            keep_cols.append(lad_out)

        result_df = (
            df_raw.select(select_exprs)
            .filter(predicate)
            .unique(subset=["_pc_norm"], keep="first", maintain_order=True)
            .select(keep_cols)
        )
        _write_table_atomic(result_df, out_path)
        return OnspdPrepResult(
            raw_path=raw_path,
            out_path=out_path,
            files_read=1,
            rows_scanned=df_raw.height,
            rows_written=result_df.height,
            bbox=bbox,
            lsoa_column=lsoa_out,
            msoa_column=msoa_out,
            lad_column=lad_out,
        )

    seen_postcodes: set[str] = set()
    out_postcodes: list[str] = []
    out_lats: list[float] = []
    out_lons: list[float] = []
    out_lsoas: list[str | None] = []
    out_msoas: list[str | None] = []
    out_lads: list[str | None] = []

    files_read = 0
    rows_scanned = 0
    lsoa_out_name: str | None = None
    msoa_out_name: str | None = None
    lad_out_name: str | None = None

    if is_zip:
        try:
            with zipfile.ZipFile(raw_path, "r") as archive:
                members = _select_onspd_zip_members(archive)
                for member in members:
                    with (
                        archive.open(member, "r") as raw_stream,
                        io.TextIOWrapper(
                            raw_stream, encoding="utf-8-sig", newline=""
                        ) as text_stream,
                    ):
                        scanned, lsoa_name, msoa_name, lad_name = (
                            _stream_onspd_csv_rows(
                                text_stream,
                                bbox=bbox,
                                source_label=f"{raw_path}:{member}",
                                seen_postcodes=seen_postcodes,
                                out_postcodes=out_postcodes,
                                out_lats=out_lats,
                                out_lons=out_lons,
                                out_lsoas=out_lsoas,
                                out_msoas=out_msoas,
                                out_lads=out_lads,
                            )
                        )
                    files_read += 1
                    rows_scanned += scanned
                    lsoa_out_name = lsoa_out_name or lsoa_name
                    msoa_out_name = msoa_out_name or msoa_name
                    lad_out_name = lad_out_name or lad_name
        except (zipfile.BadZipFile, csv.Error, UnicodeDecodeError) as exc:
            raise ValueError(f"Could not read ONSPD archive {raw_path}: {exc}") from exc
    else:
        try:
            with raw_path.open("r", encoding="utf-8-sig", newline="") as text_stream:
                scanned, lsoa_name, msoa_name, lad_name = _stream_onspd_csv_rows(
                    text_stream,
                    bbox=bbox,
                    source_label=str(raw_path),
                    seen_postcodes=seen_postcodes,
                    out_postcodes=out_postcodes,
                    out_lats=out_lats,
                    out_lons=out_lons,
                    out_lsoas=out_lsoas,
                    out_msoas=out_msoas,
                    out_lads=out_lads,
                )
        except (csv.Error, UnicodeDecodeError) as exc:
            raise ValueError(f"Could not read ONSPD CSV {raw_path}: {exc}") from exc
        files_read = 1
        rows_scanned = scanned
        lsoa_out_name = lsoa_name
        msoa_out_name = msoa_name
        lad_out_name = lad_name

    assert lsoa_out_name is not None
    columns_data: dict[str, pl.Series] = {
        "postcode": pl.Series("postcode", out_postcodes, dtype=pl.Utf8),
        "lat": pl.Series("lat", out_lats, dtype=pl.Float64),
        "lon": pl.Series("lon", out_lons, dtype=pl.Float64),
        lsoa_out_name: pl.Series(lsoa_out_name, out_lsoas, dtype=pl.Utf8),
    }
    if msoa_out_name is not None:
        columns_data[msoa_out_name] = pl.Series(msoa_out_name, out_msoas, dtype=pl.Utf8)
    if lad_out_name is not None:
        columns_data[lad_out_name] = pl.Series(lad_out_name, out_lads, dtype=pl.Utf8)

    result_df = pl.DataFrame(columns_data)
    _write_table_atomic(result_df, out_path)
    return OnspdPrepResult(
        raw_path=raw_path,
        out_path=out_path,
        files_read=files_read,
        rows_scanned=rows_scanned,
        rows_written=result_df.height,
        bbox=bbox,
        lsoa_column=lsoa_out_name,
        msoa_column=msoa_out_name,
        lad_column=lad_out_name,
    )


def _load_allowed_postcodes(path: Path) -> set[str]:
    """Load a set of normalised UK postcodes from a prepared Parquet or CSV."""
    df = _read_tabular(path)
    pc_col = _resolve_column(df.columns, ("postcode", "pcds", "pcd", "pcd8", "pcd7"))
    if pc_col is None:
        raise ValueError(f"Postcodes filter {path} missing required 'postcode' column")
    return {
        norm
        for raw in df[pc_col].to_list()
        if raw is not None and (norm := normalize_postcode(str(raw)))
    }


def _compile_postcode_prefix_matcher(
    prefixes: Sequence[str],
) -> Callable[[str], bool]:
    """Build a matcher for UK postcode area/prefix strings.

    Alphabetic-only prefixes (e.g. 'E', 'SW') match the leading UK postcode
    area letters so 'E' matches 'E16AN' without matching 'EC1A1BB'. Prefixes
    containing digits (e.g. 'SW1', 'SW1A') match via startswith.
    """
    area_prefixes: set[str] = set()
    full_prefixes: list[str] = []
    for raw in prefixes:
        norm = normalize_postcode(raw)
        if not norm:
            continue
        if norm.isalpha():
            area_prefixes.add(norm)
        else:
            full_prefixes.append(norm)
    full_tuple = tuple(full_prefixes)

    def _matches(pc_norm: str) -> bool:
        if area_prefixes:
            area_match = _POSTCODE_AREA_RE.match(pc_norm)
            if area_match is not None and area_match.group(1) in area_prefixes:
                return True
        return bool(full_tuple and pc_norm.startswith(full_tuple))

    return _matches


def _parse_ppd_price(raw: str) -> int | None:
    """Parse a raw PPD price string into a positive integer GBP amount."""
    cleaned = raw.strip().replace("\u00a3", "").replace(",", "")
    if not cleaned:
        return None
    try:
        value = int(cleaned)
    except ValueError:
        try:
            fval = float(cleaned)
        except ValueError:
            return None
        if not math.isfinite(fval) or fval <= 0.0:
            return None
        rounded = round(fval)
        return rounded if rounded > 0 else None
    return value if value > 0 else None


def _parse_ppd_date(
    raw: str,
    *,
    strict: bool,
    source_label: str,
    col_name: str,
) -> date | None:
    """Parse a PPD transfer date ('YYYY-MM-DD' or 'YYYY-MM-DD HH:MM')."""
    cleaned = raw.strip()
    if not cleaned:
        return None
    prefix = cleaned[:10]
    if _ISO_DATE_RE.fullmatch(prefix):
        try:
            parsed = date.fromisoformat(prefix)
        except ValueError:
            parsed = None
        if parsed is not None and parsed.year >= 1000:
            return parsed
    if strict:
        raise ValueError(
            f"PPD input {source_label} has a transfer date in '{col_name}' "
            f"that is not YYYY-MM-DD: {cleaned!r}"
        )
    return None


def _filter_ppd_csv_stream(
    path: Path,
    *,
    since_date: date | None,
    allowed_postcodes: set[str] | None,
    prefix_matcher: Callable[[str], bool] | None,
) -> tuple[pl.DataFrame, int]:
    """Stream-filter a headerless 16-col or titled HM Land Registry PPD CSV."""
    try:
        with path.open("r", encoding="utf-8-sig", newline="") as handle:
            reader = csv.reader(handle)
            first_row: list[str] | None = None
            for row in reader:
                if any(cell.strip() for cell in row):
                    first_row = row
                    break

            if first_row is None:
                return (pl.DataFrame(schema=PPD_OUTPUT_SCHEMA), 0)

            lowered = {cell.strip().lower() for cell in first_row}
            has_header = "price" in lowered and "postcode" in lowered
            if has_header:
                columns = [cell.strip() for cell in first_row]
                row_iter: Iterable[list[str]] = reader
            elif len(first_row) == len(PPD_HEADERLESS_COLUMNS):
                columns = list(PPD_HEADERLESS_COLUMNS)
                row_iter = _chain_first(first_row, reader)
            else:
                raise ValueError(
                    f"PPD CSV {path} must have headers ('price', 'postcode', "
                    f"...) or be a headerless {len(PPD_HEADERLESS_COLUMNS)}-"
                    f"column HM Land Registry PPD file (found {len(first_row)} "
                    "columns)"
                )

            price_col = _resolve_column(columns, ("price",))
            pc_col = _resolve_column(columns, ("postcode",))
            date_col = _resolve_column(
                columns, ("date_of_transfer", "date of transfer")
            )
            cat_col = _resolve_column(
                columns, ("ppd_cat", "ppd_category_type", "ppd category type")
            )
            status_col = _resolve_column(columns, ("record_status", "record status"))

            missing: list[str] = []
            if price_col is None:
                missing.append("price")
            if pc_col is None:
                missing.append("postcode")
            if since_date is not None and date_col is None:
                missing.append("date_of_transfer")
            if missing:
                raise ValueError(
                    f"PPD input {path} missing required columns: {', '.join(missing)}"
                )
            assert price_col is not None
            assert pc_col is not None

            idx_by_name = {col: idx for idx, col in enumerate(columns)}
            price_idx = idx_by_name[price_col]
            pc_idx = idx_by_name[pc_col]
            date_idx = idx_by_name[date_col] if date_col is not None else None
            cat_idx = idx_by_name[cat_col] if cat_col is not None else None
            status_idx = idx_by_name[status_col] if status_col is not None else None
            min_width = max(price_idx, pc_idx) + 1

            prices: list[int] = []
            postcodes: list[str] = []
            dates: list[date | None] = []
            cats: list[str] = []
            statuses: list[str] = []
            scanned = 0

            for row in row_iter:
                if not row or not any(cell.strip() for cell in row):
                    continue
                scanned += 1
                if len(row) < min_width:
                    continue

                # Validate dates even on rows filtered out later when
                # since_date is set, matching rents._load_ppd semantics.
                parsed_date: date | None = None
                if date_idx is not None:
                    raw_date = row[date_idx] if date_idx < len(row) else ""
                    parsed_date = _parse_ppd_date(
                        raw_date,
                        strict=since_date is not None,
                        source_label=str(path),
                        col_name=date_col or "date_of_transfer",
                    )

                if cat_idx is None:
                    cat_val = "A"
                elif cat_idx < len(row):
                    cat_val = row[cat_idx].strip().upper()
                else:
                    cat_val = ""
                if cat_val != "A":
                    continue

                status_val = (
                    row[status_idx].strip().upper()
                    if status_idx is not None and status_idx < len(row)
                    else "A"
                )
                if status_val == "D":
                    continue

                if since_date is not None and (
                    parsed_date is None or parsed_date < since_date
                ):
                    continue

                raw_pc = row[pc_idx].strip().upper()
                pc_norm = normalize_postcode(raw_pc)
                if not pc_norm:
                    continue
                if allowed_postcodes is not None and pc_norm not in allowed_postcodes:
                    continue
                if prefix_matcher is not None and not prefix_matcher(pc_norm):
                    continue

                price_val = _parse_ppd_price(row[price_idx])
                if price_val is None:
                    continue

                prices.append(price_val)
                postcodes.append(raw_pc)
                dates.append(parsed_date)
                cats.append(cat_val)
                statuses.append(status_val or "A")
    except (csv.Error, UnicodeDecodeError) as exc:
        raise ValueError(f"Could not read PPD CSV {path}: {exc}") from exc

    df = pl.DataFrame(
        {
            "Price": pl.Series("Price", prices, dtype=pl.Int64),
            "Postcode": pl.Series("Postcode", postcodes, dtype=pl.Utf8),
            "Date of Transfer": pl.Series("Date of Transfer", dates, dtype=pl.Date),
            "PPD Category Type": pl.Series("PPD Category Type", cats, dtype=pl.Utf8),
            "Record Status": pl.Series("Record Status", statuses, dtype=pl.Utf8),
        }
    )
    return (df, scanned)


def _chain_first(first: list[str], rest: Iterable[list[str]]) -> Iterable[list[str]]:
    """Yield first row followed by all remaining rows from an iterator."""
    yield first
    yield from rest


def _filter_ppd_parquet(
    path: Path,
    *,
    since_date: date | None,
    allowed_postcodes: set[str] | None,
    prefix_matcher: Callable[[str], bool] | None,
) -> tuple[pl.DataFrame, int]:
    """Filter an existing PPD Parquet file into the canonical schema."""
    raw = _read_parquet_file(path)
    price_col = _resolve_column(raw.columns, ("price",))
    pc_col = _resolve_column(raw.columns, ("postcode",))
    date_col = _resolve_column(raw.columns, ("date_of_transfer", "date of transfer"))
    cat_col = _resolve_column(
        raw.columns, ("ppd_cat", "ppd_category_type", "ppd category type")
    )
    status_col = _resolve_column(raw.columns, ("record_status", "record status"))

    missing: list[str] = []
    if price_col is None:
        missing.append("price")
    if pc_col is None:
        missing.append("postcode")
    if since_date is not None and date_col is None:
        missing.append("date_of_transfer")
    if missing:
        raise ValueError(
            f"PPD input {path} missing required columns: {', '.join(missing)}"
        )
    assert price_col is not None
    assert pc_col is not None

    if raw.height == 0:
        return (pl.DataFrame(schema=PPD_OUTPUT_SCHEMA), 0)

    prices: list[int] = []
    postcodes: list[str] = []
    dates: list[date | None] = []
    cats: list[str] = []
    statuses: list[str] = []

    raw_prices = raw[price_col].to_list()
    raw_pcs = raw[pc_col].to_list()
    raw_dates = raw[date_col].to_list() if date_col is not None else [None] * raw.height
    raw_cats = raw[cat_col].to_list() if cat_col is not None else ["A"] * raw.height
    raw_statuses = (
        raw[status_col].to_list() if status_col is not None else ["A"] * raw.height
    )

    for price_item, pc_item, date_item, cat_item, status_item in zip(
        raw_prices, raw_pcs, raw_dates, raw_cats, raw_statuses, strict=True
    ):
        parsed_date: date | None
        if isinstance(date_item, datetime):
            parsed_date = date_item.date()
        elif isinstance(date_item, date):
            parsed_date = date_item
        elif date_item is None:
            parsed_date = None
        else:
            parsed_date = _parse_ppd_date(
                str(date_item),
                strict=since_date is not None,
                source_label=str(path),
                col_name=date_col or "date_of_transfer",
            )

        if cat_col is None:
            cat_val = "A"
        else:
            cat_val = "" if cat_item is None else str(cat_item).strip().upper()
        if cat_val != "A":
            continue
        status_val = "A" if status_item is None else str(status_item).strip().upper()
        if status_val == "D":
            continue
        if since_date is not None and (parsed_date is None or parsed_date < since_date):
            continue

        raw_pc = "" if pc_item is None else str(pc_item).strip().upper()
        pc_norm = normalize_postcode(raw_pc)
        if not pc_norm:
            continue
        if allowed_postcodes is not None and pc_norm not in allowed_postcodes:
            continue
        if prefix_matcher is not None and not prefix_matcher(pc_norm):
            continue

        price_val = (
            _parse_ppd_price(str(price_item)) if price_item is not None else None
        )
        if price_val is None:
            continue

        prices.append(price_val)
        postcodes.append(raw_pc)
        dates.append(parsed_date)
        cats.append(cat_val)
        statuses.append(status_val or "A")

    df = pl.DataFrame(
        {
            "Price": pl.Series("Price", prices, dtype=pl.Int64),
            "Postcode": pl.Series("Postcode", postcodes, dtype=pl.Utf8),
            "Date of Transfer": pl.Series("Date of Transfer", dates, dtype=pl.Date),
            "PPD Category Type": pl.Series("PPD Category Type", cats, dtype=pl.Utf8),
            "Record Status": pl.Series("Record Status", statuses, dtype=pl.Utf8),
        }
    )
    return (df, raw.height)


def prepare_ppd(
    out_path: Path,
    *,
    raw_path: Path | None = None,
    url: str | None = None,
    since_date: date | None = None,
    postcodes_path: Path | None = None,
    postcode_prefixes: Sequence[str] | None = None,
    force_download: bool = False,
    client: httpx.Client | None = None,
) -> PpdPrepResult:
    """Filter HM Land Registry Price Paid Data into a compact ZSTD Parquet.

    Accepts a local headerless 16-column PPD CSV (or titled CSV/Parquet), or
    downloads from `url` via streaming HTTP to a staged file. Keeps Category A
    non-deletion sales meeting `since_date`, optionally restricted to postcodes
    in `postcodes_path` and/or `postcode_prefixes`, writing canonical columns
    (`Price`, `Postcode`, `Date of Transfer`, `PPD Category Type`,
    `Record Status`) ready for `commute-etl rents build --ppd`.

    Args:
        out_path: Destination ZSTD Parquet (or CSV) file path.
        raw_path: Optional local PPD file path (or cache target when url set).
        url: Optional HTTP(S) URL for a Land Registry PPD CSV.
        since_date: Optional inclusive minimum transfer date.
        postcodes_path: Optional prepared ONSPD Parquet/CSV to filter by.
        postcode_prefixes: Optional UK postcode area/prefix filters.
        force_download: Re-download when both url and raw_path are given.
        client: Optional httpx.Client for streaming downloads.

    Returns:
        PpdPrepResult with scan and written row counts.

    Raises:
        FileNotFoundError: If raw_path (without url) or postcodes_path does
            not exist.
        ValueError: If neither raw_path nor url is provided, inputs are
            malformed, or out_path aliases an input.
    """
    if raw_path is None and url is None:
        raise ValueError("Provide either raw_path or url for PPD preparation")
    _validate_output_path(out_path, raw_path, postcodes_path)

    allowed_postcodes = (
        _load_allowed_postcodes(postcodes_path) if postcodes_path is not None else None
    )
    prefix_matcher = (
        _compile_postcode_prefix_matcher(postcode_prefixes)
        if postcode_prefixes
        else None
    )

    temp_dir_ctx: tempfile.TemporaryDirectory[str] | None = None
    try:
        if url is not None:
            if raw_path is not None:
                source_path = raw_path
            else:
                temp_dir_ctx = tempfile.TemporaryDirectory(prefix="ppd-download-")
                source_path = Path(temp_dir_ctx.name) / _filename_from_url(
                    url, "ppd.csv"
                )
            download_file(
                url,
                source_path,
                force=force_download,
                client=client,
            )
        else:
            assert raw_path is not None
            if not raw_path.exists():
                raise FileNotFoundError(f"No such file: {raw_path}")
            if raw_path.is_dir():
                raise ValueError(
                    f"Expected a PPD input file, got a directory: {raw_path}"
                )
            source_path = raw_path

        if _is_parquet_path(source_path) or _has_parquet_magic(source_path):
            df, scanned = _filter_ppd_parquet(
                source_path,
                since_date=since_date,
                allowed_postcodes=allowed_postcodes,
                prefix_matcher=prefix_matcher,
            )
        else:
            df, scanned = _filter_ppd_csv_stream(
                source_path,
                since_date=since_date,
                allowed_postcodes=allowed_postcodes,
                prefix_matcher=prefix_matcher,
            )

        _write_table_atomic(df, out_path)
        return PpdPrepResult(
            raw_path=raw_path if raw_path is not None else source_path,
            out_path=out_path,
            rows_scanned=scanned,
            rows_written=df.height,
            since_date=since_date,
            filtered_by_postcodes=(
                allowed_postcodes is not None or prefix_matcher is not None
            ),
        )
    finally:
        if temp_dir_ctx is not None:
            temp_dir_ctx.cleanup()


def _resolve_raw_source(
    *,
    raw_path: Path | None,
    url: str | None,
    raw_dir: Path | None,
    default_filename: str,
    force: bool,
    temp_dir: Path,
    client: httpx.Client | None = None,
) -> Path:
    """Resolve a local raw file path, streaming from url when requested."""
    if url is None:
        assert raw_path is not None
        return raw_path

    if raw_path is not None:
        dest = raw_path
    elif raw_dir is not None:
        dest = raw_dir / _filename_from_url(url, default_filename)
    else:
        dest = temp_dir / _filename_from_url(url, default_filename)

    download_file(url, dest, force=force, client=client)
    return dest


def _run_rents_prep(args: argparse.Namespace) -> int:
    """Execute the `commute-etl rents prep` CLI subcommand.

    Args:
        args: Parsed argparse namespace for `rents prep`.

    Returns:
        Process exit status code (0 on success, 2 on error).
    """
    want_onspd = args.onspd_raw is not None or args.onspd_url is not None
    want_ons = args.ons_raw is not None or args.ons_url is not None
    want_ppd = args.ppd_raw is not None or args.ppd_url is not None

    if not (want_onspd or want_ons or want_ppd):
        print(
            "error: At least one source must be provided "
            "(--ons-raw/--ons-url, --onspd-raw/--onspd-url, or "
            "--ppd-raw/--ppd-url).",
            file=sys.stderr,
        )
        return 2

    onspd_out: Path | None = (
        args.onspd_out
        if args.onspd_out is not None
        else (args.out_dir / "postcodes.parquet" if args.out_dir is not None else None)
    )
    ons_out: Path | None = (
        args.ons_out
        if args.ons_out is not None
        else (args.out_dir / "ons_rents.parquet" if args.out_dir is not None else None)
    )
    ppd_out: Path | None = (
        args.ppd_out
        if args.ppd_out is not None
        else (args.out_dir / "ppd.parquet" if args.out_dir is not None else None)
    )

    missing_outputs: list[str] = []
    if want_onspd and onspd_out is None:
        missing_outputs.append("--onspd-out (or --out-dir)")
    if want_ons and ons_out is None:
        missing_outputs.append("--ons-out (or --out-dir)")
    if want_ppd and ppd_out is None:
        missing_outputs.append("--ppd-out (or --out-dir)")
    if missing_outputs:
        print(
            f"error: Missing output path(s): {', '.join(missing_outputs)}",
            file=sys.stderr,
        )
        return 2

    active_outputs = [
        path
        for enabled, path in (
            (want_onspd, onspd_out),
            (want_ons, ons_out),
            (want_ppd, ppd_out),
        )
        if enabled and path is not None
    ]
    for idx, left in enumerate(active_outputs):
        for right in active_outputs[idx + 1 :]:
            if _is_same_file(left, right):
                print(
                    f"error: Prepared output paths must be distinct: {left}",
                    file=sys.stderr,
                )
                return 2

    onspd_raw_target = args.onspd_raw
    if (
        onspd_raw_target is None
        and args.onspd_url is not None
        and args.raw_dir is not None
    ):
        onspd_raw_target = args.raw_dir / _filename_from_url(
            args.onspd_url, "onspd.zip"
        )
    ons_raw_target = args.ons_raw
    if ons_raw_target is None and args.ons_url is not None and args.raw_dir is not None:
        ons_raw_target = args.raw_dir / _filename_from_url(
            args.ons_url, "ons_rents.xlsx"
        )
    ppd_raw_target = args.ppd_raw
    if ppd_raw_target is None and args.ppd_url is not None and args.raw_dir is not None:
        ppd_raw_target = args.raw_dir / _filename_from_url(args.ppd_url, "ppd.csv")

    active_downloads = [
        (url.strip(), target)
        for url, target in (
            (args.onspd_url, onspd_raw_target),
            (args.ons_url, ons_raw_target),
            (args.ppd_url, ppd_raw_target),
        )
        if url is not None and target is not None
    ]
    for idx, (left_url, left_target) in enumerate(active_downloads):
        for right_url, right_target in active_downloads[idx + 1 :]:
            if left_url != right_url and _is_same_file(left_target, right_target):
                print(
                    "error: Download target paths must be distinct for "
                    f"different URLs: {left_target}",
                    file=sys.stderr,
                )
                return 2

    known_inputs: tuple[Path | None, ...] = (
        onspd_raw_target,
        ons_raw_target,
        ppd_raw_target,
        args.postcodes,
    )
    try:
        for out_path in active_outputs:
            _validate_output_path(out_path, *known_inputs)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    try:
        with tempfile.TemporaryDirectory(prefix="housing-prep-") as tmp_str:
            tmp_dir = Path(tmp_str)
            prepared_postcodes: Path | None = args.postcodes

            if want_onspd:
                assert onspd_out is not None
                onspd_source = _resolve_raw_source(
                    raw_path=args.onspd_raw,
                    url=args.onspd_url,
                    raw_dir=args.raw_dir,
                    default_filename="onspd.zip",
                    force=args.force,
                    temp_dir=tmp_dir,
                )
                onspd_res = prepare_onspd(
                    onspd_source,
                    onspd_out,
                    bbox=args.bbox,
                )
                if prepared_postcodes is None:
                    prepared_postcodes = onspd_res.out_path
                print(
                    f"Prepared ONSPD -> {onspd_res.out_path}: "
                    f"{onspd_res.rows_written} live postcodes in bbox "
                    f"(scanned {onspd_res.rows_scanned} rows across "
                    f"{onspd_res.files_read} file(s))"
                )

            if want_ons:
                assert ons_out is not None
                ons_source = _resolve_raw_source(
                    raw_path=args.ons_raw,
                    url=args.ons_url,
                    raw_dir=args.raw_dir,
                    default_filename="ons_rents.xlsx",
                    force=args.force,
                    temp_dir=tmp_dir,
                )
                ons_res = prepare_ons_rents(
                    ons_source,
                    ons_out,
                    sheet_name=args.ons_sheet,
                    rent_column=args.rent_column,
                )
                period_note = (
                    f", latest period {ons_res.latest_period}"
                    if ons_res.latest_period is not None
                    else ""
                )
                sheet_note = (
                    f" (sheet {ons_res.sheet_name!r})"
                    if ons_res.sheet_name is not None
                    else ""
                )
                print(
                    f"Prepared ONS rents{sheet_note} -> {ons_res.out_path}: "
                    f"{ons_res.rows_written} areas "
                    f"[{ons_res.area_column} -> {ons_res.rent_column}]"
                    f"{period_note}"
                )

            if want_ppd:
                assert ppd_out is not None
                ppd_res = prepare_ppd(
                    ppd_out,
                    raw_path=ppd_raw_target,
                    url=args.ppd_url,
                    since_date=args.since_date,
                    postcodes_path=prepared_postcodes,
                    postcode_prefixes=args.postcode_prefix,
                    force_download=args.force,
                )
                print(
                    f"Prepared PPD -> {ppd_res.out_path}: "
                    f"{ppd_res.rows_written} sales kept "
                    f"(scanned {ppd_res.rows_scanned} rows)"
                )
    except (ValueError, OSError, httpx.HTTPError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    return 0


def register_rents_prep_command(rents_subparsers: Any) -> None:
    """Register the `rents prep` subcommand under `commute-etl rents`.

    Args:
        rents_subparsers: Subparsers action for the `rents` command group.
    """
    prep_parser = rents_subparsers.add_parser(
        "prep",
        help="Download and tidy ONS rents, ONSPD postcodes, and PPD sales.",
        description=(
            "Download and prepare ONS private rent workbooks/CSVs, ONSPD "
            "postcode directories, and HM Land Registry Price Paid Data CSVs "
            "for `commute-etl rents build`."
        ),
    )
    prep_parser.add_argument(
        "--out-dir",
        type=Path,
        default=None,
        help=(
            "Optional directory for prepared outputs "
            "(postcodes.parquet, ons_rents.parquet, ppd.parquet)."
        ),
    )
    prep_parser.add_argument(
        "--raw-dir",
        type=Path,
        default=None,
        help=(
            "Optional cache directory for downloaded raw files when using "
            "--*-url without --*-raw."
        ),
    )
    prep_parser.add_argument(
        "--force",
        action="store_true",
        help="Re-download raw files even if destination already exists.",
    )

    prep_parser.add_argument(
        "--ons-raw",
        type=Path,
        default=None,
        help="Local ONS private rent workbook (.xlsx) or CSV (or download target).",
    )
    prep_parser.add_argument(
        "--ons-url",
        type=str,
        default=None,
        help="Optional URL to download ONS private rent workbook or CSV.",
    )
    prep_parser.add_argument(
        "--ons-out",
        type=Path,
        default=None,
        help="Output path for tidy ONS rents Parquet/CSV.",
    )
    prep_parser.add_argument(
        "--ons-sheet",
        type=str,
        default=None,
        help="Optional worksheet name override for ONS .xlsx workbooks.",
    )
    prep_parser.add_argument(
        "--rent-column",
        type=str,
        default=None,
        help="Optional rent column header override for ONS tables.",
    )

    prep_parser.add_argument(
        "--onspd-raw",
        type=Path,
        default=None,
        help="Local ONSPD .zip, .csv, or .parquet (or download target).",
    )
    prep_parser.add_argument(
        "--onspd-url",
        type=str,
        default=None,
        help="Optional URL to download ONSPD archive or CSV.",
    )
    prep_parser.add_argument(
        "--onspd-out",
        type=Path,
        default=None,
        help="Output path for filtered ONSPD postcodes Parquet.",
    )
    prep_parser.add_argument(
        "--bbox",
        type=_parse_bbox_arg,
        default=DEFAULT_LONDON_BBOX,
        help=(
            "WGS84 bounding box MIN_LAT,MIN_LON,MAX_LAT,MAX_LON for ONSPD "
            f"filtering (default: {DEFAULT_LONDON_BBOX.min_lat},"
            f"{DEFAULT_LONDON_BBOX.min_lon},{DEFAULT_LONDON_BBOX.max_lat},"
            f"{DEFAULT_LONDON_BBOX.max_lon})."
        ),
    )

    prep_parser.add_argument(
        "--ppd-raw",
        type=Path,
        default=None,
        help="Local HM Land Registry PPD CSV/Parquet (or download target).",
    )
    prep_parser.add_argument(
        "--ppd-url",
        type=str,
        default=None,
        help="Optional URL to download HM Land Registry PPD CSV.",
    )
    prep_parser.add_argument(
        "--ppd-out",
        type=Path,
        default=None,
        help="Output path for filtered PPD ZSTD Parquet.",
    )
    prep_parser.add_argument(
        "--since-date",
        type=_parse_iso_date,
        default=None,
        help="Optional inclusive minimum PPD transfer date (YYYY-MM-DD).",
    )
    prep_parser.add_argument(
        "--postcodes",
        type=Path,
        default=None,
        help=(
            "Optional prepared ONSPD Parquet/CSV to filter PPD postcodes "
            "(auto-uses --onspd-out when ONSPD is prepared in the same run)."
        ),
    )
    prep_parser.add_argument(
        "--postcode-prefix",
        nargs="+",
        default=None,
        help="Optional UK postcode area/prefix filters for PPD (e.g. SW E KT).",
    )
    prep_parser.set_defaults(handler=_run_rents_prep)
