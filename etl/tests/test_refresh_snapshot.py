"""Unit and integration tests for scripts/refresh_snapshot.py."""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import io
import json
import logging
import os
import re
import struct
import subprocess
import sys
import zipfile
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import replace
from datetime import UTC, date, datetime
from pathlib import Path
from types import ModuleType
from typing import Any
from xml.etree import ElementTree as ET

import h3
import httpx
import polars as pl
import pytest
from boto3.exceptions import Boto3Error, RetriesExceededError, S3UploadFailedError
from botocore.exceptions import BotoCoreError, ClientError
from conftest import NhsFiles, practice_row

from commute_etl import crime as crime_mod
from commute_etl.crime import (
    CrimeSourceError,
    CrimeTable,
    encode_year_month,
    load_crime_inputs,
    serialize_crime_binary,
)
from commute_etl.housing_prep import DownloadResult
from commute_etl.neighbourhood import (
    LONDON_LAD_CODE_TO_NAME,
    NeighbourhoodTable,
    parse_neighbourhood_binary,
    read_neighbourhood_bin,
    serialize_neighbourhood_binary,
)
from commute_etl.r2 import R2Config, R2Store
from commute_etl.rents import RENTS_SCHEMA, write_rents_bin
from commute_etl.snapshot import (
    SNAPSHOT_BINARY_FILES,
    SNAPSHOT_BUSES_FILES,
    SNAPSHOT_BUSES_TIMETABLE_FILE,
    SNAPSHOT_BUSES_WALKS_FILE,
    SNAPSHOT_CRIME_FILE,
    SNAPSHOT_CYCLES_FILE,
    SNAPSHOT_FILES,
    SNAPSHOT_NEIGHBOURHOOD_FILE,
    SNAPSHOT_PLACES_FILE,
    PlannedUpload,
    SnapshotFileInfo,
    SnapshotManifest,
    SnapshotPublishResult,
    TimetableHeader,
    ValidatedSnapshot,
    parse_timetable_binary,
)
from commute_etl.tfl import ARRIVAL_SCHEMA, STATUS_SCHEMA
from commute_etl.walks import WalksTable, write_walks_bin

_SCRIPT_PATH = Path(__file__).resolve().parents[2] / "scripts" / "refresh_snapshot.py"

# Ofcom's columns for the shares that can get gigabit, 100 Mbps and 30 Mbps.
_OFCOM_SHARES = (
    "Gigabit availability (% premises),"
    "UFBB (100Mbit/s) availability (% premises),"
    "SFBB availability (% premises)"
)


def _load_refresh_module() -> ModuleType:
    """Load scripts/refresh_snapshot.py as a module for testing."""
    module_name = "refresh_snapshot"
    if module_name in sys.modules:
        return sys.modules[module_name]
    spec = importlib.util.spec_from_file_location(module_name, _SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


rs: Any = _load_refresh_module()

_ALL_WEEK = (
    "<RegularDayType><DaysOfWeek><MondayToSunday/></DaysOfWeek></RegularDayType>"
)
_WEEKDAYS_ONLY = (
    "<RegularDayType><DaysOfWeek><MondayToFriday/></DaysOfWeek></RegularDayType>"
)
_VICTORIA_STOPS = (
    ("9400ZZLUKSX5", "King's Cross St. Pancras Underground Station", 530300, 183000),
    ("9400ZZLUEUS3", "Euston Underground Station", 529600, 182700),
    ("9400ZZLUVIC4", "Victoria Underground Station", 528900, 179100),
)
_DLR_STOPS = (
    ("9400ZZDLBNK1", "Bank DLR Station", 532800, 181100),
    ("9400ZZDLSHA1", "Shadwell DLR Station", 535100, 181000),
    ("9400ZZDLCAN1", "Canary Wharf DLR Station", 537600, 180300),
)
_WNC_STOPS = (
    ("9400ZZLUWLO1", "Waterloo Underground Station", 531200, 179800),
    ("9400ZZLUBNK1", "Bank Underground Station", 532700, 181100),
    ("9400ZZLUWLO2", "Waterloo Underground Station", 531200, 179800),
)


class FakeS3Client:
    """In-memory S3 client double for listing, uploads, downloads, and deletes."""

    def __init__(self, initial: Mapping[str, bytes] | None = None) -> None:
        self.objects: dict[tuple[str, str], bytes] = {}
        self.extra_args_by_key: dict[tuple[str, str], dict[str, Any] | None] = {}
        self.upload_log: list[tuple[str, dict[str, Any] | None]] = []
        self.list_prefixes: list[str] = []
        if initial:
            for key, payload in initial.items():
                self.objects[("test-bucket", key)] = payload

    def upload_file(
        self,
        Filename: str,
        Bucket: str,
        Key: str,
        ExtraArgs: Mapping[str, Any] | None = None,
    ) -> None:
        """Record uploaded object bytes and metadata."""
        self.objects[(Bucket, Key)] = Path(Filename).read_bytes()
        extra = dict(ExtraArgs) if ExtraArgs is not None else None
        self.extra_args_by_key[(Bucket, Key)] = extra
        self.upload_log.append((Key, extra))

    def download_file(self, Bucket: str, Key: str, Filename: str) -> None:
        """Write stored bytes to Filename."""
        Path(Filename).write_bytes(self.objects[(Bucket, Key)])

    def list_objects_v2(self, **kwargs: Any) -> Mapping[str, Any]:
        """Return all stored keys matching Bucket and Prefix."""
        bucket = kwargs["Bucket"]
        prefix = kwargs.get("Prefix", "")
        self.list_prefixes.append(prefix)
        matching = sorted(
            key
            for (obj_bucket, key) in self.objects
            if obj_bucket == bucket and key.startswith(prefix)
        )
        return {
            "Contents": [{"Key": key} for key in matching],
            "IsTruncated": False,
        }

    def head_object(self, *, Bucket: str, Key: str) -> Mapping[str, Any]:
        """Return stored object byte length and ContentEncoding."""
        response: dict[str, Any] = {"ContentLength": len(self.objects[(Bucket, Key)])}
        extra = self.extra_args_by_key.get((Bucket, Key))
        if extra and "ContentEncoding" in extra:
            response["ContentEncoding"] = extra["ContentEncoding"]
        return response

    def delete_objects(
        self, *, Bucket: str, Delete: Mapping[str, Any]
    ) -> Mapping[str, Any]:
        """Remove deleted keys from the fake bucket."""
        keys = [item["Key"] for item in Delete["Objects"]]
        for key in keys:
            self.objects.pop((Bucket, key), None)
        return {}


def _make_store(
    initial: Mapping[str, bytes] | None = None,
) -> tuple[R2Store, FakeS3Client]:
    """Create an R2Store backed by an in-memory FakeS3Client."""
    client = FakeS3Client(initial=initial)
    config = R2Config(
        endpoint_url="https://example.r2.cloudflarestorage.com",
        bucket="test-bucket",
        access_key_id="key",
        secret_access_key="secret",
    )
    return R2Store(config, client=client), client


def _txc_document(
    *,
    code: str = "1-VIC",
    line: str = "Victoria",
    stops: tuple[tuple[str, str, int, int], ...] = _VICTORIA_STOPS,
    profile: str = _ALL_WEEK,
    start: str = "2026-12-01",
    end: str = "2027-03-31",
    departure: str = "08:00:00",
    journey_code: str = "VJ1",
    include_journey: bool = True,
) -> str:
    """Build a minimal valid TransXChange XML document."""
    points = "".join(
        f"<StopPoint><AtcoCode>{stop}</AtcoCode>"
        f"<Descriptor><CommonName>{name}</CommonName></Descriptor>"
        f"<Place><Location><Easting>{x}</Easting>"
        f"<Northing>{y}</Northing></Location></Place></StopPoint>"
        for stop, name, x, y in stops
    )
    a, b, c = (stop[0] for stop in stops)
    journeys = (
        f"<VehicleJourney><VehicleJourneyCode>{journey_code}</VehicleJourneyCode>"
        f"<JourneyPatternRef>JP_{code}</JourneyPatternRef>"
        f"<DepartureTime>{departure}</DepartureTime></VehicleJourney>"
        if include_journey
        else ""
    )
    return f"""<?xml version="1.0" encoding="utf-8"?>
<TransXChange xmlns="http://www.transxchange.org.uk/">
<StopPoints>{points}</StopPoints>
<JourneyPatternSections><JourneyPatternSection id="S1">
<JourneyPatternTimingLink><From><StopPointRef>{a}</StopPointRef></From>
<To><StopPointRef>{b}</StopPointRef></To><RunTime>PT2M</RunTime>
</JourneyPatternTimingLink>
<JourneyPatternTimingLink><From><StopPointRef>{b}</StopPointRef></From>
<To><StopPointRef>{c}</StopPointRef></To><RunTime>PT3M</RunTime>
</JourneyPatternTimingLink></JourneyPatternSection></JourneyPatternSections>
<Services><Service><ServiceCode>{code}</ServiceCode>
<Lines><Line><LineName>{line}</LineName></Line></Lines>
<OperatingPeriod><StartDate>{start}</StartDate><EndDate>{end}</EndDate>
</OperatingPeriod><OperatingProfile>{profile}</OperatingProfile>
<StandardService><JourneyPattern id="JP_{code}">
<JourneyPatternSectionRefs>S1</JourneyPatternSectionRefs></JourneyPattern>
</StandardService></Service></Services>
<VehicleJourneys>{journeys}</VehicleJourneys>
</TransXChange>"""


def _write_tfl_archive(
    path: Path,
    documents: Sequence[tuple[str, str]],
) -> Path:
    """Write a nested TfL-layout timetable zip containing named XML docs."""
    rail_buf = io.BytesIO()
    with zipfile.ZipFile(rail_buf, "w") as inner:
        for filename, xml_text in documents:
            inner.writestr(filename, xml_text)
        inner.writestr("tfl_63-TRM-_-y05-1.xml", "<ignored/>")
    with zipfile.ZipFile(path, "w") as outer:
        outer.writestr("BUS FULL.zip", b"ignored")
        outer.writestr("LULDLRTRAMRIVERCABLE FULL 27122026.zip", rail_buf.getvalue())
    return path


def _write_sample_osm(path: Path) -> Path:
    """Write a small OSM XML with footways near sample Victoria/DLR stops."""
    path.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<osm version="0.6">\n'
        '  <node id="1" lat="51.5315" lon="-0.1235"/>\n'
        '  <node id="2" lat="51.5325" lon="-0.1235"/>\n'
        '  <node id="3" lat="51.5285" lon="-0.1335"/>\n'
        '  <node id="4" lat="51.5295" lon="-0.1335"/>\n'
        '  <node id="5" lat="51.4965" lon="-0.1445"/>\n'
        '  <node id="6" lat="51.4975" lon="-0.1445"/>\n'
        '  <node id="7" lat="51.5133" lon="-0.0886"/>\n'
        '  <node id="8" lat="51.5143" lon="-0.0886"/>\n'
        '  <way id="10"><nd ref="1"/><nd ref="2"/>'
        '<tag k="highway" v="footway"/></way>\n'
        '  <way id="11"><nd ref="3"/><nd ref="4"/>'
        '<tag k="highway" v="footway"/></way>\n'
        '  <way id="12"><nd ref="5"/><nd ref="6"/>'
        '<tag k="highway" v="footway"/></way>\n'
        '  <way id="13"><nd ref="7"/><nd ref="8"/>'
        '<tag k="highway" v="footway"/></way>\n'
        "</osm>\n",
        encoding="utf-8",
    )
    return path


def _parquet_bytes(df: pl.DataFrame) -> bytes:
    """Serialise a Polars DataFrame to Parquet bytes in memory."""
    buf = io.BytesIO()
    df.write_parquet(buf, compression="zstd")
    return buf.getvalue()


def _sample_status_df(
    day: date,
    *,
    extra_col: bool = False,
    count: int = 1,
) -> pl.DataFrame:
    """Build a small TfL line status DataFrame for one UTC day."""
    rows = [
        {
            "polled_at_utc": datetime(
                day.year, day.month, day.day, 8, idx % 60, idx // 60, tzinfo=UTC
            ),
            "line_id": "victoria",
            "line_name": "Victoria",
            "mode_name": "tube",
            "severity_code": 10 if idx % 10 != 0 else 9,
            "severity_desc": "Good Service" if idx % 10 != 0 else "Minor Delays",
            "reason": None,
        }
        for idx in range(count)
    ]
    df = pl.DataFrame(rows, schema=STATUS_SCHEMA)
    if extra_col:
        return df.with_columns(pl.lit("v2").alias("schema_note"))
    return df


def _sample_arrival_df(day: date) -> pl.DataFrame:
    """Build a small TfL arrivals DataFrame for one UTC day."""
    ts = datetime(day.year, day.month, day.day, 8, 15, tzinfo=UTC)
    eta = datetime(day.year, day.month, day.day, 8, 18, tzinfo=UTC)
    return pl.DataFrame(
        [
            {
                "polled_at_utc": ts,
                "hub_key": "kings_cross",
                "stop_point_id": "940GZZLUKSX",
                "line_id": "victoria",
                "mode_name": "tube",
                "direction": "southbound",
                "destination_naptan_id": "940GZZLUVIC",
                "destination_name": "Victoria",
                "platform_name": "Southbound - Platform 1",
                "vehicle_id": "201",
                "expected_arrival_utc": eta,
                "time_to_station_s": 180,
            }
        ],
        schema=ARRIVAL_SCHEMA,
    )


def _sample_rents_bin_bytes(tmp_path: Path) -> bytes:
    """Create a valid 1-hex LCMR v1 rents.bin payload."""
    hex_id = int(h3.latlng_to_cell(51.5315, -0.1235, 9), 16)
    df = pl.DataFrame(
        [
            {
                "hex_h3": hex_id,
                "median_rent_gbp": 2400,
                "median_price_k_gbp": 650,
            }
        ],
        schema=RENTS_SCHEMA,
    )
    path = tmp_path / "fixture_rents.bin"
    write_rents_bin(df, path)
    return path.read_bytes()


def _sample_walks_bin_bytes(tmp_path: Path, num_stations: int = 3) -> bytes:
    """Create a valid minimal LCMW v1 h3_walks.bin payload."""
    hex_id = int(h3.latlng_to_cell(51.5315, -0.1235, 9), 16)
    table = WalksTable(
        hex_h3_indices=(hex_id,),
        station_edge_offsets=(0, 1, *([1] * (num_stations - 1))),
        edge_hex_ids=(0,),
        edge_walk_mins=(4,),
    )
    path = tmp_path / "fixture_walks.bin"
    write_walks_bin(table, path)
    return path.read_bytes()


# ---------------------------------------------------------------------------
# Date selection tests
# ---------------------------------------------------------------------------


def test_select_target_dates_picks_upcoming_tuesday_and_saturday(
    tmp_path: Path,
) -> None:
    """Pick upcoming Tuesday and Saturday inside the archive window."""
    archive = _write_tfl_archive(
        tmp_path / "tfl.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(start="2026-12-01", end="2027-03-31"),
            )
        ],
    )
    # Sunday 2026-12-27 -> Tuesday 2026-12-29, Saturday 2027-01-02.
    weekday, saturday, _ = rs.select_target_dates(archive, today=date(2026, 12, 27))
    assert weekday == date(2026, 12, 29)
    assert saturday == date(2027, 1, 2)


def test_select_target_dates_falls_back_to_most_recent_when_window_ends(
    tmp_path: Path,
) -> None:
    """Fall back to most recent Tuesday/Saturday when window ends early."""
    archive = _write_tfl_archive(
        tmp_path / "tfl.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(start="2026-12-01", end="2026-12-31"),
            )
        ],
    )
    # Wednesday 2026-12-30: upcoming Tue/Sat are in Jan 2027 (outside window).
    weekday, saturday, _ = rs.select_target_dates(archive, today=date(2026, 12, 30))
    assert weekday == date(2026, 12, 29)
    assert saturday == date(2026, 12, 26)


def test_select_target_dates_rejects_a_stored_copy_that_has_ended(
    tmp_path: Path,
) -> None:
    """Accept the last day, then fail even if River Bus carries on."""
    river_bus = _txc_document(code="21-RB1", line="RB1").replace(
        "</OperatingProfile>", "</OperatingProfile><Mode>ferry</Mode>"
    )
    archive = _write_tfl_archive(
        tmp_path / "tfl.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(start="2026-12-01", end="2026-12-31"),
            ),
            ("tfl_21-RB1-_-y05-1.xml", river_bus),
        ],
    )
    weekday, _, _ = rs.select_target_dates(
        archive, today=date(2026, 12, 31), stored_copy=True
    )
    assert weekday == date(2026, 12, 29)
    with pytest.raises(ValueError, match="ended on 2026-12-31"):
        rs.select_target_dates(archive, today=date(2027, 1, 1), stored_copy=True)


def test_select_target_dates_picks_future_window_start(tmp_path: Path) -> None:
    """Pick the first valid Tuesday/Saturday when archive starts in future."""
    archive = _write_tfl_archive(
        tmp_path / "tfl.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(start="2027-01-10", end="2027-02-28"),
            )
        ],
    )
    weekday, saturday, _ = rs.select_target_dates(archive, today=date(2026, 12, 28))
    assert weekday == date(2027, 1, 12)
    assert saturday == date(2027, 1, 16)


def test_select_target_dates_skips_temporary_timetable_conflict(
    tmp_path: Path,
) -> None:
    """Skip dates where two ServiceCodes cover the same line."""
    regular = _txc_document(
        code="1-VIC-REG",
        line="Victoria",
        start="2026-12-01",
        end="2027-03-31",
    )
    temp_overlap = _txc_document(
        code="1-VIC-TMP",
        line="Victoria",
        start="2026-12-29",
        end="2026-12-29",
        journey_code="VJ_TMP",
    )
    archive = _write_tfl_archive(
        tmp_path / "tfl.zip",
        [
            ("tfl_1-VIC-_-y05-1.xml", regular),
            ("tfl_1-VIC-_-y05-2.xml", temp_overlap),
        ],
    )
    # 2026-12-29 conflicts; should advance to Tuesday 2027-01-05.
    weekday, saturday, _ = rs.select_target_dates(archive, today=date(2026, 12, 27))
    assert weekday == date(2027, 1, 5)
    assert saturday == date(2027, 1, 2)


def test_select_target_dates_maximises_active_lines_staggered_periods(
    tmp_path: Path,
) -> None:
    """Prefer a recent date where all lines run over partial future coverage."""
    victoria = _txc_document(
        code="1-VIC",
        line="Victoria",
        stops=_VICTORIA_STOPS,
        start="2026-12-01",
        end="2027-03-31",
    )
    dlr = _txc_document(
        code="25-DLR",
        line="DLR",
        stops=_DLR_STOPS,
        start="2026-12-01",
        end="2027-01-31",
    )
    archive = _write_tfl_archive(
        tmp_path / "tfl.zip",
        [
            ("tfl_1-VIC-_-y05-1.xml", victoria),
            ("tfl_25-DLR-_-y05-1.xml", dlr),
        ],
    )
    # On 2027-02-01, February only has Victoria; January has both Victoria and DLR.
    weekday, saturday, _ = rs.select_target_dates(archive, today=date(2027, 2, 1))
    assert weekday == date(2027, 1, 26)
    assert saturday == date(2027, 1, 30)


def test_select_target_dates_avoids_single_line_engineering_closure(
    tmp_path: Path,
) -> None:
    """Skip an upcoming Saturday where one line has DaysOfNonOperation."""
    victoria = _txc_document(
        code="1-VIC",
        line="Victoria",
        stops=_VICTORIA_STOPS,
        start="2026-12-01",
        end="2027-03-31",
    )
    dlr_closed_jan2 = (
        f"{_ALL_WEEK}"
        "<SpecialDaysOperation><DaysOfNonOperation><DateRange>"
        "<StartDate>2027-01-02</StartDate><EndDate>2027-01-02</EndDate>"
        "</DateRange></DaysOfNonOperation></SpecialDaysOperation>"
    )
    dlr = _txc_document(
        code="25-DLR",
        line="DLR",
        stops=_DLR_STOPS,
        profile=dlr_closed_jan2,
        start="2026-12-01",
        end="2027-03-31",
    )
    archive = _write_tfl_archive(
        tmp_path / "tfl.zip",
        [
            ("tfl_1-VIC-_-y05-1.xml", victoria),
            ("tfl_25-DLR-_-y05-1.xml", dlr),
        ],
    )
    # Saturday 2027-01-02 closes DLR; advance to 2027-01-09 where both lines run.
    weekday, saturday, _ = rs.select_target_dates(archive, today=date(2026, 12, 27))
    assert weekday == date(2026, 12, 29)
    assert saturday == date(2027, 1, 9)


def test_select_target_dates_partial_coverage_saturday_with_weekday_only_line(
    tmp_path: Path,
) -> None:
    """Maximise Saturday-active lines when a Mon-Fri line caps coverage."""
    wnc = _txc_document(
        code="1-WNC",
        line="Waterloo &amp; City",
        stops=_WNC_STOPS,
        profile=_WEEKDAYS_ONLY,
        start="2026-12-01",
        end="2027-03-31",
    )
    victoria = _txc_document(
        code="1-VIC",
        line="Victoria",
        stops=_VICTORIA_STOPS,
        start="2026-12-01",
        end="2027-03-31",
    )
    dlr_closed_jan2 = (
        f"{_ALL_WEEK}"
        "<SpecialDaysOperation><DaysOfNonOperation><DateRange>"
        "<StartDate>2027-01-02</StartDate><EndDate>2027-01-02</EndDate>"
        "</DateRange></DaysOfNonOperation></SpecialDaysOperation>"
    )
    dlr = _txc_document(
        code="25-DLR",
        line="DLR",
        stops=_DLR_STOPS,
        profile=dlr_closed_jan2,
        start="2026-12-01",
        end="2027-03-31",
    )
    archive = _write_tfl_archive(
        tmp_path / "tfl.zip",
        [
            ("tfl_1-WNC-_-y05-1.xml", wnc),
            ("tfl_1-VIC-_-y05-1.xml", victoria),
            ("tfl_25-DLR-_-y05-1.xml", dlr),
        ],
    )
    # 3 total lines, with Waterloo & City closed on Saturday (max 2 active).
    # 2027-01-02 has 1 active line (Victoria); 2027-01-09 has 2 (Vic + DLR).
    weekday, saturday, _ = rs.select_target_dates(archive, today=date(2026, 12, 27))
    assert weekday == date(2026, 12, 29)
    assert saturday == date(2027, 1, 9)


def test_inspect_tfl_archive_ignores_zero_journey_service_documents(
    tmp_path: Path,
) -> None:
    """Treat zero-journey Service docs as inactive, matching ETL parsing."""
    zero_journey_vic = _txc_document(
        code="1-VIC-EMPTY",
        line="Victoria",
        stops=_VICTORIA_STOPS,
        start="2026-12-01",
        end="2027-03-31",
        include_journey=False,
    )
    active_vic = _txc_document(
        code="1-VIC-ACTIVE",
        line="Victoria",
        stops=_VICTORIA_STOPS,
        start="2026-12-01",
        end="2027-03-31",
    )
    archive = _write_tfl_archive(
        tmp_path / "tfl.zip",
        [
            ("tfl_1-VIC-_-y05-1.xml", zero_journey_vic),
            ("tfl_1-VIC-_-y05-2.xml", active_vic),
        ],
    )
    services = rs.inspect_tfl_archive_services(archive)
    by_code = {svc.service_code: svc for svc in services}
    assert by_code["1-VIC-EMPTY"].profiles == ()
    assert len(by_code["1-VIC-ACTIVE"].profiles) == 1

    # Zero-journey document must not cause a same-line conflict on 2026-12-29.
    weekday, saturday, _ = rs.select_target_dates(archive, today=date(2026, 12, 27))
    assert weekday == date(2026, 12, 29)
    assert saturday == date(2027, 1, 2)

    # An archive with only zero-journey services has no active dates.
    empty_only = _write_tfl_archive(
        tmp_path / "empty_only.zip",
        [("tfl_1-VIC-_-y05-1.xml", zero_journey_vic)],
    )
    with pytest.raises(ValueError, match="No valid weekday"):
        rs.select_target_dates(empty_only, today=date(2026, 12, 27))


def test_inspect_tfl_archive_includes_trams_and_river_bus(tmp_path: Path) -> None:
    """Choose dates on which Tram and River Bus timetables also run cleanly."""

    def document(mode: str, line: str, code: str, start: str, end: str) -> str:
        return _txc_document(code=code, line=line, start=start, end=end).replace(
            "</OperatingProfile>", f"</OperatingProfile><Mode>{mode}</Mode>"
        )

    archive = _write_tfl_archive(
        tmp_path / "tfl.zip",
        [
            ("tfl_1-VIC-_-y05-1.xml", _txc_document()),
            (
                "tfl_63-TRM-_-y05-2.xml",
                document("tram", "Tram", "63-TRM", "2027-01-04", "2027-03-31"),
            ),
            (
                "tfl_21-RB1-_-y05-1.xml",
                document("ferry", "RB1", "21-RB1", "2026-12-01", "2027-03-31"),
            ),
            # Overlaps the regular RB1 timetable until 2027-01-13.
            (
                "tfl_21-RB1-_-y05-2.xml",
                document("ferry", "RB1", "21-RB1-TEMP", "2026-12-01", "2027-01-13"),
            ),
        ],
    )
    services = rs.inspect_tfl_archive_services(archive)
    assert {(svc.mode, svc.line) for svc in services} == {
        ("tube", "Victoria"),
        ("tram", "Tram"),
        ("river_bus", "RB1"),
    }
    weekday, saturday, _ = rs.select_target_dates(archive, today=date(2026, 12, 27))
    assert weekday > date(2027, 1, 13)
    assert saturday > date(2027, 1, 13)


@pytest.mark.parametrize("use_overrides", [False, True])
def test_select_target_dates_warns_when_trams_or_river_bus_inactive(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
    use_overrides: bool,
) -> None:
    """Warn about a mode that runs on neither date without failing."""

    def document(mode: str, line: str, code: str, day: str) -> str:
        return _txc_document(code=code, line=line, start=day, end=day).replace(
            "</OperatingProfile>", f"</OperatingProfile><Mode>{mode}</Mode>"
        )

    # Trams run only on the Saturday, while River Bus runs only on a Sunday.
    archive = _write_tfl_archive(
        tmp_path / "tfl.zip",
        [
            ("tfl_1-VIC-_-y05-1.xml", _txc_document()),
            (
                "tfl_63-TRM-_-y05-2.xml",
                document("tram", "Tram", "63-TRM", "2027-01-02"),
            ),
            (
                "tfl_21-RB1-_-y05-1.xml",
                document("ferry", "RB1", "21-RB1", "2026-12-27"),
            ),
        ],
    )
    expected = (date(2026, 12, 29), date(2027, 1, 2))
    with caplog.at_level("WARNING"):
        chosen = rs.select_target_dates(
            archive,
            today=date(2026, 12, 27),
            weekday_override=expected[0] if use_overrides else None,
            saturday_override=expected[1] if use_overrides else None,
        )
    assert chosen == (*expected, frozenset())
    assert [record.message for record in caplog.records] == [
        "No active River Bus service on 2026-12-29 or 2027-01-02; "
        "the snapshot will omit it."
    ]


def _optional_mode_document(
    mode: str,
    line: str,
    code: str,
    start: str = "2026-12-01",
    end: str = "2027-03-31",
) -> str:
    """Build a Tram or River Bus timetable that runs all season by default."""
    return _txc_document(code=code, line=line, start=start, end=end).replace(
        "</OperatingProfile>", f"</OperatingProfile><Mode>{mode}</Mode>"
    )


@pytest.mark.parametrize(
    ("overlapping", "warned"),
    [
        ({"tram"}, "Trams"),
        ({"river_bus"}, "River Bus"),
        ({"tram", "river_bus"}, "Trams and River Bus"),
    ],
)
def test_select_target_dates_skips_only_optional_modes_that_always_overlap(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
    overlapping: set[str],
    warned: str,
) -> None:
    """Leave out a mode whose timetables overlap on every date."""
    documents = [
        ("tfl_1-VIC-_-y05-1.xml", _txc_document()),
        (
            "tfl_63-TRM-_-y05-2.xml",
            _optional_mode_document("tram", "Tram", "63-TRM"),
        ),
        (
            "tfl_21-RB1-_-y05-1.xml",
            _optional_mode_document("ferry", "RB1", "21-RB1"),
        ),
    ]
    if "tram" in overlapping:
        documents.append(
            (
                "tfl_63-TRM-_-y05-3.xml",
                _optional_mode_document("tram", "Tram", "63-TRM-TEMP"),
            )
        )
    if "river_bus" in overlapping:
        documents.append(
            (
                "tfl_21-RB1-_-y05-2.xml",
                _optional_mode_document("ferry", "RB1", "21-RB1-TEMP"),
            )
        )
    archive = _write_tfl_archive(tmp_path / "tfl.zip", documents)

    with caplog.at_level("WARNING"):
        chosen = rs.select_target_dates(archive, today=date(2026, 12, 27))

    assert chosen == (date(2026, 12, 29), date(2027, 1, 2), overlapping)
    assert [record.message for record in caplog.records] == [
        f"Leaving {warned} out of the snapshot, because timetables would "
        "otherwise overlap on every weekday or every Saturday."
    ]


def test_select_target_dates_leaves_out_trams_overlapping_on_saturdays(
    tmp_path: Path,
) -> None:
    """Leave a mode out of both dates when only its Saturdays overlap."""
    extra_saturdays = _optional_mode_document("tram", "Tram", "63-TRM-SAT").replace(
        "<MondayToSunday/>", "<Saturday/>"
    )
    archive = _write_tfl_archive(
        tmp_path / "tfl.zip",
        [
            ("tfl_1-VIC-_-y05-1.xml", _txc_document()),
            (
                "tfl_63-TRM-_-y05-2.xml",
                _optional_mode_document("tram", "Tram", "63-TRM"),
            ),
            ("tfl_63-TRM-_-y05-3.xml", extra_saturdays),
        ],
    )
    chosen = rs.select_target_dates(archive, today=date(2026, 12, 27))
    assert chosen == (date(2026, 12, 29), date(2027, 1, 2), {"tram"})


def test_select_target_dates_leaves_out_river_bus_before_trams(
    tmp_path: Path,
) -> None:
    """Keep Trams when leaving out either mode alone would free a date."""
    archive = _write_tfl_archive(
        tmp_path / "tfl.zip",
        [
            ("tfl_1-VIC-_-y05-1.xml", _txc_document()),
            (
                "tfl_63-TRM-_-y05-2.xml",
                _optional_mode_document("tram", "Tram", "63-TRM"),
            ),
            (
                "tfl_63-TRM-_-y05-3.xml",
                _optional_mode_document(
                    "tram", "Tram", "63-TRM-TEMP", end="2027-01-31"
                ),
            ),
            (
                "tfl_21-RB1-_-y05-1.xml",
                _optional_mode_document("ferry", "RB1", "21-RB1"),
            ),
            (
                "tfl_21-RB1-_-y05-2.xml",
                _optional_mode_document(
                    "ferry", "RB1", "21-RB1-TEMP", start="2027-02-01"
                ),
            ),
        ],
    )
    chosen = rs.select_target_dates(archive, today=date(2026, 12, 27))
    assert chosen == (date(2027, 2, 2), date(2027, 2, 6), {"river_bus"})


def test_select_target_dates_prefers_tube_lines_over_river_bus(
    tmp_path: Path,
) -> None:
    """Choose dates with every Tube line even if that loses River Bus routes."""

    def river_bus(line: str) -> str:
        return _txc_document(code=f"21-{line}", line=line, end="2027-01-05").replace(
            "</OperatingProfile>", "</OperatingProfile><Mode>ferry</Mode>"
        )

    archive = _write_tfl_archive(
        tmp_path / "tfl.zip",
        [
            ("tfl_1-VIC-_-y05-1.xml", _txc_document()),
            (
                "tfl_1-CEN-_-y05-1.xml",
                _txc_document(code="1-CEN", line="Central", start="2027-01-06"),
            ),
            ("tfl_21-RB1-_-y05-1.xml", river_bus("RB1")),
            ("tfl_21-RB2-_-y05-1.xml", river_bus("RB2")),
        ],
    )
    weekday, saturday, _ = rs.select_target_dates(archive, today=date(2026, 12, 27))
    assert (weekday, saturday) == (date(2027, 1, 12), date(2027, 1, 9))


def test_select_target_dates_fails_when_tube_always_overlaps(
    tmp_path: Path,
) -> None:
    """Never leave out a Tube line whose timetables overlap on every date."""
    archive = _write_tfl_archive(
        tmp_path / "tfl.zip",
        [
            ("tfl_1-VIC-_-y05-1.xml", _txc_document()),
            ("tfl_1-VIC-_-y05-2.xml", _txc_document(code="1-VIC-TEMP")),
            (
                "tfl_63-TRM-_-y05-2.xml",
                _optional_mode_document("tram", "Tram", "63-TRM"),
            ),
            # Runs after the Tube timetables end, so only River Bus is free.
            (
                "tfl_21-RB1-_-y05-1.xml",
                _optional_mode_document("ferry", "RB1", "21-RB1", end="2027-12-20"),
            ),
        ],
    )
    # Expect the first error, which covers every mode's dates.
    with pytest.raises(
        ValueError, match=r"No valid weekday .*2026-12-01\.\.2027-12-20"
    ):
        rs.select_target_dates(archive, today=date(2026, 12, 27))


@pytest.mark.parametrize(
    ("overlapping", "route_modes"),
    [
        # Route modes are 0 for Tube, 6 for Tram and 7 for River Bus.
        (("tram", "Tram", "63-TRM"), (0, 7)),
        (("ferry", "RB1", "21-RB1"), (0, 6)),
    ],
    ids=["tram", "river-bus"],
)
def test_refresh_snapshot_builds_without_always_overlapping_mode(
    tmp_path: Path,
    overlapping: tuple[str, str, str],
    route_modes: tuple[int, ...],
) -> None:
    """Leave only the overlapping Tram or River Bus out of the snapshot."""
    mode, line, code = overlapping
    result = rs.refresh_snapshot(
        out_dir=tmp_path / "out",
        tfl_archive_path=_write_tfl_archive(
            tmp_path / "timetables.zip",
            [
                ("tfl_1-VIC-_-y05-1.xml", _txc_document()),
                (
                    "tfl_63-TRM-_-y05-2.xml",
                    _optional_mode_document("tram", "Tram", "63-TRM"),
                ),
                (
                    "tfl_21-RB1-_-y05-1.xml",
                    _optional_mode_document("ferry", "RB1", "21-RB1"),
                ),
                (
                    f"tfl_{code}-_-y05-3.xml",
                    _optional_mode_document(mode, line, f"{code}-TEMP"),
                ),
            ],
        ),
        osm_path=_write_sample_osm(tmp_path / "london.osm"),
        lookback_days=0,
        dry_run=True,
        today=date(2026, 12, 27),
    )
    header = parse_timetable_binary((tmp_path / "out" / "timetable.bin").read_bytes())
    assert header.route_modes == route_modes
    assert result.weekday == date(2026, 12, 29)


def test_select_target_dates_caps_far_future_end_dates(
    tmp_path: Path,
) -> None:
    """Bound candidate search when a service advertises a far-future EndDate."""
    victoria = _txc_document(
        code="1-VIC",
        line="Victoria",
        stops=_VICTORIA_STOPS,
        start="2026-12-01",
        end="2099-12-31",
    )
    dlr = _txc_document(
        code="25-DLR",
        line="DLR",
        stops=_DLR_STOPS,
        start="2026-12-01",
        end="2027-01-31",
    )
    archive = _write_tfl_archive(
        tmp_path / "tfl.zip",
        [
            ("tfl_1-VIC-_-y05-1.xml", victoria),
            ("tfl_25-DLR-_-y05-1.xml", dlr),
        ],
    )
    weekday, saturday, _ = rs.select_target_dates(archive, today=date(2027, 2, 1))
    assert weekday == date(2027, 1, 26)
    assert saturday == date(2027, 1, 30)


def test_select_target_dates_honours_and_validates_overrides(
    tmp_path: Path,
) -> None:
    """Honour explicit CLI date overrides and reject wrong weekdays."""
    archive = _write_tfl_archive(
        tmp_path / "tfl.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(start="2026-12-01", end="2027-03-31"),
            )
        ],
    )
    weekday, saturday, _ = rs.select_target_dates(
        archive,
        today=date(2026, 12, 27),
        weekday_override=date(2027, 1, 13),
        saturday_override=date(2027, 1, 16),
    )
    assert weekday == date(2027, 1, 13)
    assert saturday == date(2027, 1, 16)

    with pytest.raises(ValueError, match="Monday to Friday"):
        rs.select_target_dates(archive, weekday_override=date(2027, 1, 2))
    with pytest.raises(ValueError, match="not a Saturday"):
        rs.select_target_dates(archive, saturday_override=date(2027, 1, 3))


def test_select_target_dates_errors_when_no_saturday_in_archive(
    tmp_path: Path,
) -> None:
    """Raise ValueError when the archive has no Saturday service."""
    archive = _write_tfl_archive(
        tmp_path / "tfl.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(
                    start="2026-12-01",
                    end="2026-12-31",
                    profile=_WEEKDAYS_ONLY,
                ),
            )
        ],
    )
    with pytest.raises(ValueError, match="No valid Saturday"):
        rs.select_target_dates(archive, today=date(2026, 12, 27))


def test_profile_runs_on_special_days_and_unknown_tag() -> None:
    """Verify SpecialDaysOperation precedence and unknown DaysOfWeek errors."""
    ns = "http://www.transxchange.org.uk/"

    # DaysOfNonOperation excludes a date that RegularDayType would include.
    closed_profile = ET.fromstring(
        f'<OperatingProfile xmlns="{ns}">'
        f"{_ALL_WEEK}"
        "<SpecialDaysOperation><DaysOfNonOperation><DateRange>"
        "<StartDate>2027-01-02</StartDate><EndDate>2027-01-02</EndDate>"
        "</DateRange></DaysOfNonOperation></SpecialDaysOperation>"
        "</OperatingProfile>"
    )
    assert rs._profile_runs_on(closed_profile, date(2027, 1, 2)) is False
    assert rs._profile_runs_on(closed_profile, date(2027, 1, 9)) is True

    # DaysOfOperation enables a date outside RegularDayType.
    special_open = ET.fromstring(
        f'<OperatingProfile xmlns="{ns}">'
        f"{_WEEKDAYS_ONLY}"
        "<SpecialDaysOperation><DaysOfOperation><DateRange>"
        "<StartDate>2027-01-02</StartDate><EndDate>2027-01-02</EndDate>"
        "</DateRange></DaysOfOperation></SpecialDaysOperation>"
        "</OperatingProfile>"
    )
    assert rs._profile_runs_on(special_open, date(2027, 1, 2)) is True
    assert rs._profile_runs_on(special_open, date(2027, 1, 9)) is False

    # DaysOfNonOperation takes precedence over DaysOfOperation on the same date.
    conflicting_special = ET.fromstring(
        f'<OperatingProfile xmlns="{ns}">'
        f"{_WEEKDAYS_ONLY}"
        "<SpecialDaysOperation>"
        "<DaysOfNonOperation><DateRange>"
        "<StartDate>2027-01-02</StartDate><EndDate>2027-01-02</EndDate>"
        "</DateRange></DaysOfNonOperation>"
        "<DaysOfOperation><DateRange>"
        "<StartDate>2027-01-02</StartDate><EndDate>2027-01-02</EndDate>"
        "</DateRange></DaysOfOperation>"
        "</SpecialDaysOperation>"
        "</OperatingProfile>"
    )
    assert rs._profile_runs_on(conflicting_special, date(2027, 1, 2)) is False

    # Unknown DaysOfWeek tags raise ValueError matching transxchange._runs_on.
    unknown_tag = ET.fromstring(
        f'<OperatingProfile xmlns="{ns}">'
        "<RegularDayType><DaysOfWeek><NotARealDay/></DaysOfWeek></RegularDayType>"
        "</OperatingProfile>"
    )
    with pytest.raises(ValueError, match="Unsupported TransXChange day type"):
        rs._profile_runs_on(unknown_tag, date(2027, 1, 5))


# ---------------------------------------------------------------------------
# Download & caching tests
# ---------------------------------------------------------------------------


def test_download_file_streams_retries_and_writes_atomically(
    tmp_path: Path,
) -> None:
    """Retry on 503 and 429 with Retry-After using a browser User-Agent."""
    seen_headers: list[str] = []
    attempts = 0
    sleeps: list[float] = []

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        seen_headers.append(request.headers.get("User-Agent", ""))
        if attempts == 1:
            return httpx.Response(503, content=b"unavailable")
        if attempts == 2:
            return httpx.Response(429, headers={"Retry-After": "2"}, content=b"slow")
        return httpx.Response(200, content=b"zip-payload-bytes")

    dest = tmp_path / "downloads" / "timetables.zip"
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        result = rs.download_file(
            "https://example.test/timetables.zip",
            dest,
            client=client,
            base_backoff_s=0.5,
            sleep=sleeps.append,
            jitter=lambda d: d,
        )

    assert result == dest
    assert dest.read_bytes() == b"zip-payload-bytes"
    assert attempts == 3
    assert sleeps == [0.5, 2.0]
    assert all("Mozilla/5.0" in ua for ua in seen_headers)
    # Atomic rename leaves no stray temp files behind.
    assert list(dest.parent.iterdir()) == [dest]


def test_download_file_retries_transport_error_and_cleans_partial_temp(
    tmp_path: Path,
) -> None:
    """Clean up temp files on mid-stream TransportError and retry."""

    class FlakyStream(httpx.SyncByteStream):
        def __iter__(self) -> Iterator[bytes]:
            yield b"partial"
            raise httpx.ReadError("connection dropped")

    attempts = 0
    sleeps: list[float] = []

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            return httpx.Response(200, stream=FlakyStream())
        return httpx.Response(200, content=b"complete-payload")

    dest = tmp_path / "archive.zip"
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        rs.download_file(
            "https://example.test/archive.zip",
            dest,
            client=client,
            base_backoff_s=0.25,
            sleep=sleeps.append,
            jitter=lambda d: d,
        )

    assert dest.read_bytes() == b"complete-payload"
    assert attempts == 2
    assert sleeps == [0.25]
    assert list(tmp_path.iterdir()) == [dest]


def test_download_file_fails_immediately_on_404_and_rejects_empty(
    tmp_path: Path,
) -> None:
    """Fail immediately on 404 and reject 0-byte response bodies."""
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if request.url.path == "/missing":
            return httpx.Response(404)
        return httpx.Response(200, content=b"")

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(httpx.HTTPStatusError):
            rs.download_file(
                "https://example.test/missing",
                tmp_path / "missing.zip",
                client=client,
                sleep=lambda _: None,
            )
        assert calls == 1

        with pytest.raises(RuntimeError, match="empty response"):
            rs.download_file(
                "https://example.test/empty",
                tmp_path / "empty.zip",
                client=client,
                sleep=lambda _: None,
            )
    assert list(tmp_path.iterdir()) == []


def test_download_file_http_date_retry_after_and_retry_exhaustion(
    tmp_path: Path,
) -> None:
    """Honour HTTP-date Retry-After and raise after exhausting retries."""
    fixed_now = datetime(2026, 12, 28, 0, 0, 0, tzinfo=UTC)
    http_date = "Mon, 28 Dec 2026 00:00:05 GMT"

    # 1. HTTP-date Retry-After sleeps for the parsed delta.
    date_attempts = 0
    date_sleeps: list[float] = []

    def http_date_handler(_request: httpx.Request) -> httpx.Response:
        nonlocal date_attempts
        date_attempts += 1
        if date_attempts == 1:
            return httpx.Response(429, headers={"Retry-After": http_date})
        return httpx.Response(200, content=b"ok-after-date")

    dest_date = tmp_path / "date_retry.bin"
    with httpx.Client(transport=httpx.MockTransport(http_date_handler)) as client:
        rs.download_file(
            "https://example.test/date-retry",
            dest_date,
            client=client,
            sleep=date_sleeps.append,
            jitter=lambda d: d,
            now=lambda: fixed_now,
        )
    assert dest_date.read_bytes() == b"ok-after-date"
    assert date_sleeps == [5.0]

    # 2. Retryable HTTP status exhaustion raises HTTPStatusError after max_retries.
    status_attempts = 0
    status_sleeps: list[float] = []

    def always_503(_request: httpx.Request) -> httpx.Response:
        nonlocal status_attempts
        status_attempts += 1
        return httpx.Response(503, content=b"down")

    with (
        httpx.Client(transport=httpx.MockTransport(always_503)) as client,
        pytest.raises(httpx.HTTPStatusError),
    ):
        rs.download_file(
            "https://example.test/always-503",
            tmp_path / "exhausted_status.bin",
            client=client,
            max_retries=2,
            base_backoff_s=0.5,
            sleep=status_sleeps.append,
            jitter=lambda d: d,
        )
    assert status_attempts == 3
    assert status_sleeps == [0.5, 1.0]
    assert not (tmp_path / "exhausted_status.bin").exists()

    # 3. TransportError exhaustion raises after max_retries and leaves no files.
    transport_attempts = 0
    transport_sleeps: list[float] = []

    def always_disconnect(_request: httpx.Request) -> httpx.Response:
        nonlocal transport_attempts
        transport_attempts += 1
        raise httpx.ConnectError("network reset")

    with (
        httpx.Client(transport=httpx.MockTransport(always_disconnect)) as client,
        pytest.raises(httpx.ConnectError),
    ):
        rs.download_file(
            "https://example.test/disconnect",
            tmp_path / "exhausted_transport.bin",
            client=client,
            max_retries=2,
            base_backoff_s=0.25,
            sleep=transport_sleeps.append,
            jitter=lambda d: d,
        )
    assert transport_attempts == 3
    assert transport_sleeps == [0.25, 0.5]
    assert not (tmp_path / "exhausted_transport.bin").exists()


def test_download_file_delegates_to_housing_prep(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Delegate streaming download to commute_etl.housing_prep.download_file."""
    recorded: dict[str, Any] = {}

    def fake_housing_download(
        url: str,
        dest: Path,
        **kwargs: Any,
    ) -> DownloadResult:
        recorded["url"] = url
        recorded["dest"] = dest
        recorded["kwargs"] = kwargs
        dest.write_bytes(b"delegated")
        return DownloadResult(
            url=url,
            path=dest,
            bytes_written=len(b"delegated"),
            skipped=False,
        )

    monkeypatch.setattr(rs, "_housing_download_file", fake_housing_download)
    dest = tmp_path / "delegated.bin"
    result = rs.download_file("https://example.test/file.bin", dest, max_retries=1)
    assert result == dest
    assert recorded["url"] == "https://example.test/file.bin"
    assert recorded["dest"] == dest
    assert recorded["kwargs"]["force"] is True
    assert recorded["kwargs"]["max_retries"] == 1


def _minimal_valid_zip_bytes(
    entry_name: str = "dummy.txt", data: bytes = b"ok"
) -> bytes:
    """Build a small valid ZIP archive in memory."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as archive:
        archive.writestr(entry_name, data)
    return buf.getvalue()


def test_resolve_tfl_archive_caching_and_local_modes(tmp_path: Path) -> None:
    """Verify local file, cache hit, cache miss, and staging download."""
    local_file = tmp_path / "local.zip"
    local_file.write_bytes(_minimal_valid_zip_bytes("local.xml", b"<TransXChange/>"))
    resolved, label = rs.resolve_tfl_archive(
        archive_path=local_file,
        archive_cache_path=None,
        archive_url="https://example.test/tfl.zip",
        staging_dir=tmp_path / "stage",
    )
    assert resolved == local_file
    assert label == "local:local.zip"

    downloads = 0
    valid_zip = _minimal_valid_zip_bytes("tfl.xml", b"<TransXChange/>")

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal downloads
        downloads += 1
        return httpx.Response(200, content=valid_zip)

    cache_file = tmp_path / "cache" / "tfl.zip"
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        # First call: cache miss downloads and validates into cache_file.
        p1, l1 = rs.resolve_tfl_archive(
            archive_path=None,
            archive_cache_path=cache_file,
            archive_url="https://example.test/tfl.zip",
            staging_dir=tmp_path / "stage",
            client=client,
        )
        assert p1 == cache_file
        assert l1 == "url:tfl.zip"
        assert downloads == 1
        assert list(cache_file.parent.iterdir()) == [cache_file]

        # Second call: cache hit avoids network.
        p2, l2 = rs.resolve_tfl_archive(
            archive_path=None,
            archive_cache_path=cache_file,
            archive_url="https://example.test/tfl.zip",
            staging_dir=tmp_path / "stage",
            client=client,
        )
        assert p2 == cache_file
        assert l2 == "cached:tfl.zip"
        assert downloads == 1


# ---------------------------------------------------------------------------
# R2 daily Parquet pull & concatenation tests
# ---------------------------------------------------------------------------


def test_pull_tfl_daily_parquets_filters_window_and_concatenates(
    tmp_path: Path,
) -> None:
    """Pull in-window daily Parquets and merge with diagonal_relaxed."""
    old_day = date(2026, 11, 1)
    day1 = date(2026, 12, 20)
    day2 = date(2026, 12, 26)
    future_day = date(2027, 1, 5)

    initial = {
        f"tfl/daily/statuses/dt={old_day.isoformat()}/data.parquet": _parquet_bytes(
            _sample_status_df(old_day)
        ),
        f"tfl/daily/statuses/dt={day1.isoformat()}/data.parquet": _parquet_bytes(
            _sample_status_df(day1)
        ),
        f"tfl/daily/statuses/dt={day2.isoformat()}/data.parquet": _parquet_bytes(
            _sample_status_df(day2, extra_col=True)
        ),
        f"tfl/daily/statuses/dt={future_day.isoformat()}/data.parquet": _parquet_bytes(
            _sample_status_df(future_day)
        ),
        "tfl/daily/statuses/not-a-date/data.parquet": b"ignored",
        f"tfl/daily/arrivals/dt={day2.isoformat()}/data.parquet": _parquet_bytes(
            _sample_arrival_df(day2)
        ),
    }
    store, client = _make_store(initial)

    result = rs.pull_tfl_daily_parquets(
        store,
        staging_dir=tmp_path,
        reference_date=date(2026, 12, 27),
        lookback_days=28,
    )

    assert client.list_prefixes == ["tfl/daily/statuses/", "tfl/daily/arrivals/"]
    assert result.status_files == 2
    assert result.status_rows == 2
    assert result.arrival_files == 1
    assert result.arrival_rows == 1
    assert result.dates == (day1, day2)
    assert result.statuses_path is not None and result.statuses_path.is_file()
    assert result.arrivals_path is not None and result.arrivals_path.is_file()

    merged_statuses = pl.read_parquet(result.statuses_path)
    assert merged_statuses.height == 2
    assert "schema_note" in merged_statuses.columns
    assert merged_statuses["schema_note"].to_list() == [None, "v2"]


def test_pull_tfl_daily_parquets_skips_gracefully_when_empty_or_zero_lookback(
    tmp_path: Path,
) -> None:
    """Handle day-1 empty R2 buckets and lookback_days=0 gracefully."""
    store, client = _make_store()
    empty_res = rs.pull_tfl_daily_parquets(
        store,
        staging_dir=tmp_path,
        reference_date=date(2026, 12, 27),
        lookback_days=28,
    )
    assert empty_res.statuses_path is None
    assert empty_res.arrivals_path is None
    assert empty_res.dates == ()
    assert len(client.list_prefixes) == 2

    client.list_prefixes.clear()
    zero_res = rs.pull_tfl_daily_parquets(
        store,
        staging_dir=tmp_path,
        reference_date=date(2026, 12, 27),
        lookback_days=0,
    )
    assert zero_res.statuses_path is None
    assert client.list_prefixes == []


# ---------------------------------------------------------------------------
# Walks & rents resolution tests
# ---------------------------------------------------------------------------


def test_parse_r2_spec_variants() -> None:
    """Parse 'r2', 'r2://<key>', empty 'r2://', and local path specifiers."""
    assert rs._parse_r2_spec("r2", default_key="snapshots/latest/rents.bin") == (
        "snapshots/latest/rents.bin"
    )
    assert (
        rs._parse_r2_spec(
            "r2://custom/path/rents.bin",
            default_key="snapshots/latest/rents.bin",
        )
        == "custom/path/rents.bin"
    )
    assert (
        rs._parse_r2_spec(
            "r2:///trimmed/rents.bin/",
            default_key="snapshots/latest/rents.bin",
        )
        == "trimmed/rents.bin"
    )
    assert (
        rs._parse_r2_spec(
            "/tmp/local_rents.bin",
            default_key="snapshots/latest/rents.bin",
        )
        is None
    )
    with pytest.raises(ValueError, match="missing key"):
        rs._parse_r2_spec("r2://", default_key="snapshots/latest/rents.bin")
    with pytest.raises(ValueError, match="missing key"):
        rs._parse_r2_spec("r2:///", default_key="snapshots/latest/rents.bin")


def test_resolve_walks_input_rejects_r2_and_handles_local_or_osm(
    tmp_path: Path,
) -> None:
    """Reject R2 walks reuse while supporting local walks file and OSM."""
    for bad_spec in ("r2", "r2://snapshots/latest/h3_walks.bin", "r2://"):
        with pytest.raises(ValueError, match="disallowed"):
            rs.resolve_walks_input(
                osm_path=None,
                osm_cache_path=None,
                osm_urls=("https://example.test/london.osm.pbf",),
                walks_bin=bad_spec,
                staging_dir=tmp_path / "s_bad",
            )

    local_walks = tmp_path / "local_walks.bin"
    local_walks.write_bytes(_sample_walks_bin_bytes(tmp_path))
    osm_p, walks_p, walks_src = rs.resolve_walks_input(
        osm_path=None,
        osm_cache_path=None,
        osm_urls=("https://example.test/london.osm.pbf",),
        walks_bin=str(local_walks),
        staging_dir=tmp_path / "s_local",
    )
    assert osm_p is None
    assert walks_p == local_walks
    assert walks_src == "local:local_walks.bin"

    with pytest.raises(ValueError, match="Walks binary does not exist"):
        rs.resolve_walks_input(
            osm_path=None,
            osm_cache_path=None,
            osm_urls=("https://example.test/london.osm.pbf",),
            walks_bin=str(tmp_path / "missing_walks.bin"),
            staging_dir=tmp_path / "s_missing",
        )

    osm_cache = tmp_path / "cached.osm.pbf"
    osm_cache.write_bytes(b"fake-pbf")
    osm_p2, walks_p2, walks_src2 = rs.resolve_walks_input(
        osm_path=None,
        osm_cache_path=osm_cache,
        osm_urls=("https://example.test/london.osm.pbf",),
        walks_bin=None,
        staging_dir=tmp_path / "s_osm",
    )
    assert osm_p2 == osm_cache
    assert walks_p2 is None
    assert walks_src2 == "cached:cached.osm.pbf"

    # Removed CLI flags must no longer be accepted by the parser.
    parser = rs.build_parser()
    for removed_flag in ("--reuse-r2-walks", "--rebuild-walks"):
        with pytest.raises(SystemExit) as exc_info:
            parser.parse_args([removed_flag])
        assert exc_info.value.code == 2


def test_resolve_walks_input_osm_local_cache_and_staging_downloads(
    tmp_path: Path,
) -> None:
    """Cover explicit local OSM, cache miss/hit, and staging downloads."""
    local_osm = tmp_path / "local.osm"
    local_osm.write_bytes(b"local-osm")
    osm_p, walks_p, src = rs.resolve_walks_input(
        osm_path=local_osm,
        osm_cache_path=None,
        osm_urls=("https://example.test/greater-london-latest.osm.pbf",),
        walks_bin=None,
        staging_dir=tmp_path / "s_local_osm",
    )
    assert osm_p == local_osm
    assert walks_p is None
    assert src == "local:local.osm"

    with pytest.raises(ValueError, match="OSM file does not exist"):
        rs.resolve_walks_input(
            osm_path=tmp_path / "missing.osm",
            osm_cache_path=None,
            osm_urls=("https://example.test/greater-london-latest.osm.pbf",),
            walks_bin=None,
            staging_dir=tmp_path / "s_missing_osm",
        )

    downloads = 0

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal downloads
        downloads += 1
        return httpx.Response(200, content=b"osm-pbf-bytes")

    cache_file = tmp_path / "cache" / "london.osm.pbf"
    staging_dir = tmp_path / "stage_osm"
    staging_dir.mkdir()
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        # 1. Cache miss downloads into osm_cache_path.
        p1, w1, s1 = rs.resolve_walks_input(
            osm_path=None,
            osm_cache_path=cache_file,
            osm_urls=("https://example.test/greater-london-latest.osm.pbf",),
            walks_bin=None,
            staging_dir=staging_dir,
            client=client,
        )
        assert p1 == cache_file
        assert w1 is None
        assert s1 == "url:greater-london-latest.osm.pbf"
        assert cache_file.read_bytes() == b"osm-pbf-bytes"
        assert downloads == 1

        # 2. Cache hit avoids HTTP.
        p2, w2, s2 = rs.resolve_walks_input(
            osm_path=None,
            osm_cache_path=cache_file,
            osm_urls=("https://example.test/greater-london-latest.osm.pbf",),
            walks_bin=None,
            staging_dir=staging_dir,
            client=client,
        )
        assert p2 == cache_file
        assert w2 is None
        assert s2 == "cached:london.osm.pbf"
        assert downloads == 1

        # 3. No cache path downloads into staging_dir.
        p3, w3, s3 = rs.resolve_walks_input(
            osm_path=None,
            osm_cache_path=None,
            osm_urls=("https://example.test/greater-london-latest.osm.pbf",),
            walks_bin=None,
            staging_dir=staging_dir,
            client=client,
        )
        assert p3 == staging_dir / "greater-london-latest.osm.pbf"
        assert w3 is None
        assert s3 == "url:greater-london-latest.osm.pbf"
        assert p3.read_bytes() == b"osm-pbf-bytes"
        assert downloads == 2


@pytest.mark.parametrize("files", [1, 2])
def test_resolve_walks_input_waits_for_the_street_map_server(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, files: int
) -> None:
    """Keep trying for longer than a minute, whatever the random variation."""
    calls: list[dict[str, Any]] = []

    def download(_url: str, dest_path: Path, **settings: Any) -> Path:
        calls.append(settings)
        dest_path.touch()
        return dest_path

    monkeypatch.setattr(rs, "download_file", download)
    monkeypatch.setattr(rs, "merge_osm_extracts", lambda *_: None)
    rs.resolve_walks_input(
        osm_path=None,
        osm_cache_path=None,
        osm_urls=["https://example.test/map.osm.pbf"] * files,
        walks_bin=None,
        staging_dir=tmp_path,
    )
    assert len(calls) == files
    for call in calls:
        waits = [
            min(call["base_backoff_s"] * 2**attempt, call["max_backoff_s"])
            for attempt in range(call["max_retries"])
        ]
        assert sum(waits) / 2 > 60


def test_several_street_maps_are_joined_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Download every county, then reuse the joined file until it is removed."""
    joined: list[list[str]] = []

    def merge(sources: list[Path], out_path: Path) -> None:
        joined.append([source.read_text() for source in sources])
        out_path.write_text("joined")

    monkeypatch.setattr(rs, "merge_osm_extracts", merge)
    cache_file = tmp_path / "belt.osm.pbf"
    staging_dir = tmp_path / "stage"
    staging_dir.mkdir()
    urls = ("https://example.test/london.osm.pbf", "https://example.test/kent.osm.pbf")

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text=request.url.path)

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        results = [
            rs.resolve_walks_input(
                osm_path=None,
                osm_cache_path=cache_file,
                osm_urls=urls,
                walks_bin=None,
                staging_dir=staging_dir,
                client=client,
            )
            for _ in range(2)
        ]
    assert joined == [["/london.osm.pbf", "/kent.osm.pbf"]]
    assert results == [
        (cache_file, None, "url:london.osm.pbf and 1 more"),
        (cache_file, None, "cached:belt.osm.pbf"),
    ]
    # Free the space for the rest of the build.
    assert list(staging_dir.iterdir()) == []


def test_resolve_rents_input_explicit_r2_local_and_no_reuse(
    tmp_path: Path,
) -> None:
    """Cover explicit local, 'r2', 'r2://<key>', errors, and no-reuse mode."""
    rents_bytes = _sample_rents_bin_bytes(tmp_path)
    custom_bytes = b"custom-rents-payload"
    store, _ = _make_store(
        {
            "snapshots/latest/rents.bin": rents_bytes,
            "custom/rents.bin": custom_bytes,
        }
    )

    # 1. Default reuse preserves snapshots/latest/rents.bin.
    rents_p, rents_src = rs.resolve_rents_input(
        rents_bin=None,
        reuse_r2_rents=True,
        prefix="snapshots",
        staging_dir=tmp_path / "s_default",
        store=store,
    )
    assert rents_p is not None and rents_p.read_bytes() == rents_bytes
    assert rents_src == "r2:snapshots/latest/rents.bin"

    # 2. reuse_r2_rents=False skips R2 lookup even when latest rents exist.
    no_reuse_p, no_reuse_src = rs.resolve_rents_input(
        rents_bin=None,
        reuse_r2_rents=False,
        prefix="snapshots",
        staging_dir=tmp_path / "s_no_reuse",
        store=store,
    )
    assert no_reuse_p is None
    assert no_reuse_src is None

    # 3. Absent rents in R2 falls back cleanly to None.
    empty_store, _ = _make_store()
    rents_none, rents_none_src = rs.resolve_rents_input(
        rents_bin=None,
        reuse_r2_rents=True,
        prefix="snapshots",
        staging_dir=tmp_path / "s_empty",
        store=empty_store,
    )
    assert rents_none is None
    assert rents_none_src is None

    # 4. Explicit 'r2' downloads <prefix>/latest/rents.bin.
    r2_default_p, r2_default_src = rs.resolve_rents_input(
        rents_bin="r2",
        reuse_r2_rents=False,
        prefix="snapshots",
        staging_dir=tmp_path / "s_r2",
        store=store,
    )
    assert r2_default_p is not None and r2_default_p.read_bytes() == rents_bytes
    assert r2_default_src == "r2:snapshots/latest/rents.bin"

    # 5. Explicit 'r2://custom/rents.bin' downloads custom key.
    r2_custom_p, r2_custom_src = rs.resolve_rents_input(
        rents_bin="r2://custom/rents.bin",
        reuse_r2_rents=False,
        prefix="snapshots",
        staging_dir=tmp_path / "s_r2_custom",
        store=store,
    )
    assert r2_custom_p is not None and r2_custom_p.read_bytes() == custom_bytes
    assert r2_custom_src == "r2:custom/rents.bin"

    # 6. Explicit local file succeeds; missing local file fails.
    local_rents = tmp_path / "local_rents.bin"
    local_rents.write_bytes(rents_bytes)
    local_p, local_src = rs.resolve_rents_input(
        rents_bin=str(local_rents),
        reuse_r2_rents=False,
        prefix="snapshots",
        staging_dir=tmp_path / "s_local",
        store=None,
    )
    assert local_p == local_rents
    assert local_src == "local:local_rents.bin"

    with pytest.raises(ValueError, match="Rents binary does not exist"):
        rs.resolve_rents_input(
            rents_bin=str(tmp_path / "missing_rents.bin"),
            reuse_r2_rents=False,
            prefix="snapshots",
            staging_dir=tmp_path / "s_missing_local",
            store=None,
        )

    # 7. Explicit R2 specifier without credentials or missing key fails.
    with pytest.raises(ValueError, match="requires R2 credentials"):
        rs.resolve_rents_input(
            rents_bin="r2://custom/rents.bin",
            reuse_r2_rents=False,
            prefix="snapshots",
            staging_dir=tmp_path / "s_no_creds",
            store=None,
        )
    with pytest.raises(ValueError, match="Rents binary not found in R2"):
        rs.resolve_rents_input(
            rents_bin="r2://does/not/exist.bin",
            reuse_r2_rents=False,
            prefix="snapshots",
            staging_dir=tmp_path / "s_missing_key",
            store=store,
        )


def test_cli_no_reuse_r2_rents_flag_disables_r2_rents(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify --no-reuse-r2-rents passes reuse_r2_rents=False to refresh."""
    captured: dict[str, Any] = {}

    def fake_refresh(**kwargs: Any) -> Any:
        captured.update(kwargs)
        raise ValueError("stop-early")

    monkeypatch.setattr(rs, "load_dotenv", lambda: None)
    monkeypatch.setattr(rs, "refresh_snapshot", fake_refresh)
    code = rs.main(["--no-reuse-r2-rents", "--dry-run"])
    assert code == 2
    assert captured["reuse_r2_rents"] is False


def test_parse_non_negative_int_and_cli_lookback_validation() -> None:
    """Validate --lookback-days accepts 0 and positives and rejects negatives."""
    assert rs._parse_non_negative_int("0") == 0
    assert rs._parse_non_negative_int("28") == 28

    with pytest.raises(argparse.ArgumentTypeError, match="non-negative"):
        rs._parse_non_negative_int("-1")
    with pytest.raises(argparse.ArgumentTypeError, match="Invalid integer"):
        rs._parse_non_negative_int("abc")

    parser = rs.build_parser()
    assert parser.parse_args(["--lookback-days", "0"]).lookback_days == 0
    for bad in ("-1", "abc"):
        with pytest.raises(SystemExit) as exc_info:
            parser.parse_args(["--lookback-days", bad])
        assert exc_info.value.code == 2


def test_refresh_snapshot_fails_fast_without_r2_creds_before_downloads(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Fail fast on missing R2 credentials for non-dry-run before downloading."""
    for var in ("R2_ENDPOINT", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"):
        monkeypatch.delenv(var, raising=False)

    requested_urls: list[str] = []

    def fail_on_http(request: httpx.Request) -> httpx.Response:
        requested_urls.append(str(request.url))
        raise AssertionError(f"Unexpected HTTP download: {request.url}")

    with (
        httpx.Client(transport=httpx.MockTransport(fail_on_http)) as client,
        pytest.raises(ValueError, match="R2_"),
    ):
        rs.refresh_snapshot(
            out_dir=tmp_path / "out",
            tfl_archive_url="https://example.test/timetables.zip",
            osm_urls=("https://example.test/london.osm.pbf",),
            dry_run=False,
            client=client,
        )

    assert requested_urls == []


def test_main_returns_exit_code_1_on_runtime_or_http_error(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Return CLI exit code 1 on RuntimeError or httpx.HTTPError."""
    monkeypatch.setattr(rs, "load_dotenv", lambda: None)

    def raise_runtime(**_kwargs: Any) -> Any:
        raise RuntimeError("downloaded empty response")

    monkeypatch.setattr(rs, "refresh_snapshot", raise_runtime)
    assert rs.main(["--dry-run"]) == 1
    assert "downloaded empty response" in capsys.readouterr().err

    def raise_http(**_kwargs: Any) -> Any:
        raise httpx.ConnectError("upstream unreachable")

    monkeypatch.setattr(rs, "refresh_snapshot", raise_http)
    assert rs.main(["--dry-run"]) == 1
    assert "upstream unreachable" in capsys.readouterr().err


# ---------------------------------------------------------------------------
# Comparison with the live map
# ---------------------------------------------------------------------------


@pytest.fixture(autouse=True)
def compared(monkeypatch: pytest.MonkeyPatch) -> list[list[str]]:
    """Pass every build, and list the live files it was compared with."""
    calls: list[list[str]] = []

    def check(_new: Path, live: Path) -> tuple[bool, str]:
        calls.append(sorted(path.name for path in live.iterdir()))
        return True, "Little changed\n"

    monkeypatch.setattr(rs, "check", check)
    return calls


def _refresh_live_map(
    tmp_path: Path, live: Mapping[str, bytes], **options: Any
) -> tuple[Any, list[str]]:
    """Refresh a small map, and return the result and the keys uploaded."""
    archive = _write_tfl_archive(
        tmp_path / "tfl.zip", [("tfl_1-VIC-_-y05-1.xml", _txc_document())]
    )
    store, client = _make_store({f"maps/latest/{k}": v for k, v in live.items()})
    settings: dict[str, Any] = {"update_latest": True, "reuse_r2_rents": False}
    try:
        result = rs.refresh_snapshot(
            out_dir=tmp_path / "out",
            tfl_archive_path=archive,
            osm_path=_write_sample_osm(tmp_path / "london.osm"),
            prefix="maps",
            today=date(2026, 12, 27),
            store=store,
            **settings | options,
        )
    except rs.MapChangedError as exc:
        result = exc
    return result, [key for key, _ in client.upload_log]


_LIVE = {
    "timetable.bin": b"live",
    "timetable.compact.bin": b"small",
    "manifest.json": b"{}",
    "places.bin": b"p",
}


def test_publishes_a_build_that_is_close_to_the_live_map(
    tmp_path: Path, compared: list[list[str]]
) -> None:
    """Compare only the data files, and add what changed to the summary."""
    result, uploaded = _refresh_live_map(tmp_path, _LIVE)
    assert compared == [["places.bin", "timetable.bin"]]
    assert "maps/latest/manifest.json" in uploaded
    assert "Little changed" in result.changes


@pytest.mark.parametrize("unreadable", [False, True])
def test_keeps_the_live_map_unless_the_changes_are_accepted(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, unreadable: bool
) -> None:
    """Upload nothing, not even a dated copy, for a build that isn't trusted."""

    def check(*_folders: Path) -> tuple[bool, str]:
        if unreadable:
            raise OSError("no answer")
        return False, "Rents rose\n"

    monkeypatch.setattr(rs, "check", check)
    reason = "no answer" if unreadable else "Rents rose"
    stopped, uploaded = _refresh_live_map(tmp_path, _LIVE)
    assert isinstance(stopped, rs.MapChangedError)
    assert reason in str(stopped) and "--accept-changes" in str(stopped)
    # Say which days to look up planned work for.
    assert "tfl.zip (weekday=2026-12-29, saturday=2027-01-02)" in str(stopped)
    assert uploaded == []

    trial, uploaded = _refresh_live_map(tmp_path, _LIVE, dry_run=True)
    assert reason in trial.changes and uploaded == []

    result, uploaded = _refresh_live_map(tmp_path, _LIVE, accept_changes=True)
    assert reason in result.changes and "maps/latest/manifest.json" in uploaded


def test_publishes_with_nothing_to_compare(
    tmp_path: Path, compared: list[list[str]]
) -> None:
    """Allow a first map, and leave the live one out when not replacing it."""
    result, uploaded = _refresh_live_map(tmp_path, {})
    assert "no live map to compare with" in result.changes and uploaded
    result, uploaded = _refresh_live_map(tmp_path, _LIVE, update_latest=False)
    assert result.changes == "" and uploaded
    assert compared == []


def test_main_explains_a_stopped_build_in_the_summary(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Fail, so that GitHub emails, and say why on the run's page."""
    asked: list[bool] = []

    def stop(**options: Any) -> None:
        asked.append(options["accept_changes"])
        raise rs.MapChangedError("## Not published\n")

    monkeypatch.setattr(rs, "load_dotenv", lambda: None)
    monkeypatch.setattr(rs, "refresh_snapshot", stop)
    summary = tmp_path / "summary.md"
    assert rs.main(["--summary-file", str(summary)]) == 1
    assert summary.read_text() == "## Not published\n"
    rs.main(["--accept-changes"])
    assert asked == [False, True]


# ---------------------------------------------------------------------------
# End-to-end & mocked orchestration tests
# ---------------------------------------------------------------------------


def test_refresh_snapshot_end_to_end_preserves_rents_and_publishes(
    tmp_path: Path,
) -> None:
    """Run full refresh with synthetic archive, OSM XML, and fake R2."""
    archive_path = _write_tfl_archive(
        tmp_path / "timetables.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(
                    code="1-VIC",
                    line="Victoria",
                    stops=_VICTORIA_STOPS,
                    start="2026-12-01",
                    end="2027-03-31",
                    departure="08:00:00",
                    journey_code="VJ_VIC",
                ),
            ),
            (
                "tfl_25-DLR-_-y05-1.xml",
                _txc_document(
                    code="25-DLR",
                    line="DLR",
                    stops=_DLR_STOPS,
                    start="2026-12-01",
                    end="2027-03-31",
                    departure="23:00:00",
                    journey_code="VJ_DLR",
                ),
            ),
        ],
    )
    osm_path = _write_sample_osm(tmp_path / "london.osm")
    rents_bytes = _sample_rents_bin_bytes(tmp_path)

    # Use a weekday with >= 50 AM samples so build_tfl_delays emits a profile.
    day_key = date(2026, 12, 22)
    store, s3_client = _make_store(
        {
            f"tfl/daily/statuses/dt={day_key.isoformat()}/data.parquet": _parquet_bytes(
                _sample_status_df(day_key, count=55)
            ),
            f"tfl/daily/arrivals/dt={day_key.isoformat()}/data.parquet": _parquet_bytes(
                _sample_arrival_df(day_key)
            ),
            "snapshots/latest/rents.bin": rents_bytes,
        }
    )

    out_dir = tmp_path / "out_snapshot"
    result = rs.refresh_snapshot(
        out_dir=out_dir,
        tfl_archive_path=archive_path,
        osm_path=osm_path,
        lookback_days=28,
        prefix="snapshots",
        update_latest=True,
        dry_run=False,
        today=date(2026, 12, 27),
        built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
        store=store,
    )

    assert result.weekday == date(2026, 12, 29)
    assert result.saturday == date(2027, 1, 2)
    assert result.rents_source == "r2:snapshots/latest/rents.bin"
    assert result.publish_result.dry_run is False

    snapshot = result.publish_result.snapshot
    assert snapshot.manifest.snapshot_id == "2026-12-27"
    assert snapshot.delays_num_profiles >= 1
    assert snapshot.rents_num_hexes == 1
    assert snapshot.walks_num_stations > 0
    assert snapshot.walks_num_hexes > 0

    manifest_json = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
    assert manifest_json["sources"]["tfl_live_days"] == "1d (2026-12-22..2026-12-22)"
    assert manifest_json["sources"]["rents"] == "r2:snapshots/latest/rents.bin"
    assert "weekday=2026-12-29" in manifest_json["sources"]["tfl_timetable"]

    # Binaries must upload before manifest.json for both versioned and latest.
    uploaded_keys = [key for key, _ in s3_client.upload_log if ".compact." not in key]
    assert uploaded_keys == [
        *[f"snapshots/2026-12-27/{f}" for f in SNAPSHOT_FILES],
        *[f"snapshots/latest/{f}" for f in SNAPSHOT_FILES],
    ]

    summary = rs.format_markdown_summary(result)
    assert "`2026-12-27`" in summary
    assert "`timetable.bin`" in summary
    assert "`snapshots/latest/manifest.json`" in summary


def test_refresh_snapshot_falls_back_when_live_samples_below_threshold(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Fall back to built-in profiles when live samples are too sparse."""
    archive_path = _write_tfl_archive(
        tmp_path / "timetables.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(
                    code="1-VIC",
                    line="Victoria",
                    stops=_VICTORIA_STOPS,
                    start="2026-12-01",
                    end="2027-03-31",
                    departure="08:00:00",
                    journey_code="VJ_VIC",
                ),
            ),
        ],
    )
    osm_path = _write_sample_osm(tmp_path / "london.osm")
    day_key = date(2026, 12, 26)
    store, _ = _make_store(
        {
            f"tfl/daily/statuses/dt={day_key.isoformat()}/data.parquet": _parquet_bytes(
                _sample_status_df(day_key, count=2)
            ),
        }
    )

    out_dir = tmp_path / "out_sparse"
    with caplog.at_level(logging.WARNING, logger="refresh_snapshot"):
        result = rs.refresh_snapshot(
            out_dir=out_dir,
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            lookback_days=28,
            dry_run=True,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store,
        )

    assert result.publish_result.snapshot.delays_num_profiles == 0
    assert result.publish_result.snapshot.rents_num_hexes == 0
    assert "using only the built-in Bus, Tram, and River Bus" in caplog.text
    manifest_json = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
    assert "[below min samples]" in manifest_json["sources"]["tfl_live_days"]


def test_refresh_snapshot_propagates_corrupt_schema_value_error(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Propagate non-threshold ValueErrors from build_snapshot without retry."""
    archive_path = _write_tfl_archive(
        tmp_path / "timetables.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(start="2026-12-01", end="2027-03-31"),
            ),
        ],
    )
    osm_path = _write_sample_osm(tmp_path / "london.osm")
    day_key = date(2026, 12, 26)
    corrupt_df = pl.DataFrame({"unexpected_col": [1, 2, 3]})
    store, _ = _make_store(
        {
            f"tfl/daily/statuses/dt={day_key.isoformat()}/data.parquet": _parquet_bytes(
                corrupt_df
            ),
        }
    )

    # Real corrupt Parquet schema raises ValueError and must not fall back.
    with pytest.raises(ValueError, match="missing required column"):
        rs.refresh_snapshot(
            out_dir=tmp_path / "out_corrupt_real",
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            lookback_days=28,
            dry_run=True,
            today=date(2026, 12, 27),
            store=store,
        )

    # Also assert build_snapshot is called only once on unrelated ValueError.
    calls = 0

    def failing_build(**_kwargs: Any) -> Any:
        nonlocal calls
        calls += 1
        raise ValueError("corrupt parquet schema")

    monkeypatch.setattr(rs, "build_snapshot", failing_build)
    with pytest.raises(ValueError, match="corrupt parquet schema"):
        rs.refresh_snapshot(
            out_dir=tmp_path / "out_corrupt_mock",
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            lookback_days=28,
            dry_run=True,
            today=date(2026, 12, 27),
            store=store,
        )
    assert calls == 1


def test_refresh_snapshot_validates_inputs_fail_fast_before_downloads(
    tmp_path: Path,
) -> None:
    """Validate overrides, R2 syntax, dirs, and local paths before downloading."""
    requested_urls: list[str] = []

    def fail_on_http(request: httpx.Request) -> httpx.Response:
        requested_urls.append(str(request.url))
        raise AssertionError(f"Unexpected HTTP download: {request.url}")

    store, s3_client = _make_store()
    existing_dir = tmp_path / "a_dir"
    existing_dir.mkdir()
    missing_file = tmp_path / "does_not_exist"

    invalid_cases: list[tuple[dict[str, Any], str]] = [
        ({"weekday": date(2027, 1, 2)}, "Monday to Friday"),
        ({"saturday": date(2027, 1, 3)}, "not a Saturday"),
        ({"rents_bin": "r2://"}, "missing key"),
        ({"tfl_archive_cache": existing_dir}, "is a directory"),
        ({"osm_cache": existing_dir}, "is a directory"),
        ({"tfl_archive_path": missing_file}, "TfL archive file does not exist"),
        ({"osm_path": missing_file}, "OSM file does not exist"),
        ({"walks_bin": str(missing_file)}, "Walks binary does not exist"),
        ({"rents_bin": str(missing_file)}, "Rents binary does not exist"),
        ({"ejt_path": missing_file}, "EJT file does not exist"),
    ]

    with httpx.Client(transport=httpx.MockTransport(fail_on_http)) as client:
        for kwargs, expected_msg in invalid_cases:
            with pytest.raises(ValueError, match=expected_msg):
                rs.refresh_snapshot(
                    out_dir=tmp_path / "out",
                    tfl_archive_url="https://example.test/timetables.zip",
                    osm_urls=("https://example.test/london.osm.pbf",),
                    dry_run=True,
                    store=store,
                    client=client,
                    **kwargs,
                )

    assert requested_urls == []
    assert s3_client.list_prefixes == []


def test_refresh_snapshot_fails_fast_on_missing_explicit_r2_rents_key(
    tmp_path: Path,
) -> None:
    """Fail upfront on a missing explicit R2 rents key with zero downloads."""
    requested_urls: list[str] = []

    def fail_on_http(request: httpx.Request) -> httpx.Response:
        requested_urls.append(str(request.url))
        raise AssertionError(f"Unexpected HTTP download: {request.url}")

    store, s3_client = _make_store()
    with httpx.Client(transport=httpx.MockTransport(fail_on_http)) as client:
        for spec, expected_key in (
            ("r2://snapshots/typo/rents.bin", "snapshots/typo/rents.bin"),
            ("r2", "snapshots/latest/rents.bin"),
        ):
            with pytest.raises(
                ValueError,
                match=f"Rents binary not found in R2: {expected_key}",
            ):
                rs.refresh_snapshot(
                    out_dir=tmp_path / "out",
                    tfl_archive_url="https://example.test/timetables.zip",
                    osm_urls=("https://example.test/london.osm.pbf",),
                    rents_bin=spec,
                    dry_run=True,
                    store=store,
                    client=client,
                )

    assert requested_urls == []
    assert s3_client.list_prefixes == [
        "snapshots/typo/rents.bin",
        "snapshots/latest/rents.bin",
    ]


def test_orchestration_with_mocked_build_and_publish_and_cli_summary(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Verify main() wires flags to build/publish and writes summary."""
    monkeypatch.setattr(rs, "resolve_rent_trends", lambda **_: None)
    archive_path = _write_tfl_archive(
        tmp_path / "timetables.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(start="2026-12-01", end="2027-03-31"),
            )
        ],
    )
    osm_path = tmp_path / "london.osm.pbf"
    osm_path.write_bytes(b"osm-stub")
    out_dir = tmp_path / "out"
    summary_file = tmp_path / "step_summary.md"

    build_calls: list[dict[str, Any]] = []
    publish_calls: list[dict[str, Any]] = []

    def _make_validated(
        snapshot_dir: Path,
        snapshot_id: str,
        sources: Mapping[str, str],
    ) -> ValidatedSnapshot:
        return ValidatedSnapshot(
            snapshot_dir=snapshot_dir,
            manifest=SnapshotManifest(
                schema_version=1,
                snapshot_id=snapshot_id,
                built_at_utc="2026-12-27T03:30:00Z",
                modes=("Tube", "DLR"),
                coverage_note="Tube & DLR timetables",
                stations=12,
                hexes=340,
                delay_profiles=6,
                sources=dict(sources),
            ),
            timetable=TimetableHeader(
                num_stops=24,
                num_routes=4,
                num_trips=20,
                num_route_stops=12,
                num_stop_times=60,
                num_transfers=4,
                num_stop_routes=8,
                route_modes=(0, 3),
            ),
            walks_num_stations=12,
            walks_num_hexes=340,
            walks_num_edges=500,
            delays_num_profiles=6,
            rents_num_hexes=0,
            files={
                name: SnapshotFileInfo(
                    filename=name,
                    path=snapshot_dir / name,
                    size_bytes=1024,
                    sha256="a" * 64,
                )
                for name in SNAPSHOT_FILES
            },
        )

    def fake_build_snapshot(**kwargs: Any) -> ValidatedSnapshot:
        build_calls.append(kwargs)
        return _make_validated(
            kwargs["out_dir"],
            kwargs["snapshot_id"],
            kwargs["sources"],
        )

    def fake_publish_snapshot(**kwargs: Any) -> SnapshotPublishResult:
        publish_calls.append(kwargs)
        validated = _make_validated(
            kwargs["snapshot_dir"],
            "2026-12-27",
            {"tfl_timetable": "mock"},
        )
        return SnapshotPublishResult(
            snapshot=validated,
            uploads=tuple(
                PlannedUpload(
                    filename=name,
                    local_path=kwargs["snapshot_dir"] / name,
                    key=f"{kwargs['prefix']}/2026-12-27/{name}",
                    size_bytes=1024,
                    sha256="a" * 64,
                    content_type="application/octet-stream",
                    cache_control="public, max-age=31536000, immutable",
                )
                for name in SNAPSHOT_FILES
            ),
            dry_run=kwargs["dry_run"],
        )

    monkeypatch.setattr(rs, "build_snapshot", fake_build_snapshot)
    monkeypatch.setattr(rs, "publish_snapshot", fake_publish_snapshot)
    monkeypatch.setattr(rs, "load_dotenv", lambda: None)
    for var in ("R2_ENDPOINT", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"):
        monkeypatch.delenv(var, raising=False)

    exit_code = rs.main(
        [
            "--out-dir",
            str(out_dir),
            "--snapshot-id",
            "2026-12-27",
            "--weekday",
            "2026-12-29",
            "--saturday",
            "2027-01-02",
            "--tfl-archive",
            str(archive_path),
            "--osm",
            str(osm_path),
            "--prefix",
            "staging/snapshots",
            "--update-latest",
            "--dry-run",
            "--summary-file",
            str(summary_file),
        ]
    )

    assert exit_code == 0
    assert len(build_calls) == 1
    assert build_calls[0]["snapshot_id"] == "2026-12-27"
    assert build_calls[0]["weekday"] == date(2026, 12, 29)
    assert build_calls[0]["saturday"] == date(2027, 1, 2)
    assert build_calls[0]["osm_path"] == osm_path
    assert build_calls[0]["tfl_statuses_path"] is None

    assert len(publish_calls) == 1
    assert publish_calls[0]["prefix"] == "staging/snapshots"
    assert publish_calls[0]["update_latest"] is True
    assert publish_calls[0]["dry_run"] is True

    stdout = capsys.readouterr().out
    assert "## Snapshot Refresh (Dry Run): `2026-12-27`" in stdout
    assert summary_file.read_text(encoding="utf-8") == stdout


def test_main_returns_exit_code_2_on_conflicting_flags(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Return CLI exit code 2 on conflicting --osm and --walks-bin flags."""
    monkeypatch.setattr(rs, "load_dotenv", lambda: None)
    osm_file = tmp_path / "a.osm"
    osm_file.write_bytes(b"osm")
    walks_file = tmp_path / "walks.bin"
    walks_file.write_bytes(b"walks")

    code = rs.main(
        ["--osm", str(osm_file), "--walks-bin", str(walks_file), "--dry-run"]
    )
    assert code == 2
    assert "Cannot specify both --osm and --walks-bin" in capsys.readouterr().err


def test_resolve_delay_source_local_url_and_r2(tmp_path: Path) -> None:
    """Resolve local file/dir, HTTP(S) URL, and R2 object/prefix sources."""
    local_dir = tmp_path / "status_dir"
    local_dir.mkdir()
    local_csv = local_dir / "status.csv"
    local_csv.write_text(
        "Line,Start Date/Time,End Date/Time,Service Status\n"
        "Victoria,05/01/2026 07:00,05/01/2026 08:00,Minor Delays\n",
        encoding="utf-8",
    )

    p_dir, src_dir = rs.resolve_delay_source(
        spec=str(local_dir),
        label="--tfl-service-status",
        default_filename="tfl_service_status.csv",
        staging_subdir="ss",
        staging_dir=tmp_path / "stage1",
        store=None,
        allow_dir=True,
    )
    assert p_dir == local_dir
    assert src_dir == "local:status_dir"

    # Directory is rejected when allow_dir=False.
    with pytest.raises(ValueError, match="--tfl-operated file does not exist"):
        rs.resolve_delay_source(
            spec=str(local_dir),
            label="--tfl-operated",
            default_filename="tfl_operated.csv",
            staging_subdir="op",
            staging_dir=tmp_path / "stage2",
            store=None,
            allow_dir=False,
        )

    # Unsupported extension is rejected when allow_dir=False.
    bad_local = tmp_path / "operated.xlsx"
    bad_local.write_bytes(b"not-a-csv")
    with pytest.raises(ValueError, match="Unsupported input format"):
        rs.resolve_delay_source(
            spec=str(bad_local),
            label="--tfl-operated",
            default_filename="tfl_operated.csv",
            staging_subdir="op",
            staging_dir=tmp_path / "stage2b",
            store=None,
            allow_dir=False,
        )

    # HTTP(S) URL download preserves extension or uses fallback filename.
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=b"Line,Service Operated %\nDLR,98.0%\n")

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        p_url, src_url = rs.resolve_delay_source(
            spec="https://example.test/download?id=1",
            label="--tfl-operated",
            default_filename="tfl_operated.csv",
            staging_subdir="op",
            staging_dir=tmp_path / "stage_url",
            store=None,
            allow_dir=False,
            client=client,
        )
    assert p_url is not None and p_url.name == "tfl_operated.csv"
    assert src_url == "url:tfl_operated.csv"
    assert b"DLR,98.0%" in p_url.read_bytes()

    # R2 single object and prefix directory.
    store, _ = _make_store(
        {
            "tfl/perf/operated.csv": b"Line,Service Operated %\nDLR,98.0%\n",
            "tfl/perf/status/2025.csv": local_csv.read_bytes(),
            "tfl/perf/status/2026.csv": local_csv.read_bytes(),
        }
    )
    p_r2_file, src_r2_file = rs.resolve_delay_source(
        spec="r2://tfl/perf/operated.csv",
        label="--tfl-operated",
        default_filename="tfl_operated.csv",
        staging_subdir="op",
        staging_dir=tmp_path / "stage_r2",
        store=store,
        allow_dir=False,
    )
    assert p_r2_file is not None and p_r2_file.is_file()
    assert src_r2_file == "r2:tfl/perf/operated.csv"

    p_r2_dir, src_r2_dir = rs.resolve_delay_source(
        spec="r2://tfl/perf/status",
        label="--tfl-service-status",
        default_filename="tfl_service_status.csv",
        staging_subdir="ss",
        staging_dir=tmp_path / "stage_r2",
        store=store,
        allow_dir=True,
    )
    assert p_r2_dir is not None and p_r2_dir.is_dir()
    assert len(list(p_r2_dir.glob("*.csv"))) == 2
    assert src_r2_dir == "r2:tfl/perf/status"

    # Reject bare 'r2', empty 'r2://', missing creds, and missing R2 key.
    for bad in ("r2", "r2://"):
        with pytest.raises(ValueError, match="Invalid R2 specifier"):
            rs.resolve_delay_source(
                spec=bad,
                label="--tfl-operated",
                default_filename="tfl_operated.csv",
                staging_subdir="op",
                staging_dir=tmp_path / "stage_err",
                store=store,
            )
    with pytest.raises(ValueError, match="requires R2 credentials"):
        rs.resolve_delay_source(
            spec="r2://tfl/perf/operated.csv",
            label="--tfl-operated",
            default_filename="tfl_operated.csv",
            staging_subdir="op",
            staging_dir=tmp_path / "stage_err",
            store=None,
        )
    with pytest.raises(ValueError, match="not found in R2"):
        rs.resolve_delay_source(
            spec="r2://tfl/perf/missing.csv",
            label="--tfl-operated",
            default_filename="tfl_operated.csv",
            staging_subdir="op",
            staging_dir=tmp_path / "stage_err",
            store=store,
        )


def test_refresh_snapshot_wires_tfl_service_status_and_operated_end_to_end(
    tmp_path: Path,
) -> None:
    """Wire R2 service status + HTTP operated % through refresh_snapshot."""
    archive_path = _write_tfl_archive(
        tmp_path / "timetables.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(
                    code="1-VIC",
                    line="Victoria",
                    stops=_VICTORIA_STOPS,
                    start="2026-12-01",
                    end="2027-03-31",
                    departure="08:00:00",
                    journey_code="VJ_VIC",
                ),
            ),
            (
                "tfl_25-DLR-_-y05-1.xml",
                _txc_document(
                    code="25-DLR",
                    line="DLR",
                    stops=_DLR_STOPS,
                    start="2026-12-01",
                    end="2027-03-31",
                    departure="23:00:00",
                    journey_code="VJ_DLR",
                ),
            ),
        ],
    )
    osm_path = _write_sample_osm(tmp_path / "london.osm")
    status_csv_bytes = (
        b"Line,Start Date/Time,End Date/Time,Service Status\n"
        b"Victoria,05/01/2026 07:00:00,05/01/2026 08:00:00,Minor Delays\n"
    )
    operated_csv_bytes = b"Line,Service Operated %\nVictoria,96.0%\nDLR,98.0%\n"

    # Include sparse live samples (< 50) to verify historical profiles still emit.
    day_key = date(2026, 12, 26)
    store, _ = _make_store(
        {
            "tfl/perf/service_status.csv": status_csv_bytes,
            f"tfl/daily/statuses/dt={day_key.isoformat()}/data.parquet": _parquet_bytes(
                _sample_status_df(day_key, count=2)
            ),
        }
    )

    def handler(request: httpx.Request) -> httpx.Response:
        assert str(request.url) == "https://example.test/operated.csv"
        return httpx.Response(200, content=operated_csv_bytes)

    out_dir = tmp_path / "out_perf"
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        result = rs.refresh_snapshot(
            out_dir=out_dir,
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            tfl_service_status="r2://tfl/perf/service_status.csv",
            tfl_operated="https://example.test/operated.csv",
            lookback_days=28,
            dry_run=True,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store,
            client=client,
        )

    assert result.tfl_service_status_source == "r2:tfl/perf/service_status.csv"
    assert result.tfl_operated_source == "url:operated.csv"
    assert result.publish_result.snapshot.delays_num_profiles == 3

    manifest_json = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
    assert manifest_json["sources"]["tfl_service_status"] == (
        "r2:tfl/perf/service_status.csv"
    )
    assert manifest_json["sources"]["tfl_operated"] == "url:operated.csv"


def test_refresh_snapshot_fails_fast_on_invalid_performance_sources(
    tmp_path: Path,
) -> None:
    """Fail upfront on missing local/R2 performance sources before downloads."""
    requested_urls: list[str] = []

    def fail_on_http(request: httpx.Request) -> httpx.Response:
        requested_urls.append(str(request.url))
        raise AssertionError(f"Unexpected HTTP download: {request.url}")

    bad_operated = tmp_path / "operated.xlsx"
    bad_operated.write_bytes(b"not-a-csv")

    store, _ = _make_store()
    with httpx.Client(transport=httpx.MockTransport(fail_on_http)) as client:
        for kwargs, match in (
            (
                {"tfl_service_status": str(tmp_path / "missing.csv")},
                "--tfl-service-status path does not exist",
            ),
            (
                {"tfl_operated": str(tmp_path / "missing_op.csv")},
                "--tfl-operated file does not exist",
            ),
            (
                {"tfl_operated": str(bad_operated)},
                "Unsupported input format",
            ),
            (
                {"tfl_service_status": "r2://missing/status.csv"},
                "--tfl-service-status not found in R2",
            ),
            (
                {"tfl_operated": "r2://missing/operated.csv"},
                "--tfl-operated not found in R2",
            ),
        ):
            with pytest.raises(ValueError, match=match):
                rs.refresh_snapshot(
                    out_dir=tmp_path / "out",
                    tfl_archive_url="https://example.test/timetables.zip",
                    osm_urls=("https://example.test/london.osm.pbf",),
                    dry_run=True,
                    store=store,
                    client=client,
                    **kwargs,
                )

    assert requested_urls == []


def test_cli_wires_tfl_service_status_and_operated_flags(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Pass --tfl-service-status and --tfl-operated from CLI to refresh_snapshot."""
    captured: dict[str, Any] = {}

    def fake_refresh(**kwargs: Any) -> Any:
        captured.update(kwargs)
        raise ValueError("stop-early")

    monkeypatch.setattr(rs, "load_dotenv", lambda: None)
    monkeypatch.setattr(rs, "refresh_snapshot", fake_refresh)
    code = rs.main(
        [
            "--tfl-service-status",
            "r2://perf/status.csv",
            "--tfl-operated",
            "https://example.test/operated.csv",
            "--dry-run",
        ]
    )
    assert code == 2
    assert captured["tfl_service_status"] == "r2://perf/status.csv"
    assert captured["tfl_operated"] == "https://example.test/operated.csv"
    assert captured["build_cycles"] is False


@pytest.mark.parametrize(
    ("lookback_days", "expected_live_source"),
    [
        pytest.param(0, "0d", id="primary"),
        pytest.param(
            28,
            "1d (2026-12-26..2026-12-26) [below min samples]",
            id="sparse-fallback",
        ),
    ],
)
def test_refresh_snapshot_build_cycles_end_to_end_and_summary(
    tmp_path: Path,
    lookback_days: int,
    expected_live_source: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Build and publish cycling and driving across primary and fallback paths."""
    # Drives only go to stations outside London, and this one is at Kings Cross.
    monkeypatch.setattr("commute_etl.drives.in_london", lambda lat, lon: False)
    archive_path = _write_tfl_archive(
        tmp_path / "timetables.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(
                    code="1-VIC",
                    line="Victoria",
                    stops=_VICTORIA_STOPS,
                    start="2026-12-01",
                    end="2027-03-31",
                    departure="08:00:00",
                    journey_code="VJ_VIC",
                ),
            ),
        ],
    )
    osm_path = tmp_path / "london_cycle.osm"
    osm_path.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<osm version="0.6">\n'
        '  <node id="1" lat="51.5315" lon="-0.1235"/>\n'
        '  <node id="2" lat="51.5350" lon="-0.1235"/>\n'
        '  <node id="3" lat="51.5315" lon="-0.1235">'
        '<tag k="amenity" v="parking"/></node>\n'
        '  <way id="10"><nd ref="1"/><nd ref="2"/>'
        '<tag k="highway" v="residential"/></way>\n'
        "</osm>\n",
        encoding="utf-8",
    )
    # Seed sparse live samples (< min threshold): lookback_days=0 exercises the
    # primary build_snapshot call, while lookback_days=28 triggers the fallback.
    day_key = date(2026, 12, 26)
    store, s3_client = _make_store(
        {
            f"tfl/daily/statuses/dt={day_key.isoformat()}/data.parquet": _parquet_bytes(
                _sample_status_df(day_key, count=2)
            ),
        }
    )

    out_dir = tmp_path / "out_cycles"
    result = rs.refresh_snapshot(
        out_dir=out_dir,
        tfl_archive_path=archive_path,
        osm_path=osm_path,
        build_cycles=True,
        build_drives=True,
        lookback_days=lookback_days,
        prefix="snapshots",
        update_latest=True,
        dry_run=False,
        today=date(2026, 12, 27),
        built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
        store=store,
    )

    snap = result.publish_result.snapshot
    assert snap.manifest.sources["tfl_live_days"] == expected_live_source
    assert snap.manifest.has_cycles is True
    assert snap.cycles_num_hexes > 0
    assert snap.cycles_num_edges > 0
    assert (out_dir / SNAPSHOT_CYCLES_FILE).is_file()

    assert snap.manifest.has_drives is True
    assert snap.drives_num_edges > 0

    expected_order = (
        *SNAPSHOT_BINARY_FILES,
        SNAPSHOT_CYCLES_FILE,
        "h3_drives.bin",
        "manifest.json",
    )
    assert [key for key, _ in s3_client.upload_log if ".compact." not in key] == [
        *(f"snapshots/2026-12-27/{f}" for f in expected_order),
        *(f"snapshots/latest/{f}" for f in expected_order),
    ]

    summary = rs.format_markdown_summary(result)
    assert "| Cycle H3 hexes |" in summary
    assert f"({snap.drives_num_edges} drive edges) |" in summary
    assert f"`{SNAPSHOT_CYCLES_FILE}`" in summary


@pytest.mark.parametrize("mode", ["buses", "cycles", "drives"])
def test_cli_build_flag_and_walks_bin_conflict(
    tmp_path: Path,
    mode: str,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Forward the option from the CLI and fail fast when paired with --walks-bin."""
    captured: dict[str, Any] = {}

    def fake_refresh(**kwargs: Any) -> Any:
        captured.update(kwargs)
        raise ValueError("stop-early")

    monkeypatch.setattr(rs, "load_dotenv", lambda: None)
    monkeypatch.setattr(rs, "refresh_snapshot", fake_refresh)
    code = rs.main([f"--build-{mode}", "--dry-run"])
    assert code == 2
    assert captured[f"build_{mode}"] is True

    # Real refresh_snapshot rejects it with walks_bin before any downloads.
    monkeypatch.undo()
    walks_file = tmp_path / "walks.bin"
    walks_file.write_bytes(_sample_walks_bin_bytes(tmp_path))

    def fail_on_http(request: httpx.Request) -> httpx.Response:
        raise AssertionError(f"Unexpected HTTP download: {request.url}")

    with (
        httpx.Client(transport=httpx.MockTransport(fail_on_http)) as client,
        pytest.raises(ValueError, match=f"--build-{mode} cannot be combined"),
    ):
        rs.refresh_snapshot(
            out_dir=tmp_path / "out_conflict",
            tfl_archive_url="https://example.test/timetables.zip",
            walks_bin=str(walks_file),
            **{f"build_{mode}": True},
            dry_run=True,
            client=client,
        )
    capsys.readouterr()


def _write_tfl_archive_with_buses(
    path: Path,
    rail_documents: Sequence[tuple[str, str]],
    bus_documents: Sequence[tuple[str, str]],
) -> Path:
    """Write a nested TfL timetable zip containing both rail and bus zips."""
    rail_buf = io.BytesIO()
    with zipfile.ZipFile(rail_buf, "w") as inner:
        for filename, xml_text in rail_documents:
            inner.writestr(filename, xml_text)
    bus_buf = io.BytesIO()
    with zipfile.ZipFile(bus_buf, "w") as inner:
        for filename, xml_text in bus_documents:
            inner.writestr(filename, xml_text)
    with zipfile.ZipFile(path, "w") as outer:
        outer.writestr("BUS FULL 27122026.zip", bus_buf.getvalue())
        outer.writestr("LULDLRTRAMRIVERCABLE FULL 27122026.zip", rail_buf.getvalue())
    return path


@pytest.mark.parametrize(
    ("lookback_days", "expected_live_source"),
    [
        pytest.param(0, "0d", id="primary"),
        pytest.param(
            28,
            "1d (2026-12-26..2026-12-26) [below min samples]",
            id="sparse-fallback",
        ),
    ],
)
def test_refresh_snapshot_build_buses_end_to_end_and_summary(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
    lookback_days: int,
    expected_live_source: str,
) -> None:
    """Build and publish bus snapshot binaries across primary and fallback paths."""
    bus_xml = """<?xml version="1.0" encoding="utf-8"?>
<TransXChange xmlns="http://www.transxchange.org.uk/">
<StopPoints>
  <StopPoint><AtcoCode>490000100A</AtcoCode>
    <Descriptor><CommonName>King's Cross Road</CommonName></Descriptor>
    <Place><Location>
      <Easting>530290</Easting><Northing>182990</Northing>
    </Location></Place>
  </StopPoint>
  <StopPoint><AtcoCode>490000300A</AtcoCode>
    <Descriptor><CommonName>Dalston Junction</CommonName></Descriptor>
    <Place><Location>
      <Easting>533600</Easting><Northing>184770</Northing>
    </Location></Place>
  </StopPoint>
</StopPoints>
<JourneyPatternSections><JourneyPatternSection id="BS1">
  <JourneyPatternTimingLink>
    <From><StopPointRef>490000100A</StopPointRef></From>
    <To><StopPointRef>490000300A</StopPointRef></To>
    <RunTime>PT10M</RunTime>
  </JourneyPatternTimingLink>
</JourneyPatternSection></JourneyPatternSections>
<Services><Service><ServiceCode>40-38</ServiceCode>
  <Lines><Line><LineName>38</LineName></Line></Lines>
  <OperatingPeriod>
    <StartDate>2026-12-01</StartDate><EndDate>2027-03-31</EndDate>
  </OperatingPeriod>
  <OperatingProfile>
    <RegularDayType><DaysOfWeek><MondayToSunday/></DaysOfWeek></RegularDayType>
  </OperatingProfile>
  <Mode>bus</Mode>
  <StandardService><JourneyPattern id="BJP1">
    <JourneyPatternSectionRefs>BS1</JourneyPatternSectionRefs>
  </JourneyPattern></StandardService>
</Service></Services>
<VehicleJourneys>
  <VehicleJourney><VehicleJourneyCode>BVJ_AM</VehicleJourneyCode>
    <JourneyPatternRef>BJP1</JourneyPatternRef><DepartureTime>08:05:00</DepartureTime>
  </VehicleJourney>
</VehicleJourneys>
</TransXChange>"""

    archive_path = _write_tfl_archive_with_buses(
        tmp_path / "timetables_with_buses.zip",
        rail_documents=[
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(
                    code="1-VIC",
                    line="Victoria",
                    stops=_VICTORIA_STOPS,
                    start="2026-12-01",
                    end="2027-03-31",
                    departure="08:00:00",
                    journey_code="VJ_VIC",
                ),
            ),
        ],
        bus_documents=[("tfl_40-38-_-y05-1.xml", bus_xml)],
    )
    osm_path = _write_sample_osm(tmp_path / "london.osm")
    day_key = date(2026, 12, 26)
    store, s3_client = _make_store(
        {
            f"tfl/daily/statuses/dt={day_key.isoformat()}/data.parquet": _parquet_bytes(
                _sample_status_df(day_key, count=2)
            ),
        }
    )

    out_dir = tmp_path / "out_buses"
    with caplog.at_level(logging.WARNING, logger="refresh_snapshot"):
        result = rs.refresh_snapshot(
            out_dir=out_dir,
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_buses=True,
            lookback_days=lookback_days,
            prefix="snapshots",
            update_latest=True,
            dry_run=False,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store,
        )

    if lookback_days > 0:
        assert "using only the built-in Bus, Tram, and River Bus" in caplog.text

    snap = result.publish_result.snapshot
    assert snap.manifest.sources["tfl_live_days"] == expected_live_source
    assert snap.manifest.has_buses is True
    assert snap.manifest.modes == ("Tube", "Bus")
    assert snap.delays_num_profiles == 3
    assert (out_dir / SNAPSHOT_BUSES_TIMETABLE_FILE).is_file()
    assert (out_dir / SNAPSHOT_BUSES_WALKS_FILE).is_file()

    expected_order = (*SNAPSHOT_BINARY_FILES, *SNAPSHOT_BUSES_FILES, "manifest.json")
    assert [key for key, _ in s3_client.upload_log if ".compact." not in key] == [
        *(f"snapshots/2026-12-27/{f}" for f in expected_order),
        *(f"snapshots/latest/{f}" for f in expected_order),
    ]

    summary = rs.format_markdown_summary(result)
    assert "| Bus H3 clusters |" in summary
    assert f"`{SNAPSHOT_BUSES_TIMETABLE_FILE}`" in summary
    assert f"`{SNAPSHOT_BUSES_WALKS_FILE}`" in summary


def test_cli_build_buses_flag_forwarding(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Forward --build-buses from CLI to refresh_snapshot."""
    captured: dict[str, Any] = {}

    def fake_refresh(**kwargs: Any) -> Any:
        captured.update(kwargs)
        raise ValueError("stop-early")

    monkeypatch.setattr(rs, "load_dotenv", lambda: None)
    monkeypatch.setattr(rs, "refresh_snapshot", fake_refresh)
    code = rs.main(["--build-buses", "--dry-run"])
    assert code == 2
    assert captured["build_buses"] is True


def test_resolve_crime_input_local_r2_build_and_no_reuse(tmp_path: Path) -> None:
    """Resolve crime.bin from local disk, explicit R2, auto-reuse, or fresh build."""
    kx_hex = h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9))
    crime_path = tmp_path / "local_crime.bin"
    crime_bytes = serialize_crime_binary(
        CrimeTable(
            months_covered=12,
            latest_year_month=encode_year_month(2026, 10),
            hex_h3_indices=(kx_hex,),
            residential_rate_x10=(450,),
            total_rate_x10=(600,),
            violence_rate_x10=(200,),
            asb_order_rate_x10=(150,),
            burglary_robbery_rate_x10=(50,),
            vehicle_rate_x10=(50,),
            percentile_rank=(100,),
            hex_flags=(0,),
        )
    )
    crime_path.write_bytes(crime_bytes)
    store, _ = _make_store({"snapshots/latest/crime.bin": crime_bytes})

    # build_crime=True skips pre-built resolution.
    assert rs.resolve_crime_input(
        build_crime=True,
        crime_bin=None,
        reuse_r2_crime=True,
        prefix="snapshots",
        staging_dir=tmp_path / "s1",
        store=store,
    ) == (None, None)

    # Local path.
    p_local, src_local = rs.resolve_crime_input(
        build_crime=False,
        crime_bin=str(crime_path),
        reuse_r2_crime=False,
        prefix="snapshots",
        staging_dir=tmp_path / "s2",
        store=None,
    )
    assert p_local == crime_path
    assert src_local == "local:local_crime.bin"

    # Auto-reuse from R2 when crime_bin is omitted.
    p_r2, src_r2 = rs.resolve_crime_input(
        build_crime=False,
        crime_bin=None,
        reuse_r2_crime=True,
        prefix="snapshots",
        staging_dir=tmp_path / "s3",
        store=store,
    )
    assert p_r2 is not None and p_r2.read_bytes() == crime_bytes
    assert src_r2 == "r2:snapshots/latest/crime.bin"

    # reuse_r2_crime=False omits R2 crime.bin.
    assert rs.resolve_crime_input(
        build_crime=False,
        crime_bin=None,
        reuse_r2_crime=False,
        prefix="snapshots",
        staging_dir=tmp_path / "s4",
        store=store,
    ) == (None, None)

    # Conflict guard.
    with pytest.raises(ValueError, match="Cannot specify both --build-crime"):
        rs.resolve_crime_input(
            build_crime=True,
            crime_bin=str(crime_path),
            reuse_r2_crime=True,
            prefix="snapshots",
            staging_dir=tmp_path / "s5",
            store=store,
        )


def test_refresh_snapshot_build_crime_end_to_end_and_cli(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Build and publish crime.bin via refresh_snapshot and verify CLI flags."""
    archive_path = _write_tfl_archive(
        tmp_path / "timetables.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(
                    code="1-VIC",
                    line="Victoria",
                    stops=_VICTORIA_STOPS,
                    start="2026-12-01",
                    end="2027-03-31",
                    departure="08:00:00",
                    journey_code="VJ_VIC",
                ),
            ),
        ],
    )
    osm_path = _write_sample_osm(tmp_path / "london.osm")
    pop_csv = tmp_path / "ts001.csv"
    pop_csv.write_text(
        "geography code,Residence type: Total; measures: Value\nE01000950,1500\n",
        encoding="utf-8",
    )
    police_csv = tmp_path / "2026-10-metropolitan-street.csv"
    police_csv.write_text(
        "Crime ID,Month,Reported by,Falls within,Longitude,Latitude,"
        "Location,LSOA code,LSOA name,Crime type,Last outcome category,Context\n"
        "c1,2026-10,Metropolitan Police Service,Metropolitan Police Service,"
        "-0.1238,51.5308,On or near Euston Rd,E01000950,Camden 021A,Burglary,,\n",
        encoding="utf-8",
    )

    store, s3_client = _make_store()
    out_dir = tmp_path / "out_crime"
    result = rs.refresh_snapshot(
        out_dir=out_dir,
        tfl_archive_path=archive_path,
        osm_path=osm_path,
        build_crime=True,
        police_source=str(police_csv),
        population_source=str(pop_csv),
        lookback_days=0,
        prefix="snapshots",
        update_latest=True,
        dry_run=False,
        today=date(2026, 12, 27),
        built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
        store=store,
    )

    snap = result.publish_result.snapshot
    assert snap.manifest.has_crime is True
    assert snap.crime_served_hexes > 0
    assert result.crime_source is not None and "2026-10" in result.crime_source
    assert (out_dir / SNAPSHOT_CRIME_FILE).is_file()

    expected_order = (*SNAPSHOT_BINARY_FILES, SNAPSHOT_CRIME_FILE, "manifest.json")
    assert [key for key, _ in s3_client.upload_log if ".compact." not in key] == [
        *(f"snapshots/2026-12-27/{f}" for f in expected_order),
        *(f"snapshots/latest/{f}" for f in expected_order),
    ]

    summary = rs.format_markdown_summary(result)
    assert "| Crime H3 hexes |" in summary
    assert f"source: `{result.crime_source}`" in summary
    assert f"`{SNAPSHOT_CRIME_FILE}`" in summary

    # CLI flag forwarding.
    captured: dict[str, Any] = {}

    def fake_refresh(**kwargs: Any) -> Any:
        captured.update(kwargs)
        raise ValueError("stop-early")

    monkeypatch.setattr(rs, "load_dotenv", lambda: None)
    monkeypatch.setattr(rs, "refresh_snapshot", fake_refresh)
    code = rs.main(
        [
            "--build-crime",
            "--crime-months",
            "6",
            "--no-reuse-r2-crime",
            "--dry-run",
        ]
    )
    assert code == 2
    assert captured["build_crime"] is True
    assert captured["crime_months"] == 6
    assert captured["reuse_r2_crime"] is False


def test_resolve_and_refresh_explicit_r2_crime_bin_cases(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Test --crime-bin r2 and r2://custom/crime.bin success and errors."""
    kx_hex = h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9))
    crime_bytes = serialize_crime_binary(
        CrimeTable(
            months_covered=12,
            latest_year_month=encode_year_month(2026, 10),
            hex_h3_indices=(kx_hex,),
            residential_rate_x10=(450,),
            total_rate_x10=(600,),
            violence_rate_x10=(200,),
            asb_order_rate_x10=(150,),
            burglary_robbery_rate_x10=(50,),
            vehicle_rate_x10=(50,),
            percentile_rank=(100,),
            hex_flags=(0,),
        )
    )
    store, _ = _make_store(
        {
            "snapshots/latest/crime.bin": crime_bytes,
            "custom/crime.bin": crime_bytes,
        }
    )

    # Explicit 'r2' alias resolves to <prefix>/latest/crime.bin.
    p_default, src_default = rs.resolve_crime_input(
        build_crime=False,
        crime_bin="r2",
        reuse_r2_crime=False,
        prefix="snapshots",
        staging_dir=tmp_path / "r2_def",
        store=store,
    )
    assert p_default is not None and p_default.read_bytes() == crime_bytes
    assert src_default == "r2:snapshots/latest/crime.bin"

    # Explicit 'r2://custom/crime.bin' resolves to exact custom key.
    p_custom, src_custom = rs.resolve_crime_input(
        build_crime=False,
        crime_bin="r2://custom/crime.bin",
        reuse_r2_crime=False,
        prefix="snapshots",
        staging_dir=tmp_path / "r2_custom",
        store=store,
    )
    assert p_custom is not None and p_custom.read_bytes() == crime_bytes
    assert src_custom == "r2:custom/crime.bin"

    # Missing credentials rejected.
    for spec in ("r2", "r2://custom/crime.bin"):
        with pytest.raises(ValueError, match="requires R2 credentials"):
            rs.resolve_crime_input(
                build_crime=False,
                crime_bin=spec,
                reuse_r2_crime=False,
                prefix="snapshots",
                staging_dir=tmp_path / "r2_nocreds",
                store=None,
            )

    # Missing R2 object rejected.
    empty_store, _ = _make_store()
    for spec, missing_key in (
        ("r2", "snapshots/latest/crime.bin"),
        ("r2://custom/missing.bin", "custom/missing.bin"),
    ):
        with pytest.raises(
            ValueError, match=f"Crime binary not found in R2: {missing_key}"
        ):
            rs.resolve_crime_input(
                build_crime=False,
                crime_bin=spec,
                reuse_r2_crime=False,
                prefix="snapshots",
                staging_dir=tmp_path / "r2_missing",
                store=empty_store,
            )

    # End-to-end refresh_snapshot with r2://custom/crime.bin and errors.
    archive_path = _write_tfl_archive(
        tmp_path / "timetables.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(
                    code="1-VIC",
                    line="Victoria",
                    stops=_VICTORIA_STOPS,
                    start="2026-12-01",
                    end="2027-03-31",
                    departure="08:00:00",
                    journey_code="VJ_VIC",
                ),
            ),
        ],
    )
    osm_path = _write_sample_osm(tmp_path / "london.osm")

    res = rs.refresh_snapshot(
        out_dir=tmp_path / "out_r2_custom",
        tfl_archive_path=archive_path,
        osm_path=osm_path,
        crime_bin="r2://custom/crime.bin",
        lookback_days=0,
        dry_run=True,
        today=date(2026, 12, 27),
        built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
        store=store,
    )
    assert res.crime_source == "r2:custom/crime.bin"
    assert res.publish_result.snapshot.manifest.has_crime is True

    with pytest.raises(ValueError, match="Crime binary not found in R2"):
        rs.refresh_snapshot(
            out_dir=tmp_path / "out_r2_missing",
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            crime_bin="r2://custom/missing.bin",
            lookback_days=0,
            dry_run=True,
            today=date(2026, 12, 27),
            store=store,
        )

    for var in (
        "R2_ENDPOINT",
        "R2_BUCKET",
        "R2_ACCESS_KEY_ID",
        "R2_SECRET_ACCESS_KEY",
    ):
        monkeypatch.delenv(var, raising=False)
    with pytest.raises(ValueError, match="Missing required R2"):
        rs.refresh_snapshot(
            out_dir=tmp_path / "out_r2_nocreds",
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            crime_bin="r2",
            lookback_days=0,
            dry_run=True,
            today=date(2026, 12, 27),
        )


def test_refresh_snapshot_build_crime_503_outage_falls_back_to_r2_or_omits(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Fall back to R2 crime.bin (or omit) on remote 503 outage."""
    archive_path = _write_tfl_archive(
        tmp_path / "timetables.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(
                    code="1-VIC",
                    line="Victoria",
                    stops=_VICTORIA_STOPS,
                    start="2026-12-01",
                    end="2027-03-31",
                    departure="08:00:00",
                    journey_code="VJ_VIC",
                ),
            ),
        ],
    )
    osm_path = _write_sample_osm(tmp_path / "london.osm")
    kx_hex = h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9))
    existing_crime_bytes = serialize_crime_binary(
        CrimeTable(
            months_covered=12,
            latest_year_month=encode_year_month(2026, 9),
            hex_h3_indices=(kx_hex,),
            residential_rate_x10=(420,),
            total_rate_x10=(580,),
            violence_rate_x10=(180,),
            asb_order_rate_x10=(140,),
            burglary_robbery_rate_x10=(50,),
            vehicle_rate_x10=(50,),
            percentile_rank=(100,),
            hex_flags=(0,),
        )
    )

    def outage_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(503, request=request, headers={"Retry-After": "0"})

    # Case 1: Existing snapshots/latest/crime.bin in R2 is reused.
    store_with_crime, s3_client = _make_store(
        {"snapshots/latest/crime.bin": existing_crime_bytes}
    )
    out_reuse = tmp_path / "out_outage_reuse"
    with (
        caplog.at_level("WARNING"),
        httpx.Client(transport=httpx.MockTransport(outage_handler)) as client,
    ):
        result_reuse = rs.refresh_snapshot(
            out_dir=out_reuse,
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_crime=True,
            police_source="https://data.police.uk/data/archive/latest.zip",
            population_source="https://nomis.example.test/census2021-ts001.zip",
            lookback_days=0,
            prefix="snapshots",
            update_latest=True,
            dry_run=False,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store_with_crime,
            client=client,
        )

    assert "Building fresh crime.bin failed" in caplog.text
    assert result_reuse.publish_result.snapshot.manifest.has_crime is True
    assert result_reuse.crime_source == "r2:snapshots/latest/crime.bin"
    assert (out_reuse / SNAPSHOT_CRIME_FILE).read_bytes() == existing_crime_bytes
    assert any(
        key == f"snapshots/2026-12-27/{SNAPSHOT_CRIME_FILE}"
        for key, _ in s3_client.upload_log
    )
    reuse_summary = rs.format_markdown_summary(result_reuse)
    assert "| Crime H3 hexes |" in reuse_summary
    assert "source: `r2:snapshots/latest/crime.bin`" in reuse_summary

    # Case 2: No crime.bin in R2 omits crime.bin and publishes core snapshot.
    store_empty, s3_client_empty = _make_store()
    out_omit = tmp_path / "out_outage_omit"
    with httpx.Client(transport=httpx.MockTransport(outage_handler)) as client:
        result_omit = rs.refresh_snapshot(
            out_dir=out_omit,
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_crime=True,
            police_source="https://data.police.uk/data/archive/latest.zip",
            population_source="https://nomis.example.test/census2021-ts001.zip",
            lookback_days=0,
            prefix="snapshots",
            update_latest=True,
            dry_run=False,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store_empty,
            client=client,
        )

    assert result_omit.publish_result.snapshot.manifest.has_crime is False
    assert result_omit.crime_source is None
    assert not (out_omit / SNAPSHOT_CRIME_FILE).exists()
    assert any(
        key == "snapshots/2026-12-27/manifest.json"
        for key, _ in s3_client_empty.upload_log
    )
    omit_summary = rs.format_markdown_summary(result_omit)
    assert (
        f"| Crime H3 hexes | omitted (`{SNAPSHOT_CRIME_FILE}` not bundled) |"
        in omit_summary
    )
    explicit_omit_summary = rs.format_markdown_summary(
        rs.RefreshResult(
            publish_result=result_omit.publish_result,
            weekday=result_omit.weekday,
            saturday=result_omit.saturday,
            live_delays=result_omit.live_delays,
            tfl_archive_source=result_omit.tfl_archive_source,
            walks_source=result_omit.walks_source,
            rents_source=result_omit.rents_source,
            crime_source="omitted",
        )
    )
    assert (
        f"| Crime H3 hexes | omitted (`{SNAPSHOT_CRIME_FILE}` not bundled) |"
        in explicit_omit_summary
    )

    # Case 3: reuse_r2_crime=False disables R2 fallback and omits crime.bin.
    store_no_reuse, s3_client_no_reuse = _make_store(
        {"snapshots/latest/crime.bin": existing_crime_bytes}
    )
    assert (
        store_no_reuse.config.bucket,
        f"snapshots/latest/{SNAPSHOT_CRIME_FILE}",
    ) in s3_client_no_reuse.objects
    out_no_reuse = tmp_path / "out_outage_no_reuse"
    caplog.clear()
    with (
        caplog.at_level("WARNING"),
        httpx.Client(transport=httpx.MockTransport(outage_handler)) as client,
    ):
        result_no_reuse = rs.refresh_snapshot(
            out_dir=out_no_reuse,
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_crime=True,
            reuse_r2_crime=False,
            police_source="https://data.police.uk/data/archive/latest.zip",
            population_source="https://nomis.example.test/census2021-ts001.zip",
            lookback_days=0,
            prefix="snapshots",
            update_latest=True,
            dry_run=False,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store_no_reuse,
            client=client,
        )

    assert "omitting crime.bin (--no-reuse-r2-crime" in caplog.text
    assert "falling back to existing R2" not in caplog.text
    assert result_no_reuse.publish_result.snapshot.manifest.has_crime is False
    assert result_no_reuse.crime_source is None
    assert not (out_no_reuse / SNAPSHOT_CRIME_FILE).exists()
    assert (
        store_no_reuse.config.bucket,
        f"snapshots/latest/{SNAPSHOT_CRIME_FILE}",
    ) not in s3_client_no_reuse.objects


def _corrupt_deflate_member(zip_bytes: bytes, member_name: str) -> bytes:
    """Corrupt the first raw DEFLATE byte of a ZIP entry for zlib.error."""
    buf = bytearray(zip_bytes)
    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
        info = zf.getinfo(member_name)
        lfh_offset = info.header_offset
        lfh = struct.unpack_from("<4sHHHHHIIIHH", buf, lfh_offset)
        data_offset = lfh_offset + 30 + lfh[9] + lfh[10]
    buf[data_offset] = 0x07
    return bytes(buf)


def test_refresh_snapshot_crime_outage_variants_and_local_error_propagation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Fall back once on remote crime errors; fail on unreadable local CSV."""
    archive_path = _write_tfl_archive(
        tmp_path / "timetables.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(
                    code="1-VIC",
                    line="Victoria",
                    stops=_VICTORIA_STOPS,
                    start="2026-12-01",
                    end="2027-03-31",
                    departure="08:00:00",
                    journey_code="VJ_VIC",
                ),
            ),
        ],
    )
    osm_path = _write_sample_osm(tmp_path / "london.osm")
    kx_hex = h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9))
    existing_crime_bytes = serialize_crime_binary(
        CrimeTable(
            months_covered=12,
            latest_year_month=encode_year_month(2026, 9),
            hex_h3_indices=(kx_hex,),
            residential_rate_x10=(420,),
            total_rate_x10=(580,),
            violence_rate_x10=(180,),
            asb_order_rate_x10=(140,),
            burglary_robbery_rate_x10=(50,),
            vehicle_rate_x10=(50,),
            percentile_rank=(100,),
            hex_flags=(0,),
        )
    )

    pop_csv = tmp_path / "ts001.csv"
    pop_csv.write_text(
        "date,geography,geography code,Residence type: Total; measures: Value\n"
        "2021,Camden 021A,E01000950,1500\n",
        encoding="utf-8",
    )
    met_valid_row = (
        b"Crime ID,Month,Reported by,Falls within,Longitude,Latitude,"
        b"Location,LSOA code,LSOA name,Crime type,Last outcome category,Context\n"
        b"c1,2026-10,Metropolitan Police Service,Metropolitan Police Service,"
        b"-0.1238,51.5308,St,E01000950,Camden 021A,Burglary,,\n"
    )
    col_valid_row = (
        b"Crime ID,Month,Reported by,Falls within,Longitude,Latitude,"
        b"Location,LSOA code,LSOA name,Crime type,Last outcome category,Context\n"
        b"c2,2026-10,City of London Police,City of London Police,"
        b"-0.0900,51.5150,St,E01000950,City of London 001A,Robbery,,\n"
    )

    # (a) HTTP 200 HTML maintenance page.
    html_page = b"<html><body>Scheduled maintenance</body></html>"

    # (b) Remote archive missing Met CSV (City of London only).
    missing_met_buf = io.BytesIO()
    with zipfile.ZipFile(missing_met_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("2026-10/2026-10-city-of-london-street.csv", col_valid_row)
    missing_met_zip = missing_met_buf.getvalue()

    # (c) Remote archive with corrupt DEFLATE stream.
    good_buf = io.BytesIO()
    with zipfile.ZipFile(good_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("2026-10/2026-10-metropolitan-street.csv", met_valid_row)
        zf.writestr("2026-10/2026-10-city-of-london-street.csv", col_valid_row)
    corrupt_deflate_zip = _corrupt_deflate_member(
        good_buf.getvalue(), "2026-10/2026-10-metropolitan-street.csv"
    )

    range_re = re.compile(r"^bytes=(\d+)-(\d+)$")
    real_build_snapshot = rs.build_snapshot

    for label, payload in (
        ("html_maintenance", html_page),
        ("missing_met_csv", missing_met_zip),
        ("corrupt_deflate", corrupt_deflate_zip),
    ):
        build_calls = 0

        def counting_build_snapshot(*args: Any, **kwargs: Any) -> Any:
            nonlocal build_calls
            build_calls += 1
            return real_build_snapshot(*args, **kwargs)

        monkeypatch.setattr(rs, "build_snapshot", counting_build_snapshot)

        def remote_handler(
            request: httpx.Request, *, _body: bytes = payload
        ) -> httpx.Response:
            if request.method == "HEAD":
                return httpx.Response(
                    200,
                    headers={
                        "Accept-Ranges": "bytes",
                        "Content-Length": str(len(_body)),
                    },
                )
            range_hdr = request.headers.get("Range")
            if range_hdr is None:
                return httpx.Response(200, content=_body)
            match = range_re.fullmatch(range_hdr)
            assert match is not None
            start = int(match.group(1))
            end = min(int(match.group(2)), len(_body) - 1)
            chunk = _body[start : end + 1]
            return httpx.Response(
                206,
                content=chunk,
                headers={
                    "Content-Range": f"bytes {start}-{end}/{len(_body)}",
                    "Content-Length": str(len(chunk)),
                },
            )

        store, s3_client = _make_store(
            {"snapshots/latest/crime.bin": existing_crime_bytes}
        )
        out_dir = tmp_path / f"out_{label}"
        caplog.clear()
        with (
            caplog.at_level("WARNING"),
            httpx.Client(transport=httpx.MockTransport(remote_handler)) as client,
        ):
            res = rs.refresh_snapshot(
                out_dir=out_dir,
                tfl_archive_path=archive_path,
                osm_path=osm_path,
                build_crime=True,
                police_source="https://data.police.uk/data/archive/latest.zip",
                population_source=str(pop_csv),
                lookback_days=0,
                prefix="snapshots",
                update_latest=True,
                dry_run=False,
                today=date(2026, 12, 27),
                built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
                store=store,
                client=client,
            )

        assert build_calls == 1, f"build_snapshot repeated on {label}"
        assert "Building fresh crime.bin failed" in caplog.text
        assert res.publish_result.snapshot.manifest.has_crime is True
        assert res.crime_source == "r2:snapshots/latest/crime.bin"
        assert (out_dir / SNAPSHOT_CRIME_FILE).read_bytes() == existing_crime_bytes
        assert any(
            key == f"snapshots/2026-12-27/{SNAPSHOT_CRIME_FILE}"
            for key, _ in s3_client.upload_log
        )

    monkeypatch.setattr(rs, "build_snapshot", real_build_snapshot)

    # (d) Unreadable local police CSV must fail, never publish without crime.
    unreadable_csv = tmp_path / "2026-10-metropolitan-street.csv"
    unreadable_csv.write_bytes(met_valid_row)
    store_local_err, s3_local_err = _make_store()

    if hasattr(os, "geteuid") and os.geteuid() != 0:
        unreadable_csv.chmod(0o000)
        try:
            with pytest.raises(PermissionError):
                rs.refresh_snapshot(
                    out_dir=tmp_path / "out_unreadable",
                    tfl_archive_path=archive_path,
                    osm_path=osm_path,
                    build_crime=True,
                    police_source=str(unreadable_csv),
                    population_source=str(pop_csv),
                    lookback_days=0,
                    prefix="snapshots",
                    update_latest=True,
                    dry_run=False,
                    today=date(2026, 12, 27),
                    store=store_local_err,
                )
        finally:
            unreadable_csv.chmod(0o644)
    else:
        orig_read_bytes = Path.read_bytes

        def deny_csv(self: Path) -> bytes:
            if self == unreadable_csv:
                raise PermissionError(f"Permission denied: {self}")
            return orig_read_bytes(self)

        monkeypatch.setattr(Path, "read_bytes", deny_csv)
        with pytest.raises(PermissionError):
            rs.refresh_snapshot(
                out_dir=tmp_path / "out_unreadable",
                tfl_archive_path=archive_path,
                osm_path=osm_path,
                build_crime=True,
                police_source=str(unreadable_csv),
                population_source=str(pop_csv),
                lookback_days=0,
                prefix="snapshots",
                update_latest=True,
                dry_run=False,
                today=date(2026, 12, 27),
                store=store_local_err,
            )

    assert s3_local_err.upload_log == []


def test_refresh_snapshot_preserves_r2_crime_on_unprojectable_and_unmatched_force(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Preserve R2 crime.bin on all-blank coords or zero-matched named force."""
    archive_path = _write_tfl_archive(
        tmp_path / "timetables.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(
                    code="1-VIC",
                    line="Victoria",
                    stops=_VICTORIA_STOPS,
                    start="2026-12-01",
                    end="2027-03-31",
                    departure="08:00:00",
                    journey_code="VJ_VIC",
                ),
            ),
        ],
    )
    osm_path = _write_sample_osm(tmp_path / "london.osm")
    kx_hex = h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9))
    existing_crime_bytes = serialize_crime_binary(
        CrimeTable(
            months_covered=12,
            latest_year_month=encode_year_month(2026, 9),
            hex_h3_indices=(kx_hex,),
            residential_rate_x10=(420,),
            total_rate_x10=(580,),
            violence_rate_x10=(180,),
            asb_order_rate_x10=(140,),
            burglary_robbery_rate_x10=(50,),
            vehicle_rate_x10=(50,),
            percentile_rank=(100,),
            hex_flags=(0,),
        )
    )
    pop_csv = tmp_path / "ts001.csv"
    pop_csv.write_text(
        "date,geography,geography code,Residence type: Total; measures: Value\n"
        "2021,Camden 021A,E01000950,1500\n",
        encoding="utf-8",
    )

    header = (
        b"Crime ID,Month,Reported by,Falls within,Longitude,Latitude,"
        b"Location,LSOA code,LSOA name,Crime type,Last outcome category,Context\n"
    )

    # (a) Unprojectable archive: all matched rows have blank coordinates.
    blank_met = (
        header + b"c1,2026-10,Metropolitan Police Service,Metropolitan Police Service,"
        b",,St,E01000950,Camden 021A,Burglary,,\n"
    )
    blank_col = (
        header + b"c2,2026-10,City of London Police,City of London Police,"
        b",,St,E01000950,City of London 001A,Robbery,,\n"
    )
    unproj_buf = io.BytesIO()
    with zipfile.ZipFile(unproj_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("2026-10/2026-10-metropolitan-street.csv", blank_met)
        zf.writestr("2026-10/2026-10-city-of-london-street.csv", blank_col)

    # (b) Named force contributing zero matched rows (City LSOA not in pop).
    valid_met = (
        header + b"c1,2026-10,Metropolitan Police Service,Metropolitan Police Service,"
        b"-0.1238,51.5308,St,E01000950,Camden 021A,Burglary,,\n"
    )
    unmatched_col = (
        header + b"c2,2026-10,City of London Police,City of London Police,"
        b"-0.0900,51.5150,St,E01099999,City of London 001A,Robbery,,\n"
    )
    unmatched_buf = io.BytesIO()
    with zipfile.ZipFile(unmatched_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("2026-10/2026-10-metropolitan-street.csv", valid_met)
        zf.writestr("2026-10/2026-10-city-of-london-street.csv", unmatched_col)

    range_re = re.compile(r"^bytes=(\d+)-(\d+)$")
    police_url = "https://data.police.uk/data/archive/latest.zip"

    for label, zip_bytes, expected_msg in (
        ("unprojectable_blank_coords", unproj_buf.getvalue(), "no valid coordinates"),
        (
            "city_zero_matched_rows",
            unmatched_buf.getvalue(),
            "contributed no usable rows for 2026-10",
        ),
    ):

        def handler(
            request: httpx.Request, *, _body: bytes = zip_bytes
        ) -> httpx.Response:
            if request.method == "HEAD":
                return httpx.Response(
                    200,
                    headers={
                        "Accept-Ranges": "bytes",
                        "Content-Length": str(len(_body)),
                    },
                )
            match = range_re.fullmatch(request.headers["Range"])
            assert match is not None
            start = int(match.group(1))
            end = min(int(match.group(2)), len(_body) - 1)
            chunk = _body[start : end + 1]
            return httpx.Response(
                206,
                content=chunk,
                headers={
                    "Content-Range": f"bytes {start}-{end}/{len(_body)}",
                    "Content-Length": str(len(chunk)),
                },
            )

        with (
            httpx.Client(transport=httpx.MockTransport(handler)) as client,
            pytest.raises(CrimeSourceError, match=expected_msg),
        ):
            load_crime_inputs(
                police_source=police_url,
                population_source=pop_csv,
                months=12,
                client=client,
            )

        store, s3_client = _make_store(
            {"snapshots/latest/crime.bin": existing_crime_bytes}
        )
        out_dir = tmp_path / f"out_{label}"
        caplog.clear()
        with (
            caplog.at_level("WARNING"),
            httpx.Client(transport=httpx.MockTransport(handler)) as client,
        ):
            res = rs.refresh_snapshot(
                out_dir=out_dir,
                tfl_archive_path=archive_path,
                osm_path=osm_path,
                build_crime=True,
                police_source=police_url,
                population_source=str(pop_csv),
                lookback_days=0,
                prefix="snapshots",
                update_latest=True,
                dry_run=False,
                today=date(2026, 12, 27),
                built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
                store=store,
                client=client,
            )

        assert "Building fresh crime.bin failed" in caplog.text
        assert res.publish_result.snapshot.manifest.has_crime is True
        assert res.publish_result.snapshot.crime_served_hexes == 1
        assert res.crime_source == "r2:snapshots/latest/crime.bin"
        assert (out_dir / SNAPSHOT_CRIME_FILE).read_bytes() == existing_crime_bytes
        assert any(
            key == f"snapshots/2026-12-27/{SNAPSHOT_CRIME_FILE}"
            for key, _ in s3_client.upload_log
        )


def test_refresh_snapshot_preserves_r2_crime_on_renamed_categories_and_swapped_coords(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Preserve R2 crime.bin on zero-residential or off-London remote feeds."""
    archive_path = _write_tfl_archive(
        tmp_path / "timetables.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(
                    code="1-VIC",
                    line="Victoria",
                    stops=_VICTORIA_STOPS,
                    start="2026-12-01",
                    end="2027-03-31",
                    departure="08:00:00",
                    journey_code="VJ_VIC",
                ),
            ),
        ],
    )
    osm_path = _write_sample_osm(tmp_path / "london.osm")
    kx_hex = h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9))
    existing_crime_bytes = serialize_crime_binary(
        CrimeTable(
            months_covered=12,
            latest_year_month=encode_year_month(2026, 9),
            hex_h3_indices=(kx_hex,),
            residential_rate_x10=(420,),
            total_rate_x10=(580,),
            violence_rate_x10=(180,),
            asb_order_rate_x10=(140,),
            burglary_robbery_rate_x10=(50,),
            vehicle_rate_x10=(50,),
            percentile_rank=(100,),
            hex_flags=(0,),
        )
    )
    pop_csv = tmp_path / "ts001.csv"
    pop_csv.write_text(
        "date,geography,geography code,Residence type: Total; measures: Value\n"
        "2021,Camden 021A,E01000950,1500\n",
        encoding="utf-8",
    )

    header = (
        b"Crime ID,Month,Reported by,Falls within,Longitude,Latitude,"
        b"Location,LSOA code,LSOA name,Crime type,Last outcome category,Context\n"
    )

    # (a) Renamed categories: all rows fall outside the 4 residential buckets.
    renamed_met = (
        header + b"c1,2026-10,Metropolitan Police Service,Metropolitan Police Service,"
        b"-0.1238,51.5308,St,E01000950,Camden 021A,Renamed category A,,\n"
    )
    renamed_col = (
        header + b"c2,2026-10,City of London Police,City of London Police,"
        b"-0.0900,51.5150,St,E01000950,City of London 001A,Shoplifting,,\n"
    )
    renamed_buf = io.BytesIO()
    with zipfile.ZipFile(renamed_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("2026-10/2026-10-metropolitan-street.csv", renamed_met)
        zf.writestr("2026-10/2026-10-city-of-london-street.csv", renamed_col)

    # (b) Swapped lat/lon: residential categories present, coords off London.
    swapped_met = (
        header + b"c1,2026-10,Metropolitan Police Service,Metropolitan Police Service,"
        b"51.5308,-0.1238,St,E01000950,Camden 021A,Burglary,,\n"
    )
    swapped_col = (
        header + b"c2,2026-10,City of London Police,City of London Police,"
        b"51.5150,-0.0900,St,E01000950,City of London 001A,Robbery,,\n"
    )
    swapped_buf = io.BytesIO()
    with zipfile.ZipFile(swapped_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("2026-10/2026-10-metropolitan-street.csv", swapped_met)
        zf.writestr("2026-10/2026-10-city-of-london-street.csv", swapped_col)

    range_re = re.compile(r"^bytes=(\d+)-(\d+)$")
    police_url = "https://data.police.uk/data/archive/latest.zip"

    for label, zip_bytes, expected_warn in (
        (
            "renamed_categories",
            renamed_buf.getvalue(),
            "zero residential-category crime rows",
        ),
        (
            "swapped_lat_lon",
            swapped_buf.getvalue(),
            "no coordinates within Greater London bounds",
        ),
    ):

        def handler(
            request: httpx.Request, *, _body: bytes = zip_bytes
        ) -> httpx.Response:
            if request.method == "HEAD":
                return httpx.Response(
                    200,
                    headers={
                        "Accept-Ranges": "bytes",
                        "Content-Length": str(len(_body)),
                    },
                )
            match = range_re.fullmatch(request.headers["Range"])
            assert match is not None
            start = int(match.group(1))
            end = min(int(match.group(2)), len(_body) - 1)
            chunk = _body[start : end + 1]
            return httpx.Response(
                206,
                content=chunk,
                headers={
                    "Content-Range": f"bytes {start}-{end}/{len(_body)}",
                    "Content-Length": str(len(chunk)),
                },
            )

        # Confirm load_crime_inputs succeeds so refresh_snapshot's guard
        # triggers the fallback before build_snapshot and validation.
        with httpx.Client(transport=httpx.MockTransport(handler)) as client:
            preloaded = load_crime_inputs(
                police_source=police_url,
                population_source=pop_csv,
                months=12,
                client=client,
            )
        assert preloaded.lsoa_counts
        assert preloaded.unique_points

        store, s3_client = _make_store(
            {"snapshots/latest/crime.bin": existing_crime_bytes}
        )
        out_dir = tmp_path / f"out_{label}"
        caplog.clear()
        with (
            caplog.at_level("WARNING"),
            httpx.Client(transport=httpx.MockTransport(handler)) as client,
        ):
            res = rs.refresh_snapshot(
                out_dir=out_dir,
                tfl_archive_path=archive_path,
                osm_path=osm_path,
                build_crime=True,
                police_source=police_url,
                population_source=str(pop_csv),
                lookback_days=0,
                prefix="snapshots",
                update_latest=True,
                dry_run=False,
                today=date(2026, 12, 27),
                built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
                store=store,
                client=client,
            )

        assert "Building fresh crime.bin failed" in caplog.text
        assert expected_warn in caplog.text
        assert res.publish_result.snapshot.manifest.has_crime is True
        assert res.publish_result.snapshot.crime_served_hexes == 1
        assert res.crime_source == "r2:snapshots/latest/crime.bin"
        assert (out_dir / SNAPSHOT_CRIME_FILE).read_bytes() == existing_crime_bytes
        assert any(
            key == f"snapshots/2026-12-27/{SNAPSHOT_CRIME_FILE}"
            for key, _ in s3_client.upload_log
        )
        summary = rs.format_markdown_summary(res)
        assert "source: `r2:snapshots/latest/crime.bin`" in summary


def test_main_returns_exit_code_1_on_corrupt_local_tfl_archive(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Return CLI exit code 1 when local --tfl-archive is a corrupt ZIP."""
    corrupt_tfl = tmp_path / "corrupt_tfl.zip"
    corrupt_tfl.write_bytes(b"not-a-valid-zip-archive")
    osm_path = _write_sample_osm(tmp_path / "london.osm")
    monkeypatch.setattr(rs, "load_dotenv", lambda: None)

    exit_code = rs.main(
        [
            "--out-dir",
            str(tmp_path / "out_corrupt"),
            "--tfl-archive",
            str(corrupt_tfl),
            "--osm",
            str(osm_path),
            "--lookback-days",
            "0",
            "--dry-run",
        ]
    )
    assert exit_code == 1
    assert "error:" in capsys.readouterr().err


@pytest.mark.parametrize(
    "r2_exc",
    [
        BotoCoreError(),
        ClientError(
            {"Error": {"Code": "InternalError", "Message": "R2 unavailable"}},
            "GetObject",
        ),
    ],
)
def test_main_returns_exit_code_1_on_r2_errors(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    r2_exc: Exception,
) -> None:
    """Return CLI exit code 1 cleanly when R2 raises BotoCore/ClientError."""

    def raise_r2_error(**_kwargs: Any) -> Any:
        raise r2_exc

    monkeypatch.setattr(rs, "load_dotenv", lambda: None)
    monkeypatch.setattr(rs, "refresh_snapshot", raise_r2_error)

    exit_code = rs.main(["--out-dir", str(tmp_path / "out_r2_err"), "--dry-run"])
    assert exit_code == 1
    assert "error:" in capsys.readouterr().err


def test_refresh_snapshot_remote_crime_loads_inputs_once_and_forwards(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Preload remote crime inputs once and forward to build_snapshot."""
    archive_path = _write_tfl_archive(
        tmp_path / "timetables.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(
                    code="1-VIC",
                    line="Victoria",
                    stops=_VICTORIA_STOPS,
                    start="2026-12-01",
                    end="2027-03-31",
                    departure="08:00:00",
                    journey_code="VJ_VIC",
                ),
            ),
        ],
    )
    osm_path = _write_sample_osm(tmp_path / "london.osm")

    pop_buf = io.BytesIO()
    with zipfile.ZipFile(pop_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "census2021-ts001-lsoa.csv",
            "date,geography,geography code,"
            "Residence type: Total; measures: Value\n"
            "2021,Camden 021A,E01000950,1500\n",
        )
    pop_zip_bytes = pop_buf.getvalue()

    header = (
        b"Crime ID,Month,Reported by,Falls within,Longitude,Latitude,"
        b"Location,LSOA code,LSOA name,Crime type,Last outcome category,Context\n"
    )
    met_csv = (
        header
        + b"c1,2026-10,Metropolitan Police Service,Metropolitan Police Service,"
        + b"-0.1238,51.5308,On or near Euston Rd,E01000950,Camden 021A,Burglary,,\n"
    )
    col_csv = (
        header
        + b"c2,2026-10,City of London Police,City of London Police,"
        + b"-0.0900,51.5150,On or near Cheapside,E01000950,"
        + b"City of London 001A,Robbery,,\n"
    )
    police_buf = io.BytesIO()
    with zipfile.ZipFile(police_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("2026-10/2026-10-metropolitan-street.csv", met_csv)
        zf.writestr("2026-10/2026-10-city-of-london-street.csv", col_csv)
    police_zip_bytes = police_buf.getvalue()

    police_url = "https://custom.police.test/data/archive/custom.zip"
    pop_url = "https://custom.ons.test/census2021-ts001.zip"
    crime_cache_dir = tmp_path / "crime_cache"
    range_re = re.compile(r"^bytes=(\d+)-(\d+)$")

    def remote_handler(request: httpx.Request) -> httpx.Response:
        url_str = str(request.url)
        if url_str == pop_url:
            return httpx.Response(200, content=pop_zip_bytes)
        if url_str == police_url:
            if request.method == "HEAD":
                return httpx.Response(
                    200,
                    headers={
                        "Accept-Ranges": "bytes",
                        "Content-Length": str(len(police_zip_bytes)),
                    },
                )
            range_hdr = request.headers.get("Range")
            if range_hdr is None:
                return httpx.Response(200, content=police_zip_bytes)
            match = range_re.fullmatch(range_hdr)
            assert match is not None
            start = int(match.group(1))
            end = min(int(match.group(2)), len(police_zip_bytes) - 1)
            chunk = police_zip_bytes[start : end + 1]
            return httpx.Response(
                206,
                content=chunk,
                headers={
                    "Content-Range": f"bytes {start}-{end}/{len(police_zip_bytes)}",
                    "Content-Length": str(len(chunk)),
                },
            )
        raise AssertionError(f"Unexpected HTTP request: {request.method} {url_str}")

    real_load_crime_inputs = rs.load_crime_inputs
    real_build_snapshot = rs.build_snapshot
    load_calls: list[dict[str, Any]] = []
    loaded_results: list[Any] = []
    build_calls: list[dict[str, Any]] = []

    def spy_load_crime_inputs(**kwargs: Any) -> Any:
        load_calls.append(kwargs)
        result = real_load_crime_inputs(**kwargs)
        loaded_results.append(result)
        return result

    def fail_duplicate_crime_load(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("build_crime_snapshot must reuse preloaded crime_inputs")

    def spy_build_snapshot(**kwargs: Any) -> Any:
        build_calls.append(kwargs)
        return real_build_snapshot(**kwargs)

    monkeypatch.setattr(rs, "load_crime_inputs", spy_load_crime_inputs)
    monkeypatch.setattr(crime_mod, "load_crime_inputs", fail_duplicate_crime_load)
    monkeypatch.setattr(rs, "build_snapshot", spy_build_snapshot)

    store, _ = _make_store()
    out_dir = tmp_path / "out_remote_crime"
    with httpx.Client(transport=httpx.MockTransport(remote_handler)) as client:
        result = rs.refresh_snapshot(
            out_dir=out_dir,
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_crime=True,
            police_source=police_url,
            population_source=pop_url,
            crime_cache_dir=crime_cache_dir,
            crime_months=6,
            lookback_days=0,
            prefix="snapshots",
            dry_run=True,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store,
            client=client,
        )

    assert len(load_calls) == 1
    assert load_calls[0] == {
        "police_source": police_url,
        "population_source": pop_url,
        "months": 6,
        "cache_dir": crime_cache_dir,
        "client": client,
    }
    assert len(build_calls) == 1
    assert build_calls[0]["build_crime"] is True
    assert build_calls[0]["crime_inputs"] is loaded_results[0]
    assert build_calls[0]["police_source"] == police_url
    assert build_calls[0]["population_source"] == pop_url
    assert build_calls[0]["crime_cache_dir"] == crime_cache_dir
    assert build_calls[0]["crime_months"] == 6

    snap = result.publish_result.snapshot
    assert snap.manifest.has_crime is True
    assert snap.crime_served_hexes > 0
    expected_source = "data.police.uk + ONS Census 2021 TS001 (1m ending 2026-10)"
    assert snap.manifest.sources["crime"] == expected_source
    assert result.crime_source == expected_source

    # Forces outside London load later, so a failure there must fall back too.
    def fail_nearby(**_kwargs: Any) -> Any:
        raise crime_mod.CrimeSourceError("Kent is unavailable")

    monkeypatch.setattr(crime_mod, "load_nearby_crime_inputs", fail_nearby)
    published = (out_dir / SNAPSHOT_CRIME_FILE).read_bytes()
    store, _ = _make_store({f"snapshots/latest/{SNAPSHOT_CRIME_FILE}": published})
    with httpx.Client(transport=httpx.MockTransport(remote_handler)) as client:
        result = rs.refresh_snapshot(
            out_dir=tmp_path / "out_nearby_outage",
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_crime=True,
            police_source=police_url,
            population_source=pop_url,
            lookback_days=0,
            prefix="snapshots",
            dry_run=True,
            today=date(2026, 12, 27),
            store=store,
            client=client,
        )
    assert result.crime_source == f"r2:snapshots/latest/{SNAPSHOT_CRIME_FILE}"
    assert (
        tmp_path / "out_nearby_outage" / SNAPSHOT_CRIME_FILE
    ).read_bytes() == published


def test_cli_forwards_non_default_crime_flags(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Forward non-default crime build and --crime-bin flags from main()."""
    recorded: list[dict[str, Any]] = []

    def fake_refresh(**kwargs: Any) -> Any:
        recorded.append(kwargs)
        raise ValueError("stop-early")

    monkeypatch.setattr(rs, "load_dotenv", lambda: None)
    monkeypatch.setattr(rs, "refresh_snapshot", fake_refresh)

    cache_dir = tmp_path / "crime_cache"
    police_src = "https://custom.police.test/latest.zip"
    pop_src = "https://custom.ons.test/ts001.zip"
    code_build = rs.main(
        [
            "--build-crime",
            "--police-source",
            police_src,
            "--population-source",
            pop_src,
            "--crime-cache-dir",
            str(cache_dir),
            "--crime-months",
            "6",
            "--no-reuse-r2-crime",
            "--dry-run",
        ]
    )
    assert code_build == 2
    assert recorded[0]["build_crime"] is True
    assert recorded[0]["police_source"] == police_src
    assert recorded[0]["population_source"] == pop_src
    assert recorded[0]["crime_cache_dir"] == cache_dir
    assert recorded[0]["crime_months"] == 6
    assert recorded[0]["crime_bin"] is None
    assert recorded[0]["reuse_r2_crime"] is False

    crime_bin = tmp_path / "prebuilt_crime.bin"
    code_bin = rs.main(["--crime-bin", str(crime_bin), "--dry-run"])
    assert code_bin == 2
    assert recorded[1]["build_crime"] is False
    assert recorded[1]["crime_bin"] == str(crime_bin)
    assert recorded[1]["police_source"] is None
    assert recorded[1]["population_source"] is None
    assert recorded[1]["crime_cache_dir"] is None
    assert recorded[1]["reuse_r2_crime"] is True


@pytest.mark.parametrize(
    ("kwargs", "expected_match"),
    [
        pytest.param(
            {"build_crime": True, "crime_bin": "crime.bin"},
            "Cannot specify both --build-crime and --crime-bin",
            id="build-and-bin-conflict",
        ),
        pytest.param(
            {"build_crime": True, "crime_months": 0},
            "crime_months must be an integer >= 1",
            id="months-zero",
        ),
        pytest.param(
            {"build_crime": True, "crime_months": -3},
            "crime_months must be an integer >= 1",
            id="months-negative",
        ),
        pytest.param(
            {"build_crime": True, "crime_months": True},
            "crime_months must be an integer >= 1",
            id="months-bool-true",
        ),
        pytest.param(
            {"build_crime": True, "crime_months": False},
            "crime_months must be an integer >= 1",
            id="months-bool-false",
        ),
        pytest.param(
            {"police_source": "https://example.test/police.zip"},
            "require --build-crime",
            id="police-source-without-build",
        ),
        pytest.param(
            {"population_source": "https://example.test/pop.zip"},
            "require --build-crime",
            id="population-source-without-build",
        ),
        pytest.param(
            {"crime_cache_dir": Path("cache")},
            "require --build-crime",
            id="cache-dir-without-build",
        ),
        pytest.param(
            {"crime_months": 6},
            "require --build-crime",
            id="non-default-months-without-build",
        ),
        pytest.param(
            {"crime_bin": "__missing__"},
            "Crime binary does not exist",
            id="missing-local-crime-bin",
        ),
        pytest.param(
            {"crime_bin": "__dir__"},
            "Crime binary does not exist",
            id="dir-as-local-crime-bin",
        ),
    ],
)
def test_refresh_snapshot_crime_option_guards_and_local_crime_bin(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    kwargs: dict[str, Any],
    expected_match: str,
) -> None:
    """Reject invalid crime options and bad local --crime-bin early."""
    resolved_kwargs = dict(kwargs)
    if resolved_kwargs.get("crime_bin") == "__missing__":
        resolved_kwargs["crime_bin"] = str(tmp_path / "missing_crime.bin")
    elif resolved_kwargs.get("crime_bin") == "__dir__":
        crime_dir = tmp_path / "crime_dir"
        crime_dir.mkdir()
        resolved_kwargs["crime_bin"] = str(crime_dir)

    def fail_on_http(request: httpx.Request) -> httpx.Response:
        raise AssertionError(f"Unexpected HTTP download: {request.url}")

    def fail_walks(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("resolve_walks_input should not execute")

    monkeypatch.setattr(rs, "resolve_walks_input", fail_walks)

    with (
        httpx.Client(transport=httpx.MockTransport(fail_on_http)) as client,
        pytest.raises(ValueError, match=expected_match),
    ):
        rs.refresh_snapshot(
            out_dir=tmp_path / "out_guard",
            tfl_archive_url="https://example.test/timetables.zip",
            lookback_days=0,
            dry_run=True,
            client=client,
            **resolved_kwargs,
        )


@pytest.mark.parametrize(
    ("case", "expected_match"),
    [
        pytest.param(
            "missing_police",
            "--police-source does not exist",
            id="missing-local-police",
        ),
        pytest.param(
            "missing_population",
            "--population-source does not exist",
            id="missing-local-population",
        ),
        pytest.param(
            "dir_population",
            "--population-source is a directory",
            id="dir-as-local-population",
        ),
        pytest.param(
            "file_cache_dir",
            "--crime-cache-dir exists and is not a directory",
            id="file-as-crime-cache-dir",
        ),
    ],
)
def test_refresh_snapshot_validates_local_crime_sources_before_downloads(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    case: str,
    expected_match: str,
) -> None:
    """Fail fast on invalid local crime paths before resolve_walks_input."""
    valid_police = tmp_path / "police.csv"
    valid_police.write_text("h\n", encoding="utf-8")
    valid_pop = tmp_path / "pop.csv"
    valid_pop.write_text("h\n", encoding="utf-8")
    pop_dir = tmp_path / "pop_dir"
    pop_dir.mkdir()
    cache_file = tmp_path / "cache_file"
    cache_file.write_text("not-a-dir", encoding="utf-8")

    kwargs: dict[str, Any] = {
        "build_crime": True,
        "police_source": str(valid_police),
        "population_source": str(valid_pop),
    }
    if case == "missing_police":
        kwargs["police_source"] = str(tmp_path / "missing_police.zip")
    elif case == "missing_population":
        kwargs["population_source"] = str(tmp_path / "missing_pop.zip")
    elif case == "dir_population":
        kwargs["population_source"] = str(pop_dir)
    elif case == "file_cache_dir":
        kwargs["crime_cache_dir"] = cache_file

    def fail_on_http(request: httpx.Request) -> httpx.Response:
        raise AssertionError(f"Unexpected HTTP download: {request.url}")

    def fail_walks(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("resolve_walks_input should not execute")

    monkeypatch.setattr(rs, "resolve_walks_input", fail_walks)

    with (
        httpx.Client(transport=httpx.MockTransport(fail_on_http)) as client,
        pytest.raises(ValueError, match=expected_match),
    ):
        rs.refresh_snapshot(
            out_dir=tmp_path / f"out_{case}",
            tfl_archive_url="https://example.test/timetables.zip",
            lookback_days=0,
            dry_run=True,
            client=client,
            **kwargs,
        )


def _make_sample_neighbourhood_bytes() -> bytes:
    """Build a valid 1-hex LCMN v1 binary covering King's Cross."""
    kx_hex = h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9))
    return serialize_neighbourhood_binary(
        NeighbourhoodTable(
            hex_h3_indices=(kx_hex,),
            borough_name_idx=(1,),
            outcode_idx=(2,),
            council_tax_band_d_gbp=(1975,),
            park_walk_mins=(5,),
            supermarket_walk_mins=(3,),
            gym_walk_mins=(4,),
            gigabit_pct=(95,),
            median_download_mbps=(0,),
            no2_ugm3_x10=(245,),
            pm25_ugm3_x10=(94,),
            string_table=("", "Camden", "N1C"),
        )
    )


_OFSTED_POSTCODE_CSV = (
    b"URN,School name,Postcode,Overall effectiveness\n"
    b"100001,King's Cross Academy,N1C 4AG,1\n"
)


def _write_sample_nb_csvs(tmp_path: Path) -> dict[str, Path]:
    """Write minimal local ONSPD, Council Tax, Defra, and Ofcom CSV files."""
    onspd = tmp_path / "onspd.csv"
    onspd.write_text(
        "pcds,lat,lon,lad25cd\nN1C 4AG,51.5308,-0.1238,E09000007\n",
        encoding="utf-8",
    )
    ct = tmp_path / "ct.csv"
    ct.write_text(
        "ONS Code,Authority,Band D\nE09000007,Camden,1975.50\n", encoding="utf-8"
    )
    no2 = tmp_path / "no2.csv"
    no2.write_text(
        "no22024,,,\n2024,,,\nannual mean,,,\nug m-3,,,\n,,,\n"
        "gridcode,x,y,no22024\n1,530500,183500,24.5\n",
        encoding="utf-8",
    )
    pm25 = tmp_path / "pm25.csv"
    pm25.write_text(
        "pm252024g,,,\n2024,,,\nannual mean,,,\nug m-3,,,\n,,,\n"
        "gridcode,x,y,pm252024g\n1,530500,183500,9.4\n",
        encoding="utf-8",
    )
    bb_cov = tmp_path / "bb_cov.csv"
    bb_cov.write_text(
        f"postcode,{_OFCOM_SHARES}\nN1C 4AG,95.0,95.0,95.0\n",
        encoding="utf-8",
    )
    return {
        "onspd": onspd,
        "ct": ct,
        "no2": no2,
        "pm25": pm25,
        "bb_cov": bb_cov,
    }


def test_resolve_neighbourhood_input_local_r2_build_and_no_reuse(
    tmp_path: Path,
) -> None:
    """Resolve neighbourhood.bin from disk, R2, auto-reuse, or fresh build."""
    nb_bytes = _make_sample_neighbourhood_bytes()
    nb_path = tmp_path / "local_nb.bin"
    nb_path.write_bytes(nb_bytes)
    store, _ = _make_store(
        {
            f"snapshots/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}": nb_bytes,
            f"snapshots/latest/{SNAPSHOT_PLACES_FILE}": b"places",
            "snapshots/latest/manifest.json": b"manifest",
            "custom/nb.bin": nb_bytes,
            "nb.bin": nb_bytes,
            SNAPSHOT_PLACES_FILE: b"root places",
        }
    )

    assert rs.resolve_neighbourhood_input(
        build_neighbourhood=True,
        neighbourhood_bin=None,
        reuse_r2_neighbourhood=True,
        prefix="snapshots",
        staging_dir=tmp_path / "s1",
        store=store,
    ) == (None, None)

    p_local, src_local = rs.resolve_neighbourhood_input(
        build_neighbourhood=False,
        neighbourhood_bin=str(nb_path),
        reuse_r2_neighbourhood=False,
        prefix="snapshots",
        staging_dir=tmp_path / "s2",
        store=None,
    )
    assert p_local == nb_path
    assert src_local == "local:local_nb.bin"

    p_r2, src_r2 = rs.resolve_neighbourhood_input(
        build_neighbourhood=False,
        neighbourhood_bin=None,
        reuse_r2_neighbourhood=True,
        prefix="snapshots",
        staging_dir=tmp_path / "s3",
        store=store,
    )
    assert p_r2 is not None and p_r2.read_bytes() == nb_bytes
    assert src_r2 == f"r2:snapshots/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}"
    # Bring the names along, and manage without them when there are none.
    assert p_r2.with_name(SNAPSHOT_PLACES_FILE).read_bytes() == b"places"
    assert p_r2.with_name("manifest.json").read_bytes() == b"manifest"

    p_custom, src_custom = rs.resolve_neighbourhood_input(
        build_neighbourhood=False,
        neighbourhood_bin="r2://custom/nb.bin",
        reuse_r2_neighbourhood=False,
        prefix="snapshots",
        staging_dir=tmp_path / "s4",
        store=store,
    )
    assert p_custom is not None and p_custom.read_bytes() == nb_bytes
    assert src_custom == "r2:custom/nb.bin"
    assert not p_custom.with_name(SNAPSHOT_PLACES_FILE).exists()

    p_root, src_root = rs.resolve_neighbourhood_input(
        build_neighbourhood=False,
        neighbourhood_bin="r2://nb.bin",
        reuse_r2_neighbourhood=False,
        prefix="snapshots",
        staging_dir=tmp_path / "s4-root",
        store=store,
    )
    assert p_root is not None and src_root == "r2:nb.bin"
    assert p_root.with_name(SNAPSHOT_PLACES_FILE).read_bytes() == b"root places"

    assert rs.resolve_neighbourhood_input(
        build_neighbourhood=False,
        neighbourhood_bin=None,
        reuse_r2_neighbourhood=False,
        prefix="snapshots",
        staging_dir=tmp_path / "s5",
        store=store,
    ) == (None, None)

    with pytest.raises(ValueError, match="Cannot specify both --build-neighbourhood"):
        rs.resolve_neighbourhood_input(
            build_neighbourhood=True,
            neighbourhood_bin=str(nb_path),
            reuse_r2_neighbourhood=True,
            prefix="snapshots",
            staging_dir=tmp_path / "s6",
            store=store,
        )

    with pytest.raises(ValueError, match="requires R2 credentials"):
        rs.resolve_neighbourhood_input(
            build_neighbourhood=False,
            neighbourhood_bin="r2",
            reuse_r2_neighbourhood=False,
            prefix="snapshots",
            staging_dir=tmp_path / "s7",
            store=None,
        )

    empty_store, _ = _make_store()
    with pytest.raises(ValueError, match="Neighbourhood binary not found in R2"):
        rs.resolve_neighbourhood_input(
            build_neighbourhood=False,
            neighbourhood_bin="r2",
            reuse_r2_neighbourhood=False,
            prefix="snapshots",
            staging_dir=tmp_path / "s8",
            store=empty_store,
        )


def test_refresh_snapshot_build_neighbourhood_end_to_end_and_cli(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Build and publish neighbourhood.bin via refresh_snapshot and CLI."""
    archive_path = _write_tfl_archive(
        tmp_path / "timetables.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(
                    code="1-VIC",
                    line="Victoria",
                    stops=_VICTORIA_STOPS,
                    start="2026-12-01",
                    end="2027-03-31",
                    departure="08:00:00",
                    journey_code="VJ_VIC",
                ),
            ),
        ],
    )
    osm_bytes = _write_sample_osm(tmp_path / "src_london.osm").read_bytes()
    nb_csvs = _write_sample_nb_csvs(tmp_path)

    # Verify OSM PBF/XML is downloaded once and reused for both walks and
    # neighbourhood amenities without double-downloading.
    osm_download_count = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal osm_download_count
        if request.url.path.endswith("london.osm"):
            osm_download_count += 1
            return httpx.Response(200, request=request, content=osm_bytes)
        raise AssertionError(f"Unexpected HTTP request: {request.url}")

    store, s3_client = _make_store(
        {
            "reference/onspd.csv": nb_csvs["onspd"].read_bytes(),
            "reference/ofsted.csv": _OFSTED_POSTCODE_CSV,
        }
    )
    out_dir = tmp_path / "out_nb"
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        result = rs.refresh_snapshot(
            out_dir=out_dir,
            tfl_archive_path=archive_path,
            osm_urls=("https://osm.example.test/london.osm",),
            build_neighbourhood=True,
            neighbourhood_onspd="r2://reference/onspd.csv",
            neighbourhood_ofsted_csv="r2://reference/ofsted.csv",
            neighbourhood_council_tax_source=str(nb_csvs["ct"]),
            neighbourhood_no2_source=str(nb_csvs["no2"]),
            neighbourhood_pm25_source=str(nb_csvs["pm25"]),
            neighbourhood_broadband_coverage_source=str(nb_csvs["bb_cov"]),
            lookback_days=0,
            prefix="snapshots",
            update_latest=True,
            dry_run=False,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store,
            client=client,
        )

    assert osm_download_count == 1
    snap = result.publish_result.snapshot
    assert snap.neighbourhood_school_hexes > 0
    assert snap.manifest.has_neighbourhood is True
    assert snap.neighbourhood_council_tax_hexes > 0
    assert snap.neighbourhood_broadband_hexes > 0
    assert snap.neighbourhood_air_quality_hexes > 0
    assert result.neighbourhood_source == "built"
    assert (out_dir / SNAPSHOT_NEIGHBOURHOOD_FILE).is_file()

    expected_order = (
        *SNAPSHOT_BINARY_FILES,
        SNAPSHOT_NEIGHBOURHOOD_FILE,
        SNAPSHOT_PLACES_FILE,
        "manifest.json",
    )
    assert [key for key, _ in s3_client.upload_log if ".compact." not in key] == [
        *(f"snapshots/2026-12-27/{f}" for f in expected_order),
        *(f"snapshots/latest/{f}" for f in expected_order),
    ]

    summary = rs.format_markdown_summary(result)
    assert "| Neighbourhood H3 hexes |" in summary
    assert "source: built" in summary
    assert f"`{SNAPSHOT_NEIGHBOURHOOD_FILE}`" in summary

    # CLI flag forwarding for --build-neighbourhood, --no-build-neighbourhood,
    # --neighbourhood-bin, --no-reuse-r2-neighbourhood, and source overrides.
    recorded: list[dict[str, Any]] = []

    def fake_refresh(**kwargs: Any) -> Any:
        recorded.append(kwargs)
        raise ValueError("stop-early")

    monkeypatch.setattr(rs, "load_dotenv", lambda: None)
    monkeypatch.setattr(rs, "refresh_snapshot", fake_refresh)
    nb_cache = tmp_path / "nb_cache"
    code1 = rs.main(
        [
            "--build-neighbourhood",
            "--neighbourhood-onspd",
            "r2://reference/onspd.csv",
            "--neighbourhood-ofsted-csv",
            "r2://reference/ofsted.csv",
            "--neighbourhood-council-tax-source",
            "https://gov.example.test/ct.ods",
            "--neighbourhood-no2-source",
            "https://uk-air.example.test/no2.csv",
            "--neighbourhood-pm25-source",
            "https://uk-air.example.test/pm25.csv",
            "--neighbourhood-broadband-coverage-source",
            "https://ofcom.example.test/bb_cov.zip",
            "--neighbourhood-broadband-performance-source",
            "https://ofcom.example.test/bb_perf.zip",
            "--neighbourhood-cache-dir",
            str(nb_cache),
            "--no-reuse-r2-neighbourhood",
            "--dry-run",
        ]
    )
    assert code1 == 2
    assert recorded[0]["build_neighbourhood"] is True
    assert recorded[0]["neighbourhood_onspd"] == "r2://reference/onspd.csv"
    assert recorded[0]["neighbourhood_ofsted_csv"] == "r2://reference/ofsted.csv"
    assert (
        recorded[0]["neighbourhood_council_tax_source"]
        == "https://gov.example.test/ct.ods"
    )
    assert (
        recorded[0]["neighbourhood_no2_source"] == "https://uk-air.example.test/no2.csv"
    )
    assert (
        recorded[0]["neighbourhood_pm25_source"]
        == "https://uk-air.example.test/pm25.csv"
    )
    assert (
        recorded[0]["neighbourhood_broadband_coverage_source"]
        == "https://ofcom.example.test/bb_cov.zip"
    )
    assert (
        recorded[0]["neighbourhood_broadband_performance_source"]
        == "https://ofcom.example.test/bb_perf.zip"
    )
    assert recorded[0]["neighbourhood_cache_dir"] == nb_cache
    assert recorded[0]["reuse_r2_neighbourhood"] is False

    code2 = rs.main(
        [
            "--no-build-neighbourhood",
            "--neighbourhood-bin",
            "r2",
            "--dry-run",
        ]
    )
    assert code2 == 2
    assert recorded[1]["build_neighbourhood"] is False
    assert recorded[1]["neighbourhood_bin"] == "r2"
    assert recorded[1]["reuse_r2_neighbourhood"] is True


@pytest.mark.parametrize(
    ("ofsted_spec", "with_onspd"),
    [
        pytest.param("https://gov.example.test/ofsted.csv", True, id="http-503"),
        pytest.param("r2://reference/malformed.csv", True, id="r2-malformed"),
        pytest.param("r2://reference/ofsted.csv", False, id="r2-needs-onspd"),
    ],
)
def test_refresh_snapshot_bad_remote_ofsted_falls_back_before_builds(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    ofsted_spec: str,
    with_onspd: bool,
) -> None:
    """Reuse the R2 neighbourhood.bin when a remote Ofsted CSV is unusable."""
    archive_path = _write_tfl_archive(
        tmp_path / "timetables.zip",
        [("tfl_1-VIC-_-y05-1.xml", _txc_document())],
    )
    nb_csvs = _write_sample_nb_csvs(tmp_path)
    existing_nb_bytes = _make_sample_neighbourhood_bytes()
    store, _ = _make_store(
        {
            f"snapshots/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}": existing_nb_bytes,
            "reference/malformed.csv": b"not,an,ofsted,file\n1,2,3,4\n",
            "reference/ofsted.csv": _OFSTED_POSTCODE_CSV,
        }
    )
    build_calls: list[bool] = []
    real_build = rs.build_snapshot

    def recording_build(**kwargs: Any) -> ValidatedSnapshot:
        build_calls.append(kwargs["build_neighbourhood"])
        return real_build(**kwargs)

    monkeypatch.setattr(rs, "build_snapshot", recording_build)

    def outage(request: httpx.Request) -> httpx.Response:
        return httpx.Response(503, request=request, headers={"Retry-After": "0"})

    out_dir = tmp_path / "out"
    with (
        caplog.at_level("WARNING"),
        httpx.Client(transport=httpx.MockTransport(outage)) as client,
    ):
        result = rs.refresh_snapshot(
            out_dir=out_dir,
            tfl_archive_path=archive_path,
            osm_path=_write_sample_osm(tmp_path / "london.osm"),
            build_neighbourhood=True,
            neighbourhood_onspd=str(nb_csvs["onspd"]) if with_onspd else None,
            neighbourhood_ofsted_csv=ofsted_spec,
            neighbourhood_no2_source=str(nb_csvs["no2"]),
            neighbourhood_pm25_source=str(nb_csvs["pm25"]),
            lookback_days=0,
            prefix="snapshots",
            dry_run=True,
            today=date(2026, 12, 27),
            store=store,
            client=client,
        )

    assert "Building fresh neighbourhood.bin failed" in caplog.text
    assert "Ofsted" in caplog.text
    assert build_calls == [False]
    assert result.neighbourhood_source == "preserved"
    assert (out_dir / SNAPSHOT_NEIGHBOURHOOD_FILE).read_bytes() == existing_nb_bytes


def test_refresh_snapshot_r2_ofsted_with_no_nearby_schools_falls_back(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Reuse the R2 neighbourhood.bin when R2 schools reach 0 hexes."""
    nb_csvs = _write_sample_nb_csvs(tmp_path)
    existing_nb_bytes = _make_sample_neighbourhood_bytes()
    store, _ = _make_store(
        {
            f"snapshots/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}": existing_nb_bytes,
            "reference/ofsted.csv": (
                b"URN,School name,Latitude,Longitude,Overall effectiveness\n"
                b"100002,Faraway School,51.491,-0.059,1\n"
            ),
        }
    )
    out_dir = tmp_path / "out"
    with caplog.at_level("WARNING"):
        result = rs.refresh_snapshot(
            out_dir=out_dir,
            tfl_archive_path=_write_tfl_archive(
                tmp_path / "timetables.zip",
                [("tfl_1-VIC-_-y05-1.xml", _txc_document())],
            ),
            osm_path=_write_sample_osm(tmp_path / "london.osm"),
            build_neighbourhood=True,
            neighbourhood_onspd=str(nb_csvs["onspd"]),
            neighbourhood_ofsted_csv="r2://reference/ofsted.csv",
            neighbourhood_council_tax_source=str(nb_csvs["ct"]),
            neighbourhood_no2_source=str(nb_csvs["no2"]),
            neighbourhood_pm25_source=str(nb_csvs["pm25"]),
            neighbourhood_broadband_coverage_source=str(nb_csvs["bb_cov"]),
            lookback_days=0,
            prefix="snapshots",
            dry_run=True,
            today=date(2026, 12, 27),
            store=store,
        )

    assert "Remote Ofsted schools feed populated 0 London hexes" in caplog.text
    assert result.neighbourhood_source == "preserved"
    assert (out_dir / SNAPSHOT_NEIGHBOURHOOD_FILE).read_bytes() == existing_nb_bytes


@pytest.mark.parametrize(
    "error",
    [BotoCoreError(), RetriesExceededError(Boto3Error("Connection dropped"))],
    ids=["request-failed", "download-interrupted"],
)
def test_refresh_snapshot_failed_r2_ofsted_download_falls_back(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    error: Exception,
) -> None:
    """Reuse the R2 neighbourhood.bin when the Ofsted download fails."""
    nb_csvs = _write_sample_nb_csvs(tmp_path)
    existing_nb_bytes = _make_sample_neighbourhood_bytes()
    store, _ = _make_store(
        {
            f"snapshots/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}": existing_nb_bytes,
            "reference/ofsted.csv": b"unused",
        }
    )
    real_download = store.download_file

    def flaky_download(key: str, *args: Any, **kwargs: Any) -> Any:
        if key == "reference/ofsted.csv":
            raise error
        return real_download(key, *args, **kwargs)

    monkeypatch.setattr(store, "download_file", flaky_download)
    out_dir = tmp_path / "out"
    result = rs.refresh_snapshot(
        out_dir=out_dir,
        tfl_archive_path=_write_tfl_archive(
            tmp_path / "timetables.zip",
            [("tfl_1-VIC-_-y05-1.xml", _txc_document())],
        ),
        osm_path=_write_sample_osm(tmp_path / "london.osm"),
        build_neighbourhood=True,
        neighbourhood_onspd=str(nb_csvs["onspd"]),
        neighbourhood_ofsted_csv="r2://reference/ofsted.csv",
        neighbourhood_council_tax_source=str(nb_csvs["ct"]),
        neighbourhood_no2_source=str(nb_csvs["no2"]),
        neighbourhood_pm25_source=str(nb_csvs["pm25"]),
        neighbourhood_broadband_coverage_source=str(nb_csvs["bb_cov"]),
        lookback_days=0,
        prefix="snapshots",
        dry_run=True,
        today=date(2026, 12, 27),
        store=store,
    )

    assert result.neighbourhood_source == "preserved"
    assert (out_dir / SNAPSHOT_NEIGHBOURHOOD_FILE).read_bytes() == existing_nb_bytes


def test_refresh_snapshot_malformed_local_ofsted_fails_before_builds(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Reject a malformed local Ofsted CSV without starting a build."""
    malformed = tmp_path / "ofsted.csv"
    malformed.write_text("not,an,ofsted,file\n1,2,3,4\n", encoding="utf-8")
    nb_csvs = _write_sample_nb_csvs(tmp_path)
    build_calls: list[dict[str, Any]] = []

    def recording_build(**kwargs: Any) -> None:
        build_calls.append(kwargs)
        raise AssertionError("build_snapshot must not run")

    monkeypatch.setattr(rs, "build_snapshot", recording_build)

    with pytest.raises(ValueError, match="Ofsted"):
        rs.refresh_snapshot(
            out_dir=tmp_path / "out",
            tfl_archive_path=_write_tfl_archive(
                tmp_path / "timetables.zip",
                [("tfl_1-VIC-_-y05-1.xml", _txc_document())],
            ),
            osm_path=_write_sample_osm(tmp_path / "london.osm"),
            build_neighbourhood=True,
            neighbourhood_onspd=str(nb_csvs["onspd"]),
            neighbourhood_ofsted_csv=str(malformed),
            neighbourhood_council_tax_source=str(nb_csvs["ct"]),
            neighbourhood_no2_source=str(nb_csvs["no2"]),
            neighbourhood_pm25_source=str(nb_csvs["pm25"]),
            neighbourhood_broadband_coverage_source=str(nb_csvs["bb_cov"]),
            lookback_days=0,
            dry_run=True,
            today=date(2026, 12, 27),
        )

    assert build_calls == []


def test_refresh_snapshot_neighbourhood_outage_falls_back_to_r2_or_omits(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Fall back to R2 neighbourhood.bin (or omit) on remote source outages."""
    archive_path = _write_tfl_archive(
        tmp_path / "timetables.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(
                    code="1-VIC",
                    line="Victoria",
                    stops=_VICTORIA_STOPS,
                    start="2026-12-01",
                    end="2027-03-31",
                    departure="08:00:00",
                    journey_code="VJ_VIC",
                ),
            ),
        ],
    )
    osm_path = _write_sample_osm(tmp_path / "london.osm")
    existing_nb_bytes = _make_sample_neighbourhood_bytes()
    nb_csvs = _write_sample_nb_csvs(tmp_path)

    def outage_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(503, request=request, headers={"Retry-After": "0"})

    # Case 1: Remote 503 preserves existing snapshots/latest/neighbourhood.bin.
    store_with_nb, s3_client = _make_store(
        {f"snapshots/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}": existing_nb_bytes}
    )
    out_reuse = tmp_path / "out_nb_reuse"
    with (
        caplog.at_level("WARNING"),
        httpx.Client(transport=httpx.MockTransport(outage_handler)) as client,
    ):
        result_reuse = rs.refresh_snapshot(
            out_dir=out_reuse,
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_neighbourhood=True,
            neighbourhood_no2_source="https://uk-air.example.test/no2.csv",
            neighbourhood_pm25_source="https://uk-air.example.test/pm25.csv",
            lookback_days=0,
            prefix="snapshots",
            update_latest=True,
            dry_run=False,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store_with_nb,
            client=client,
        )

    assert "Building fresh neighbourhood.bin failed" in caplog.text
    assert result_reuse.publish_result.snapshot.manifest.has_neighbourhood is True
    assert result_reuse.neighbourhood_source == "preserved"
    assert (out_reuse / SNAPSHOT_NEIGHBOURHOOD_FILE).read_bytes() == existing_nb_bytes
    assert any(
        key == f"snapshots/2026-12-27/{SNAPSHOT_NEIGHBOURHOOD_FILE}"
        for key, _ in s3_client.upload_log
    )
    reuse_summary = rs.format_markdown_summary(result_reuse)
    assert "| Neighbourhood H3 hexes |" in reuse_summary
    assert "preserved" in reuse_summary
    assert f"r2:snapshots/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}" in reuse_summary

    # Case 2: No prior neighbourhood.bin in R2 omits cleanly and publishes.
    store_empty, s3_client_empty = _make_store()
    out_omit = tmp_path / "out_nb_omit"
    with httpx.Client(transport=httpx.MockTransport(outage_handler)) as client:
        result_omit = rs.refresh_snapshot(
            out_dir=out_omit,
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_neighbourhood=True,
            neighbourhood_no2_source="https://uk-air.example.test/no2.csv",
            neighbourhood_pm25_source="https://uk-air.example.test/pm25.csv",
            lookback_days=0,
            prefix="snapshots",
            update_latest=True,
            dry_run=False,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store_empty,
            client=client,
        )

    assert result_omit.publish_result.snapshot.manifest.has_neighbourhood is False
    assert result_omit.neighbourhood_source == "omitted"
    assert not (out_omit / SNAPSHOT_NEIGHBOURHOOD_FILE).exists()
    assert any(
        key == "snapshots/2026-12-27/manifest.json"
        for key, _ in s3_client_empty.upload_log
    )
    omit_summary = rs.format_markdown_summary(result_omit)
    assert (
        "| Neighbourhood H3 hexes | omitted "
        f"(`{SNAPSHOT_NEIGHBOURHOOD_FILE}` not bundled) |"
    ) in omit_summary

    # Case 3: reuse_r2_neighbourhood=False omits and deletes stale R2 object.
    store_no_reuse, s3_no_reuse = _make_store(
        {f"snapshots/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}": existing_nb_bytes}
    )
    out_no_reuse = tmp_path / "out_nb_no_reuse"
    caplog.clear()
    with (
        caplog.at_level("WARNING"),
        httpx.Client(transport=httpx.MockTransport(outage_handler)) as client,
    ):
        result_no_reuse = rs.refresh_snapshot(
            out_dir=out_no_reuse,
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_neighbourhood=True,
            reuse_r2_neighbourhood=False,
            neighbourhood_no2_source="https://uk-air.example.test/no2.csv",
            neighbourhood_pm25_source="https://uk-air.example.test/pm25.csv",
            lookback_days=0,
            prefix="snapshots",
            update_latest=True,
            dry_run=False,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store_no_reuse,
            client=client,
        )

    assert "omitting neighbourhood.bin (--no-reuse-r2-neighbourhood" in caplog.text
    assert result_no_reuse.publish_result.snapshot.manifest.has_neighbourhood is False
    assert result_no_reuse.neighbourhood_source == "omitted"
    assert (
        store_no_reuse.config.bucket,
        f"snapshots/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}",
    ) not in s3_no_reuse.objects

    # Case 4: In-bounds remote Defra CSV far from snapshot hexes passes loader
    # parsing, triggers air-quality freshness validation, and falls back to R2.
    unmatched_defra_csv = (
        b"no22024,,,\n2024,,,\nannual mean,,,\nug m-3,,,\n,,,\n"
        b"gridcode,x,y,no22024\n"
        b"1,534500,187500,15.0\n"
    )

    def empty_aq_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, request=request, content=unmatched_defra_csv)

    store_empty_aq, _ = _make_store(
        {f"snapshots/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}": existing_nb_bytes}
    )
    out_empty_aq = tmp_path / "out_nb_empty_aq"
    caplog.clear()
    with (
        caplog.at_level("WARNING"),
        httpx.Client(transport=httpx.MockTransport(empty_aq_handler)) as client,
    ):
        result_empty_aq = rs.refresh_snapshot(
            out_dir=out_empty_aq,
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_neighbourhood=True,
            neighbourhood_onspd=str(nb_csvs["onspd"]),
            neighbourhood_council_tax_source=str(nb_csvs["ct"]),
            neighbourhood_no2_source="https://uk-air.example.test/no2.csv",
            neighbourhood_pm25_source="https://uk-air.example.test/pm25.csv",
            neighbourhood_broadband_coverage_source=str(nb_csvs["bb_cov"]),
            lookback_days=0,
            prefix="snapshots",
            update_latest=True,
            dry_run=False,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store_empty_aq,
            client=client,
        )

    assert "Remote Defra PCM air-quality feed populated 0 London hexes" in caplog.text
    assert result_empty_aq.publish_result.snapshot.manifest.has_neighbourhood is True
    assert result_empty_aq.neighbourhood_source == "preserved"
    assert (
        out_empty_aq / SNAPSHOT_NEIGHBOURHOOD_FILE
    ).read_bytes() == existing_nb_bytes


@pytest.mark.parametrize(
    ("url", "postcode", "reason"),
    [
        (
            "https://nhs.example.test/gps.csv",
            "N1C 4AG",
            "Failed to download NHS GP practices",
        ),
        (None, "ZZ1 1ZZ", "NHS GP or hospital list populated 0 London hexes"),
    ],
    ids=["outage", "no-match"],
)
def test_nhs_list_failure_keeps_the_last_good_neighbourhood_file(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    nhs_files: NhsFiles,
    url: str | None,
    postcode: str,
    reason: str,
) -> None:
    """Never publish a file whose GPs or hospitals are missing."""
    if url is not None:
        monkeypatch.setattr("commute_etl.neighbourhood.GP_PRACTICES_URL", url)
    nhs_files.practices.write_text(
        practice_row("A1", "A SURGERY", postcode), encoding="utf-8"
    )
    archive_path = _write_tfl_archive(
        tmp_path / "timetables.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(
                    code="1-VIC",
                    line="Victoria",
                    stops=_VICTORIA_STOPS,
                    start="2026-12-01",
                    end="2027-03-31",
                    departure="08:00:00",
                    journey_code="VJ_VIC",
                ),
            ),
        ],
    )
    nb_csvs = _write_sample_nb_csvs(tmp_path)
    last_good = _make_sample_neighbourhood_bytes()
    store, _ = _make_store(
        {f"snapshots/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}": last_good}
    )

    def outage(request: httpx.Request) -> httpx.Response:
        return httpx.Response(503, request=request, headers={"Retry-After": "0"})

    out_dir = tmp_path / "out"
    with (
        caplog.at_level("WARNING"),
        httpx.Client(transport=httpx.MockTransport(outage)) as client,
    ):
        result = rs.refresh_snapshot(
            out_dir=out_dir,
            tfl_archive_path=archive_path,
            osm_path=_write_sample_osm(tmp_path / "london.osm"),
            build_neighbourhood=True,
            neighbourhood_onspd=str(nb_csvs["onspd"]),
            neighbourhood_council_tax_source=str(nb_csvs["ct"]),
            neighbourhood_no2_source=str(nb_csvs["no2"]),
            neighbourhood_pm25_source=str(nb_csvs["pm25"]),
            neighbourhood_broadband_coverage_source=str(nb_csvs["bb_cov"]),
            lookback_days=0,
            prefix="snapshots",
            dry_run=True,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store,
            client=client,
        )

    assert reason in caplog.text
    assert result.neighbourhood_source == "preserved"
    assert (out_dir / SNAPSHOT_NEIGHBOURHOOD_FILE).read_bytes() == last_good


def _make_onspd_zip_bytes(csv_text: str) -> bytes:
    """Build a valid ONSPD ZIP archive containing a Data/ONSPD.csv member."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("Data/ONSPD_2026.csv", csv_text)
    return buf.getvalue()


def _make_all_33_london_ct_csv_bytes() -> bytes:
    """Build a valid Council Tax CSV covering all 33 London authorities."""
    lines = ["ONS Code,Authority,Band D"]
    for code, name in sorted(LONDON_LAD_CODE_TO_NAME.items()):
        lines.append(f"{code},{name},1975.00")
    return ("\n".join(lines) + "\n").encode("utf-8")


def test_refresh_snapshot_http_onspd_cache_outage_and_corruption(
    tmp_path: Path,
) -> None:
    """Cover HTTP ONSPD caching, 503 fallback, corrupt HTTP, and cache fix."""
    archive_path = _write_tfl_archive(
        tmp_path / "timetables.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(
                    code="1-VIC",
                    line="Victoria",
                    stops=_VICTORIA_STOPS,
                    start="2026-12-01",
                    end="2027-03-31",
                    departure="08:00:00",
                    journey_code="VJ_VIC",
                ),
            ),
        ],
    )
    osm_path = _write_sample_osm(tmp_path / "london.osm")
    nb_csvs = _write_sample_nb_csvs(tmp_path)
    existing_nb_bytes = _make_sample_neighbourhood_bytes()
    valid_onspd_zip = _make_onspd_zip_bytes(
        "pcds,lat,lon,lad25cd\nN1C 4AG,51.5308,-0.1238,E09000007\n"
    )
    onspd_url = "https://onspd.example.test/onspd.zip"

    # 1. Valid HTTP ONSPD download + second run reusing cache (0 extra HTTP).
    nb_cache = tmp_path / "nb_cache_ok"
    ok_calls = 0

    def valid_handler(request: httpx.Request) -> httpx.Response:
        nonlocal ok_calls
        assert str(request.url) == onspd_url
        ok_calls += 1
        return httpx.Response(200, request=request, content=valid_onspd_zip)

    store_ok, _ = _make_store()
    with httpx.Client(transport=httpx.MockTransport(valid_handler)) as client:
        first = rs.refresh_snapshot(
            out_dir=tmp_path / "out_http_onspd_1",
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_neighbourhood=True,
            neighbourhood_onspd=onspd_url,
            neighbourhood_council_tax_source=str(nb_csvs["ct"]),
            neighbourhood_no2_source=str(nb_csvs["no2"]),
            neighbourhood_pm25_source=str(nb_csvs["pm25"]),
            neighbourhood_broadband_coverage_source=str(nb_csvs["bb_cov"]),
            neighbourhood_cache_dir=nb_cache,
            lookback_days=0,
            dry_run=True,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store_ok,
            client=client,
        )
        second = rs.refresh_snapshot(
            out_dir=tmp_path / "out_http_onspd_2",
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_neighbourhood=True,
            neighbourhood_onspd=onspd_url,
            neighbourhood_council_tax_source=str(nb_csvs["ct"]),
            neighbourhood_no2_source=str(nb_csvs["no2"]),
            neighbourhood_pm25_source=str(nb_csvs["pm25"]),
            neighbourhood_broadband_coverage_source=str(nb_csvs["bb_cov"]),
            neighbourhood_cache_dir=nb_cache,
            lookback_days=0,
            dry_run=True,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store_ok,
            client=client,
        )

    assert ok_calls == 1
    assert first.neighbourhood_source == "built"
    assert first.publish_result.snapshot.neighbourhood_borough_hexes > 0
    assert second.neighbourhood_source == "built"
    assert second.publish_result.snapshot.neighbourhood_borough_hexes > 0

    # 2. HTTP 503 ONSPD falls back cleanly to existing R2 neighbourhood.bin.
    def outage_503_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(503, request=request, headers={"Retry-After": "0"})

    store_503, _ = _make_store(
        {f"snapshots/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}": existing_nb_bytes}
    )
    out_503 = tmp_path / "out_http_onspd_503"
    with httpx.Client(transport=httpx.MockTransport(outage_503_handler)) as client:
        res_503 = rs.refresh_snapshot(
            out_dir=out_503,
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_neighbourhood=True,
            neighbourhood_onspd=onspd_url,
            neighbourhood_council_tax_source=str(nb_csvs["ct"]),
            neighbourhood_no2_source=str(nb_csvs["no2"]),
            neighbourhood_pm25_source=str(nb_csvs["pm25"]),
            neighbourhood_broadband_coverage_source=str(nb_csvs["bb_cov"]),
            lookback_days=0,
            prefix="snapshots",
            dry_run=True,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store_503,
            client=client,
        )

    assert res_503.neighbourhood_source == "preserved"
    assert (out_503 / SNAPSHOT_NEIGHBOURHOOD_FILE).read_bytes() == existing_nb_bytes

    # 3. Corrupt HTTP 200 HTML/bad ZIP falls back without poisoning cache_dir.
    corrupt_cache = tmp_path / "nb_cache_corrupt_http"
    serve_valid = False

    def flaky_corrupt_handler(request: httpx.Request) -> httpx.Response:
        body = valid_onspd_zip if serve_valid else b"<html>502 Bad Gateway</html>"
        return httpx.Response(200, request=request, content=body)

    store_corrupt, _ = _make_store(
        {f"snapshots/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}": existing_nb_bytes}
    )
    out_corrupt = tmp_path / "out_http_onspd_corrupt"
    with httpx.Client(transport=httpx.MockTransport(flaky_corrupt_handler)) as client:
        res_corrupt = rs.refresh_snapshot(
            out_dir=out_corrupt,
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_neighbourhood=True,
            neighbourhood_onspd=onspd_url,
            neighbourhood_council_tax_source=str(nb_csvs["ct"]),
            neighbourhood_no2_source=str(nb_csvs["no2"]),
            neighbourhood_pm25_source=str(nb_csvs["pm25"]),
            neighbourhood_broadband_coverage_source=str(nb_csvs["bb_cov"]),
            neighbourhood_cache_dir=corrupt_cache,
            lookback_days=0,
            prefix="snapshots",
            dry_run=True,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store_corrupt,
            client=client,
        )
        assert res_corrupt.neighbourhood_source == "preserved"
        assert (
            out_corrupt / SNAPSHOT_NEIGHBOURHOOD_FILE
        ).read_bytes() == existing_nb_bytes
        assert list(corrupt_cache.iterdir()) == []

        # Subsequent run with valid ONSPD succeeds cleanly.
        serve_valid = True
        res_recovered = rs.refresh_snapshot(
            out_dir=tmp_path / "out_http_onspd_recovered",
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_neighbourhood=True,
            neighbourhood_onspd=onspd_url,
            neighbourhood_council_tax_source=str(nb_csvs["ct"]),
            neighbourhood_no2_source=str(nb_csvs["no2"]),
            neighbourhood_pm25_source=str(nb_csvs["pm25"]),
            neighbourhood_broadband_coverage_source=str(nb_csvs["bb_cov"]),
            neighbourhood_cache_dir=corrupt_cache,
            lookback_days=0,
            prefix="snapshots",
            dry_run=True,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store_corrupt,
            client=client,
        )

    assert res_recovered.neighbourhood_source == "built"
    assert res_recovered.publish_result.snapshot.neighbourhood_borough_hexes > 0

    # 4. Pre-existing corrupted cached ONSPD file is evicted and re-fetched.
    evict_cache = tmp_path / "nb_cache_evict"
    evict_cache.mkdir()
    digest = hashlib.sha256(onspd_url.encode("utf-8")).hexdigest()[:16]
    poisoned_path = evict_cache / f"{digest}_onspd.zip"
    poisoned_path.write_bytes(b"corrupted-not-a-zip")
    refetch_calls = 0

    def refetch_handler(request: httpx.Request) -> httpx.Response:
        nonlocal refetch_calls
        refetch_calls += 1
        return httpx.Response(200, request=request, content=valid_onspd_zip)

    with httpx.Client(transport=httpx.MockTransport(refetch_handler)) as client:
        res_evict = rs.refresh_snapshot(
            out_dir=tmp_path / "out_http_onspd_evict",
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_neighbourhood=True,
            neighbourhood_onspd=onspd_url,
            neighbourhood_council_tax_source=str(nb_csvs["ct"]),
            neighbourhood_no2_source=str(nb_csvs["no2"]),
            neighbourhood_pm25_source=str(nb_csvs["pm25"]),
            neighbourhood_broadband_coverage_source=str(nb_csvs["bb_cov"]),
            neighbourhood_cache_dir=evict_cache,
            lookback_days=0,
            dry_run=True,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store_ok,
            client=client,
        )

    assert refetch_calls == 1
    assert res_evict.neighbourhood_source == "built"
    assert res_evict.publish_result.snapshot.neighbourhood_borough_hexes > 0
    assert poisoned_path.read_bytes() == valid_onspd_zip

    # 5. Header-only HTTP ONSPD (0 London rows) falls back and keeps cache
    # empty.
    header_only_zip = _make_onspd_zip_bytes("pcds,lat,lon,lad25cd\n")
    empty_rows_cache = tmp_path / "nb_cache_header_only"

    def header_only_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, request=request, content=header_only_zip)

    store_empty_rows, _ = _make_store(
        {f"snapshots/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}": existing_nb_bytes}
    )
    out_empty_rows = tmp_path / "out_http_onspd_header_only"
    with httpx.Client(transport=httpx.MockTransport(header_only_handler)) as client:
        res_empty_rows = rs.refresh_snapshot(
            out_dir=out_empty_rows,
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_neighbourhood=True,
            neighbourhood_onspd=onspd_url,
            neighbourhood_council_tax_source=str(nb_csvs["ct"]),
            neighbourhood_no2_source=str(nb_csvs["no2"]),
            neighbourhood_pm25_source=str(nb_csvs["pm25"]),
            neighbourhood_broadband_coverage_source=str(nb_csvs["bb_cov"]),
            neighbourhood_cache_dir=empty_rows_cache,
            lookback_days=0,
            prefix="snapshots",
            dry_run=True,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store_empty_rows,
            client=client,
        )

    assert res_empty_rows.neighbourhood_source == "preserved"
    assert (
        out_empty_rows / SNAPSHOT_NEIGHBOURHOOD_FILE
    ).read_bytes() == existing_nb_bytes
    assert list(empty_rows_cache.iterdir()) == []

    # 6. Malformed or empty r2:// ONSPD uploads fall back cleanly instead of
    # aborting the refresh.
    for r2_label, r2_key, r2_payload in (
        ("corrupt-zip", "reference/bad_onspd.zip", b"not-a-valid-zip"),
        (
            "header-only-csv",
            "reference/empty_onspd.csv",
            b"pcds,lat,lon,lad25cd\n",
        ),
    ):
        store_bad_r2, _ = _make_store(
            {
                r2_key: r2_payload,
                f"snapshots/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}": existing_nb_bytes,
            }
        )
        out_bad_r2 = tmp_path / f"out_r2_onspd_{r2_label}"
        res_bad_r2 = rs.refresh_snapshot(
            out_dir=out_bad_r2,
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_neighbourhood=True,
            neighbourhood_onspd=f"r2://{r2_key}",
            neighbourhood_council_tax_source=str(nb_csvs["ct"]),
            neighbourhood_no2_source=str(nb_csvs["no2"]),
            neighbourhood_pm25_source=str(nb_csvs["pm25"]),
            neighbourhood_broadband_coverage_source=str(nb_csvs["bb_cov"]),
            lookback_days=0,
            prefix="snapshots",
            dry_run=True,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store_bad_r2,
        )
        assert res_bad_r2.neighbourhood_source == "preserved"
        assert (
            out_bad_r2 / SNAPSHOT_NEIGHBOURHOOD_FILE
        ).read_bytes() == existing_nb_bytes


def test_refresh_snapshot_keeps_published_broadband_when_download_fails(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Rebuild every other figure, or fall back if that fails too."""
    archive_path = _write_tfl_archive(
        tmp_path / "timetables.zip",
        [("tfl_1-VIC-_-y05-1.xml", _txc_document())],
    )
    nb_csvs = _write_sample_nb_csvs(tmp_path)
    old = tmp_path / "old.bin"
    old.write_bytes(_make_sample_neighbourhood_bytes())
    published = serialize_neighbourhood_binary(
        replace(
            read_neighbourhood_bin(old),
            gigabit_pct=(40,),
            broadband_100_pct=(60,),
            broadband_30_pct=(98,),
            council_tax_band_d_gbp=(1500,),
        )
    )
    refuse = httpx.MockTransport(lambda request: httpx.Response(403, request=request))

    def refresh(out: str, objects: dict[str, bytes]) -> Any:
        with httpx.Client(transport=refuse) as client:
            return rs.refresh_snapshot(
                out_dir=tmp_path / out,
                tfl_archive_path=archive_path,
                osm_path=_write_sample_osm(tmp_path / "london.osm"),
                build_neighbourhood=True,
                neighbourhood_onspd=str(nb_csvs["onspd"]),
                neighbourhood_council_tax_source=str(nb_csvs["ct"]),
                neighbourhood_no2_source=str(nb_csvs["no2"]),
                neighbourhood_pm25_source=str(nb_csvs["pm25"]),
                lookback_days=0,
                dry_run=True,
                today=date(2027, 1, 3),
                store=_make_store(objects)[0],
                client=client,
            )

    key = f"snapshots/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}"
    with caplog.at_level("WARNING"):
        result = refresh("kept", {key: published})
    assert "Keeping the published broadband figures" in caplog.text
    assert result.neighbourhood_source == "built"
    table = read_neighbourhood_bin(tmp_path / "kept" / SNAPSHOT_NEIGHBOURHOOD_FILE)
    at = table.hex_h3_indices.index(read_neighbourhood_bin(old).hex_h3_indices[0])
    assert table.gigabit_pct[at] == 40
    assert table.broadband_100_pct[at] == 60
    assert table.broadband_30_pct[at] == 98
    assert table.council_tax_band_d_gbp[at] == 1976
    note = "kept from the last published map"
    assert result.publish_result.snapshot.manifest.sources["broadband"] == note
    assert f"| Broadband | {note} |" in rs.format_markdown_summary(result)

    # A map from before version 6 has no 100 or 30 Mbps, so they stay unknown.
    before = serialize_neighbourhood_binary(
        parse_neighbourhood_binary(published), version=5
    )
    assert refresh("before", {key: before}).neighbourhood_source == "built"
    table = read_neighbourhood_bin(tmp_path / "before" / SNAPSHOT_NEIGHBOURHOOD_FILE)
    assert table.gigabit_pct[at] == 40
    assert set(table.broadband_100_pct) == set(table.broadband_30_pct) == {255}

    assert refresh("none", {}).neighbourhood_source == "omitted"

    # Publish the whole earlier file, without the note, if the build then fails.
    real_build = rs.build_snapshot

    def fail_new_figures(**kwargs: Any) -> Any:
        if kwargs["build_neighbourhood"]:
            raise rs.NeighbourhoodSourceError("Council tax is unreadable")
        return real_build(**kwargs)

    monkeypatch.setattr(rs, "build_snapshot", fail_new_figures)
    result = refresh("failed", {key: published})
    assert result.neighbourhood_source == "preserved"
    assert "broadband" not in result.publish_result.snapshot.manifest.sources


def test_refresh_snapshot_remote_freshness_checks_and_zero_served_fallback(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Exercise every freshness validation branch and zero-served fallback."""
    archive_path = _write_tfl_archive(
        tmp_path / "timetables.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(
                    code="1-VIC",
                    line="Victoria",
                    stops=_VICTORIA_STOPS,
                    start="2026-12-01",
                    end="2027-03-31",
                    departure="08:00:00",
                    journey_code="VJ_VIC",
                ),
            ),
        ],
    )
    osm_path = _write_sample_osm(tmp_path / "london.osm")
    nb_csvs = _write_sample_nb_csvs(tmp_path)
    existing_nb_bytes = _make_sample_neighbourhood_bytes()

    # 1. Council tax = 0: ONSPD without borough column + valid 33-borough CT.
    onspd_no_borough = tmp_path / "onspd_no_borough.csv"
    onspd_no_borough.write_text(
        "pcds,lat,lon\nN1C 4AG,51.5308,-0.1238\n",
        encoding="utf-8",
    )
    all_33_ct_bytes = _make_all_33_london_ct_csv_bytes()

    def ct_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, request=request, content=all_33_ct_bytes)

    store_ct, _ = _make_store(
        {f"snapshots/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}": existing_nb_bytes}
    )
    out_ct = tmp_path / "out_zero_ct"
    caplog.clear()
    with (
        caplog.at_level("WARNING"),
        httpx.Client(transport=httpx.MockTransport(ct_handler)) as client,
    ):
        res_ct = rs.refresh_snapshot(
            out_dir=out_ct,
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_neighbourhood=True,
            neighbourhood_onspd=str(onspd_no_borough),
            neighbourhood_council_tax_source="https://gov.example.test/ct.csv",
            neighbourhood_no2_source=str(nb_csvs["no2"]),
            neighbourhood_pm25_source=str(nb_csvs["pm25"]),
            neighbourhood_broadband_coverage_source=str(nb_csvs["bb_cov"]),
            lookback_days=0,
            prefix="snapshots",
            dry_run=True,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store_ct,
            client=client,
        )

    assert "Remote MHCLG Council Tax feed populated 0 London hexes" in caplog.text
    assert res_ct.neighbourhood_source == "preserved"
    assert (out_ct / SNAPSHOT_NEIGHBOURHOOD_FILE).read_bytes() == existing_nb_bytes

    # 2. Broadband = 0: valid N postcode that is not near the snapshot hexes.
    far_bb_csv = f"postcode,{_OFCOM_SHARES}\nN20 8AA,95,95,95\n".encode()

    def bb_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, request=request, content=far_bb_csv)

    store_bb, _ = _make_store(
        {f"snapshots/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}": existing_nb_bytes}
    )
    out_bb = tmp_path / "out_zero_bb"
    caplog.clear()
    with (
        caplog.at_level("WARNING"),
        httpx.Client(transport=httpx.MockTransport(bb_handler)) as client,
    ):
        res_bb = rs.refresh_snapshot(
            out_dir=out_bb,
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_neighbourhood=True,
            neighbourhood_onspd=str(nb_csvs["onspd"]),
            neighbourhood_council_tax_source=str(nb_csvs["ct"]),
            neighbourhood_no2_source=str(nb_csvs["no2"]),
            neighbourhood_pm25_source=str(nb_csvs["pm25"]),
            neighbourhood_broadband_coverage_source=(
                "https://ofcom.example.test/bb.csv"
            ),
            lookback_days=0,
            prefix="snapshots",
            dry_run=True,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store_bb,
            client=client,
        )

    assert (
        "Remote Ofcom broadband coverage feed populated 0 London hexes" in caplog.text
    )
    assert res_bb.neighbourhood_source == "preserved"
    assert (out_bb / SNAPSHOT_NEIGHBOURHOOD_FILE).read_bytes() == existing_nb_bytes

    # 3. Zero-served-hex fallback: no ONSPD + amenity-free OSM + unmatched
    # in-bounds remote Defra CSV triggers ValueError fallback to R2.
    unmatched_defra_csv = (
        b"no22024,,,\n2024,,,\nannual mean,,,\nug m-3,,,\n,,,\n"
        b"gridcode,x,y,no22024\n"
        b"1,534500,187500,15.0\n"
    )

    def unmatched_defra_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, request=request, content=unmatched_defra_csv)

    store_zero, _ = _make_store(
        {f"snapshots/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}": existing_nb_bytes}
    )
    out_zero = tmp_path / "out_zero_served"
    caplog.clear()
    with (
        caplog.at_level("WARNING"),
        httpx.Client(transport=httpx.MockTransport(unmatched_defra_handler)) as client,
    ):
        res_zero = rs.refresh_snapshot(
            out_dir=out_zero,
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_neighbourhood=True,
            neighbourhood_onspd=None,
            neighbourhood_no2_source="https://uk-air.example.test/no2.csv",
            neighbourhood_pm25_source="https://uk-air.example.test/pm25.csv",
            lookback_days=0,
            prefix="snapshots",
            dry_run=True,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store_zero,
            client=client,
        )

    assert "neighbourhood.bin contains 0 served hexes" in caplog.text
    assert res_zero.neighbourhood_source == "preserved"
    assert (out_zero / SNAPSHOT_NEIGHBOURHOOD_FILE).read_bytes() == existing_nb_bytes


def test_refresh_snapshot_prewarms_remote_nb_single_build_and_cleans_up(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Pre-warm remote neighbourhood feeds, warn on missing ONSPD, clean up."""
    archive_path = _write_tfl_archive(
        tmp_path / "timetables.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(
                    code="1-VIC",
                    line="Victoria",
                    stops=_VICTORIA_STOPS,
                    start="2026-12-01",
                    end="2027-03-31",
                    departure="08:00:00",
                    journey_code="VJ_VIC",
                ),
            ),
        ],
    )
    osm_path = _write_sample_osm(tmp_path / "london.osm")
    nb_csvs = _write_sample_nb_csvs(tmp_path)
    existing_nb_bytes = _make_sample_neighbourhood_bytes()
    real_build_snapshot = rs.build_snapshot

    # 1. Remote Defra and Council Tax outages trigger fallback before
    # build_snapshot so build_snapshot is invoked only once per refresh.
    for label, extra_kwargs in (
        (
            "defra-outage",
            {
                "neighbourhood_onspd": None,
                "neighbourhood_no2_source": "https://uk-air.example.test/no2.csv",
                "neighbourhood_pm25_source": "https://uk-air.example.test/pm25.csv",
            },
        ),
        (
            "ct-outage",
            {
                "neighbourhood_onspd": str(nb_csvs["onspd"]),
                "neighbourhood_council_tax_source": "https://gov.example.test/ct.csv",
                "neighbourhood_no2_source": str(nb_csvs["no2"]),
                "neighbourhood_pm25_source": str(nb_csvs["pm25"]),
                "neighbourhood_broadband_coverage_source": str(nb_csvs["bb_cov"]),
            },
        ),
        (
            "bb-perf-outage",
            {
                "neighbourhood_onspd": str(nb_csvs["onspd"]),
                "neighbourhood_council_tax_source": str(nb_csvs["ct"]),
                "neighbourhood_no2_source": str(nb_csvs["no2"]),
                "neighbourhood_pm25_source": str(nb_csvs["pm25"]),
                "neighbourhood_broadband_coverage_source": str(nb_csvs["bb_cov"]),
                "neighbourhood_broadband_performance_source": (
                    "https://ofcom.example.test/bb_perf.csv"
                ),
            },
        ),
    ):
        build_calls = 0

        def counting_build_snapshot(*args: Any, **kwargs: Any) -> Any:
            nonlocal build_calls
            build_calls += 1
            return real_build_snapshot(*args, **kwargs)

        monkeypatch.setattr(rs, "build_snapshot", counting_build_snapshot)

        def outage_handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(503, request=request, headers={"Retry-After": "0"})

        store_outage, _ = _make_store(
            {f"snapshots/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}": existing_nb_bytes}
        )
        out_outage = tmp_path / f"out_prewarm_{label}"
        with httpx.Client(transport=httpx.MockTransport(outage_handler)) as client:
            res_outage = rs.refresh_snapshot(
                out_dir=out_outage,
                tfl_archive_path=archive_path,
                osm_path=osm_path,
                build_neighbourhood=True,
                lookback_days=0,
                prefix="snapshots",
                dry_run=True,
                today=date(2026, 12, 27),
                built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
                store=store_outage,
                client=client,
                **extra_kwargs,
            )

        assert build_calls == 1, f"build_snapshot called {build_calls}x on {label}"
        assert res_outage.neighbourhood_source == "preserved"
        assert (
            out_outage / SNAPSHOT_NEIGHBOURHOOD_FILE
        ).read_bytes() == existing_nb_bytes

    monkeypatch.setattr(rs, "build_snapshot", real_build_snapshot)

    # 2. Without neighbourhood_cache_dir, pre-warm downloads remote Defra once
    # and reuses the temp cache inside build_snapshot; omitting ONSPD warns.
    http_counts: dict[str, int] = {}
    no2_bytes = nb_csvs["no2"].read_bytes()
    pm25_bytes = nb_csvs["pm25"].read_bytes()

    def single_fetch_handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        http_counts[url] = http_counts.get(url, 0) + 1
        body = no2_bytes if url.endswith("no2.csv") else pm25_bytes
        return httpx.Response(200, request=request, content=body)

    store_no_onspd, _ = _make_store()
    caplog.clear()
    with (
        caplog.at_level("WARNING"),
        httpx.Client(transport=httpx.MockTransport(single_fetch_handler)) as client,
    ):
        res_no_onspd = rs.refresh_snapshot(
            out_dir=tmp_path / "out_no_onspd_warn",
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_neighbourhood=True,
            neighbourhood_onspd=None,
            neighbourhood_no2_source="https://uk-air.example.test/no2.csv",
            neighbourhood_pm25_source="https://uk-air.example.test/pm25.csv",
            neighbourhood_cache_dir=None,
            lookback_days=0,
            dry_run=True,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store_no_onspd,
            client=client,
        )

    assert res_no_onspd.neighbourhood_source == "built"
    assert http_counts == {
        "https://uk-air.example.test/no2.csv": 1,
        "https://uk-air.example.test/pm25.csv": 1,
    }
    assert "council tax, broadband, GP, and hospital layers" in caplog.text

    # 2b. Remote broadband performance feed is pre-warmed once and reused in
    # build_snapshot to populate median_download_mbps.
    bb_perf_url = "https://ofcom.example.test/bb_perf.csv"
    bb_perf_bytes = b"postcode,Median download speed (Mbit/s)\nN1C 4AG,150.5\n"
    bb_perf_calls = 0

    def bb_perf_handler(request: httpx.Request) -> httpx.Response:
        nonlocal bb_perf_calls
        assert str(request.url) == bb_perf_url
        bb_perf_calls += 1
        return httpx.Response(200, request=request, content=bb_perf_bytes)

    out_bb_perf = tmp_path / "out_prewarm_bb_perf"
    with httpx.Client(transport=httpx.MockTransport(bb_perf_handler)) as client:
        res_bb_perf = rs.refresh_snapshot(
            out_dir=out_bb_perf,
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_neighbourhood=True,
            neighbourhood_onspd=str(nb_csvs["onspd"]),
            neighbourhood_council_tax_source=str(nb_csvs["ct"]),
            neighbourhood_no2_source=str(nb_csvs["no2"]),
            neighbourhood_pm25_source=str(nb_csvs["pm25"]),
            neighbourhood_broadband_coverage_source=str(nb_csvs["bb_cov"]),
            neighbourhood_broadband_performance_source=bb_perf_url,
            neighbourhood_cache_dir=None,
            lookback_days=0,
            dry_run=True,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store_no_onspd,
            client=client,
        )

    assert bb_perf_calls == 1
    assert res_bb_perf.neighbourhood_source == "built"
    nb_perf_table = read_neighbourhood_bin(out_bb_perf / SNAPSHOT_NEIGHBOURHOOD_FILE)
    assert any(speed > 0 for speed in nb_perf_table.median_download_mbps)

    # 3. If post-build freshness validation fails and R2 fallback download
    # raises, the rejected neighbourhood.bin in out_dir is unlinked cleanly.
    unmatched_defra_csv = (
        b"no22024,,,\n2024,,,\nannual mean,,,\nug m-3,,,\n,,,\n"
        b"gridcode,x,y,no22024\n"
        b"1,496000,151000,15.0\n"
    )

    def unmatched_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, request=request, content=unmatched_defra_csv)

    store_failing_r2, s3_failing = _make_store(
        {f"snapshots/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}": existing_nb_bytes}
    )

    def fail_download(*_args: Any, **_kwargs: Any) -> None:
        raise RuntimeError("R2 download exploded")

    monkeypatch.setattr(s3_failing, "download_file", fail_download)
    out_cleanup = tmp_path / "out_cleanup_rejected"
    with (
        httpx.Client(transport=httpx.MockTransport(unmatched_handler)) as client,
        pytest.raises(RuntimeError, match="R2 download exploded"),
    ):
        rs.refresh_snapshot(
            out_dir=out_cleanup,
            tfl_archive_path=archive_path,
            osm_path=osm_path,
            build_neighbourhood=True,
            neighbourhood_onspd=str(nb_csvs["onspd"]),
            neighbourhood_council_tax_source=str(nb_csvs["ct"]),
            neighbourhood_no2_source="https://uk-air.example.test/no2.csv",
            neighbourhood_pm25_source="https://uk-air.example.test/pm25.csv",
            neighbourhood_broadband_coverage_source=str(nb_csvs["bb_cov"]),
            lookback_days=0,
            prefix="snapshots",
            dry_run=True,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store_failing_r2,
            client=client,
        )

    assert not (out_cleanup / SNAPSHOT_NEIGHBOURHOOD_FILE).exists()


@pytest.mark.parametrize(
    ("kwargs", "expected_match"),
    [
        pytest.param(
            {
                "build_neighbourhood": True,
                "neighbourhood_bin": "neighbourhood.bin",
            },
            "Cannot specify both --build-neighbourhood and --neighbourhood-bin",
            id="nb-build-and-bin-conflict",
        ),
        pytest.param(
            {"neighbourhood_no2_source": "https://uk-air.example.test/no2.csv"},
            "require --build-neighbourhood",
            id="nb-source-without-build",
        ),
        pytest.param(
            {"neighbourhood_cache_dir": Path("nb_cache")},
            "require --build-neighbourhood",
            id="nb-cache-without-build",
        ),
        pytest.param(
            {"neighbourhood_ofsted_csv": "https://gov.test/ofsted.csv"},
            "require --build-neighbourhood",
            id="nb-ofsted-without-build",
        ),
        pytest.param(
            {
                "build_neighbourhood": True,
                "neighbourhood_ofsted_csv": "__missing__",
            },
            "--neighbourhood-ofsted-csv does not exist",
            id="nb-missing-local-ofsted",
        ),
        pytest.param(
            {
                "build_neighbourhood": True,
                "neighbourhood_ofsted_csv": "r2://reference/missing_ofsted.csv",
            },
            "--neighbourhood-ofsted-csv not found in R2",
            id="nb-missing-r2-ofsted",
        ),
        pytest.param(
            {
                "build_neighbourhood": True,
                "neighbourhood_council_tax_source": "https://gov.test/ct.ods",
            },
            "--neighbourhood-onspd is required",
            id="nb-ct-without-onspd",
        ),
        pytest.param(
            {"neighbourhood_bin": "__missing__"},
            "Neighbourhood binary does not exist",
            id="nb-missing-local-bin",
        ),
        pytest.param(
            {
                "build_neighbourhood": True,
                "neighbourhood_onspd": "__missing__",
            },
            "--neighbourhood-onspd does not exist",
            id="nb-missing-local-onspd",
        ),
        pytest.param(
            {
                "build_neighbourhood": True,
                "neighbourhood_no2_source": "__missing__",
            },
            "--neighbourhood-no2-source does not exist",
            id="nb-missing-local-no2",
        ),
        pytest.param(
            {"neighbourhood_bin": "r2://snapshots/latest/missing_nb.bin"},
            "Neighbourhood binary not found in R2",
            id="nb-missing-r2-bin",
        ),
        pytest.param(
            {
                "build_neighbourhood": True,
                "neighbourhood_onspd": "r2://reference/missing_onspd.parquet",
            },
            "--neighbourhood-onspd not found in R2",
            id="nb-missing-r2-onspd",
        ),
    ],
)
def test_refresh_snapshot_neighbourhood_option_guards_before_downloads(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    kwargs: dict[str, Any],
    expected_match: str,
) -> None:
    """Reject invalid neighbourhood options before HTTP downloads or walks."""
    resolved_kwargs = dict(kwargs)
    for key in (
        "neighbourhood_bin",
        "neighbourhood_onspd",
        "neighbourhood_ofsted_csv",
        "neighbourhood_no2_source",
    ):
        if resolved_kwargs.get(key) == "__missing__":
            resolved_kwargs[key] = str(tmp_path / f"missing_{key}")

    def fail_on_http(request: httpx.Request) -> httpx.Response:
        raise AssertionError(f"Unexpected HTTP download: {request.url}")

    def fail_walks(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("resolve_walks_input should not execute")

    monkeypatch.setattr(rs, "resolve_walks_input", fail_walks)
    empty_store, _ = _make_store()

    with (
        httpx.Client(transport=httpx.MockTransport(fail_on_http)) as client,
        pytest.raises(ValueError, match=expected_match),
    ):
        rs.refresh_snapshot(
            out_dir=tmp_path / "out_nb_guard",
            tfl_archive_url="https://example.test/timetables.zip",
            lookback_days=0,
            dry_run=True,
            store=empty_store,
            client=client,
            **resolved_kwargs,
        )


# ---------------------------------------------------------------------------
# R2-mirrored TfL timetable archive fallback, r2:// loading, and upload tests
# ---------------------------------------------------------------------------


def test_resolve_tfl_archive_falls_back_to_r2_on_403_and_network_errors(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Fall back to R2 mirrored ZIP on upstream HTTP 403 and ConnectError."""
    mirror_key = rs.DEFAULT_TFL_R2_FALLBACK_KEY
    mirror_bytes = _minimal_valid_zip_bytes("mirror.xml", b"<TransXChange/>")
    store, _ = _make_store({mirror_key: mirror_bytes})

    # 1. HTTP 403 Forbidden from upstream CDN triggers default 'r2' fallback.
    def forbidden_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(403, request=request, content=b"Access Denied")

    with (
        httpx.Client(transport=httpx.MockTransport(forbidden_handler)) as client,
        caplog.at_level(logging.WARNING),
    ):
        resolved, source = rs.resolve_tfl_archive(
            archive_path=None,
            archive_cache_path=None,
            archive_url="https://tfl.gov.uk/tfl/syndication/feeds/timetables.zip",
            staging_dir=tmp_path / "stage_403",
            tfl_r2_fallback="r2",
            store=store,
            client=client,
        )

    assert resolved.is_file()
    assert resolved.read_bytes() == mirror_bytes
    assert source == f"r2://{mirror_key} (fallback after upstream error)"
    assert any(
        mirror_key in rec.getMessage() and "403" in rec.getMessage()
        for rec in caplog.records
    )

    # 2. Network transport error triggers explicit custom r2://<key> fallback.
    custom_key = "inputs/tfl/custom-mirror.zip"
    custom_store, _ = _make_store({custom_key: mirror_bytes})

    def connect_error_handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("network unreachable", request=request)

    caplog.clear()
    with (
        httpx.Client(transport=httpx.MockTransport(connect_error_handler)) as client,
        caplog.at_level(logging.WARNING),
    ):
        resolved2, source2 = rs.resolve_tfl_archive(
            archive_path=None,
            archive_cache_path=None,
            archive_url="https://tfl.gov.uk/tfl/syndication/feeds/timetables.zip",
            staging_dir=tmp_path / "stage_net",
            tfl_r2_fallback=f"r2://{custom_key}",
            store=custom_store,
            client=client,
        )

    assert resolved2.read_bytes() == mirror_bytes
    assert source2 == f"r2://{custom_key} (fallback after upstream error)"
    assert any(custom_key in rec.getMessage() for rec in caplog.records)


def test_resolve_tfl_archive_rejects_waf_html_without_poisoning_cache(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Reject HTTP 200 HTML/WAF pages without poisoning cache; fall back."""
    waf_html = b"<!DOCTYPE html><html><body>WAF Challenge</body></html>"
    mirror_key = rs.DEFAULT_TFL_R2_FALLBACK_KEY
    mirror_bytes = _minimal_valid_zip_bytes("mirror.xml", b"<TransXChange/>")
    store, _ = _make_store({mirror_key: mirror_bytes})

    def waf_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, request=request, content=waf_html)

    # 1. Without R2 fallback, BadZipFile is raised and cache is not created.
    cache_dir = tmp_path / "cache_no_fallback"
    cache_file = cache_dir / "timetables.zip"
    with (
        httpx.Client(transport=httpx.MockTransport(waf_handler)) as client,
        pytest.raises(zipfile.BadZipFile, match="not a valid ZIP"),
    ):
        rs.resolve_tfl_archive(
            archive_path=None,
            archive_cache_path=cache_file,
            archive_url="https://tfl.gov.uk/timetables.zip",
            staging_dir=tmp_path / "stage_waf_no_fb",
            tfl_r2_fallback="none",
            store=store,
            client=client,
        )
    assert not cache_file.exists()
    assert list(cache_dir.iterdir()) == []

    # 2. With R2 fallback, cache is still untouched and R2 mirror is returned.
    cache_dir_fb = tmp_path / "cache_with_fallback"
    cache_file_fb = cache_dir_fb / "timetables.zip"
    with (
        httpx.Client(transport=httpx.MockTransport(waf_handler)) as client,
        caplog.at_level(logging.WARNING),
    ):
        resolved, source = rs.resolve_tfl_archive(
            archive_path=None,
            archive_cache_path=cache_file_fb,
            archive_url="https://tfl.gov.uk/timetables.zip",
            staging_dir=tmp_path / "stage_waf_fb",
            tfl_r2_fallback="r2",
            store=store,
            client=client,
        )
    assert not cache_file_fb.exists()
    assert list(cache_dir_fb.iterdir()) == []
    assert resolved.read_bytes() == mirror_bytes
    assert source == f"r2://{mirror_key} (fallback after upstream error)"

    # 3. Pre-existing corrupt cache file is evicted and replaced cleanly.
    corrupt_cache = tmp_path / "cache_evict" / "timetables.zip"
    corrupt_cache.parent.mkdir(parents=True)
    corrupt_cache.write_bytes(waf_html)
    valid_upstream = _minimal_valid_zip_bytes("fresh.xml", b"<TransXChange/>")

    def ok_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, request=request, content=valid_upstream)

    with httpx.Client(transport=httpx.MockTransport(ok_handler)) as client:
        resolved3, source3 = rs.resolve_tfl_archive(
            archive_path=None,
            archive_cache_path=corrupt_cache,
            archive_url="https://tfl.gov.uk/timetables.zip",
            staging_dir=tmp_path / "stage_evict",
            tfl_r2_fallback="r2",
            store=store,
            client=client,
        )
    assert resolved3 == corrupt_cache
    assert corrupt_cache.read_bytes() == valid_upstream
    assert source3 == "url:timetables.zip"


def test_resolve_tfl_archive_rejects_empty_zip_and_empty_http_body(
    tmp_path: Path,
) -> None:
    """Reject 0-entry ZIPs and empty HTTP 200 bodies; fall back cleanly."""
    empty_zip_buf = io.BytesIO()
    with zipfile.ZipFile(empty_zip_buf, "w"):
        pass
    empty_zip = empty_zip_buf.getvalue()
    assert len(empty_zip) == 22

    mirror_key = rs.DEFAULT_TFL_R2_FALLBACK_KEY
    mirror_bytes = _minimal_valid_zip_bytes("mirror.xml", b"<TransXChange/>")
    store, _ = _make_store({mirror_key: mirror_bytes})

    def zero_entry_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, request=request, content=empty_zip)

    # 1. 0-entry ZIP raises BadZipFile when fallback is disabled.
    cache_no_fb = tmp_path / "cache_empty_zip_no_fb" / "timetables.zip"
    with (
        httpx.Client(transport=httpx.MockTransport(zero_entry_handler)) as client,
        pytest.raises(zipfile.BadZipFile, match="contains no ZIP entries"),
    ):
        rs.resolve_tfl_archive(
            archive_path=None,
            archive_cache_path=cache_no_fb,
            archive_url="https://tfl.gov.uk/timetables.zip",
            staging_dir=tmp_path / "stage_empty_zip_no_fb",
            tfl_r2_fallback="none",
            store=store,
            client=client,
        )
    assert not cache_no_fb.exists()

    # 2. 0-entry ZIP triggers R2 fallback without poisoning cache.
    cache_fb = tmp_path / "cache_empty_zip_fb" / "timetables.zip"
    with httpx.Client(transport=httpx.MockTransport(zero_entry_handler)) as client:
        resolved, source = rs.resolve_tfl_archive(
            archive_path=None,
            archive_cache_path=cache_fb,
            archive_url="https://tfl.gov.uk/timetables.zip",
            staging_dir=tmp_path / "stage_empty_zip_fb",
            tfl_r2_fallback="r2",
            store=store,
            client=client,
        )
    assert not cache_fb.exists()
    assert list(cache_fb.parent.iterdir()) == []
    assert resolved.read_bytes() == mirror_bytes
    assert source == f"r2://{mirror_key} (fallback after upstream error)"

    # 3. Empty HTTP 200 body triggers R2 fallback without poisoning cache.
    def empty_body_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, request=request, content=b"")

    cache_empty_body = tmp_path / "cache_empty_body" / "timetables.zip"
    with httpx.Client(transport=httpx.MockTransport(empty_body_handler)) as client:
        resolved2, source2 = rs.resolve_tfl_archive(
            archive_path=None,
            archive_cache_path=cache_empty_body,
            archive_url="https://tfl.gov.uk/timetables.zip",
            staging_dir=tmp_path / "stage_empty_body",
            tfl_r2_fallback="r2",
            store=store,
            client=client,
        )
    assert not cache_empty_body.exists()
    assert list(cache_empty_body.parent.iterdir()) == []
    assert resolved2.read_bytes() == mirror_bytes
    assert source2 == f"r2://{mirror_key} (fallback after upstream error)"


def test_resolve_tfl_archive_evicts_zero_byte_cache_and_validates_local(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Evict 0-byte cache files and validate explicit local ZIP archives."""
    mirror_key = rs.DEFAULT_TFL_R2_FALLBACK_KEY
    mirror_bytes = _minimal_valid_zip_bytes("mirror.xml", b"<TransXChange/>")
    store, _ = _make_store({mirror_key: mirror_bytes})

    # 1. Pre-existing 0-byte cache file is evicted even if upstream fails.
    zero_cache = tmp_path / "cache_zero" / "timetables.zip"
    zero_cache.parent.mkdir(parents=True)
    zero_cache.write_bytes(b"")

    def forbidden_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(403, request=request, content=b"Forbidden")

    with (
        httpx.Client(transport=httpx.MockTransport(forbidden_handler)) as client,
        caplog.at_level(logging.WARNING),
    ):
        resolved, source = rs.resolve_tfl_archive(
            archive_path=None,
            archive_cache_path=zero_cache,
            archive_url="https://tfl.gov.uk/timetables.zip",
            staging_dir=tmp_path / "stage_zero_cache",
            tfl_r2_fallback="r2",
            store=store,
            client=client,
        )
    assert not zero_cache.exists()
    assert resolved.read_bytes() == mirror_bytes
    assert source == f"r2://{mirror_key} (fallback after upstream error)"
    assert any("not a valid ZIP" in rec.getMessage() for rec in caplog.records)

    # 2. Explicit local archive must be a valid non-empty ZIP.
    empty_local = tmp_path / "empty_local.zip"
    empty_local.write_bytes(b"")
    with pytest.raises(zipfile.BadZipFile, match=re.escape(str(empty_local))):
        rs.resolve_tfl_archive(
            archive_path=empty_local,
            archive_cache_path=None,
            archive_url="https://example.test/unused.zip",
            staging_dir=tmp_path / "stage_empty_local",
        )

    invalid_local = tmp_path / "invalid_local.zip"
    invalid_local.write_bytes(b"<html>not a zip</html>")
    with pytest.raises(zipfile.BadZipFile, match=re.escape(str(invalid_local))):
        rs.resolve_tfl_archive(
            archive_path=invalid_local,
            archive_cache_path=None,
            archive_url="https://example.test/unused.zip",
            staging_dir=tmp_path / "stage_invalid_local",
        )


def test_resolve_tfl_archive_does_not_mask_programming_errors(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Propagate TypeError/KeyError instead of triggering R2 fallback."""
    mirror_bytes = _minimal_valid_zip_bytes()
    store, _ = _make_store({rs.DEFAULT_TFL_R2_FALLBACK_KEY: mirror_bytes})

    def buggy_download(*_args: Any, **_kwargs: Any) -> Path:
        raise TypeError("unexpected programming bug")

    monkeypatch.setattr(rs, "download_file", buggy_download)
    with pytest.raises(TypeError, match="unexpected programming bug"):
        rs.resolve_tfl_archive(
            archive_path=None,
            archive_cache_path=None,
            archive_url="https://tfl.gov.uk/timetables.zip",
            staging_dir=tmp_path / "stage_bug",
            tfl_r2_fallback="r2",
            store=store,
        )


def test_resolve_tfl_archive_propagates_local_permission_error(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Propagate local PermissionError without falling back or unlinking."""
    mirror_bytes = _minimal_valid_zip_bytes("mirror.xml", b"<Mirror/>")
    upstream_bytes = _minimal_valid_zip_bytes("upstream.xml", b"<Upstream/>")
    store, _ = _make_store({rs.DEFAULT_TFL_R2_FALLBACK_KEY: mirror_bytes})

    def ok_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, request=request, content=upstream_bytes)

    # 1. Read-only cache directory propagates PermissionError directly.
    readonly_dir = tmp_path / "readonly_cache"
    readonly_dir.mkdir()
    readonly_dir.chmod(0o555)
    try:
        cache_file = readonly_dir / "timetables.zip"
        with (
            httpx.Client(transport=httpx.MockTransport(ok_handler)) as client,
            pytest.raises(PermissionError),
        ):
            rs.resolve_tfl_archive(
                archive_path=None,
                archive_cache_path=cache_file,
                archive_url="https://tfl.gov.uk/timetables.zip",
                staging_dir=tmp_path / "stage_perm",
                tfl_r2_fallback="r2",
                store=store,
                client=client,
            )
    finally:
        readonly_dir.chmod(0o755)

    # 2. Unreadable cached ZIP propagates PermissionError without unlinking.
    unreadable_cache = tmp_path / "unreadable_cache" / "timetables.zip"
    unreadable_cache.parent.mkdir()
    unreadable_cache.write_bytes(upstream_bytes)
    if hasattr(os, "geteuid") and os.geteuid() != 0:
        unreadable_cache.chmod(0o000)
        try:
            with (
                httpx.Client(transport=httpx.MockTransport(ok_handler)) as client,
                pytest.raises(PermissionError),
            ):
                rs.resolve_tfl_archive(
                    archive_path=None,
                    archive_cache_path=unreadable_cache,
                    archive_url="https://tfl.gov.uk/timetables.zip",
                    staging_dir=tmp_path / "stage_perm_file",
                    tfl_r2_fallback="r2",
                    store=store,
                    client=client,
                )
        finally:
            unreadable_cache.chmod(0o644)
    else:
        orig_zipfile = zipfile.ZipFile

        def deny_cache(file: Any, *args: Any, **kwargs: Any) -> Any:
            if Path(file) == unreadable_cache:
                raise PermissionError(f"Permission denied: {file}")
            return orig_zipfile(file, *args, **kwargs)

        monkeypatch.setattr(zipfile, "ZipFile", deny_cache)
        with (
            httpx.Client(transport=httpx.MockTransport(ok_handler)) as client,
            pytest.raises(PermissionError),
        ):
            rs.resolve_tfl_archive(
                archive_path=None,
                archive_cache_path=unreadable_cache,
                archive_url="https://tfl.gov.uk/timetables.zip",
                staging_dir=tmp_path / "stage_perm_file",
                tfl_r2_fallback="r2",
                store=store,
                client=client,
            )
    assert unreadable_cache.is_file()
    assert unreadable_cache.read_bytes() == upstream_bytes


def test_resolve_tfl_archive_fallback_missing_or_corrupt_errors(
    tmp_path: Path,
) -> None:
    """Raise clear errors when R2 fallback object is missing or corrupt."""

    def forbidden_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(403, request=request, content=b"Forbidden")

    # 1. Missing R2 fallback object raises RuntimeError naming both causes.
    empty_store, _ = _make_store()
    with (
        httpx.Client(transport=httpx.MockTransport(forbidden_handler)) as client,
        pytest.raises(
            RuntimeError,
            match=f"R2 fallback object not found: r2://{rs.DEFAULT_TFL_R2_FALLBACK_KEY}",
        ),
    ):
        rs.resolve_tfl_archive(
            archive_path=None,
            archive_cache_path=None,
            archive_url="https://tfl.gov.uk/timetables.zip",
            staging_dir=tmp_path / "stage_missing",
            tfl_r2_fallback="r2",
            store=empty_store,
            client=client,
        )

    # 2. Corrupt R2 fallback object raises BadZipFile and cleans temp files.
    corrupt_store, _ = _make_store({rs.DEFAULT_TFL_R2_FALLBACK_KEY: b"not-a-zip"})
    stage_corrupt = tmp_path / "stage_corrupt"
    with (
        httpx.Client(transport=httpx.MockTransport(forbidden_handler)) as client,
        pytest.raises(zipfile.BadZipFile, match="not a valid ZIP"),
    ):
        rs.resolve_tfl_archive(
            archive_path=None,
            archive_cache_path=None,
            archive_url="https://tfl.gov.uk/timetables.zip",
            staging_dir=stage_corrupt,
            tfl_r2_fallback="r2",
            store=corrupt_store,
            client=client,
        )
    fallback_dir = stage_corrupt / "tfl_r2_fallback"
    assert not fallback_dir.exists() or list(fallback_dir.iterdir()) == []


def test_resolve_tfl_archive_explicit_r2_specifier_and_validation(
    tmp_path: Path,
) -> None:
    """Load explicit r2:// archives atomically and reject corrupt ones."""
    valid_bytes = _minimal_valid_zip_bytes("valid.xml", b"<TransXChange/>")
    old_cache_bytes = _minimal_valid_zip_bytes("old.xml", b"<Old/>")
    r2_key = "inputs/tfl/pinned-2026-12.zip"
    corrupt_key = "inputs/tfl/corrupt.zip"
    store, _ = _make_store(
        {
            r2_key: valid_bytes,
            corrupt_key: b"<html>corrupt</html>",
            rs.DEFAULT_TFL_R2_FALLBACK_KEY: valid_bytes,
        }
    )

    # 1. Explicit r2://<key> stages and validates cleanly.
    resolved, source = rs.resolve_tfl_archive(
        archive_path=f"r2://{r2_key}",
        archive_cache_path=None,
        archive_url="https://example.test/unused.zip",
        staging_dir=tmp_path / "stage_explicit",
        store=store,
    )
    assert resolved.read_bytes() == valid_bytes
    assert source == f"r2://{r2_key}"

    # 2. Bare 'r2' resolves to DEFAULT_TFL_R2_FALLBACK_KEY.
    resolved_default, source_default = rs.resolve_tfl_archive(
        archive_path="r2",
        archive_cache_path=None,
        archive_url="https://example.test/unused.zip",
        staging_dir=tmp_path / "stage_default",
        store=store,
    )
    assert resolved_default.read_bytes() == valid_bytes
    assert source_default == f"r2://{rs.DEFAULT_TFL_R2_FALLBACK_KEY}"

    # 3. Corrupt R2 object fails validation without replacing existing cache.
    cache_file = tmp_path / "cache" / "timetables.zip"
    cache_file.parent.mkdir(parents=True)
    cache_file.write_bytes(old_cache_bytes)
    with pytest.raises(zipfile.BadZipFile, match="not a valid ZIP"):
        rs.resolve_tfl_archive(
            archive_path=f"r2://{corrupt_key}",
            archive_cache_path=cache_file,
            archive_url="https://example.test/unused.zip",
            staging_dir=tmp_path / "stage_corrupt_r2",
            store=store,
        )
    assert cache_file.read_bytes() == old_cache_bytes
    assert list(cache_file.parent.iterdir()) == [cache_file]

    # 4. Missing creds, missing key, and malformed specs raise ValueError.
    with pytest.raises(ValueError, match="requires R2 credentials"):
        rs.resolve_tfl_archive(
            archive_path=f"r2://{r2_key}",
            archive_cache_path=None,
            archive_url="https://example.test/unused.zip",
            staging_dir=tmp_path / "stage_no_creds",
            store=None,
        )
    with pytest.raises(ValueError, match="TfL archive not found in R2"):
        rs.resolve_tfl_archive(
            archive_path="r2://inputs/tfl/missing.zip",
            archive_cache_path=None,
            archive_url="https://example.test/unused.zip",
            staging_dir=tmp_path / "stage_missing_key",
            store=store,
        )
    with pytest.raises(ValueError, match="Invalid --tfl-r2-fallback specifier"):
        rs.resolve_tfl_archive(
            archive_path=None,
            archive_cache_path=None,
            archive_url="https://example.test/unused.zip",
            staging_dir=tmp_path / "stage_bad_fb",
            tfl_r2_fallback="not-an-r2-spec",
            store=store,
        )


def test_resolve_tfl_archive_explicit_r2_preserves_existing_cache(
    tmp_path: Path,
) -> None:
    """Stage explicit r2:// archive separately without touching cache."""
    cached_bytes = _minimal_valid_zip_bytes("cached.xml", b"<Cached/>")
    pinned_bytes = _minimal_valid_zip_bytes("pinned.xml", b"<Pinned/>")
    pinned_key = "inputs/tfl/pinned.zip"
    store, _ = _make_store({pinned_key: pinned_bytes})

    cache_dir = tmp_path / "cache"
    cache_dir.mkdir()
    cache_file = cache_dir / "timetables.zip"
    cache_file.write_bytes(cached_bytes)

    staging_dir = tmp_path / "stage_pinned"
    resolved, source = rs.resolve_tfl_archive(
        archive_path=f"r2://{pinned_key}",
        archive_cache_path=cache_file,
        archive_url="https://example.test/unused.zip",
        staging_dir=staging_dir,
        store=store,
    )

    assert source == f"r2://{pinned_key}"
    assert resolved == staging_dir / "tfl_r2" / "pinned.zip"
    assert resolved.read_bytes() == pinned_bytes
    assert cache_file.read_bytes() == cached_bytes
    assert list(cache_dir.iterdir()) == [cache_file]


def test_refresh_snapshot_r2_fallback_and_mirror_upload_flows(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify R2 fallback, mirror upload, skip-on-R2, and early cred check."""
    archive_path = _write_tfl_archive(
        tmp_path / "source_timetables.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(
                    code="1-VIC",
                    line="Victoria",
                    stops=_VICTORIA_STOPS,
                    start="2026-12-01",
                    end="2027-03-31",
                ),
            )
        ],
    )
    archive_bytes = archive_path.read_bytes()
    osm_path = _write_sample_osm(tmp_path / "london.osm")
    mirror_key = rs.DEFAULT_TFL_R2_FALLBACK_KEY

    # 1. Fresh local ZIP with --upload-tfl-archive-to-r2 uploads mirror to R2.
    store_upload, s3_upload = _make_store()
    res_local = rs.refresh_snapshot(
        out_dir=tmp_path / "out_upload_local",
        tfl_archive_path=archive_path,
        osm_path=osm_path,
        lookback_days=0,
        upload_tfl_archive_to_r2=True,
        dry_run=False,
        today=date(2026, 12, 27),
        built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
        store=store_upload,
    )
    assert res_local.tfl_archive_r2_uploaded_key == mirror_key
    assert s3_upload.objects[("test-bucket", mirror_key)] == archive_bytes
    assert (mirror_key, {"ContentType": "application/zip"}) in s3_upload.upload_log
    summary_local = rs.format_markdown_summary(res_local)
    assert f"uploaded to `r2://{mirror_key}`" in summary_local

    # 2. Fresh upstream HTTP ZIP uploads mirror to custom --tfl-r2-key.
    custom_key = "inputs/tfl/custom-mirror.zip"
    store_http, s3_http = _make_store()

    def ok_tfl_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, request=request, content=archive_bytes)

    with httpx.Client(transport=httpx.MockTransport(ok_tfl_handler)) as client:
        res_http = rs.refresh_snapshot(
            out_dir=tmp_path / "out_upload_http",
            tfl_archive_url="https://tfl.gov.uk/timetables.zip",
            osm_path=osm_path,
            lookback_days=0,
            upload_tfl_archive_to_r2=True,
            tfl_r2_key=f"r2://{custom_key}",
            dry_run=False,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store_http,
            client=client,
        )
    assert res_http.tfl_archive_source == "url:timetables.zip"
    assert res_http.tfl_archive_r2_uploaded_key == custom_key
    assert s3_http.objects[("test-bucket", custom_key)] == archive_bytes

    # 3. Upstream 403 triggers R2 fallback and NEVER uploads back to R2.
    store_fb, s3_fb = _make_store({mirror_key: archive_bytes})

    def forbidden_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(403, request=request, content=b"Forbidden")

    with httpx.Client(transport=httpx.MockTransport(forbidden_handler)) as client:
        res_fb = rs.refresh_snapshot(
            out_dir=tmp_path / "out_fallback",
            tfl_archive_url="https://tfl.gov.uk/timetables.zip",
            osm_path=osm_path,
            lookback_days=0,
            upload_tfl_archive_to_r2=True,
            dry_run=False,
            today=date(2026, 12, 27),
            built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
            store=store_fb,
            client=client,
        )
    assert res_fb.tfl_archive_source == (
        f"r2://{mirror_key} (fallback after upstream error)"
    )
    assert res_fb.tfl_archive_r2_uploaded_key is None
    assert all(key != mirror_key for key, _ in s3_fb.upload_log)
    manifest = json.loads((tmp_path / "out_fallback" / "manifest.json").read_text())
    assert (
        f"r2://{mirror_key} (fallback after upstream error)"
        in (manifest["sources"]["tfl_timetable"])
    )

    # 4. Explicit --tfl-archive r2://... also skips uploading back to R2.
    store_r2_in, s3_r2_in = _make_store({mirror_key: archive_bytes})
    res_r2_in = rs.refresh_snapshot(
        out_dir=tmp_path / "out_r2_input",
        tfl_archive_path=f"r2://{mirror_key}",
        osm_path=osm_path,
        lookback_days=0,
        upload_tfl_archive_to_r2=True,
        dry_run=False,
        today=date(2026, 12, 27),
        built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
        store=store_r2_in,
    )
    assert res_r2_in.tfl_archive_source == f"r2://{mirror_key}"
    assert res_r2_in.tfl_archive_r2_uploaded_key is None
    assert all(key != mirror_key for key, _ in s3_r2_in.upload_log)

    # 5. dry_run=True with R2 credentials validates without writing to R2.
    store_dry, s3_dry = _make_store()
    res_dry = rs.refresh_snapshot(
        out_dir=tmp_path / "out_dry_upload",
        tfl_archive_path=archive_path,
        osm_path=osm_path,
        lookback_days=0,
        upload_tfl_archive_to_r2=True,
        dry_run=True,
        today=date(2026, 12, 27),
        built_at_utc=datetime(2026, 12, 27, 3, 30, tzinfo=UTC),
        store=store_dry,
    )
    assert res_dry.tfl_archive_r2_uploaded_key is None
    assert s3_dry.upload_log == []

    # 6. Missing R2 creds with upload_tfl_archive_to_r2 fail early on dry_run.
    for env_var in (
        "R2_ENDPOINT",
        "R2_BUCKET",
        "R2_ACCESS_KEY_ID",
        "R2_SECRET_ACCESS_KEY",
    ):
        monkeypatch.delenv(env_var, raising=False)

    def fail_on_http(request: httpx.Request) -> httpx.Response:
        raise AssertionError(f"Unexpected HTTP download: {request.url}")

    with (
        httpx.Client(transport=httpx.MockTransport(fail_on_http)) as client,
        pytest.raises(ValueError, match="Missing required R2 environment variables"),
    ):
        rs.refresh_snapshot(
            out_dir=tmp_path / "out_missing_creds",
            tfl_archive_url="https://tfl.gov.uk/timetables.zip",
            osm_path=osm_path,
            lookback_days=0,
            upload_tfl_archive_to_r2=True,
            dry_run=True,
            client=client,
        )


def test_refresh_snapshot_never_publishes_a_fallback_that_has_ended(
    tmp_path: Path,
) -> None:
    """Leave the live map alone, unless both dates or the copy were chosen."""
    archive = _write_tfl_archive(
        tmp_path / "tfl.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(start="2026-12-01", end="2026-12-31"),
            )
        ],
    )
    store, s3 = _make_store({rs.DEFAULT_TFL_R2_FALLBACK_KEY: archive.read_bytes()})
    refuse = httpx.MockTransport(lambda request: httpx.Response(403, request=request))

    def refresh(**chosen: Any) -> Any:
        with httpx.Client(transport=refuse) as client:
            return rs.refresh_snapshot(
                out_dir=tmp_path / "out",
                osm_path=_write_sample_osm(tmp_path / "london.osm"),
                lookback_days=0,
                update_latest=True,
                today=date(2027, 1, 3),
                store=store,
                client=client,
                **chosen,
            )

    weekday = {"weekday": date(2026, 12, 29)}
    for chosen in ({}, weekday):
        with pytest.raises(ValueError, match="ended on 2026-12-31"):
            refresh(**chosen)
    assert s3.upload_log == []

    both = weekday | {"saturday": date(2026, 12, 26)}
    copy = {"tfl_archive_path": f"r2://{rs.DEFAULT_TFL_R2_FALLBACK_KEY}"}
    for chosen in (both, copy):
        manifest = refresh(**chosen, dry_run=True).publish_result.snapshot.manifest
        assert "2026-12-29" in str(manifest)


def test_refresh_snapshot_writes_summary_when_mirror_upload_fails(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Keep published snapshot and write summary if mirror upload fails."""
    monkeypatch.setattr(rs, "resolve_rent_trends", lambda **_: None)
    archive_path = _write_tfl_archive(
        tmp_path / "source_timetables.zip",
        [
            (
                "tfl_1-VIC-_-y05-1.xml",
                _txc_document(
                    code="1-VIC",
                    line="Victoria",
                    stops=_VICTORIA_STOPS,
                    start="2026-12-01",
                    end="2027-03-31",
                ),
            )
        ],
    )
    osm_path = _write_sample_osm(tmp_path / "london.osm")
    mirror_key = rs.DEFAULT_TFL_R2_FALLBACK_KEY
    store, s3_client = _make_store()

    real_upload = s3_client.upload_file

    def fail_on_mirror_upload(
        Filename: str,
        Bucket: str,
        Key: str,
        ExtraArgs: Mapping[str, Any] | None = None,
    ) -> None:
        if Key == mirror_key:
            raise S3UploadFailedError("mirror upload timed out")
        real_upload(Filename, Bucket, Key, ExtraArgs=ExtraArgs)

    monkeypatch.setattr(s3_client, "upload_file", fail_on_mirror_upload)
    monkeypatch.setattr(rs, "load_dotenv", lambda: None)
    monkeypatch.setattr(rs.R2Store, "from_env", classmethod(lambda cls: store))

    summary_file = tmp_path / "step_summary.md"
    out_dir = tmp_path / "out_mirror_fail"
    with caplog.at_level(logging.WARNING):
        exit_code = rs.main(
            [
                "--out-dir",
                str(out_dir),
                "--snapshot-id",
                "2026-12-27",
                "--tfl-archive",
                str(archive_path),
                "--osm",
                str(osm_path),
                "--lookback-days",
                "0",
                "--upload-tfl-archive-to-r2",
                "--summary-file",
                str(summary_file),
            ]
        )

    assert exit_code == 0
    assert summary_file.is_file()
    summary_text = summary_file.read_text(encoding="utf-8")
    assert "## Snapshot Refresh (Published): `2026-12-27`" in summary_text
    assert "`snapshots/2026-12-27/manifest.json`" in summary_text
    assert "upload failed" in summary_text
    assert mirror_key in summary_text
    assert "mirror upload timed out" in summary_text
    assert any(
        mirror_key in rec.getMessage() and "mirror upload timed out" in rec.getMessage()
        for rec in caplog.records
    )


def test_cli_tfl_r2_flags_and_env_var_wiring(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Forward TfL R2 CLI flags and R2_TFL_ARCHIVE_KEY env var."""
    captured: list[dict[str, Any]] = []

    def fake_refresh(**kwargs: Any) -> Any:
        captured.append(kwargs)
        raise ValueError("stop after capture")

    monkeypatch.setattr(rs, "load_dotenv", lambda: None)
    monkeypatch.setattr(rs, "refresh_snapshot", fake_refresh)

    # 1. Default --tfl-r2-fallback is 'r2' when R2_TFL_ARCHIVE_KEY is unset.
    monkeypatch.delenv("R2_TFL_ARCHIVE_KEY", raising=False)
    rc0 = rs.main(["--out-dir", str(tmp_path / "out0"), "--dry-run"])
    assert rc0 == 2
    assert captured[0]["tfl_r2_fallback"] == "r2"
    assert captured[0]["tfl_r2_key"] == rs.DEFAULT_TFL_R2_FALLBACK_KEY

    # 2. R2_TFL_ARCHIVE_KEY=none disables fallback and keeps default key.
    monkeypatch.setenv("R2_TFL_ARCHIVE_KEY", " none ")
    rc_none = rs.main(["--out-dir", str(tmp_path / "out_none"), "--dry-run"])
    assert rc_none == 2
    assert captured[1]["tfl_r2_fallback"] == "none"
    assert captured[1]["tfl_r2_key"] == rs.DEFAULT_TFL_R2_FALLBACK_KEY

    # 3. Env var populates both fallback and mirror keys when flags omitted.
    monkeypatch.setenv("R2_TFL_ARCHIVE_KEY", "inputs/tfl/from-env.zip")
    rc1 = rs.main(["--out-dir", str(tmp_path / "out1"), "--dry-run"])
    assert rc1 == 2
    env_call = captured[2]
    assert env_call["tfl_r2_fallback"] == "r2://inputs/tfl/from-env.zip"
    assert env_call["tfl_r2_key"] == "inputs/tfl/from-env.zip"
    assert env_call["upload_tfl_archive_to_r2"] is False

    # 4. Explicit CLI flags override env var.
    rc2 = rs.main(
        [
            "--out-dir",
            str(tmp_path / "out2"),
            "--tfl-archive",
            "r2://inputs/tfl/explicit.zip",
            "--tfl-r2-fallback",
            "none",
            "--upload-tfl-archive-to-r2",
            "--tfl-r2-key",
            "inputs/tfl/custom.zip",
            "--dry-run",
        ]
    )
    assert rc2 == 2
    explicit_call = captured[3]
    assert explicit_call["tfl_archive_path"] == "r2://inputs/tfl/explicit.zip"
    assert explicit_call["tfl_r2_fallback"] == "none"
    assert explicit_call["upload_tfl_archive_to_r2"] is True
    assert explicit_call["tfl_r2_key"] == "inputs/tfl/custom.zip"

    # 5. R2_TFL_ARCHIVE_KEY='r2' resolves to default r2://<key> fallback.
    monkeypatch.setenv("R2_TFL_ARCHIVE_KEY", "r2")
    rc_r2 = rs.main(["--out-dir", str(tmp_path / "out_r2"), "--dry-run"])
    assert rc_r2 == 2
    assert len(captured) == 5
    assert captured[4]["tfl_r2_fallback"] == f"r2://{rs.DEFAULT_TFL_R2_FALLBACK_KEY}"

    # 6. Empty 'r2://' env var exits with code 2 before calling refresh.
    monkeypatch.setenv("R2_TFL_ARCHIVE_KEY", "r2://")
    rc_empty = rs.main(["--out-dir", str(tmp_path / "out_empty"), "--dry-run"])
    assert rc_empty == 2
    assert len(captured) == 5


def _extract_workflow_run_blocks(workflow_text: str) -> list[str]:
    """Extract all `run:` scripts from a GitHub Actions workflow YAML."""
    blocks: list[str] = []
    lines = workflow_text.splitlines()
    idx = 0
    while idx < len(lines):
        match = re.match(r"^(\s*(?:-\s+)?)run:\s*(.*)$", lines[idx])
        if match is None:
            idx += 1
            continue
        indent = len(match.group(1).replace("-", " "))
        inline = match.group(2).strip()
        if inline in {"|", "|-", "|+", ">", ">-", ">+"}:
            idx += 1
            script_lines: list[str] = []
            block_indent: int | None = None
            while idx < len(lines):
                line = lines[idx]
                if not line.strip():
                    script_lines.append("")
                    idx += 1
                    continue
                cur_indent = len(line) - len(line.lstrip(" "))
                if cur_indent <= indent:
                    break
                if block_indent is None:
                    block_indent = cur_indent
                script_lines.append(line[block_indent:])
                idx += 1
            blocks.append("\n".join(script_lines))
        else:
            blocks.append(inline)
            idx += 1
    return blocks


@pytest.mark.parametrize(
    ("event", "build_rail"),
    [("workflow_dispatch", "true"), ("workflow_dispatch", "false"), ("schedule", "")],
)
def test_snapshot_refresh_workflow_adds_trains_only_when_asked(
    event: str, build_rail: str, tmp_path: Path
) -> None:
    """Run the workflow's script with a stand-in for uv that prints its input."""
    workflow = Path(__file__).parents[2] / ".github/workflows/snapshot-refresh.yml"
    text = workflow.read_text(encoding="utf-8")
    script = next(
        block for block in _extract_workflow_run_blocks(text) if "build_rail" in block
    )
    uv = tmp_path / "uv"
    uv.write_text('#!/bin/sh\necho "$@"\n', encoding="utf-8")
    uv.chmod(0o755)
    # Start every variable empty, as GitHub does for inputs left blank.
    env = dict.fromkeys(re.findall(r"^ {10}([A-Z0-9_]+): ", text, re.MULTILINE), "")

    proc = subprocess.run(
        ["bash", "-c", script],
        env=env
        | {
            "PATH": f"{tmp_path}:{os.environ['PATH']}",
            "EVENT_NAME": event,
            "INPUT_BUILD_DRIVES": "true",
            "INPUT_BUILD_BUSES": "true",
            "INPUT_BUILD_RAIL": build_rail,
        },
        text=True,
        capture_output=True,
        check=True,
    )
    assert "--build-buses" in proc.stdout
    assert "--build-drives" in proc.stdout
    # Leave trains unchecked on scheduled runs, because docs/hosting.md tells
    # people to change that setting to turn them off.
    if event == "workflow_dispatch":
        assert ("--rail-gtfs latest" in proc.stdout) is (build_rail == "true")


def test_snapshot_refresh_workflow_wiring_and_bash_syntax() -> None:
    """Validate snapshot-refresh.yml R2 fallback wiring and bash -n syntax."""
    workflow_path = (
        Path(__file__).resolve().parents[2]
        / ".github"
        / "workflows"
        / "snapshot-refresh.yml"
    )
    workflow_text = workflow_path.read_text(encoding="utf-8")

    assert "tfl_r2_fallback:" in workflow_text
    assert (
        "R2_TFL_ARCHIVE_KEY: ${{ inputs.tfl_r2_fallback || vars.R2_TFL_ARCHIVE_KEY }}"
        in workflow_text
    )
    assert "neighbourhood_ofsted_csv:" in workflow_text
    assert (
        "NEIGHBOURHOOD_OFSTED_CSV: ${{ inputs.neighbourhood_ofsted_csv || "
        "vars.NEIGHBOURHOOD_OFSTED_CSV || 'latest' }}"
    ) in workflow_text
    assert "vars.NEIGHBOURHOOD_ONSPD_SOURCE || 'latest' }}" in workflow_text
    assert (
        'args+=(--neighbourhood-ofsted-csv "$NEIGHBOURHOOD_OFSTED_CSV")'
        in workflow_text
    )
    # Match the script's flags.
    rail = (
        "--rail-gtfs latest --rail-gtfs-cache "
        "../.cache/rail/gtfs-national-rail-only.zip"
    )
    assert f"args+=({rail})" in workflow_text
    parsed = rs.build_parser().parse_args(rail.split())
    assert parsed.rail_gtfs == "latest"
    # A fixed key would never save a newer feed.
    assert "key: gb-transit-${{ github.run_id }}" in workflow_text
    assert "restore-keys: gb-transit-" in workflow_text
    assert "TFL_R2_FALLBACK" not in workflow_text
    assert "--tfl-r2-fallback" not in workflow_text

    run_blocks = _extract_workflow_run_blocks(workflow_text)
    assert len(run_blocks) >= 3
    for script in run_blocks:
        proc = subprocess.run(
            ["bash", "-n"],
            input=script,
            text=True,
            capture_output=True,
            check=False,
        )
        assert proc.returncode == 0, (
            f"bash -n failed:\n{proc.stderr}\nScript:\n{script}"
        )
