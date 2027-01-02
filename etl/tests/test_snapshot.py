"""Unit and end-to-end tests for commute_etl.snapshot."""

import gzip
import hashlib
import io
import json
import os
import struct
import threading
import zipfile
from collections.abc import Collection, Mapping
from dataclasses import replace
from datetime import UTC, date, datetime, timedelta
from functools import partial
from pathlib import Path
from typing import Any

import brotli
import h3
import httpx
import polars as pl
import pytest

from commute_etl import buses, cli, hsp, r2, snapshot, walks
from commute_etl.cif import DEFAULT_BBOX as DEFAULT_CIF_BBOX
from commute_etl.compact import restore_bytes
from commute_etl.crime import (
    CrimeSourceData,
    CrimeTable,
    encode_year_month,
    read_crime_bin,
    serialize_crime_binary,
)
from commute_etl.delays import parse_delays_binary
from commute_etl.neighbourhood import (
    NO_DATA_U8,
    NeighbourhoodSourceError,
    NeighbourhoodTable,
    read_neighbourhood_bin,
    serialize_neighbourhood_binary,
)
from commute_etl.places import parse_places, serialize_places
from commute_etl.r2 import R2Config, R2Store
from commute_etl.rents import RENTS_SCHEMA, read_rents_bin, write_rents_bin
from commute_etl.snapshot import (
    BINARY_CONTENT_TYPE,
    DEFAULT_MODES,
    IMMUTABLE_CACHE_CONTROL,
    LATEST_CACHE_CONTROL,
    MANIFEST_CONTENT_TYPE,
    SNAPSHOT_BINARY_FILES,
    SNAPSHOT_BUSES_FILES,
    SNAPSHOT_BUSES_TIMETABLE_FILE,
    SNAPSHOT_BUSES_WALKS_FILE,
    SNAPSHOT_CRIME_FILE,
    SNAPSHOT_CYCLES_FILE,
    SNAPSHOT_FILES,
    SNAPSHOT_LATE_FILE,
    SNAPSHOT_NEIGHBOURHOOD_FILE,
    SNAPSHOT_PLACES_FILE,
    SnapshotManifest,
    _derive_modes,
    _normalize_prefix,
    build_snapshot,
    parse_snapshot_manifest,
    parse_timetable_binary,
    publish_snapshot,
    validate_snapshot_dir,
    validate_snapshot_id,
)
from commute_etl.tfl import ARRIVAL_SCHEMA, STATUS_SCHEMA
from commute_etl.transxchange import STOP_TIMES_SCHEMA
from commute_etl.walks import WalksTable, read_walks_bin, write_walks_bin

# Ofcom's columns for the shares that can get gigabit, 100 Mbps and 30 Mbps.
_OFCOM_SHARES = (
    "Gigabit availability (% premises),"
    "UFBB (100Mbit/s) availability (% premises),"
    "SFBB availability (% premises)"
)


class RecordingS3Client:
    """In-memory S3 client double recording uploads, heads, and deletions."""

    def __init__(self, *, head_overrides: dict[str, int] | None = None) -> None:
        self.objects: dict[tuple[str, str], bytes] = {}
        self.extra_args_by_key: dict[tuple[str, str], dict[str, Any] | None] = {}
        self.upload_log: list[tuple[str, dict[str, Any] | None]] = []
        self.delete_log: list[list[str]] = []
        self.events: list[tuple[str, str]] = []
        self.head_overrides = head_overrides or {}

    def upload_file(
        self,
        Filename: str,
        Bucket: str,
        Key: str,
        ExtraArgs: Mapping[str, Any] | None = None,
    ) -> None:
        """Record uploaded bytes, key order, and ExtraArgs."""
        self.objects[(Bucket, Key)] = Path(Filename).read_bytes()
        self.extra_args_by_key[(Bucket, Key)] = (
            dict(ExtraArgs) if ExtraArgs is not None else None
        )
        self.upload_log.append(
            (Key, dict(ExtraArgs) if ExtraArgs is not None else None)
        )
        self.events.append(("upload", Key))

    def download_file(self, Bucket: str, Key: str, Filename: str) -> None:
        """Write stored bytes to Filename."""
        Path(Filename).write_bytes(self.objects[(Bucket, Key)])

    def list_objects_v2(self, **kwargs: Any) -> Mapping[str, Any]:
        """Return empty listing."""
        return {"Contents": [], "IsTruncated": False}

    def head_object(self, *, Bucket: str, Key: str) -> Mapping[str, Any]:
        """Return overridden or actual ContentLength, plus stored encoding."""
        self.events.append(("head", Key))
        if Key in self.head_overrides:
            return {"ContentLength": self.head_overrides[Key]}
        response: dict[str, Any] = {"ContentLength": len(self.objects[(Bucket, Key)])}
        extra = self.extra_args_by_key.get((Bucket, Key))
        if extra and "ContentEncoding" in extra:
            response["ContentEncoding"] = extra["ContentEncoding"]
        return response

    def delete_objects(
        self, *, Bucket: str, Delete: Mapping[str, Any]
    ) -> Mapping[str, Any]:
        """Remove deleted keys from the fake bucket and record events."""
        keys = [item["Key"] for item in Delete["Objects"]]
        self.delete_log.append(keys)
        for key in keys:
            self.objects.pop((Bucket, key), None)
            self.events.append(("delete", key))
        return {}


def _original_keys(client: RecordingS3Client) -> list[str]:
    """List the uploads in order, without the compact copies."""
    return [key for key, _ in client.upload_log if ".compact." not in key]


def _write_sample_stop_times(path: Path) -> Path:
    """Write a minimal Tube + DLR stop-times Parquet fixture."""
    rows = [
        # Weekday AM Victoria line trip: King's Cross -> Euston.
        {
            "service_day": "weekday",
            "line": "Victoria",
            "mode": "tube",
            "trip_id": "vic-am-1",
            "stop_sequence": 0,
            "station_id": "940GZZLUKSX",
            "station_name": "King's Cross St. Pancras",
            "lat": 51.5308,
            "lon": -0.1238,
            "arrival_mins": 480,
            "departure_mins": 480,
        },
        {
            "service_day": "weekday",
            "line": "Victoria",
            "mode": "tube",
            "trip_id": "vic-am-1",
            "stop_sequence": 1,
            "station_id": "940GZZLUEUS",
            "station_name": "Euston",
            "lat": 51.5282,
            "lon": -0.1337,
            "arrival_mins": 483,
            "departure_mins": 483,
        },
        # Saturday late DLR trip: Bank -> Shadwell.
        {
            "service_day": "saturday",
            "line": "DLR",
            "mode": "dlr",
            "trip_id": "dlr-sat-1",
            "stop_sequence": 0,
            "station_id": "940GZZDLBNK",
            "station_name": "Bank DLR",
            "lat": 51.5133,
            "lon": -0.0886,
            "arrival_mins": 1380,
            "departure_mins": 1380,
        },
        {
            "service_day": "saturday",
            "line": "DLR",
            "mode": "dlr",
            "trip_id": "dlr-sat-1",
            "stop_sequence": 1,
            "station_id": "940GZZDLSHA",
            "station_name": "Shadwell DLR",
            "lat": 51.5117,
            "lon": -0.0560,
            "arrival_mins": 1384,
            "departure_mins": 1384,
        },
    ]
    pl.DataFrame(rows, schema=STOP_TIMES_SCHEMA).write_parquet(path)
    return path


def _write_sample_osm(path: Path) -> Path:
    """Write a minimal OSM XML file with footways near the sample stations."""
    path.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<osm version="0.6">\n'
        '  <node id="1" lat="51.5308" lon="-0.1238"/>\n'
        '  <node id="2" lat="51.5322" lon="-0.1238"/>\n'
        '  <node id="3" lat="51.5282" lon="-0.1337"/>\n'
        '  <node id="4" lat="51.5295" lon="-0.1337"/>\n'
        '  <node id="5" lat="51.5133" lon="-0.0886"/>\n'
        '  <node id="6" lat="51.5145" lon="-0.0886"/>\n'
        '  <way id="10">\n'
        '    <nd ref="1"/>\n'
        '    <nd ref="2"/>\n'
        '    <tag k="highway" v="footway"/>\n'
        "  </way>\n"
        '  <way id="11">\n'
        '    <nd ref="3"/>\n'
        '    <nd ref="4"/>\n'
        '    <tag k="highway" v="footway"/>\n'
        "  </way>\n"
        '  <way id="12">\n'
        '    <nd ref="5"/>\n'
        '    <nd ref="6"/>\n'
        '    <tag k="highway" v="footway"/>\n'
        "  </way>\n"
        "</osm>\n",
        encoding="utf-8",
    )
    return path


def _write_sample_ejt(path: Path) -> Path:
    """Write a minimal TfL EJT CSV covering Victoria and DLR."""
    path.write_text(
        "line,excess_journey_time_mins,scheduled_operated_pct\n"
        "Victoria,3.2,97.5\n"
        "DLR,1.8,98.8\n",
        encoding="utf-8",
    )
    return path


def _write_sample_housing(tmp_path: Path) -> tuple[Path, Path, Path]:
    """Write postcodes, ONS rents, and PPD CSVs with one out-of-shed hex."""
    postcodes = tmp_path / "postcodes.csv"
    postcodes.write_text(
        "postcode,lat,lon,lsoa21cd\n"
        "N1C 4AG,51.5308,-0.1238,E01000950\n"
        "NW1 2RT,51.5282,-0.1337,E01000951\n"
        "SW1A 1AA,51.5014,-0.1419,E01004736\n",
        encoding="utf-8",
    )
    ons_rents = tmp_path / "ons_rents.csv"
    ons_rents.write_text(
        "area_code,median_rent_gbp\nE01000950,2450\nE01000951,2300\nE01004736,3100\n",
        encoding="utf-8",
    )
    ppd = tmp_path / "ppd.csv"
    ppd.write_text(
        "price,postcode,date_of_transfer\n"
        "600000,N1C 4AG,2026-01-10\n"
        "620000,N1C 4AG,2026-02-15\n"
        "640000,N1C 4AG,2026-03-20\n"
        "900000,SW1A 1AA,2026-01-05\n"
        "920000,SW1A 1AA,2026-02-05\n"
        "940000,SW1A 1AA,2026-03-05\n",
        encoding="utf-8",
    )
    return postcodes, ons_rents, ppd


def test_build_snapshot_minimal_emits_empty_delays_and_rents(tmp_path: Path) -> None:
    """Build a 5-file bundle with 0-profile delays.bin and 0-hex rents.bin."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    out_dir = tmp_path / "snapshot_out"
    built_at = datetime(2026, 12, 28, 23, 0, 0, tzinfo=UTC)

    result = build_snapshot(
        out_dir=out_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        built_at_utc=built_at,
    )

    assert sorted(p.name for p in out_dir.iterdir()) == sorted(SNAPSHOT_FILES)
    assert result.delays_num_profiles == 0
    assert result.rents_num_hexes == 0
    assert result.files["delays.bin"].size_bytes == 12
    assert result.files["rents.bin"].size_bytes == 12
    assert struct.unpack_from("<4sHHI", (out_dir / "rents.bin").read_bytes(), 0) == (
        b"LCMR",
        3,
        0,
        0,
    )
    assert parse_delays_binary((out_dir / "delays.bin").read_bytes()).num_profiles == 0
    assert read_rents_bin(out_dir / "rents.bin").height == 0

    raw_manifest = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
    assert raw_manifest == {
        "schemaVersion": 1,
        "snapshotId": "2026-12-28",
        "builtAtUtc": "2026-12-28T23:00:00Z",
        "modes": ["Tube", "DLR"],
        "coverageNote": (
            "Tube & DLR timetables "
            "(weekday morning & evening, Saturday afternoon & late)"
        ),
        "stations": 4,
        "hexes": result.walks_num_hexes,
        "delayProfiles": 0,
        # Stations are in ID order: Bank DLR, Shadwell DLR, Euston, King's Cross.
        "stationAreas": [
            h3.latlng_to_cell(lat, lon, 9)
            for lat, lon in (
                (51.5133, -0.0886),
                (51.5117, -0.0560),
                (51.5282, -0.1337),
                (51.5308, -0.1238),
            )
        ],
    }
    walks_table = read_walks_bin(out_dir / "h3_walks.bin")
    for station, area in enumerate(raw_manifest["stationAreas"]):
        assert h3.str_to_int(area) in dict(walks_table.station_edges(station))
    assert "sources" not in raw_manifest

    revalidated = validate_snapshot_dir(out_dir)
    assert revalidated.manifest == result.manifest
    assert revalidated.total_bytes == sum(
        (out_dir / name).stat().st_size for name in SNAPSHOT_FILES
    )
    for name in SNAPSHOT_FILES:
        expected_sha = hashlib.sha256((out_dir / name).read_bytes()).hexdigest()
        assert revalidated.files[name].sha256 == expected_sha


def test_build_snapshot_full_wires_delays_and_filters_rents(tmp_path: Path) -> None:
    """Build with EJT delays, OSM walks, ONS/PPD rents, and metadata."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    ejt = _write_sample_ejt(tmp_path / "ejt.csv")
    postcodes, ons_rents, ppd = _write_sample_housing(tmp_path)
    out_dir = tmp_path / "snapshot_full"
    built_at = datetime(2026, 12, 28, 23, 15, 0, tzinfo=UTC)

    result = build_snapshot(
        out_dir=out_dir,
        stop_times_path=stop_times,
        ejt_path=ejt,
        osm_path=osm,
        postcodes_path=postcodes,
        ons_rents_path=ons_rents,
        ppd_path=ppd,
        snapshot_id="2026-12-28-rc1",
        modes=("Tube", "DLR"),
        sources={"tfl": "2026-12-28", "osm": "geofabrik-2026-12"},
        built_at_utc=built_at,
    )

    assert result.delays_num_profiles == 2
    assert result.manifest.snapshot_id == "2026-12-28-rc1"
    assert result.manifest.delay_profiles == 2
    assert result.manifest.sources == {
        "tfl": "2026-12-28",
        "osm": "geofabrik-2026-12",
    }
    assert "delay profiles and housing data" in result.manifest.coverage_note

    # Verify rents.bin was filtered strictly to hexes present in h3_walks.bin
    # and populated LCMR v3 sold-price metadata for the qualifying hex.
    walks_hexes = set(read_walks_bin(out_dir / "h3_walks.bin").hex_h3_indices)
    rents_df = read_rents_bin(out_dir / "rents.bin")
    assert rents_df.height == 2
    assert set(rents_df["hex_h3"].to_list()).issubset(walks_hexes)
    kx_hex = h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9))
    by_hex = {row["hex_h3"]: row for row in rents_df.to_dicts()}
    assert by_hex[kx_hex]["median_price_k_gbp"] == 620
    assert by_hex[kx_hex]["price_sales_count"] == 3
    assert (
        by_hex[kx_hex]["last_sold_days"] == (date(2026, 3, 20) - date(1970, 1, 1)).days
    )

    # Verify timetable.bin trips actually received valid delay profile IDs.
    tt_bytes = (out_dir / "timetable.bin").read_bytes()
    tt_header = parse_timetable_binary(tt_bytes, num_delay_profiles=2)
    assert tt_header.num_trips == 2
    # Confirm non-sentinel profile IDs were wired (0 and 1, not 0xFFFF).
    assert struct.pack("<H", 0xFFFF) not in tt_bytes[36:]


def test_build_snapshot_with_prebuilt_walks_and_rents(tmp_path: Path) -> None:
    """Copy and validate pre-built h3_walks.bin and rents.bin files."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    h3_cell = h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9))
    walks_bin = tmp_path / "prebuilt_walks.bin"
    write_walks_bin(
        WalksTable(
            hex_h3_indices=(h3_cell,),
            station_edge_offsets=(0, 1, 1, 1, 1),
            edge_hex_ids=(0,),
            edge_walk_mins=(0,),
        ),
        walks_bin,
    )
    rents_bin = tmp_path / "prebuilt_rents.bin"
    write_rents_bin(
        pl.DataFrame(
            {
                "hex_h3": [h3_cell],
                "median_rent_gbp": [2500],
                "median_rent_1bed_gbp": [1950],
                "median_rent_2bed_gbp": [2600],
                "median_rent_3bed_gbp": [3300],
                "median_price_k_gbp": [650],
                "price_sales_count": [14],
                "last_sold_days": [20500],
            },
            schema=RENTS_SCHEMA,
        ),
        rents_bin,
    )

    out_dir = tmp_path / "out_prebuilt"
    trends = {
        "month": "2026-11",
        "boroughs": {"Camden": {"oneYearPct": 3.9, "fiveYearPct": 39.1}},
    }
    result = build_snapshot(
        out_dir=out_dir,
        stop_times_path=stop_times,
        walks_bin_path=walks_bin,
        rents_bin_path=rents_bin,
        rent_trends=trends,
        snapshot_id="prebuilt-v1",
    )
    assert result.manifest.rent_trends == trends
    assert result.manifest.sources["rent_trends"].endswith("to 2026-11")

    assert result.manifest.stations == 4
    assert result.manifest.hexes == 1
    assert result.rents_num_hexes == 1
    assert (out_dir / "h3_walks.bin").read_bytes() == walks_bin.read_bytes()
    assert (out_dir / "rents.bin").read_bytes() == rents_bin.read_bytes()


@pytest.mark.parametrize("lcmr_version", [1, 2, 3])
def test_build_and_validate_snapshot_accepts_lcmr_v1_v2_and_v3(
    tmp_path: Path,
    lcmr_version: int,
) -> None:
    """Accept pre-built LCMR v1, v2, and v3 rents.bin in build and validate."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    h3_cell = h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9))
    walks_bin = tmp_path / "walks.bin"
    write_walks_bin(
        WalksTable(
            hex_h3_indices=(h3_cell,),
            station_edge_offsets=(0, 1, 1, 1, 1),
            edge_hex_ids=(0,),
            edge_walk_mins=(0,),
        ),
        walks_bin,
    )

    rents_bin = tmp_path / f"rents_v{lcmr_version}.bin"
    if lcmr_version == 1:
        payload = struct.pack("<4sHHIQHH", b"LCMR", 1, 0, 1, h3_cell, 2500, 650)
    elif lcmr_version == 2:
        payload = struct.pack(
            "<4sHHIQ5H", b"LCMR", 2, 0, 1, h3_cell, 2500, 1950, 2600, 3300, 650
        )
    else:
        payload = struct.pack(
            "<4sHHIQ7H",
            b"LCMR",
            3,
            0,
            1,
            h3_cell,
            2500,
            1950,
            2600,
            3300,
            650,
            14,
            20500,
        )
    rents_bin.write_bytes(payload)

    out_dir = tmp_path / f"snap_v{lcmr_version}"
    result = build_snapshot(
        out_dir=out_dir,
        stop_times_path=stop_times,
        walks_bin_path=walks_bin,
        rents_bin_path=rents_bin,
        snapshot_id=f"lcmr-v{lcmr_version}",
    )
    assert result.rents_num_hexes == 1
    assert validate_snapshot_dir(out_dir).rents_num_hexes == 1


def test_build_snapshot_rejects_walks_bin_exceeding_timetable_stops(
    tmp_path: Path,
) -> None:
    """Fail when pre-built walks has more stations than timetable stops."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    h3_cell = h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9))
    # Sample timetable has 4 entrances + 4 platforms = 8 stops; use 20.
    walks_bin = tmp_path / "too_many_stations.bin"
    write_walks_bin(
        WalksTable(
            hex_h3_indices=(h3_cell,),
            station_edge_offsets=(0,) + (1,) * 20,
            edge_hex_ids=(0,),
            edge_walk_mins=(0,),
        ),
        walks_bin,
    )

    with pytest.raises(ValueError, match="exceeds timetable stop count"):
        build_snapshot(
            out_dir=tmp_path / "out",
            stop_times_path=stop_times,
            walks_bin_path=walks_bin,
        )


def test_build_snapshot_tfl_archive_path_calls_build_tfl_stop_times(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Invoke build_tfl_stop_times when --tfl-archive is supplied."""
    sample_df = pl.read_parquet(_write_sample_stop_times(tmp_path / "st.parquet"))
    archive_path = tmp_path / "tfl.zip"
    archive_path.write_bytes(b"placeholder")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    recorded: dict[str, Any] = {}

    def fake_build_tfl_stop_times(archive: Path, **kwargs: Any) -> pl.DataFrame:
        recorded.update(kwargs, archive=archive)
        return sample_df

    monkeypatch.setattr(snapshot, "build_tfl_stop_times", fake_build_tfl_stop_times)

    result = build_snapshot(
        out_dir=tmp_path / "out_archive",
        tfl_archive_path=archive_path,
        weekday=date(2026, 12, 22),
        saturday=date(2026, 12, 26),
        osm_path=osm,
        snapshot_id="archive-run",
    )

    assert recorded == {
        "archive": archive_path,
        "weekday": date(2026, 12, 22),
        "saturday": date(2026, 12, 26),
        "include_trams": True,
        "include_river_bus": True,
    }
    assert result.manifest.stations == 4


def test_build_snapshot_failed_rebuild_preserves_existing_files(tmp_path: Path) -> None:
    """Leave existing out_dir files untouched when a subsequent build fails."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    out_dir = tmp_path / "stable_out"

    build_snapshot(
        out_dir=out_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        snapshot_id="good-v1",
    )
    before = {name: (out_dir / name).read_bytes() for name in SNAPSHOT_FILES}

    bad_rents = tmp_path / "bad_rents.bin"
    bad_rents.write_bytes(b"NOT_LCMR_DATA")

    with pytest.raises(ValueError, match="Invalid rents.bin magic"):
        build_snapshot(
            out_dir=out_dir,
            stop_times_path=stop_times,
            osm_path=osm,
            rents_bin_path=bad_rents,
            snapshot_id="bad-v2",
        )

    assert sorted(p.name for p in out_dir.iterdir()) == sorted(SNAPSHOT_FILES)
    after = {name: (out_dir / name).read_bytes() for name in SNAPSHOT_FILES}
    assert after == before


@pytest.mark.parametrize(
    "bad_id",
    [
        "",
        " ",
        "../escape",
        "2026/12/28",
        ".hidden",
        "-leading-dash",
        "has space",
        "a" * 65,
    ],
)
def test_validate_snapshot_id_rejects_unsafe_values(bad_id: str) -> None:
    """Reject snapshot IDs with path traversal, slashes, or invalid chars."""
    with pytest.raises(ValueError, match="Invalid snapshotId"):
        validate_snapshot_id(bad_id)


def test_build_snapshot_validates_mutually_exclusive_and_dependent_args(
    tmp_path: Path,
) -> None:
    """Reject missing or conflicting timetable, walks, and rents options."""
    stop_times = _write_sample_stop_times(tmp_path / "st.parquet")
    archive = tmp_path / "tfl.zip"
    archive.write_bytes(b"x")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    walks_bin = tmp_path / "w.bin"
    walks_bin.write_bytes(b"x")
    rents_bin = tmp_path / "r.bin"
    rents_bin.write_bytes(b"x")
    postcodes = tmp_path / "pc.csv"
    postcodes.write_text("postcode,lat,lon,lsoa\n", encoding="utf-8")
    ons = tmp_path / "ons.csv"
    ons.write_text("area_code,median_rent_gbp\n", encoding="utf-8")

    with pytest.raises(ValueError, match="--stop-times"):
        build_snapshot(out_dir=tmp_path / "o1", osm_path=osm)

    with pytest.raises(ValueError, match="--stop-times cannot be combined"):
        build_snapshot(
            out_dir=tmp_path / "o2",
            stop_times_path=stop_times,
            tfl_archive_path=archive,
            osm_path=osm,
        )

    with pytest.raises(ValueError, match="--stop-times cannot be combined"):
        build_snapshot(
            out_dir=tmp_path / "o2b",
            stop_times_path=stop_times,
            cif_archive_path=archive,
            osm_path=osm,
        )

    with pytest.raises(ValueError, match="--weekday and --saturday"):
        build_snapshot(
            out_dir=tmp_path / "o3",
            tfl_archive_path=archive,
            weekday=date(2026, 12, 22),
            osm_path=osm,
        )

    with pytest.raises(ValueError, match="--weekday and --saturday"):
        build_snapshot(
            out_dir=tmp_path / "o3b",
            cif_archive_path=archive,
            weekday=date(2026, 12, 22),
            osm_path=osm,
        )

    with pytest.raises(ValueError, match="can only be used with --tfl-archive"):
        build_snapshot(
            out_dir=tmp_path / "o4",
            stop_times_path=stop_times,
            weekday=date(2026, 12, 22),
            osm_path=osm,
        )

    with pytest.raises(ValueError, match="--cif-msn can only be used with"):
        build_snapshot(
            out_dir=tmp_path / "o4b",
            stop_times_path=stop_times,
            cif_msn_path=archive,
            osm_path=osm,
        )

    with pytest.raises(ValueError, match="--no-cif-bbox can only be used with"):
        build_snapshot(
            out_dir=tmp_path / "o4c",
            stop_times_path=stop_times,
            cif_bbox=None,
            osm_path=osm,
        )

    with pytest.raises(ValueError, match="--osm or --walks-bin"):
        build_snapshot(out_dir=tmp_path / "o5", stop_times_path=stop_times)

    with pytest.raises(ValueError, match="--osm or --walks-bin"):
        build_snapshot(
            out_dir=tmp_path / "o6",
            stop_times_path=stop_times,
            osm_path=osm,
            walks_bin_path=walks_bin,
        )

    with pytest.raises(ValueError, match="--rents-bin cannot be combined"):
        build_snapshot(
            out_dir=tmp_path / "o7",
            stop_times_path=stop_times,
            osm_path=osm,
            rents_bin_path=rents_bin,
            postcodes_path=postcodes,
        )

    with pytest.raises(ValueError, match="require --postcodes"):
        build_snapshot(
            out_dir=tmp_path / "o8",
            stop_times_path=stop_times,
            osm_path=osm,
            ons_rents_path=ons,
        )

    with pytest.raises(ValueError, match="at least one of --ons-rents or --ppd"):
        build_snapshot(
            out_dir=tmp_path / "o9",
            stop_times_path=stop_times,
            osm_path=osm,
            postcodes_path=postcodes,
        )


def test_parse_snapshot_manifest_enforces_schema_v1_rules() -> None:
    """Reject malformed Schema v1 manifests matching snapshotClient.ts."""
    valid = {
        "schemaVersion": 1,
        "snapshotId": "2026-12-28",
        "builtAtUtc": "2026-12-28T23:00:00Z",
        "modes": ["Tube", "DLR"],
        "coverageNote": "Tube & DLR",
        "stations": 4,
        "hexes": 10,
        "delayProfiles": 0,
    }
    parsed = parse_snapshot_manifest(valid)
    assert parsed.stations == 4
    assert parsed.sources == {}

    bad_payloads: list[Any] = [
        "not-an-object",
        {**valid, "schemaVersion": 2},
        {**valid, "schemaVersion": True},
        {**valid, "snapshotId": "../bad"},
        {**valid, "builtAtUtc": "   "},
        {**valid, "coverageNote": ""},
        {**valid, "modes": []},
        {**valid, "modes": ["Tube", ""]},
        {**valid, "stations": -1},
        {**valid, "stations": True},
        {**valid, "hexes": "10"},
        {**valid, "delayProfiles": -2},
        {**valid, "sources": None},
        {**valid, "sources": {"tfl": ""}},
        {**valid, "sources": {"": "v"}},
        {**valid, "rentTrends": {}},
        {**valid, "stationAreas": "89194ad32abffff"},
        {**valid, "stationAreas": ["not-a-cell"]},
        {**valid, "stationAreas": [617420388352655359]},
    ]
    for bad in bad_payloads:
        with pytest.raises(ValueError):
            parse_snapshot_manifest(bad)


def test_validate_snapshot_dir_detects_missing_and_mismatched_artefacts(
    tmp_path: Path,
) -> None:
    """Catch missing files, corrupt binaries, and manifest count mismatches."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    snap_dir = tmp_path / "snap"
    build_snapshot(
        out_dir=snap_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        snapshot_id="check-v1",
    )

    # Corrupt manifest stations count.
    manifest_path = snap_dir / "manifest.json"
    orig_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest_path.write_text(
        json.dumps({**orig_manifest, "stations": 999}), encoding="utf-8"
    )
    with pytest.raises(ValueError, match="Manifest stations"):
        validate_snapshot_dir(snap_dir)

    # Drop a station's area, which would shift every later station's.
    manifest_path.write_text(
        json.dumps(
            {**orig_manifest, "stationAreas": orig_manifest["stationAreas"][1:]}
        ),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="Manifest stationAreas"):
        validate_snapshot_dir(snap_dir)

    # Corrupt manifest hexes count.
    manifest_path.write_text(
        json.dumps({**orig_manifest, "hexes": 999}), encoding="utf-8"
    )
    with pytest.raises(ValueError, match="Manifest hexes"):
        validate_snapshot_dir(snap_dir)

    # Corrupt manifest delayProfiles count.
    manifest_path.write_text(
        json.dumps({**orig_manifest, "delayProfiles": 5}), encoding="utf-8"
    )
    with pytest.raises(ValueError, match="Manifest delayProfiles"):
        validate_snapshot_dir(snap_dir)

    # Restore manifest, then truncate timetable.bin.
    manifest_path.write_text(json.dumps(orig_manifest), encoding="utf-8")
    orig_tt = (snap_dir / "timetable.bin").read_bytes()
    (snap_dir / "timetable.bin").write_bytes(orig_tt[:-4])
    with pytest.raises(ValueError, match="Truncated LCMT"):
        validate_snapshot_dir(snap_dir)

    # Restore timetable.bin, then remove rents.bin.
    (snap_dir / "timetable.bin").write_bytes(orig_tt)
    (snap_dir / "rents.bin").unlink()
    with pytest.raises(ValueError, match="Missing required snapshot file"):
        validate_snapshot_dir(snap_dir)


def test_validate_snapshot_dir_detects_out_of_bounds_delay_profile_ref(
    tmp_path: Path,
) -> None:
    """Reject a snapshot whose timetable references missing delay profiles."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    ejt = _write_sample_ejt(tmp_path / "ejt.csv")
    snap_dir = tmp_path / "snap_delays"
    build_snapshot(
        out_dir=snap_dir,
        stop_times_path=stop_times,
        ejt_path=ejt,
        osm_path=osm,
        snapshot_id="delays-v1",
    )

    # Replace delays.bin with 0 profiles while timetable still references 0/1.
    (snap_dir / "delays.bin").write_bytes(struct.pack("<4sHHI", b"LCMD", 1, 0, 0))
    manifest_path = snap_dir / "manifest.json"
    raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    raw["delayProfiles"] = 0
    manifest_path.write_text(json.dumps(raw), encoding="utf-8")

    with pytest.raises(ValueError, match="references delay profile"):
        validate_snapshot_dir(snap_dir)


def test_publish_snapshot_uploads_binaries_before_manifest_and_updates_latest(
    tmp_path: Path,
) -> None:
    """Upload binaries before manifest.json with versioned and latest TTLs."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    snap_dir = tmp_path / "snap_pub"
    build_snapshot(
        out_dir=snap_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        snapshot_id="2026-12-28",
    )

    client = RecordingS3Client()
    store = R2Store(
        R2Config("https://example.r2.test", "commute-bucket", "id", "secret"),
        client=client,
    )

    result = publish_snapshot(
        snapshot_dir=snap_dir,
        prefix="snapshots/",
        update_latest=True,
        store=store,
    )

    assert not result.dry_run
    assert len(result.uploads) == 16

    expected_keys = [
        *(f"snapshots/2026-12-28/{name}" for name in SNAPSHOT_BINARY_FILES),
        "snapshots/2026-12-28/manifest.json",
        *(f"snapshots/latest/{name}" for name in SNAPSHOT_BINARY_FILES),
        "snapshots/latest/manifest.json",
    ]
    assert _original_keys(client) == expected_keys

    uploads = [item for item in client.upload_log if ".compact." not in item[0]]
    # Verify headers for immutable versioned objects.
    for key, extra in uploads[:4]:
        assert key.endswith(".bin")
        expected_encoding = "br" if key.endswith("/rents.bin") else "gzip"
        assert extra == {
            "ContentType": BINARY_CONTENT_TYPE,
            "CacheControl": IMMUTABLE_CACHE_CONTROL,
            "ContentEncoding": expected_encoding,
        }
    assert uploads[4][1] == {
        "ContentType": MANIFEST_CONTENT_TYPE,
        "CacheControl": IMMUTABLE_CACHE_CONTROL,
    }

    # Verify headers for mutable latest/ objects.
    for key, extra in uploads[5:9]:
        assert key.endswith(".bin")
        expected_encoding = "br" if key.endswith("/rents.bin") else "gzip"
        assert extra == {
            "ContentType": BINARY_CONTENT_TYPE,
            "CacheControl": LATEST_CACHE_CONTROL,
            "ContentEncoding": expected_encoding,
        }
    assert uploads[9][1] == {
        "ContentType": MANIFEST_CONTENT_TYPE,
        "CacheControl": LATEST_CACHE_CONTROL,
    }

    # The next refresh reads these files back, so it must get the originals.
    for name in SNAPSHOT_BINARY_FILES:
        copy = tmp_path / "copy" / name
        store.download_file(f"snapshots/latest/{name}", copy)
        assert copy.read_bytes() == (snap_dir / name).read_bytes()
    stored = client.objects[("commute-bucket", "snapshots/latest/timetable.bin")]
    assert gzip.decompress(stored) == (snap_dir / "timetable.bin").read_bytes()
    stored_rents = client.objects[("commute-bucket", "snapshots/latest/rents.bin")]
    assert brotli.decompress(stored_rents) == (snap_dir / "rents.bin").read_bytes()


def test_publish_snapshot_keeps_every_file_readable_while_latest_is_replaced(
    tmp_path: Path,
) -> None:
    """Match each listed file to its original or compact copy at all times."""
    snap_dir = tmp_path / "snap"
    build_snapshot(
        out_dir=snap_dir,
        stop_times_path=_write_sample_stop_times(tmp_path / "stop_times.parquet"),
        ejt_path=_write_sample_ejt(tmp_path / "ejt.csv"),
        osm_path=_write_sample_osm(tmp_path / "mini.osm"),
        snapshot_id="2026-12-28",
    )
    names = ("timetable.bin", "delays.bin", "h3_walks.bin")
    sources: list[list[str]] = []

    def read(client: RecordingS3Client, name: str) -> bytes | None:
        key = ("commute-bucket", f"snapshots/latest/{name}")
        stored = client.objects.get(key)
        if stored is None:
            return None
        encoding = (client.extra_args_by_key.get(key) or {}).get("ContentEncoding")
        if encoding == "gzip":
            return gzip.decompress(stored)
        if encoding == "br":
            return brotli.decompress(stored)
        return stored

    class CheckingS3Client(RecordingS3Client):
        def upload_file(
            self,
            Filename: str,
            Bucket: str,
            Key: str,
            ExtraArgs: Mapping[str, Any] | None = None,
        ) -> None:
            """Read the files as the website would after each upload."""
            super().upload_file(Filename, Bucket, Key, ExtraArgs=ExtraArgs)
            manifest = self.objects.get((Bucket, "snapshots/latest/manifest.json"))
            if manifest is None:
                return
            found: list[str] = []
            listed = json.loads(manifest)["compactFiles"]
            assert list(listed) == list(names)
            for name, entry in listed.items():
                original = read(self, name)
                compact = read(self, name.replace(".bin", ".compact.bin"))
                assert original is not None
                if compact is not None:
                    compact = restore_bytes(compact, entry["steps"])
                digests = [
                    data and hashlib.sha256(data).hexdigest()
                    for data in (compact, original)
                ]
                found.append(("compact", "original")[digests.index(entry["sha256"])])
            sources.append(found)

    client = CheckingS3Client()
    store = R2Store(
        R2Config("https://example.r2.test", "commute-bucket", "id", "secret"),
        client=client,
    )
    publish_snapshot(snapshot_dir=snap_dir, update_latest=True, store=store)
    assert client.upload_log[-4][0] == "snapshots/latest/manifest.json"
    assert sources == [
        ["compact"] * count + ["original"] * (3 - count) for count in range(4)
    ]

    # Change a stop name, a delay and a walking time, and publish again.
    sources.clear()
    for name in names:
        data = bytearray((snap_dir / name).read_bytes())
        data[-1] ^= 1
        (snap_dir / name).write_bytes(data)
    publish_snapshot(snapshot_dir=snap_dir, update_latest=True, store=store)
    # Use the old copies up to the manifest, then the new files.
    first = sources.index(["original"] * 3)
    assert first > 0
    assert sources[:first] == [["compact"] * 3] * first
    assert sources[-1] == ["compact"] * 3


def _publish_sample_snapshot(
    tmp_path: Path,
) -> tuple[Path, RecordingS3Client, R2Store]:
    """Build a small snapshot and publish it to an in-memory bucket."""
    snap_dir = tmp_path / "snap"
    build_snapshot(
        out_dir=snap_dir,
        stop_times_path=_write_sample_stop_times(tmp_path / "stop_times.parquet"),
        ejt_path=_write_sample_ejt(tmp_path / "ejt.csv"),
        osm_path=_write_sample_osm(tmp_path / "mini.osm"),
        snapshot_id="2026-12-28",
    )
    client = RecordingS3Client()
    store = R2Store(
        R2Config("https://example.r2.test", "commute-bucket", "id", "secret"),
        client=client,
    )
    publish_snapshot(snapshot_dir=snap_dir, update_latest=True, store=store)
    return snap_dir, client, store


def test_publish_snapshot_uploads_compact_copies_as_brotli(tmp_path: Path) -> None:
    """Compact copies go up as brotli with raw-byte hashes in the manifest."""
    snap_dir, client, _ = _publish_sample_snapshot(tmp_path)
    for prefix_key, expected_cache_control in (
        ("snapshots/2026-12-28", IMMUTABLE_CACHE_CONTROL),
        ("snapshots/latest", LATEST_CACHE_CONTROL),
    ):
        listed = json.loads(
            client.objects[("commute-bucket", f"{prefix_key}/manifest.json")]
        )["compactFiles"]
        assert listed
        for name, entry in listed.items():
            key = f"{prefix_key}/{name.replace('.bin', '.compact.bin')}"
            stored = client.objects[("commute-bucket", key)]
            # The browser unpacks brotli, so its hash covers the restored bytes.
            original = restore_bytes(brotli.decompress(stored), entry["steps"])
            assert original == (snap_dir / name).read_bytes()
            assert hashlib.sha256(original).hexdigest() == entry["sha256"]
            assert client.extra_args_by_key[("commute-bucket", key)] == {
                "ContentType": BINARY_CONTENT_TYPE,
                "CacheControl": expected_cache_control,
                "ContentEncoding": "br",
            }


def test_publish_snapshot_uploads_compact_copies_gzip_when_brotli_off(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """One switch rolls the compact copies back to pre-compressed gzip."""
    monkeypatch.setattr(snapshot, "COMPACT_BROTLI", False)
    snap_dir, client, _ = _publish_sample_snapshot(tmp_path)
    for prefix_key, expected_cache_control in (
        ("snapshots/2026-12-28", IMMUTABLE_CACHE_CONTROL),
        ("snapshots/latest", LATEST_CACHE_CONTROL),
    ):
        listed = json.loads(
            client.objects[("commute-bucket", f"{prefix_key}/manifest.json")]
        )["compactFiles"]
        assert listed
        for name, entry in listed.items():
            key = f"{prefix_key}/{name.replace('.bin', '.compact.bin')}"
            stored = client.objects[("commute-bucket", key)]
            original = restore_bytes(gzip.decompress(stored), entry["steps"])
            assert original == (snap_dir / name).read_bytes()
            assert hashlib.sha256(original).hexdigest() == entry["sha256"]
            assert client.extra_args_by_key[("commute-bucket", key)] == {
                "ContentType": BINARY_CONTENT_TYPE,
                "CacheControl": expected_cache_control,
                "ContentEncoding": "gzip",
            }


def test_publish_snapshot_compresses_each_compact_copy_once_across_targets(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Compress each brotli file once and reuse across dated and latest/."""
    real_compress = brotli.compress
    compress_calls = 0
    lock = threading.Lock()

    def counting_compress(data: bytes, **kwargs: Any) -> bytes:
        nonlocal compress_calls
        with lock:
            compress_calls += 1
        return real_compress(data, **kwargs)

    monkeypatch.setattr(snapshot.brotli, "compress", counting_compress)
    _, client, _ = _publish_sample_snapshot(tmp_path)

    listed = json.loads(
        client.objects[("commute-bucket", "snapshots/latest/manifest.json")]
    )["compactFiles"]
    # Compact copies plus rents.bin each compress once across both targets.
    assert compress_calls == len(listed) + 1
    for name in listed:
        compact_name = name.replace(".bin", ".compact.bin")
        assert (
            client.objects[("commute-bucket", f"snapshots/2026-12-28/{compact_name}")]
            == client.objects[("commute-bucket", f"snapshots/latest/{compact_name}")]
        )
    assert (
        client.objects[("commute-bucket", "snapshots/2026-12-28/rents.bin")]
        == client.objects[("commute-bucket", "snapshots/latest/rents.bin")]
    )


def test_publish_snapshot_uploads_direct_binaries_as_brotli_and_rolls_back(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Upload rents, crime and neighbourhood as brotli, or gzip if toggled off."""
    base_dir = tmp_path / "base"
    build_snapshot(
        out_dir=base_dir,
        stop_times_path=_write_sample_stop_times(tmp_path / "stop_times.parquet"),
        ejt_path=_write_sample_ejt(tmp_path / "ejt.csv"),
        osm_path=_write_sample_osm(tmp_path / "mini.osm"),
        snapshot_id="2026-12-28",
    )
    walk_hex = read_walks_bin(base_dir / "h3_walks.bin").hex_h3_indices[0]
    crime_bin = tmp_path / "crime.bin"
    crime_bin.write_bytes(
        serialize_crime_binary(
            CrimeTable(
                months_covered=12,
                latest_year_month=encode_year_month(2026, 10),
                hex_h3_indices=(walk_hex,),
                residential_rate_x10=(120,),
                total_rate_x10=(150,),
                violence_rate_x10=(40,),
                asb_order_rate_x10=(30,),
                burglary_robbery_rate_x10=(20,),
                vehicle_rate_x10=(10,),
                percentile_rank=(55,),
                hex_flags=(1,),
            )
        )
    )
    neighbourhood_bin = tmp_path / "neighbourhood.bin"
    neighbourhood_bin.write_bytes(
        serialize_neighbourhood_binary(
            NeighbourhoodTable(
                hex_h3_indices=(walk_hex,),
                borough_name_idx=(1,),
                outcode_idx=(2,),
                council_tax_band_d_gbp=(1975,),
                park_walk_mins=(5,),
                supermarket_walk_mins=(4,),
                gym_walk_mins=(6,),
                gigabit_pct=(95,),
                median_download_mbps=(140,),
                no2_ugm3_x10=(245,),
                pm25_ugm3_x10=(94,),
                string_table=("", "Camden", "N1C"),
            )
        )
    )
    snap_dir = tmp_path / "snap_full"
    build_snapshot(
        out_dir=snap_dir,
        stop_times_path=tmp_path / "stop_times.parquet",
        ejt_path=tmp_path / "ejt.csv",
        osm_path=tmp_path / "mini.osm",
        crime_bin_path=crime_bin,
        neighbourhood_bin_path=neighbourhood_bin,
        snapshot_id="2026-12-28",
    )

    direct_br_files = ("rents.bin", SNAPSHOT_CRIME_FILE, SNAPSHOT_NEIGHBOURHOOD_FILE)
    client = RecordingS3Client()
    store = R2Store(
        R2Config("https://example.r2.test", "commute-bucket", "id", "secret"),
        client=client,
    )
    publish_snapshot(snapshot_dir=snap_dir, update_latest=True, store=store)

    # Dated prefix (with inline verification) completes before latest/ starts.
    dated_indices = [
        i
        for i, (key, _) in enumerate(client.upload_log)
        if key.startswith("snapshots/2026-12-28/")
    ]
    latest_indices = [
        i
        for i, (key, _) in enumerate(client.upload_log)
        if key.startswith("snapshots/latest/")
    ]
    assert max(dated_indices) < min(latest_indices)

    for prefix_key, expected_cache_control in (
        ("snapshots/2026-12-28", IMMUTABLE_CACHE_CONTROL),
        ("snapshots/latest", LATEST_CACHE_CONTROL),
    ):
        for name in direct_br_files:
            key = f"{prefix_key}/{name}"
            assert client.extra_args_by_key[("commute-bucket", key)] == {
                "ContentType": BINARY_CONTENT_TYPE,
                "CacheControl": expected_cache_control,
                "ContentEncoding": "br",
            }
            stored = client.objects[("commute-bucket", key)]
            assert brotli.decompress(stored) == (snap_dir / name).read_bytes()
            copied = tmp_path / "roundtrip" / prefix_key.replace("/", "_") / name
            store.download_file(key, copied)
            assert copied.read_bytes() == (snap_dir / name).read_bytes()

    # Toggling COMPACT_BROTLI off rolls direct binaries back to gzip cleanly.
    monkeypatch.setattr(snapshot, "COMPACT_BROTLI", False)
    gz_client = RecordingS3Client()
    gz_store = R2Store(
        R2Config("https://example.r2.test", "commute-bucket", "id", "secret"),
        client=gz_client,
    )
    publish_snapshot(snapshot_dir=snap_dir, update_latest=True, store=gz_store)
    for prefix_key, expected_cache_control in (
        ("snapshots/2026-12-28", IMMUTABLE_CACHE_CONTROL),
        ("snapshots/latest", LATEST_CACHE_CONTROL),
    ):
        for name in direct_br_files:
            key = f"{prefix_key}/{name}"
            assert gz_client.extra_args_by_key[("commute-bucket", key)] == {
                "ContentType": BINARY_CONTENT_TYPE,
                "CacheControl": expected_cache_control,
                "ContentEncoding": "gzip",
            }
            stored = gz_client.objects[("commute-bucket", key)]
            assert gzip.decompress(stored) == (snap_dir / name).read_bytes()


def test_publish_snapshot_brotli_round_trip_check_rejects_bad_storage(
    tmp_path: Path,
) -> None:
    """Fail loudly if R2 drops ContentEncoding or corrupts stored brotli."""
    snap_dir = tmp_path / "snap_bad_br"
    build_snapshot(
        out_dir=snap_dir,
        stop_times_path=_write_sample_stop_times(tmp_path / "stop_times.parquet"),
        ejt_path=_write_sample_ejt(tmp_path / "ejt.csv"),
        osm_path=_write_sample_osm(tmp_path / "mini.osm"),
        snapshot_id="2026-12-28",
    )

    class StripEncodingS3Client(RecordingS3Client):
        def head_object(self, *, Bucket: str, Key: str) -> Mapping[str, Any]:
            response = dict(super().head_object(Bucket=Bucket, Key=Key))
            response.pop("ContentEncoding", None)
            return response

    client_stripped = StripEncodingS3Client()
    store_stripped = R2Store(
        R2Config("https://example.r2.test", "commute-bucket", "id", "secret"),
        client=client_stripped,
    )
    with pytest.raises(
        RuntimeError, match="Brotli round-trip check failed.*ContentEncoding"
    ):
        publish_snapshot(
            snapshot_dir=snap_dir,
            update_latest=True,
            store=store_stripped,
        )
    assert not any(
        key.startswith("snapshots/latest/") for key, _ in client_stripped.upload_log
    )

    class CorruptDownloadS3Client(RecordingS3Client):
        def download_file(self, Bucket: str, Key: str, Filename: str) -> None:
            Path(Filename).write_bytes(b"not-valid-brotli")

    client_corrupt = CorruptDownloadS3Client()
    store_corrupt = R2Store(
        R2Config("https://example.r2.test", "commute-bucket", "id", "secret"),
        client=client_corrupt,
    )
    with pytest.raises(
        RuntimeError, match="Brotli round-trip check failed.*brotli decompression"
    ):
        publish_snapshot(
            snapshot_dir=snap_dir,
            update_latest=True,
            store=store_corrupt,
        )
    assert not any(
        key.startswith("snapshots/latest/") for key, _ in client_corrupt.upload_log
    )

    class WrongPayloadS3Client(RecordingS3Client):
        def download_file(self, Bucket: str, Key: str, Filename: str) -> None:
            Path(Filename).write_bytes(brotli.compress(b"wrong-bytes"))

    client_wrong = WrongPayloadS3Client()
    store_wrong = R2Store(
        R2Config("https://example.r2.test", "commute-bucket", "id", "secret"),
        client=client_wrong,
    )
    with pytest.raises(RuntimeError, match="Brotli round-trip check failed.*unpack to"):
        publish_snapshot(
            snapshot_dir=snap_dir,
            update_latest=True,
            store=store_wrong,
        )
    assert not any(
        key.startswith("snapshots/latest/") for key, _ in client_wrong.upload_log
    )


def test_publish_snapshot_verifies_head_size_before_uploading_manifest(
    tmp_path: Path,
) -> None:
    """Abort before manifest.json when a binary upload size mismatches."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    snap_dir = tmp_path / "snap_mismatch"
    build_snapshot(
        out_dir=snap_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        snapshot_id="2026-12-28",
    )

    client = RecordingS3Client(head_overrides={"snapshots/2026-12-28/timetable.bin": 1})
    store = R2Store(
        R2Config("https://example.r2.test", "commute-bucket", "id", "secret"),
        client=client,
    )

    with pytest.raises(RuntimeError, match="Uploaded size mismatch"):
        publish_snapshot(snapshot_dir=snap_dir, store=store)

    uploaded_keys = [key for key, _ in client.upload_log]
    assert uploaded_keys == ["snapshots/2026-12-28/timetable.bin"]
    assert "snapshots/2026-12-28/manifest.json" not in uploaded_keys


def test_publish_snapshot_validates_before_uploading_any_byte(tmp_path: Path) -> None:
    """Reject invalid snapshot directory before performing any R2 upload."""
    snap_dir = tmp_path / "empty_snap"
    snap_dir.mkdir()
    client = RecordingS3Client()
    store = R2Store(
        R2Config("https://example.r2.test", "commute-bucket", "id", "secret"),
        client=client,
    )

    with pytest.raises(ValueError, match="Missing required snapshot file"):
        publish_snapshot(snapshot_dir=snap_dir, store=store)

    assert client.upload_log == []


def test_publish_snapshot_dry_run_requires_no_r2_credentials(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Validate and return upload plan in dry-run mode without R2 env vars."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    snap_dir = tmp_path / "snap_dry"
    build_snapshot(
        out_dir=snap_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        snapshot_id="2026-12-28",
    )

    for var in (
        "R2_ENDPOINT",
        "R2_BUCKET",
        "R2_ACCESS_KEY_ID",
        "R2_SECRET_ACCESS_KEY",
    ):
        monkeypatch.delenv(var, raising=False)

    result = publish_snapshot(
        snapshot_dir=snap_dir,
        prefix="snapshots",
        update_latest=True,
        dry_run=True,
    )

    assert result.dry_run is True
    assert len(result.uploads) == 16
    assert result.uploads[0].key == "snapshots/2026-12-28/timetable.bin"
    assert result.uploads[0].cache_control == IMMUTABLE_CACHE_CONTROL
    assert result.uploads[-4].key == "snapshots/latest/manifest.json"
    assert result.uploads[-1].key == "snapshots/latest/h3_walks.compact.bin"
    assert result.uploads[-1].cache_control == LATEST_CACHE_CONTROL


def test_publish_snapshot_rejects_latest_snapshot_id_with_update_latest(
    tmp_path: Path,
) -> None:
    """Reject publishing snapshotId='latest' together with --update-latest."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    snap_dir = tmp_path / "snap_latest"
    build_snapshot(
        out_dir=snap_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        snapshot_id="latest",
    )

    with pytest.raises(ValueError, match="snapshotId cannot be 'latest'"):
        publish_snapshot(snapshot_dir=snap_dir, update_latest=True, dry_run=True)


def _pack_raw_timetable(
    *,
    magic: bytes = b"LCMT",
    version: int = 1,
    flags: int = 0,
    num_stops: int | None = None,
    num_routes: int | None = None,
    num_trips: int | None = None,
    num_route_stops: int | None = None,
    num_stop_times: int | None = None,
    num_transfers: int | None = None,
    num_stop_routes: int | None = None,
    stop_route_offsets: tuple[int, ...] = (0, 1, 2),
    stop_routes: tuple[int, ...] = (0, 0),
    route_stop_offsets: tuple[int, ...] = (0, 2),
    route_trip_offsets: tuple[int, ...] = (0, 1),
    route_mode: tuple[int, ...] = (0,),
    route_line_id: tuple[int, ...] = (0,),
    route_stops: tuple[int, ...] = (0, 1),
    trip_stop_time_offsets: tuple[int, ...] = (0, 2),
    trip_window_mask: tuple[int, ...] = (1,),
    trip_delay_profile_id: tuple[int, ...] = (0xFFFF,),
    arrival_mins: tuple[int, ...] = (480, 485),
    departure_mins: tuple[int, ...] = (480, 485),
    transfer_offsets: tuple[int, ...] = (0, 1, 1),
    transfer_to_stop: tuple[int, ...] = (1,),
    transfer_walk_mins: tuple[int, ...] = (2,),
    stop_name_offsets: tuple[int, ...] = (0, 1, 2),
    stop_names_utf8: bytes = b"AB",
    route_name_offsets: tuple[int, ...] = (0, 2),
    route_names_utf8: bytes = b"R0",
    trailing_bytes: bytes = b"",
) -> bytes:
    """Pack a raw LCMT v1 binary buffer with overridable fields for testing."""
    hdr = struct.pack(
        "<4s2H7I",
        magic,
        version,
        flags,
        len(stop_route_offsets) - 1 if num_stops is None else num_stops,
        len(route_stop_offsets) - 1 if num_routes is None else num_routes,
        len(trip_stop_time_offsets) - 1 if num_trips is None else num_trips,
        len(route_stops) if num_route_stops is None else num_route_stops,
        len(arrival_mins) if num_stop_times is None else num_stop_times,
        len(transfer_to_stop) if num_transfers is None else num_transfers,
        len(stop_routes) if num_stop_routes is None else num_stop_routes,
    )

    def _pack_seq(code: str, values: tuple[int, ...]) -> bytes:
        return struct.pack(f"<{len(values)}{code}", *values) if values else b""

    return b"".join(
        [
            hdr,
            _pack_seq("I", stop_route_offsets),
            _pack_seq("H", stop_routes),
            _pack_seq("I", route_stop_offsets),
            _pack_seq("I", route_trip_offsets),
            _pack_seq("B", route_mode),
            _pack_seq("H", route_line_id),
            _pack_seq("H", route_stops),
            _pack_seq("I", trip_stop_time_offsets),
            _pack_seq("B", trip_window_mask),
            _pack_seq("H", trip_delay_profile_id),
            _pack_seq("H", arrival_mins),
            _pack_seq("H", departure_mins),
            _pack_seq("I", transfer_offsets),
            _pack_seq("H", transfer_to_stop),
            _pack_seq("B", transfer_walk_mins),
            _pack_seq("I", stop_name_offsets),
            stop_names_utf8,
            _pack_seq("I", route_name_offsets),
            route_names_utf8,
            trailing_bytes,
        ]
    )


def test_parse_timetable_binary_valid_loop_route_and_not_served() -> None:
    """Accept valid timetable with loop route, NOT_SERVED, and 1680 mins."""
    # Route 0 calls at stops [0, 1, 0] (loop); stop 0 lists route 0 once.
    payload = _pack_raw_timetable(
        stop_route_offsets=(0, 1, 2),
        stop_routes=(0, 0),
        route_stop_offsets=(0, 3),
        route_trip_offsets=(0, 1),
        route_mode=(3,),
        route_line_id=(0,),
        route_stops=(0, 1, 0),
        trip_stop_time_offsets=(0, 3),
        trip_window_mask=(1,),
        trip_delay_profile_id=(0xFFFF,),
        arrival_mins=(480, 0xFFFF, 1680),
        departure_mins=(480, 0xFFFF, 1680),
    )
    header = parse_timetable_binary(payload)
    assert header.num_stops == 2
    assert header.num_routes == 1
    assert header.num_trips == 1
    assert header.route_modes == (3,)


def test_parse_timetable_binary_rejects_header_and_format_errors() -> None:
    """Reject bad header fields, u16 count overflows, bad mode, and trailing."""
    with pytest.raises(ValueError, match="Truncated LCMT header"):
        parse_timetable_binary(b"LCMT" + b"\x00" * 10)

    with pytest.raises(ValueError, match="Invalid LCMT magic"):
        parse_timetable_binary(_pack_raw_timetable(magic=b"XXXX"))

    with pytest.raises(ValueError, match="Unsupported LCMT version"):
        parse_timetable_binary(_pack_raw_timetable(version=2))

    with pytest.raises(ValueError, match="Unsupported LCMT flags"):
        parse_timetable_binary(_pack_raw_timetable(flags=1))

    with pytest.raises(ValueError, match="num_stops exceeds u16 limit"):
        parse_timetable_binary(_pack_raw_timetable(num_stops=65536))

    with pytest.raises(ValueError, match="num_routes exceeds u16 limit"):
        parse_timetable_binary(_pack_raw_timetable(num_routes=65536))

    for mode in (5, 6, 7):
        header = parse_timetable_binary(_pack_raw_timetable(route_mode=(mode,)))
        assert header.route_modes == (mode,)

    with pytest.raises(ValueError, match="Invalid LCMT route_mode"):
        parse_timetable_binary(_pack_raw_timetable(route_mode=(8,)))

    with pytest.raises(ValueError, match="LCMT byte length mismatch"):
        parse_timetable_binary(_pack_raw_timetable(trailing_bytes=b"\x00"))


def test_parse_timetable_binary_rejects_invalid_csr_offsets_and_utf8() -> None:
    """Reject non-zero start, decreasing, wrong-total CSRs, and bad UTF-8."""
    with pytest.raises(ValueError, match=r"stop_route_offsets\[0\] must be 0"):
        parse_timetable_binary(
            _pack_raw_timetable(stop_route_offsets=(1, 1, 2)),
        )

    with pytest.raises(ValueError, match="monotonically non-decreasing"):
        parse_timetable_binary(
            _pack_raw_timetable(stop_route_offsets=(0, 2, 1), num_stop_routes=1),
        )

    with pytest.raises(ValueError, match=r"stop_route_offsets\[-1\] must equal 2"):
        parse_timetable_binary(
            _pack_raw_timetable(stop_route_offsets=(0, 1, 1), num_stop_routes=2),
        )

    with pytest.raises(ValueError, match="Invalid UTF-8 in LCMT stop_names_utf8"):
        parse_timetable_binary(
            _pack_raw_timetable(stop_names_utf8=b"\xff\xfe"),
        )

    with pytest.raises(ValueError, match="Invalid UTF-8 in LCMT route_names_utf8"):
        parse_timetable_binary(
            _pack_raw_timetable(route_names_utf8=b"\xff\xfe"),
        )


def test_parse_timetable_binary_rejects_timetable_validate_invariants() -> None:
    """Enforce all six Timetable::validate invariants from router-core."""
    # (a) stop_routes index out of bounds (>= num_routes).
    with pytest.raises(ValueError, match="stop_routes\\[0\\]=1 out of range"):
        parse_timetable_binary(_pack_raw_timetable(stop_routes=(1, 0)))

    # (b) route_stops index out of bounds (>= num_stops).
    with pytest.raises(ValueError, match="route_stops\\[1\\]=2 out of range"):
        parse_timetable_binary(_pack_raw_timetable(route_stops=(0, 2)))

    # (c) stop_routes vs route_stops consistency: missing, extra, and unsorted.
    with pytest.raises(ValueError, match="stop_routes mismatch at stop 1"):
        parse_timetable_binary(
            _pack_raw_timetable(stop_route_offsets=(0, 1, 1), stop_routes=(0,))
        )

    with pytest.raises(ValueError, match="stop_routes mismatch at stop 0"):
        parse_timetable_binary(
            _pack_raw_timetable(
                stop_route_offsets=(0, 2, 3),
                stop_routes=(0, 0, 0),
            )
        )

    with pytest.raises(ValueError, match="stop_routes mismatch at stop 0"):
        parse_timetable_binary(
            _pack_raw_timetable(
                stop_route_offsets=(0, 2, 4),
                stop_routes=(1, 0, 0, 1),
                route_stop_offsets=(0, 2, 4),
                route_trip_offsets=(0, 1, 1),
                route_mode=(0, 3),
                route_line_id=(0, 1),
                route_stops=(0, 1, 0, 1),
                route_name_offsets=(0, 2, 4),
                route_names_utf8=b"R0R1",
            )
        )

    # (d) Per-trip stop-time count mismatches parent route stop count.
    with pytest.raises(ValueError, match="has 1 stop times, expected 2"):
        parse_timetable_binary(
            _pack_raw_timetable(
                trip_stop_time_offsets=(0, 1),
                arrival_mins=(480,),
                departure_mins=(480,),
            )
        )

    # (e) Stop-time out of range (> 1680 when != 0xFFFF).
    with pytest.raises(ValueError, match="stop time out of range"):
        parse_timetable_binary(
            _pack_raw_timetable(arrival_mins=(480, 1681), departure_mins=(480, 1681))
        )

    # (e) Decreasing stop times within a stop (departure < arrival).
    with pytest.raises(ValueError, match="stop times decreasing"):
        parse_timetable_binary(
            _pack_raw_timetable(arrival_mins=(480, 485), departure_mins=(479, 485))
        )

    # (e) Decreasing stop times across stops (next arrival < prior departure).
    with pytest.raises(ValueError, match="stop times decreasing"):
        parse_timetable_binary(
            _pack_raw_timetable(arrival_mins=(480, 484), departure_mins=(485, 486))
        )

    # (f) transfer_to_stop index out of bounds (>= num_stops).
    with pytest.raises(ValueError, match="transfer_to_stop\\[0\\]=2 out of range"):
        parse_timetable_binary(_pack_raw_timetable(transfer_to_stop=(2,)))


def test_validate_snapshot_dir_rejects_corrupt_files_and_station_overflow(
    tmp_path: Path,
) -> None:
    """Reject corrupt binaries, bad manifest JSON, and walks > timetable stops."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    snap_dir = tmp_path / "snap_corrupt"
    build_snapshot(
        out_dir=snap_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        snapshot_id="corrupt-v1",
    )
    originals = {name: (snap_dir / name).read_bytes() for name in SNAPSHOT_FILES}

    # walks.num_stations > timetable.num_stops (sample timetable has 8 stops).
    h3_cell = h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9))
    write_walks_bin(
        WalksTable(
            hex_h3_indices=(h3_cell,),
            station_edge_offsets=(0,) + (1,) * 20,
            edge_hex_ids=(0,),
            edge_walk_mins=(0,),
        ),
        snap_dir / "h3_walks.bin",
    )
    orig_manifest = json.loads(originals["manifest.json"].decode("utf-8"))
    (snap_dir / "manifest.json").write_text(
        json.dumps({**orig_manifest, "stations": 20, "hexes": 1}),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="exceeds timetable stop count"):
        validate_snapshot_dir(snap_dir)

    # Corrupt delays.bin.
    (snap_dir / "h3_walks.bin").write_bytes(originals["h3_walks.bin"])
    (snap_dir / "manifest.json").write_bytes(originals["manifest.json"])
    (snap_dir / "delays.bin").write_bytes(b"BAD_DELAYS")
    with pytest.raises(ValueError):
        validate_snapshot_dir(snap_dir)

    # Corrupt h3_walks.bin.
    (snap_dir / "delays.bin").write_bytes(originals["delays.bin"])
    (snap_dir / "h3_walks.bin").write_bytes(b"BAD_WALKS")
    with pytest.raises(ValueError):
        validate_snapshot_dir(snap_dir)

    # Corrupt rents.bin.
    (snap_dir / "h3_walks.bin").write_bytes(originals["h3_walks.bin"])
    (snap_dir / "rents.bin").write_bytes(b"BAD_RENTS")
    with pytest.raises(ValueError):
        validate_snapshot_dir(snap_dir)

    # Invalid JSON in manifest.json.
    (snap_dir / "rents.bin").write_bytes(originals["rents.bin"])
    (snap_dir / "manifest.json").write_text("{not valid json", encoding="utf-8")
    with pytest.raises(ValueError, match="Invalid JSON in manifest.json"):
        validate_snapshot_dir(snap_dir)


def test_derive_modes_maps_timetable_route_modes_and_handles_empty() -> None:
    """Map route_mode codes 0..=5 in canonical order and fall back when empty."""
    assert _derive_modes((), None) == DEFAULT_MODES
    assert _derive_modes((5, 4, 3, 2, 1, 0), None) == (
        "Tube",
        "Elizabeth",
        "Overground",
        "DLR",
        "National Rail",
        "Bus",
    )
    assert _derive_modes((3, 0, 3), None) == ("Tube", "DLR")


def test_build_snapshot_derives_modes_from_built_timetable_not_filtered_trips(
    tmp_path: Path,
) -> None:
    """Exclude modes whose stop_times trips fall outside all commute windows."""
    stop_times_path = tmp_path / "filtered_modes.parquet"
    rows = [
        # Weekday AM Tube trip (inside 06:00-10:00 window).
        {
            "service_day": "weekday",
            "line": "Victoria",
            "mode": "tube",
            "trip_id": "vic-am-1",
            "stop_sequence": 0,
            "station_id": "940GZZLUKSX",
            "station_name": "King's Cross St. Pancras",
            "lat": 51.5308,
            "lon": -0.1238,
            "arrival_mins": 480,
            "departure_mins": 480,
        },
        {
            "service_day": "weekday",
            "line": "Victoria",
            "mode": "tube",
            "trip_id": "vic-am-1",
            "stop_sequence": 1,
            "station_id": "940GZZLUEUS",
            "station_name": "Euston",
            "lat": 51.5282,
            "lon": -0.1337,
            "arrival_mins": 483,
            "departure_mins": 483,
        },
        # Weekday midday DLR trip (13:00-13:04, outside AM/PM/Sat windows).
        {
            "service_day": "weekday",
            "line": "DLR",
            "mode": "dlr",
            "trip_id": "dlr-midday-1",
            "stop_sequence": 0,
            "station_id": "940GZZDLBNK",
            "station_name": "Bank DLR",
            "lat": 51.5133,
            "lon": -0.0886,
            "arrival_mins": 780,
            "departure_mins": 780,
        },
        {
            "service_day": "weekday",
            "line": "DLR",
            "mode": "dlr",
            "trip_id": "dlr-midday-1",
            "stop_sequence": 1,
            "station_id": "940GZZDLSHA",
            "station_name": "Shadwell DLR",
            "lat": 51.5117,
            "lon": -0.0560,
            "arrival_mins": 784,
            "departure_mins": 784,
        },
    ]
    pl.DataFrame(rows, schema=STOP_TIMES_SCHEMA).write_parquet(stop_times_path)
    osm = _write_sample_osm(tmp_path / "mini.osm")
    out_dir = tmp_path / "snap_tube_only"

    result = build_snapshot(
        out_dir=out_dir,
        stop_times_path=stop_times_path,
        osm_path=osm,
        snapshot_id="tube-only",
    )

    raw_manifest = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
    assert result.manifest.modes == ("Tube",)
    assert raw_manifest["modes"] == ["Tube"]
    assert raw_manifest["coverageNote"] == (
        "Tube timetables (weekday morning & evening, Saturday afternoon & late)"
    )


@pytest.mark.parametrize("bad_prefix", ["", "/", "../x", "a//b"])
def test_normalize_prefix_rejects_empty_and_unsafe_prefixes(bad_prefix: str) -> None:
    """Reject empty, root-only, traversal, and double-slash R2 prefixes."""
    with pytest.raises(ValueError):
        _normalize_prefix(bad_prefix)


def test_build_snapshot_wires_live_tfl_statuses_and_arrivals(tmp_path: Path) -> None:
    """Build delays.bin from live TfL statuses and arrivals Parquet files."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    start_utc = datetime(2026, 12, 22, 8, 0, tzinfo=UTC)

    statuses_path = tmp_path / "statuses.parquet"
    status_rows = [
        {
            "polled_at_utc": start_utc + timedelta(minutes=i),
            "line_id": "victoria",
            "line_name": "Victoria",
            "mode_name": "tube",
            "severity_code": 9 if i % 10 == 0 else 10,
            "severity_desc": "Minor Delays" if i % 10 == 0 else "Good Service",
            "reason": "Signal failure" if i % 10 == 0 else None,
        }
        for i in range(60)
    ]
    pl.DataFrame(status_rows, schema=STATUS_SCHEMA).write_parquet(statuses_path)

    arrivals_path = tmp_path / "arrivals.parquet"
    arrival_rows: list[dict[str, Any]] = []
    for poll_idx in range(25):
        polled_at = start_utc + timedelta(minutes=poll_idx)
        for train_idx, tts in enumerate((120, 240, 360, 480)):
            arrival_rows.append(
                {
                    "polled_at_utc": polled_at,
                    "hub_key": "victoria",
                    "stop_point_id": "940GZZLUKSX",
                    "line_id": "victoria",
                    "mode_name": "tube",
                    "direction": "inbound",
                    "destination_naptan_id": "940GZZLUVIC",
                    "destination_name": "Brixton",
                    "platform_name": "Southbound - Platform 4",
                    "vehicle_id": f"v-{poll_idx}-{train_idx}",
                    "expected_arrival_utc": polled_at + timedelta(seconds=tts),
                    "time_to_station_s": tts,
                }
            )
    pl.DataFrame(arrival_rows, schema=ARRIVAL_SCHEMA).write_parquet(arrivals_path)

    out_dir = tmp_path / "snap_live_delays"
    result = build_snapshot(
        out_dir=out_dir,
        stop_times_path=stop_times,
        tfl_statuses_path=statuses_path,
        tfl_arrivals_path=arrivals_path,
        osm_path=osm,
        snapshot_id="live-delays-v1",
    )

    assert result.delays_num_profiles == 1
    assert result.manifest.delay_profiles == 1
    assert "delay profiles" in result.manifest.coverage_note


def test_build_snapshot_rejects_input_overwrite_in_out_dir(tmp_path: Path) -> None:
    """Reject building when an output file path collides with an input file."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    out_dir = tmp_path / "collide_out"
    out_dir.mkdir()
    h3_cell = h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9))
    walks_in_out_dir = out_dir / "h3_walks.bin"
    write_walks_bin(
        WalksTable(
            hex_h3_indices=(h3_cell,),
            station_edge_offsets=(0, 1, 1, 1, 1),
            edge_hex_ids=(0,),
            edge_walk_mins=(0,),
        ),
        walks_in_out_dir,
    )

    with pytest.raises(ValueError, match="would overwrite input"):
        build_snapshot(
            out_dir=out_dir,
            stop_times_path=stop_times,
            walks_bin_path=walks_in_out_dir,
        )


def test_publish_snapshot_detects_local_file_size_drift(tmp_path: Path) -> None:
    """Abort publish if a local file changes size after validation."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    snap_dir = tmp_path / "snap_drift"
    build_snapshot(
        out_dir=snap_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        snapshot_id="drift-v1",
    )

    class MutatingS3Client(RecordingS3Client):
        def upload_file(
            self,
            Filename: str,
            Bucket: str,
            Key: str,
            ExtraArgs: Mapping[str, Any] | None = None,
        ) -> None:
            super().upload_file(Filename, Bucket, Key, ExtraArgs=ExtraArgs)
            if Key.endswith("/timetable.bin"):
                # Append a byte to the next file before it is uploaded.
                delays_path = snap_dir / "delays.bin"
                delays_path.write_bytes(delays_path.read_bytes() + b"\x00")

    client = MutatingS3Client()
    store = R2Store(
        R2Config("https://example.r2.test", "commute-bucket", "id", "secret"),
        client=client,
    )

    with pytest.raises(RuntimeError, match="Local file changed during publish"):
        publish_snapshot(snapshot_dir=snap_dir, store=store)

    uploaded_keys = [key for key, _ in client.upload_log]
    assert uploaded_keys == ["snapshots/drift-v1/timetable.bin"]


def test_publish_snapshot_uses_r2_store_from_env_by_default(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Construct R2Store via R2Store.from_env() when store is omitted."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    snap_dir = tmp_path / "snap_env"
    build_snapshot(
        out_dir=snap_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        snapshot_id="env-v1",
    )

    client = RecordingS3Client()
    seen_configs: list[R2Config] = []

    def fake_create_s3_client(config: R2Config) -> RecordingS3Client:
        seen_configs.append(config)
        return client

    monkeypatch.setenv("R2_ENDPOINT", "https://env.r2.test")
    monkeypatch.setenv("R2_BUCKET", "env-bucket")
    monkeypatch.setenv("R2_ACCESS_KEY_ID", "env-id")
    monkeypatch.setenv("R2_SECRET_ACCESS_KEY", "env-secret")
    monkeypatch.setattr(r2, "_create_s3_client", fake_create_s3_client)

    result = publish_snapshot(snapshot_dir=snap_dir, prefix="snapshots")

    assert not result.dry_run
    assert seen_configs == [
        R2Config("https://env.r2.test", "env-bucket", "env-id", "env-secret")
    ]
    assert _original_keys(client) == [
        *(f"snapshots/env-v1/{name}" for name in SNAPSHOT_BINARY_FILES),
        "snapshots/env-v1/manifest.json",
    ]


def test_build_snapshot_wires_tfl_service_status_and_operated_cli_and_guards(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Wire --tfl-service-status and --tfl-operated through snapshot build."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    status_dir = tmp_path / "service_status"
    status_dir.mkdir()
    (status_dir / "lu.csv").write_text(
        "Line,Start Date/Time,End Date/Time,Service Status\n"
        "Victoria,05/01/2026 07:00:00,05/01/2026 08:00:00,Minor Delays\n",
        encoding="utf-8",
    )
    operated_csv = tmp_path / "operated.csv"
    operated_csv.write_text(
        "Line,Service Operated %\nVictoria,96.5%\nDLR,98.0%\n",
        encoding="utf-8",
    )

    out_dir = tmp_path / "snap_perf"
    result = build_snapshot(
        out_dir=out_dir,
        stop_times_path=stop_times,
        tfl_service_status_path=status_dir,
        tfl_operated_path=operated_csv,
        osm_path=osm,
        snapshot_id="perf-v1",
    )
    # Victoria gets AM + PM from service status; DLR gets line-wide operated.
    assert result.delays_num_profiles == 3
    assert result.manifest.delay_profiles == 3
    assert "delay profiles" in result.manifest.coverage_note
    # Both Victoria AM and DLR Saturday trips received non-sentinel profile IDs.
    tt_bytes = (out_dir / "timetable.bin").read_bytes()
    assert struct.pack("<H", 0xFFFF) not in tt_bytes[36:]

    # CLI wiring accepts --tfl-service-status and --tfl-operated.
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    cli_out = tmp_path / "snap_perf_cli"
    code = cli.main(
        [
            "snapshot",
            "build",
            "--stop-times",
            str(stop_times),
            "--tfl-service-status",
            str(status_dir),
            "--tfl-operated",
            str(operated_csv),
            "--osm",
            str(osm),
            "--out-dir",
            str(cli_out),
            "--snapshot-id",
            "perf-cli",
        ]
    )
    assert code == 0
    assert validate_snapshot_dir(cli_out).delays_num_profiles == 3

    # Validation guards reject missing paths and directory for --tfl-operated.
    with pytest.raises(ValueError, match="--tfl-service-status path does not exist"):
        build_snapshot(
            out_dir=tmp_path / "bad1",
            stop_times_path=stop_times,
            tfl_service_status_path=tmp_path / "missing.csv",
            osm_path=osm,
        )
    with pytest.raises(ValueError, match="--tfl-operated is a directory"):
        build_snapshot(
            out_dir=tmp_path / "bad2",
            stop_times_path=stop_times,
            tfl_operated_path=status_dir,
            osm_path=osm,
        )
    collide_dir = tmp_path / "bad3"
    collide_dir.mkdir()
    collide_file = collide_dir / "delays.bin"
    collide_file.write_text("Line,Service Operated %\nDLR,98.0%\n", encoding="utf-8")
    with pytest.raises(ValueError, match="would overwrite input"):
        build_snapshot(
            out_dir=collide_dir,
            stop_times_path=stop_times,
            tfl_operated_path=collide_file,
            osm_path=osm,
        )


def _cif_msn_line(name: str, tiploc: str, crs: str, easting: str, northing: str) -> str:
    """Build an 82-character ATOC .MSN 'A' station detail record."""
    line = f"A    {name:<30}1{tiploc:<7}{crs:<3}   {crs:<3}{easting:>5} {northing:>5} 5"
    return f"{line:<82}"


def _cif_bs_line(uid: str, *, days_run: str = "1111110") -> str:
    """Build an 80-character ATOC .MCA BS (Basic Schedule) record."""
    prefix = f"BSN{uid:<6}270101271231{days_run:7} POO"
    return f"{prefix:<79}P"


def _cif_bx_line(atoc_code: str) -> str:
    """Build an 80-character ATOC .MCA BX (Basic Schedule Extra) record."""
    return f"{f'BX         {atoc_code:<2}':<80}"


def _cif_lo_line(tiploc: str, pub_dep: str) -> str:
    """Build an 80-character ATOC .MCA LO (Origin) record."""
    return f"{f'LO{tiploc:<7} {pub_dep:<5}{pub_dep:<4}':<80}"


def _cif_lt_line(tiploc: str, pub_arr: str) -> str:
    """Build an 80-character ATOC .MCA LT (Terminating) record."""
    return f"{f'LT{tiploc:<7} {pub_arr:<5}{pub_arr:<4}':<80}"


def _write_sample_cif_zip(
    path: Path, *, include_scotland_service: bool = False
) -> Path:
    """Write a minimal ATOC CIF zip with weekday AM and Saturday late trips."""
    msn_lines = [
        f"A{' ' * 29}FILE-SPEC=05 1.00 28/12/26 12.00.00   01           VG   99999",
        # Hatfield (Herts): ~51.764, -0.216
        _cif_msn_line("HATFIELD (HERTS)", "HATFILD", "HAT", "15232", "62087"),
        # London King's Cross: ~51.531, -0.124
        _cif_msn_line("LONDON KINGS CROSS", "KNGX", "KGX", "15301", "61830"),
        # Edinburgh Waverley (outside default London bbox)
        _cif_msn_line("EDINBURGH", "EDINBUR", "EDB", "13258", "66739"),
        # Manchester Piccadilly (outside default London bbox)
        _cif_msn_line("MANCHESTER PICCADILLY", "MNCRPIC", "MAN", "13850", "63978"),
        "Z" + " " * 81,
    ]
    mca_lines = [
        "HD" + " " * 78,
        # Weekday AM Great Northern: Hatfield -> King's Cross (08:00 -> 08:25).
        _cif_bs_line("G10001", days_run="1111100"),
        _cif_bx_line("GN"),
        _cif_lo_line("HATFILD", "0800"),
        _cif_lt_line("KNGX", "0825"),
        # Saturday late Great Northern: King's Cross -> Hatfield (23:00 -> 23:25).
        _cif_bs_line("G10002", days_run="0000010"),
        _cif_bx_line("GN"),
        _cif_lo_line("KNGX", "2300"),
        _cif_lt_line("HATFILD", "2325"),
    ]
    if include_scotland_service:
        mca_lines.extend(
            [
                _cif_bs_line("S20001", days_run="1111100"),
                _cif_bx_line("XC"),
                _cif_lo_line("EDINBUR", "0810"),
                _cif_lt_line("MNCRPIC", "0950"),
            ]
        )
    mca_lines.append("ZZ" + " " * 78)

    with zipfile.ZipFile(path, "w") as zf:
        zf.writestr("ttisf001.MCA", "\n".join(mca_lines) + "\n")
        zf.writestr("ttisf001.MSN", "\n".join(msn_lines) + "\n")
    return path


def _write_sample_hsp_parquet(
    path: Path, *, toc_code: str = "GN", matched_services: int = 40
) -> Path:
    """Write a minimal HSP serviceMetrics Parquet covering weekday AM."""
    specs = (
        (3, int(matched_services * 0.75)),
        (5, int(matched_services * 0.85)),
        (10, int(matched_services * 0.95)),
    )
    rows = [
        {
            "from_loc": "HAT",
            "to_loc": "KGX",
            "chunk_from_date": date(2026, 1, 5),
            "chunk_to_date": date(2026, 1, 11),
            "from_time": "0730",
            "to_time": "0930",
            "days": "WEEKDAY",
            "origin_location": "HAT",
            "destination_location": "KGX",
            "gbtt_ptd": "0800",
            "gbtt_pta": "0825",
            "toc_code": toc_code,
            "matched_services": matched_services,
            "rids": [f"{toc_code}-{i}" for i in range(matched_services)],
            "tolerance_value": tol,
            "num_tolerance": n_in,
            "num_not_tolerance": matched_services - n_in,
            "percent_tolerance": (n_in / matched_services) * 100.0,
            "global_tolerance": False,
        }
        for tol, n_in in specs
    ]
    pl.DataFrame(rows, schema=hsp.HSP_METRICS_SCHEMA).write_parquet(path)
    return path


def _extract_trip_delay_profile_ids(data: bytes) -> tuple[int, ...]:
    """Read trip_delay_profile_id array from an LCMT v1 timetable.bin."""
    (
        _magic,
        _version,
        _flags,
        num_stops,
        num_routes,
        num_trips,
        num_route_stops,
        _num_stop_times,
        _num_transfers,
        num_stop_routes,
    ) = struct.unpack_from("<4s2H7I", data, 0)
    pos = 36
    pos += (num_stops + 1) * 4  # stop_route_offsets
    pos += num_stop_routes * 2  # stop_routes
    pos += (num_routes + 1) * 4  # route_stop_offsets
    pos += (num_routes + 1) * 4  # route_trip_offsets
    pos += num_routes  # route_mode
    pos += num_routes * 2  # route_line_id
    pos += num_route_stops * 2  # route_stops
    pos += (num_trips + 1) * 4  # trip_stop_time_offsets
    pos += num_trips  # trip_window_mask
    return struct.unpack_from(f"<{num_trips}H", data, pos)


def test_build_snapshot_cif_archive_alone_with_hsp_and_no_cif_bbox(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Build snapshot from --cif-archive + --hsp, checking modes and trip IDs."""
    cif_zip = _write_sample_cif_zip(
        tmp_path / "rail.zip", include_scotland_service=True
    )
    hsp_pq = _write_sample_hsp_parquet(tmp_path / "hsp.parquet", toc_code="GN")
    osm = _write_sample_osm(tmp_path / "london.osm")
    weekday = date(2027, 1, 19)
    saturday = date(2027, 1, 23)

    # Default bbox filters out Edinburgh/Manchester -> 2 stations (HAT, KGX).
    out_bbox = tmp_path / "snap_cif_bbox"
    res_bbox = build_snapshot(
        out_dir=out_bbox,
        cif_archive_path=cif_zip,
        weekday=weekday,
        saturday=saturday,
        hsp_path=hsp_pq,
        osm_path=osm,
        snapshot_id="cif-bbox-v1",
    )
    assert res_bbox.manifest.modes == ("National Rail",)
    assert res_bbox.manifest.stations == 2
    assert res_bbox.delays_num_profiles == 1
    assert res_bbox.manifest.delay_profiles == 1

    # Weekday AM Great Northern trip received HSP profile ID 0 (non-sentinel);
    # Saturday late trip without an HSP Saturday profile keeps 0xFFFF.
    trip_profiles = _extract_trip_delay_profile_ids(
        (out_bbox / "timetable.bin").read_bytes()
    )
    assert 0 in trip_profiles
    assert len(trip_profiles) == 2

    # Disabling bbox via cif_bbox=None retains Edinburgh + Manchester -> 4 stations.
    out_nobbox = tmp_path / "snap_cif_nobbox"
    res_nobbox = build_snapshot(
        out_dir=out_nobbox,
        cif_archive_path=cif_zip,
        cif_bbox=None,
        weekday=weekday,
        saturday=saturday,
        osm_path=osm,
        snapshot_id="cif-nobbox-v1",
    )
    assert res_nobbox.manifest.modes == ("National Rail",)
    assert res_nobbox.manifest.stations == 4

    # Loose .MCA in its own directory + explicit --cif-msn in a separate
    # directory (preventing sibling auto-discovery) + 20-service HSP fixture
    # (below default 30, requiring min_hsp_services=10 forwarding) via CLI.
    mca_dir = tmp_path / "loose_mca"
    msn_dir = tmp_path / "explicit_msn"
    mca_dir.mkdir()
    msn_dir.mkdir()
    mca_path = mca_dir / "loose.MCA"
    msn_path = msn_dir / "custom.MSN"
    with zipfile.ZipFile(cif_zip) as zf:
        mca_path.write_bytes(zf.read("ttisf001.MCA"))
        msn_path.write_bytes(zf.read("ttisf001.MSN"))
    hsp_low = _write_sample_hsp_parquet(
        tmp_path / "hsp_20.parquet", toc_code="GN", matched_services=20
    )

    # Confirm direct API forwards both cif_msn_path and min_hsp_services.
    direct_out = tmp_path / "snap_cif_direct_low"
    direct_res = build_snapshot(
        out_dir=direct_out,
        cif_archive_path=mca_path,
        cif_msn_path=msn_path,
        cif_bbox=None,
        weekday=weekday,
        saturday=saturday,
        hsp_path=hsp_low,
        min_hsp_services=10,
        osm_path=osm,
        snapshot_id="cif-direct-v1",
    )
    assert direct_res.manifest.stations == 4
    assert direct_res.delays_num_profiles == 1

    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    cli_out = tmp_path / "snap_cif_cli"
    exit_code = cli.main(
        [
            "snapshot",
            "build",
            "--cif-archive",
            str(mca_path),
            "--cif-msn",
            str(msn_path),
            "--no-cif-bbox",
            "--weekday",
            "2027-01-19",
            "--saturday",
            "2027-01-23",
            "--hsp",
            str(hsp_low),
            "--min-hsp-services",
            "10",
            "--osm",
            str(osm),
            "--out-dir",
            str(cli_out),
            "--snapshot-id",
            "cif-cli-v1",
        ]
    )
    assert exit_code == 0
    cli_validated = validate_snapshot_dir(cli_out)
    assert cli_validated.manifest.modes == ("National Rail",)
    assert cli_validated.manifest.stations == 4
    assert cli_validated.delays_num_profiles == 1


def test_build_snapshot_merges_tfl_archive_and_cif_archive(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Merge --tfl-archive and --cif-archive so manifest includes all modes."""
    tfl_stop_times = pl.read_parquet(
        _write_sample_stop_times(tmp_path / "tfl_st.parquet")
    )
    tfl_archive = tmp_path / "tfl.zip"
    tfl_archive.write_bytes(b"placeholder")
    cif_zip = _write_sample_cif_zip(tmp_path / "rail.zip")
    osm = _write_sample_osm(tmp_path / "london.osm")
    ejt = _write_sample_ejt(tmp_path / "ejt.csv")
    hsp_pq = _write_sample_hsp_parquet(tmp_path / "hsp.parquet", toc_code="GN")

    monkeypatch.setattr(
        snapshot,
        "build_tfl_stop_times",
        lambda _archive, **_kwargs: tfl_stop_times,
    )

    out_dir = tmp_path / "snap_merged"
    result = build_snapshot(
        out_dir=out_dir,
        tfl_archive_path=tfl_archive,
        cif_archive_path=cif_zip,
        weekday=date(2027, 1, 19),
        saturday=date(2027, 1, 23),
        ejt_path=ejt,
        hsp_path=hsp_pq,
        osm_path=osm,
        snapshot_id="merged-v1",
    )

    # 4 TfL stations + 2 CIF stations (distinct station IDs) = 6 stations.
    assert result.manifest.modes == ("Tube", "DLR", "National Rail")
    assert result.manifest.stations == 6
    # DLR (ejt) + Great Northern (hsp) + Victoria (ejt) = 3 delay profiles.
    assert result.delays_num_profiles == 3
    assert result.manifest.delay_profiles == 3
    trip_profiles = _extract_trip_delay_profile_ids(
        (out_dir / "timetable.bin").read_bytes()
    )
    # Victoria AM, DLR Sat, and Great Northern AM all have profiles; only
    # Great Northern Sat late lacks one.
    assigned = [pid for pid in trip_profiles if pid != 0xFFFF]
    assert len(assigned) == 3
    assert all(pid < 3 for pid in assigned)


def test_build_snapshot_repeatable_osm_merges_extracts_and_validates(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Support single Path and Sequence[Path] --osm in API and CLI."""
    # One short street is too few homes to map otherwise.
    monkeypatch.setattr(walks, "_MIN_HOME_CELLS", 1)
    cif_zip = _write_sample_cif_zip(tmp_path / "rail.zip")
    # Split footways across two regional extracts: London (KGX) + Herts (HAT).
    osm_london = tmp_path / "london.osm"
    osm_london.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<osm version="0.6">\n'
        '  <node id="1" lat="51.5311" lon="-0.1235"/>\n'
        '  <node id="2" lat="51.5335" lon="-0.1235"/>\n'
        '  <way id="10">\n'
        '    <nd ref="1"/>\n'
        '    <nd ref="2"/>\n'
        '    <tag k="highway" v="footway"/>\n'
        "  </way>\n"
        "</osm>\n",
        encoding="utf-8",
    )
    osm_herts = tmp_path / "herts.osm"
    osm_herts.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<osm version="0.6">\n'
        '  <node id="101" lat="51.7636" lon="-0.2162"/>\n'
        '  <node id="102" lat="51.7660" lon="-0.2162"/>\n'
        '  <way id="20">\n'
        '    <nd ref="101"/>\n'
        '    <nd ref="102"/>\n'
        '    <tag k="highway" v="residential"/>\n'
        "  </way>\n"
        "</osm>\n",
        encoding="utf-8",
    )

    single_out = tmp_path / "snap_single_osm"
    single_res = build_snapshot(
        out_dir=single_out,
        cif_archive_path=cif_zip,
        weekday=date(2027, 1, 19),
        saturday=date(2027, 1, 23),
        osm_path=osm_london,
        snapshot_id="single-osm",
    )
    multi_out = tmp_path / "snap_multi_osm"
    multi_res = build_snapshot(
        out_dir=multi_out,
        cif_archive_path=cif_zip,
        weekday=date(2027, 1, 19),
        saturday=date(2027, 1, 23),
        osm_path=[osm_london, osm_herts],
        snapshot_id="multi-osm",
    )
    # Adding the Hertfordshire extract snaps Hatfield and adds reachable hexes.
    assert multi_res.walks_num_hexes > single_res.walks_num_hexes

    # CLI repeatable --osm produces the exact same hex count.
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    cli_out = tmp_path / "snap_multi_osm_cli"
    code = cli.main(
        [
            "snapshot",
            "build",
            "--cif-archive",
            str(cif_zip),
            "--weekday",
            "2027-01-19",
            "--saturday",
            "2027-01-23",
            "--osm",
            str(osm_london),
            "--osm",
            str(osm_herts),
            "--out-dir",
            str(cli_out),
            "--snapshot-id",
            "multi-osm-cli",
        ]
    )
    assert code == 0
    assert validate_snapshot_dir(cli_out).walks_num_hexes == multi_res.walks_num_hexes

    # Validation checks on osm_path sequence edge cases and collisions.
    stop_times = _write_sample_stop_times(tmp_path / "st.parquet")
    with pytest.raises(ValueError, match="At least one OSM file path is required"):
        build_snapshot(out_dir=tmp_path / "e1", stop_times_path=stop_times, osm_path=[])
    with pytest.raises(TypeError, match="Path or sequence"):
        build_snapshot(
            out_dir=tmp_path / "e2",
            stop_times_path=stop_times,
            osm_path=str(osm_london),  # type: ignore[arg-type]
        )
    with pytest.raises(TypeError, match="OSM path entries must be Path objects"):
        build_snapshot(
            out_dir=tmp_path / "e2b",
            stop_times_path=stop_times,
            osm_path=[osm_london, str(osm_herts)],  # type: ignore[list-item]
        )
    with pytest.raises(FileNotFoundError, match="OSM file not found"):
        build_snapshot(
            out_dir=tmp_path / "e3",
            stop_times_path=stop_times,
            osm_path=[osm_london, tmp_path / "missing.osm"],
        )
    dir_as_osm = tmp_path / "osm_dir"
    dir_as_osm.mkdir()
    with pytest.raises(ValueError, match="OSM path is a directory"):
        build_snapshot(
            out_dir=tmp_path / "e4",
            stop_times_path=stop_times,
            osm_path=[osm_london, dir_as_osm],
        )
    collide_dir = tmp_path / "osm_collide"
    collide_dir.mkdir()
    collide_osm = collide_dir / "h3_walks.bin"
    collide_osm.write_text("<osm/>", encoding="utf-8")
    with pytest.raises(ValueError, match="would overwrite input"):
        build_snapshot(
            out_dir=collide_dir,
            stop_times_path=stop_times,
            osm_path=[osm_london, collide_osm],
        )


def test_build_snapshot_cif_and_hsp_validation_and_collision_guards(
    tmp_path: Path,
) -> None:
    """Reject bad --cif-archive, --cif-msn, --hsp, and --min-hsp-services."""
    stop_times = _write_sample_stop_times(tmp_path / "st.parquet")
    osm = _write_sample_osm(tmp_path / "london.osm")
    cif_zip = _write_sample_cif_zip(tmp_path / "rail.zip")
    a_dir = tmp_path / "some_dir"
    a_dir.mkdir()

    # Invalid --min-hsp-services fails pre-build even without --hsp.
    bad_min_dir = tmp_path / "h1"
    for bad_min in (0, -3, True, False):
        with pytest.raises(ValueError, match="min_hsp_services"):
            build_snapshot(
                out_dir=bad_min_dir,
                stop_times_path=stop_times,
                osm_path=osm,
                min_hsp_services=bad_min,
            )
        assert not bad_min_dir.exists()

    # Invalid --hsp path.
    with pytest.raises(ValueError, match="HSP path does not exist"):
        build_snapshot(
            out_dir=tmp_path / "h2",
            stop_times_path=stop_times,
            osm_path=osm,
            hsp_path=tmp_path / "missing.parquet",
        )
    with pytest.raises(ValueError, match="No Parquet files found under HSP"):
        build_snapshot(
            out_dir=tmp_path / "h3",
            stop_times_path=stop_times,
            osm_path=osm,
            hsp_path=a_dir,
        )

    # Symlinked .parquet input pointing to output delays.bin triggers collision.
    hsp_collide_dir = tmp_path / "hsp_collide"
    hsp_collide_dir.mkdir()
    target_delays = hsp_collide_dir / "delays.bin"
    target_delays.write_bytes(b"placeholder")
    symlink_hsp = hsp_collide_dir / "alias.parquet"
    symlink_hsp.symlink_to(target_delays)
    with pytest.raises(ValueError, match="would overwrite input"):
        build_snapshot(
            out_dir=hsp_collide_dir,
            stop_times_path=stop_times,
            osm_path=osm,
            hsp_path=symlink_hsp,
        )

    # Missing / directory / output-colliding --cif-archive and --cif-msn.
    with pytest.raises(ValueError, match="--cif-archive does not exist"):
        build_snapshot(
            out_dir=tmp_path / "c1",
            cif_archive_path=tmp_path / "missing.zip",
            weekday=date(2027, 1, 19),
            saturday=date(2027, 1, 23),
            osm_path=osm,
        )
    with pytest.raises(ValueError, match="--cif-archive is a directory"):
        build_snapshot(
            out_dir=tmp_path / "c2",
            cif_archive_path=a_dir,
            weekday=date(2027, 1, 19),
            saturday=date(2027, 1, 23),
            osm_path=osm,
        )
    with pytest.raises(ValueError, match="--cif-msn is a directory"):
        build_snapshot(
            out_dir=tmp_path / "c3",
            cif_archive_path=cif_zip,
            cif_msn_path=a_dir,
            weekday=date(2027, 1, 19),
            saturday=date(2027, 1, 23),
            osm_path=osm,
        )

    cif_collide_dir = tmp_path / "cif_collide"
    cif_collide_dir.mkdir()
    collide_cif = cif_collide_dir / "timetable.bin"
    collide_cif.write_bytes(b"placeholder")
    with pytest.raises(ValueError, match="would overwrite input"):
        build_snapshot(
            out_dir=cif_collide_dir,
            cif_archive_path=collide_cif,
            weekday=date(2027, 1, 19),
            saturday=date(2027, 1, 23),
            osm_path=osm,
        )

    msn_collide_dir = tmp_path / "msn_collide"
    msn_collide_dir.mkdir()
    collide_msn = msn_collide_dir / "manifest.json"
    collide_msn.write_text("{}", encoding="utf-8")
    with pytest.raises(ValueError, match="would overwrite input"):
        build_snapshot(
            out_dir=msn_collide_dir,
            cif_archive_path=cif_zip,
            cif_msn_path=collide_msn,
            weekday=date(2027, 1, 19),
            saturday=date(2027, 1, 23),
            osm_path=osm,
        )

    # Confirm default cif_bbox matches cif.DEFAULT_BBOX.
    assert snapshot.DEFAULT_CIF_BBOX == DEFAULT_CIF_BBOX

    # Non-regular file (FIFO) is rejected for both regular inputs and --osm.
    if hasattr(os, "mkfifo"):
        fifo_path = tmp_path / "input.fifo"
        os.mkfifo(fifo_path)
        with pytest.raises(ValueError, match="not a regular file"):
            build_snapshot(
                out_dir=tmp_path / "fifo_st",
                stop_times_path=fifo_path,
                osm_path=osm,
            )
        with pytest.raises(ValueError, match="not a regular file"):
            build_snapshot(
                out_dir=tmp_path / "fifo_osm",
                stop_times_path=stop_times,
                osm_path=fifo_path,
            )


def _write_sample_walk_and_cycle_osm(path: Path) -> Path:
    """Write OSM XML with distinct walk-only and cycle-only branches."""
    path.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<osm version="0.6">\n'
        '  <node id="1" lat="51.5308" lon="-0.1238"/>\n'
        '  <node id="2" lat="51.5345" lon="-0.1238"/>\n'
        '  <node id="3" lat="51.5390" lon="-0.1238"/>\n'
        '  <way id="10">\n'
        '    <nd ref="1"/>\n'
        '    <nd ref="2"/>\n'
        '    <tag k="highway" v="footway"/>\n'
        "  </way>\n"
        '  <way id="11">\n'
        '    <nd ref="1"/>\n'
        '    <nd ref="3"/>\n'
        '    <tag k="highway" v="cycleway"/>\n'
        '    <tag k="foot" v="no"/>\n'
        "  </way>\n"
        "</osm>\n",
        encoding="utf-8",
    )
    return path


def test_build_snapshot_build_cycles_rent_union_and_publish(tmp_path: Path) -> None:
    """Build h3_cycles.bin, filter rents by walk|cycle union, and publish."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_walk_and_cycle_osm(tmp_path / "walk_cycle.osm")

    station_hex = h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9))
    walk_only_hex = h3.str_to_int(h3.latlng_to_cell(51.5345, -0.1238, 9))
    cycle_only_hex = h3.str_to_int(h3.latlng_to_cell(51.5390, -0.1238, 9))
    outside_hex = h3.str_to_int(h3.latlng_to_cell(51.5014, -0.1419, 9))
    assert len({station_hex, walk_only_hex, cycle_only_hex, outside_hex}) == 4

    postcodes = tmp_path / "postcodes.csv"
    postcodes.write_text(
        "postcode,lat,lon,lsoa21cd\n"
        "N1C 4AG,51.5308,-0.1238,E01000950\n"
        "N1C 4BH,51.5345,-0.1238,E01000951\n"
        "N1C 9XX,51.5390,-0.1238,E01000952\n"
        "SW1A 1AA,51.5014,-0.1419,E01004736\n",
        encoding="utf-8",
    )
    ons_rents = tmp_path / "ons_rents.csv"
    ons_rents.write_text(
        "area_code,median_rent_gbp\n"
        "E01000950,2450\n"
        "E01000951,2350\n"
        "E01000952,2250\n"
        "E01004736,3100\n",
        encoding="utf-8",
    )

    out_dir = tmp_path / "snap_cycles"
    built_at = datetime(2026, 12, 28, 23, 0, 0, tzinfo=UTC)
    result = build_snapshot(
        out_dir=out_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        build_cycles=True,
        postcodes_path=postcodes,
        ons_rents_path=ons_rents,
        snapshot_id="2026-12-28-cycles",
        built_at_utc=built_at,
    )

    expected_files = (*SNAPSHOT_BINARY_FILES, SNAPSHOT_CYCLES_FILE, "manifest.json")
    assert sorted(p.name for p in out_dir.iterdir()) == sorted(expected_files)
    assert result.manifest.has_cycles is True
    assert SNAPSHOT_CYCLES_FILE in result.files
    assert result.cycles_num_hexes > 0
    assert result.cycles_num_edges > 0

    raw_manifest = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
    assert raw_manifest["hasCycles"] is True

    walks_table = read_walks_bin(out_dir / "h3_walks.bin")
    cycles_table = read_walks_bin(out_dir / SNAPSHOT_CYCLES_FILE)
    walks_hexes = set(walks_table.hex_h3_indices)
    cycles_hexes = set(cycles_table.hex_h3_indices)
    assert walk_only_hex in walks_hexes and walk_only_hex not in cycles_hexes
    assert cycle_only_hex in cycles_hexes and cycle_only_hex not in walks_hexes

    # Verify rents.bin covers both walk-only and cycle-only hexes, not outside.
    rents_df = read_rents_bin(out_dir / "rents.bin")
    rent_hexes = set(rents_df["hex_h3"].to_list())
    assert rent_hexes == {station_hex, walk_only_hex, cycle_only_hex}
    assert outside_hex not in rent_hexes

    revalidated = validate_snapshot_dir(out_dir)
    assert revalidated.manifest.has_cycles is True
    assert revalidated.cycles_num_hexes == len(cycles_table.hex_h3_indices)
    assert revalidated.cycles_num_edges == cycles_table.num_edges
    assert revalidated.total_bytes == sum(
        (out_dir / name).stat().st_size for name in expected_files
    )

    # Verify publish_snapshot uploads h3_cycles.bin before manifest.json.
    client = RecordingS3Client()
    store = R2Store(
        R2Config("https://example.r2.test", "commute-bucket", "id", "secret"),
        client=client,
    )
    pub = publish_snapshot(
        snapshot_dir=out_dir,
        prefix="snapshots",
        update_latest=True,
        store=store,
    )
    assert len(pub.uploads) == 20
    expected_keys = [
        *(f"snapshots/2026-12-28-cycles/{name}" for name in SNAPSHOT_BINARY_FILES),
        f"snapshots/2026-12-28-cycles/{SNAPSHOT_CYCLES_FILE}",
        "snapshots/2026-12-28-cycles/manifest.json",
        *(f"snapshots/latest/{name}" for name in SNAPSHOT_BINARY_FILES),
        f"snapshots/latest/{SNAPSHOT_CYCLES_FILE}",
        "snapshots/latest/manifest.json",
    ]
    assert _original_keys(client) == expected_keys
    assert client.upload_log[4][1] == {
        "ContentType": BINARY_CONTENT_TYPE,
        "CacheControl": IMMUTABLE_CACHE_CONTROL,
        "ContentEncoding": "gzip",
    }
    assert client.upload_log[10][1] == {
        "ContentType": BINARY_CONTENT_TYPE,
        "CacheControl": LATEST_CACHE_CONTROL,
        "ContentEncoding": "gzip",
    }


def test_build_snapshot_with_prebuilt_cycles_bin_and_rent_union(tmp_path: Path) -> None:
    """Copy and validate pre-built h3_cycles.bin and union its hexes for rents."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    walk_hex = h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9))
    cycle_hex = h3.str_to_int(h3.latlng_to_cell(51.5360, -0.1238, 9))
    assert walk_hex != cycle_hex

    walks_bin = tmp_path / "prebuilt_walks.bin"
    write_walks_bin(
        WalksTable(
            hex_h3_indices=(walk_hex,),
            station_edge_offsets=(0, 1, 1, 1, 1),
            edge_hex_ids=(0,),
            edge_walk_mins=(0,),
        ),
        walks_bin,
    )
    cycles_bin = tmp_path / "prebuilt_cycles.bin"
    write_walks_bin(
        WalksTable(
            hex_h3_indices=tuple(sorted((walk_hex, cycle_hex))),
            station_edge_offsets=(0, 2, 2, 2, 2),
            edge_hex_ids=(0, 1),
            edge_walk_mins=(0, 4),
        ),
        cycles_bin,
    )
    postcodes = tmp_path / "postcodes.csv"
    postcodes.write_text(
        "postcode,lat,lon,lsoa21cd\n"
        "N1C 4AG,51.5308,-0.1238,E01000950\n"
        "N1C 9XX,51.5360,-0.1238,E01000952\n"
        "SW1A 1AA,51.5014,-0.1419,E01004736\n",
        encoding="utf-8",
    )
    ons_rents = tmp_path / "ons.csv"
    ons_rents.write_text(
        "area_code,median_rent_gbp\nE01000950,2450\nE01000952,2250\nE01004736,3100\n",
        encoding="utf-8",
    )

    out_dir = tmp_path / "out_prebuilt_cycles"
    result = build_snapshot(
        out_dir=out_dir,
        stop_times_path=stop_times,
        walks_bin_path=walks_bin,
        cycles_bin_path=cycles_bin,
        postcodes_path=postcodes,
        ons_rents_path=ons_rents,
        snapshot_id="prebuilt-cycles-v1",
    )

    assert result.manifest.has_cycles is True
    assert result.cycles_num_hexes == 2
    assert result.cycles_num_edges == 2
    assert (out_dir / SNAPSHOT_CYCLES_FILE).read_bytes() == cycles_bin.read_bytes()
    rents_df = read_rents_bin(out_dir / "rents.bin")
    assert set(rents_df["hex_h3"].to_list()) == {walk_hex, cycle_hex}


def test_build_and_publish_snapshot_with_drives(tmp_path: Path) -> None:
    """Bundle h3_drives.bin, cover its areas, publish it and clear it away."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_walk_and_cycle_osm(tmp_path / "walk_cycle.osm")
    drive_hex = h3.str_to_int(h3.latlng_to_cell(51.5390, -0.1238, 9))
    drives_bin = tmp_path / "drives.bin"
    write_walks_bin(WalksTable((drive_hex,), (0, 1, 1, 1, 1), (0,), (20,)), drives_bin)
    rents_bin = tmp_path / "rents.bin"
    write_rents_bin(
        pl.DataFrame(
            [{name: None for name in RENTS_SCHEMA} | {"hex_h3": drive_hex}],
            schema=RENTS_SCHEMA,
        ),
        rents_bin,
    )
    build = partial(
        build_snapshot, stop_times_path=stop_times, osm_path=osm, snapshot_id="v1"
    )

    with_drives = build(
        out_dir=tmp_path / "out",
        drives_bin_path=drives_bin,
        rents_bin_path=rents_bin,
        trim_rents=True,
    )

    assert with_drives.manifest.to_dict()["hasDrives"] is True
    assert (with_drives.drives_num_hexes, with_drives.drives_num_edges) == (1, 1)
    assert (tmp_path / "out/h3_drives.bin").read_bytes() == drives_bin.read_bytes()
    # Only driving reaches this area, and it still has its own rent.
    assert with_drives.rents_num_hexes == 1

    client = RecordingS3Client()
    store = R2Store(R2Config("https://example.r2.test", "b", "i", "s"), client=client)
    publish = partial(publish_snapshot, snapshot_dir=tmp_path / "out", store=store)
    publish()
    published = {key for _, key in client.objects}
    copies = {"snapshots/v1/h3_drives.bin", "snapshots/v1/h3_drives.compact.bin"}
    assert copies <= published
    manifest = json.loads(client.objects["b", "snapshots/v1/manifest.json"])
    assert "h3_drives.bin" in manifest["compactFiles"]

    without = build(out_dir=tmp_path / "out")
    assert "hasDrives" not in without.manifest.to_dict()
    assert not (tmp_path / "out/h3_drives.bin").exists()
    publish()
    assert copies.isdisjoint(key for _, key in client.objects)


def test_build_snapshot_builds_drives_and_checks_them(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Build h3_drives.bin from OSM, and reject bad options and files."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_walk_and_cycle_osm(tmp_path / "walk_cycle.osm")
    out_dir = tmp_path / "out"
    build = partial(build_snapshot, out_dir=out_dir, stop_times_path=stop_times)

    # Every sample station is in London.
    with pytest.raises(ValueError, match="--osm has no car parks"):
        build(osm_path=osm, build_drives=True)
    monkeypatch.setattr("commute_etl.drives.in_london", lambda lat, lon: False)
    osm.write_text(
        osm.read_text(encoding="utf-8").replace(
            "</osm>",
            '<node id="4" lat="51.5309" lon="-0.1238"><tag k="amenity" v="parking"/>'
            '</node><way id="12"><nd ref="1"/><nd ref="3"/>'
            '<tag k="highway" v="residential"/></way></osm>',
        ),
        encoding="utf-8",
    )
    result = build(osm_path=osm, build_drives=True)
    assert result.manifest.has_drives is True
    assert result.drives_num_edges > 0

    drives_bin = out_dir / "h3_drives.bin"
    walks_bin = out_dir / "h3_walks.bin"
    with pytest.raises(ValueError, match="--build-drives cannot be combined"):
        build(osm_path=osm, build_drives=True, drives_bin_path=drives_bin)
    with pytest.raises(ValueError, match="--build-drives requires --osm"):
        build(walks_bin_path=walks_bin, build_drives=True)

    cell = h3.str_to_int(h3.latlng_to_cell(51.5390, -0.1238, 9))
    write_walks_bin(WalksTable((cell,), (0, 1, 1, 1, 1), (0,), (21,)), drives_bin)
    with pytest.raises(ValueError, match="Drive times exceed 20 minutes"):
        validate_snapshot_dir(out_dir)
    write_walks_bin(WalksTable((), (0, 0), (), ()), drives_bin)
    with pytest.raises(ValueError, match="Drive table station count"):
        validate_snapshot_dir(out_dir)
    drives_bin.unlink()
    with pytest.raises(ValueError, match="hasDrives is true"):
        validate_snapshot_dir(out_dir)


def test_build_snapshot_cleans_stale_cycles_bin_only_after_valid_rebuild(
    tmp_path: Path,
) -> None:
    """Remove stale h3_cycles.bin on clean rebuild without cycles, not on error."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_walk_and_cycle_osm(tmp_path / "walk_cycle.osm")
    out_dir = tmp_path / "snap_reuse"

    build_snapshot(
        out_dir=out_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        build_cycles=True,
        snapshot_id="with-cycles-v1",
    )
    assert (out_dir / SNAPSHOT_CYCLES_FILE).is_file()
    before_files = {p.name: p.read_bytes() for p in out_dir.iterdir()}

    # Failed rebuild without cycles must preserve existing 6 files untouched.
    bad_rents = tmp_path / "bad_rents.bin"
    bad_rents.write_bytes(b"NOT_LCMR_DATA")
    with pytest.raises(ValueError, match="Invalid rents.bin magic"):
        build_snapshot(
            out_dir=out_dir,
            stop_times_path=stop_times,
            osm_path=osm,
            rents_bin_path=bad_rents,
            snapshot_id="failed-v2",
        )
    assert {p.name: p.read_bytes() for p in out_dir.iterdir()} == before_files

    # Valid rebuild without cycles atomically removes stale h3_cycles.bin.
    rebuilt = build_snapshot(
        out_dir=out_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        build_cycles=False,
        snapshot_id="without-cycles-v2",
    )
    assert sorted(p.name for p in out_dir.iterdir()) == sorted(SNAPSHOT_FILES)
    assert not (out_dir / SNAPSHOT_CYCLES_FILE).exists()
    assert rebuilt.manifest.has_cycles is False
    assert rebuilt.cycles_num_hexes == 0
    assert rebuilt.cycles_num_edges == 0
    raw_manifest = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
    assert "hasCycles" not in raw_manifest
    assert validate_snapshot_dir(out_dir).manifest.has_cycles is False


def test_build_snapshot_cycles_validation_and_collision_guards(
    tmp_path: Path,
) -> None:
    """Reject conflicting, missing, mismatched, or colliding cycle inputs."""
    stop_times = _write_sample_stop_times(tmp_path / "st.parquet")
    osm = _write_sample_walk_and_cycle_osm(tmp_path / "walk_cycle.osm")
    h3_cell = h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9))

    walks_bin = tmp_path / "walks.bin"
    write_walks_bin(
        WalksTable(
            hex_h3_indices=(h3_cell,),
            station_edge_offsets=(0, 1, 1, 1, 1),
            edge_hex_ids=(0,),
            edge_walk_mins=(0,),
        ),
        walks_bin,
    )
    cycles_bin = tmp_path / "cycles.bin"
    write_walks_bin(
        WalksTable(
            hex_h3_indices=(h3_cell,),
            station_edge_offsets=(0, 1, 1, 1, 1),
            edge_hex_ids=(0,),
            edge_walk_mins=(0,),
        ),
        cycles_bin,
    )

    with pytest.raises(ValueError, match="--build-cycles cannot be combined"):
        build_snapshot(
            out_dir=tmp_path / "c1",
            stop_times_path=stop_times,
            osm_path=osm,
            cycles_bin_path=cycles_bin,
            build_cycles=True,
        )

    with pytest.raises(ValueError, match="--build-cycles requires --osm"):
        build_snapshot(
            out_dir=tmp_path / "c2",
            stop_times_path=stop_times,
            walks_bin_path=walks_bin,
            build_cycles=True,
        )

    with pytest.raises(ValueError, match="--cycles-bin does not exist"):
        build_snapshot(
            out_dir=tmp_path / "c3",
            stop_times_path=stop_times,
            osm_path=osm,
            cycles_bin_path=tmp_path / "missing_cycles.bin",
        )

    cycles_dir_input = tmp_path / "cycles_dir"
    cycles_dir_input.mkdir()
    with pytest.raises(ValueError, match="--cycles-bin is a directory"):
        build_snapshot(
            out_dir=tmp_path / "c4",
            stop_times_path=stop_times,
            osm_path=osm,
            cycles_bin_path=cycles_dir_input,
        )

    # Collision with out_dir/h3_cycles.bin.
    collide_dir = tmp_path / "cycles_collide"
    collide_dir.mkdir()
    collide_cycles = collide_dir / SNAPSHOT_CYCLES_FILE
    collide_cycles.write_bytes(cycles_bin.read_bytes())
    with pytest.raises(ValueError, match="would overwrite input"):
        build_snapshot(
            out_dir=collide_dir,
            stop_times_path=stop_times,
            osm_path=osm,
            cycles_bin_path=collide_cycles,
        )
    with pytest.raises(ValueError, match="would overwrite input"):
        build_snapshot(
            out_dir=collide_dir,
            stop_times_path=stop_times,
            walks_bin_path=collide_cycles,
        )

    # out_dir/h3_cycles.bin is a directory.
    dir_out = tmp_path / "cycles_is_dir_out"
    (dir_out / SNAPSHOT_CYCLES_FILE).mkdir(parents=True)
    with pytest.raises(ValueError, match="Output path is a directory"):
        build_snapshot(
            out_dir=dir_out,
            stop_times_path=stop_times,
            osm_path=osm,
        )

    # Pre-built cycles station count exceeds timetable stops (8 stops).
    too_many = tmp_path / "too_many_cycles.bin"
    write_walks_bin(
        WalksTable(
            hex_h3_indices=(h3_cell,),
            station_edge_offsets=(0,) + (1,) * 20,
            edge_hex_ids=(0,),
            edge_walk_mins=(0,),
        ),
        too_many,
    )
    with pytest.raises(ValueError, match="exceeds timetable stop count"):
        build_snapshot(
            out_dir=tmp_path / "c5",
            stop_times_path=stop_times,
            walks_bin_path=walks_bin,
            cycles_bin_path=too_many,
        )

    # Pre-built cycles station count mismatches h3_walks.bin (3 != 4).
    mismatch = tmp_path / "mismatch_cycles.bin"
    write_walks_bin(
        WalksTable(
            hex_h3_indices=(h3_cell,),
            station_edge_offsets=(0, 1, 1, 1),
            edge_hex_ids=(0,),
            edge_walk_mins=(0,),
        ),
        mismatch,
    )
    with pytest.raises(ValueError, match="does not match h3_walks.bin num_stations"):
        build_snapshot(
            out_dir=tmp_path / "c6",
            stop_times_path=stop_times,
            walks_bin_path=walks_bin,
            cycles_bin_path=mismatch,
        )


def test_manifest_and_validate_snapshot_dir_cycles_invariants(
    tmp_path: Path,
) -> None:
    """Validate hasCycles parsing and h3_cycles.bin presence/count checks."""
    base_manifest = {
        "schemaVersion": 1,
        "snapshotId": "2026-12-28",
        "builtAtUtc": "2026-12-28T23:00:00Z",
        "modes": ["Tube", "DLR"],
        "coverageNote": "Tube & DLR",
        "stations": 4,
        "hexes": 10,
        "delayProfiles": 0,
    }
    assert parse_snapshot_manifest(base_manifest).has_cycles is False
    assert (
        parse_snapshot_manifest({**base_manifest, "hasCycles": False}).has_cycles
        is False
    )
    assert (
        parse_snapshot_manifest({**base_manifest, "hasCycles": True}).has_cycles is True
    )
    for bad_val in (1, 0, "true", None, []):
        with pytest.raises(ValueError, match="'hasCycles' must be a boolean"):
            parse_snapshot_manifest({**base_manifest, "hasCycles": bad_val})

    # Build a valid 6-file snapshot and exercise each failure mode.
    stop_times = _write_sample_stop_times(tmp_path / "st.parquet")
    osm = _write_sample_walk_and_cycle_osm(tmp_path / "walk_cycle.osm")
    snap_dir = tmp_path / "snap_val"
    build_snapshot(
        out_dir=snap_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        build_cycles=True,
        snapshot_id="cycles-val",
    )
    orig_cycles = (snap_dir / SNAPSHOT_CYCLES_FILE).read_bytes()
    orig_manifest = json.loads((snap_dir / "manifest.json").read_text(encoding="utf-8"))

    # 1. Missing h3_cycles.bin when manifest hasCycles is True.
    (snap_dir / SNAPSHOT_CYCLES_FILE).unlink()
    with pytest.raises(ValueError, match="Missing required snapshot file"):
        validate_snapshot_dir(snap_dir)

    # 2. h3_cycles.bin is a directory when manifest hasCycles is True.
    (snap_dir / SNAPSHOT_CYCLES_FILE).mkdir()
    with pytest.raises(ValueError, match="not a regular file"):
        validate_snapshot_dir(snap_dir)
    (snap_dir / SNAPSHOT_CYCLES_FILE).rmdir()

    # 3. Unexpected h3_cycles.bin when manifest omits hasCycles or sets False.
    (snap_dir / SNAPSHOT_CYCLES_FILE).write_bytes(orig_cycles)
    no_cycles_manifest = {k: v for k, v in orig_manifest.items() if k != "hasCycles"}
    (snap_dir / "manifest.json").write_text(
        json.dumps(no_cycles_manifest), encoding="utf-8"
    )
    with pytest.raises(ValueError, match="Unexpected snapshot file h3_cycles.bin"):
        validate_snapshot_dir(snap_dir)

    # 4. Corrupt h3_cycles.bin when manifest hasCycles is True.
    (snap_dir / "manifest.json").write_text(json.dumps(orig_manifest), encoding="utf-8")
    (snap_dir / SNAPSHOT_CYCLES_FILE).write_bytes(b"BAD_CYCLES")
    with pytest.raises(ValueError):
        validate_snapshot_dir(snap_dir)

    # Pre-built cycle tables share the walking format but keep a lower limit.
    (snap_dir / SNAPSHOT_CYCLES_FILE).write_bytes(orig_cycles[:-1] + bytes([31]))
    with pytest.raises(ValueError, match="Cycle times exceed 30 minutes"):
        validate_snapshot_dir(snap_dir)

    # 5. h3_cycles.bin station count exceeds timetable stops.
    h3_cell = h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9))
    write_walks_bin(
        WalksTable(
            hex_h3_indices=(h3_cell,),
            station_edge_offsets=(0,) + (1,) * 20,
            edge_hex_ids=(0,),
            edge_walk_mins=(0,),
        ),
        snap_dir / SNAPSHOT_CYCLES_FILE,
    )
    with pytest.raises(ValueError, match="exceeds timetable stop count"):
        validate_snapshot_dir(snap_dir)

    # 6. h3_cycles.bin station count mismatches h3_walks.bin (3 != 4).
    write_walks_bin(
        WalksTable(
            hex_h3_indices=(h3_cell,),
            station_edge_offsets=(0, 1, 1, 1),
            edge_hex_ids=(0,),
            edge_walk_mins=(0,),
        ),
        snap_dir / SNAPSHOT_CYCLES_FILE,
    )
    with pytest.raises(ValueError, match="does not match h3_walks.bin num_stations"):
        validate_snapshot_dir(snap_dir)


def _stale_keys(folders: Collection[str], *filenames: str) -> list[str]:
    """List the keys of files and their compact copies, in alphabetical order."""
    copied = (
        SNAPSHOT_CYCLES_FILE,
        "h3_drives.bin",
        *SNAPSHOT_BUSES_FILES,
        SNAPSHOT_LATE_FILE,
    )
    copies = [n.replace(".bin", ".compact.bin") for n in filenames if n in copied]
    names = (*filenames, *copies)
    return sorted(f"snapshots/{folder}/{name}" for folder in folders for name in names)


def test_publish_snapshot_walk_only_deletes_stale_cycles_after_manifest(
    tmp_path: Path,
) -> None:
    """Delete stale versioned and latest h3_cycles.bin after manifest upload."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_walk_and_cycle_osm(tmp_path / "walk_cycle.osm")
    cycles_dir = tmp_path / "snap_with_cycles"
    walk_dir = tmp_path / "snap_walk_only"
    build_snapshot(
        out_dir=cycles_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        build_cycles=True,
        snapshot_id="2026-12-28",
    )
    build_snapshot(
        out_dir=walk_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        build_cycles=False,
        snapshot_id="2026-12-28",
    )

    bucket = "commute-bucket"
    client = RecordingS3Client()
    store = R2Store(
        R2Config("https://example.r2.test", bucket, "id", "secret"),
        client=client,
    )

    publish_snapshot(
        snapshot_dir=cycles_dir,
        prefix="snapshots/",
        update_latest=True,
        store=store,
    )
    versioned_cycles = f"snapshots/2026-12-28/{SNAPSHOT_CYCLES_FILE}"
    latest_cycles = f"snapshots/latest/{SNAPSHOT_CYCLES_FILE}"
    folders = ("2026-12-28", "latest")
    others = (
        "h3_drives.bin",
        *SNAPSHOT_BUSES_FILES,
        SNAPSHOT_LATE_FILE,
        SNAPSHOT_CRIME_FILE,
        SNAPSHOT_NEIGHBOURHOOD_FILE,
        SNAPSHOT_PLACES_FILE,
    )
    assert sorted(*client.delete_log) == _stale_keys(folders, *others)
    assert (bucket, versioned_cycles) in client.objects
    assert (bucket, latest_cycles) in client.objects

    client.delete_log.clear()
    client.events.clear()
    publish_snapshot(
        snapshot_dir=walk_dir,
        prefix="snapshots/",
        update_latest=True,
        store=store,
    )

    assert sorted(*client.delete_log) == _stale_keys(
        folders, SNAPSHOT_CYCLES_FILE, *others
    )
    assert (bucket, versioned_cycles) not in client.objects
    assert (bucket, latest_cycles) not in client.objects
    assert (bucket, "snapshots/2026-12-28/manifest.json") in client.objects
    assert (bucket, "snapshots/latest/manifest.json") in client.objects

    # Deletions must occur strictly after both manifests are uploaded and verified.
    versioned_manifest_head = client.events.index(
        ("head", "snapshots/2026-12-28/manifest.json")
    )
    latest_manifest_head = client.events.index(
        ("head", "snapshots/latest/manifest.json")
    )
    first_delete_idx = next(
        idx for idx, (kind, _) in enumerate(client.events) if kind == "delete"
    )
    assert first_delete_idx > versioned_manifest_head
    assert first_delete_idx > latest_manifest_head


def test_publish_snapshot_walk_only_without_latest_keeps_latest_cycles(
    tmp_path: Path,
) -> None:
    """Delete only versioned h3_cycles.bin when update_latest is False."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_walk_and_cycle_osm(tmp_path / "walk_cycle.osm")
    cycles_dir = tmp_path / "snap_with_cycles"
    walk_dir = tmp_path / "snap_walk_only"
    build_snapshot(
        out_dir=cycles_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        build_cycles=True,
        snapshot_id="2026-12-28",
    )
    build_snapshot(
        out_dir=walk_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        build_cycles=False,
        snapshot_id="2026-12-28",
    )

    bucket = "commute-bucket"
    client = RecordingS3Client()
    store = R2Store(
        R2Config("https://example.r2.test", bucket, "id", "secret"),
        client=client,
    )

    publish_snapshot(
        snapshot_dir=cycles_dir,
        prefix="snapshots",
        update_latest=True,
        store=store,
    )
    client.delete_log.clear()
    publish_snapshot(
        snapshot_dir=walk_dir,
        prefix="snapshots",
        update_latest=False,
        store=store,
    )

    versioned_cycles = f"snapshots/2026-12-28/{SNAPSHOT_CYCLES_FILE}"
    latest_cycles = f"snapshots/latest/{SNAPSHOT_CYCLES_FILE}"
    assert sorted(*client.delete_log) == _stale_keys(
        ["2026-12-28"],
        SNAPSHOT_CYCLES_FILE,
        "h3_drives.bin",
        *SNAPSHOT_BUSES_FILES,
        SNAPSHOT_LATE_FILE,
        SNAPSHOT_CRIME_FILE,
        SNAPSHOT_NEIGHBOURHOOD_FILE,
        SNAPSHOT_PLACES_FILE,
    )
    assert (bucket, versioned_cycles) not in client.objects
    assert (bucket, latest_cycles) in client.objects


def test_publish_snapshot_skips_cycles_deletion_for_cycles_and_dry_run(
    tmp_path: Path,
) -> None:
    """Never call delete_objects for cycles publish or walk-only dry run."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_walk_and_cycle_osm(tmp_path / "walk_cycle.osm")
    cycles_dir = tmp_path / "snap_with_cycles"
    walk_dir = tmp_path / "snap_walk_only"
    build_snapshot(
        out_dir=cycles_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        build_cycles=True,
        snapshot_id="2026-12-28",
    )
    build_snapshot(
        out_dir=walk_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        build_cycles=False,
        snapshot_id="2026-12-28",
    )

    bucket = "commute-bucket"
    client = RecordingS3Client()
    store = R2Store(
        R2Config("https://example.r2.test", bucket, "id", "secret"),
        client=client,
    )

    publish_snapshot(
        snapshot_dir=cycles_dir,
        prefix="snapshots",
        update_latest=True,
        store=store,
    )
    # Cycles-only publish must not delete h3_cycles.bin (only stale bus files).
    assert all(
        SNAPSHOT_CYCLES_FILE not in key for batch in client.delete_log for key in batch
    )
    client.delete_log.clear()

    uploads_before = len(client.upload_log)
    dry_result = publish_snapshot(
        snapshot_dir=walk_dir,
        prefix="snapshots",
        update_latest=True,
        dry_run=True,
        store=store,
    )
    assert dry_result.dry_run is True
    assert len(client.upload_log) == uploads_before
    assert client.delete_log == []
    assert (bucket, f"snapshots/2026-12-28/{SNAPSHOT_CYCLES_FILE}") in client.objects
    assert (bucket, f"snapshots/latest/{SNAPSHOT_CYCLES_FILE}") in client.objects


def test_publish_snapshot_failed_upload_preserves_stale_cycles(
    tmp_path: Path,
) -> None:
    """Keep stale h3_cycles.bin intact if an upload fails before completion."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_walk_and_cycle_osm(tmp_path / "walk_cycle.osm")
    cycles_dir = tmp_path / "snap_with_cycles"
    walk_dir = tmp_path / "snap_walk_only"
    build_snapshot(
        out_dir=cycles_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        build_cycles=True,
        snapshot_id="2026-12-28",
    )
    build_snapshot(
        out_dir=walk_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        build_cycles=False,
        snapshot_id="2026-12-28",
    )

    bucket = "commute-bucket"
    client = RecordingS3Client()
    store = R2Store(
        R2Config("https://example.r2.test", bucket, "id", "secret"),
        client=client,
    )
    publish_snapshot(
        snapshot_dir=cycles_dir,
        prefix="snapshots",
        update_latest=True,
        store=store,
    )
    client.delete_log.clear()

    # Fail on an early binary upload (before manifest.json is uploaded).
    client.head_overrides["snapshots/2026-12-28/timetable.bin"] = 1
    with pytest.raises(RuntimeError, match="Uploaded size mismatch"):
        publish_snapshot(
            snapshot_dir=walk_dir,
            prefix="snapshots",
            update_latest=True,
            store=store,
        )
    assert client.delete_log == []
    assert (bucket, f"snapshots/2026-12-28/{SNAPSHOT_CYCLES_FILE}") in client.objects
    assert (bucket, f"snapshots/latest/{SNAPSHOT_CYCLES_FILE}") in client.objects

    # Fail on the final manifest verification so publish still skips deletion.
    client.head_overrides.clear()
    client.head_overrides["snapshots/latest/manifest.json"] = 1
    with pytest.raises(RuntimeError, match="Uploaded size mismatch"):
        publish_snapshot(
            snapshot_dir=walk_dir,
            prefix="snapshots",
            update_latest=True,
            store=store,
        )

    assert client.delete_log == []
    assert (bucket, f"snapshots/2026-12-28/{SNAPSHOT_CYCLES_FILE}") in client.objects
    assert (bucket, f"snapshots/latest/{SNAPSHOT_CYCLES_FILE}") in client.objects


def _write_sample_tfl_archive_with_buses(path: Path) -> Path:
    """Write a nested TfL archive containing Tube and Bus TransXChange XML."""
    rail_xml_vic = """<?xml version="1.0" encoding="utf-8"?>
<TransXChange xmlns="http://www.transxchange.org.uk/">
<StopPoints>
  <StopPoint><AtcoCode>9400ZZLUKSX5</AtcoCode>
    <Descriptor>
      <CommonName>King's Cross St. Pancras Underground Station</CommonName>
    </Descriptor>
    <Place><Location>
      <Easting>530300</Easting><Northing>183000</Northing>
    </Location></Place>
  </StopPoint>
  <StopPoint><AtcoCode>9400ZZLUEUS3</AtcoCode>
    <Descriptor><CommonName>Euston Underground Station</CommonName></Descriptor>
    <Place><Location>
      <Easting>529600</Easting><Northing>182700</Northing>
    </Location></Place>
  </StopPoint>
</StopPoints>
<JourneyPatternSections><JourneyPatternSection id="S1">
  <JourneyPatternTimingLink>
    <From><StopPointRef>9400ZZLUKSX5</StopPointRef></From>
    <To><StopPointRef>9400ZZLUEUS3</StopPointRef></To>
    <RunTime>PT3M</RunTime>
  </JourneyPatternTimingLink>
</JourneyPatternSection></JourneyPatternSections>
<Services><Service><ServiceCode>1-VIC</ServiceCode>
  <Lines><Line><LineName>Victoria</LineName></Line></Lines>
  <OperatingPeriod>
    <StartDate>2027-01-01</StartDate><EndDate>2027-12-31</EndDate>
  </OperatingPeriod>
  <OperatingProfile>
    <RegularDayType><DaysOfWeek><MondayToSunday/></DaysOfWeek></RegularDayType>
  </OperatingProfile>
  <StandardService><JourneyPattern id="JP1">
    <JourneyPatternSectionRefs>S1</JourneyPatternSectionRefs>
  </JourneyPattern></StandardService>
</Service></Services>
<VehicleJourneys>
  <VehicleJourney><VehicleJourneyCode>VJ_VIC_AM</VehicleJourneyCode>
    <JourneyPatternRef>JP1</JourneyPatternRef><DepartureTime>08:00:00</DepartureTime>
  </VehicleJourney>
  <VehicleJourney><VehicleJourneyCode>VJ_VIC_SAT</VehicleJourneyCode>
    <JourneyPatternRef>JP1</JourneyPatternRef><DepartureTime>23:00:00</DepartureTime>
  </VehicleJourney>
</VehicleJourneys>
</TransXChange>"""

    bus_xml_38 = """<?xml version="1.0" encoding="utf-8"?>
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
    <RunTime>PT12M</RunTime>
  </JourneyPatternTimingLink>
</JourneyPatternSection></JourneyPatternSections>
<Services><Service><ServiceCode>40-38</ServiceCode>
  <Lines><Line><LineName>38</LineName></Line></Lines>
  <OperatingPeriod>
    <StartDate>2027-01-01</StartDate><EndDate>2027-12-31</EndDate>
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
  <VehicleJourney><VehicleJourneyCode>BVJ_PM</VehicleJourneyCode>
    <JourneyPatternRef>BJP1</JourneyPatternRef><DepartureTime>17:30:00</DepartureTime>
  </VehicleJourney>
  <VehicleJourney><VehicleJourneyCode>BVJ_SAT</VehicleJourneyCode>
    <JourneyPatternRef>BJP1</JourneyPatternRef><DepartureTime>23:15:00</DepartureTime>
  </VehicleJourney>
</VehicleJourneys>
</TransXChange>"""

    rail_buf = io.BytesIO()
    with zipfile.ZipFile(rail_buf, "w") as inner:
        inner.writestr("tfl_1-VIC-_-y05-1.xml", rail_xml_vic)
    bus_buf = io.BytesIO()
    with zipfile.ZipFile(bus_buf, "w") as inner:
        inner.writestr("tfl_40-38-_-y05-1.xml", bus_xml_38)
    with zipfile.ZipFile(path, "w") as outer:
        outer.writestr("LULDLRTRAMRIVERCABLE FULL 2027.zip", rail_buf.getvalue())
        outer.writestr("BUS FULL 2027.zip", bus_buf.getvalue())
    return path


def test_build_snapshot_with_buses_wires_delays_and_rent_hex_union(
    tmp_path: Path,
) -> None:
    """Build snapshot with --build-buses, calibrated bus delays, and bus rent hexes."""
    tfl_archive = _write_sample_tfl_archive_with_buses(tmp_path / "tfl_all.zip")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    ejt = _write_sample_ejt(tmp_path / "ejt.csv")

    # Dalston bus stop (E=533600, N=184770 -> ~51.5462, -0.0754) is outside
    # the rail walk shed; add a postcode there so bus-unlocked hexes get rents.
    dalston_lat, dalston_lon = 51.5462, -0.0754
    postcodes = tmp_path / "postcodes.csv"
    postcodes.write_text(
        "postcode,lat,lon,lsoa21cd\n"
        "N1C 4AG,51.5308,-0.1238,E01000950\n"
        f"E8 3DL,{dalston_lat},{dalston_lon},E01001750\n"
        "SW1A 1AA,51.5014,-0.1419,E01004736\n",
        encoding="utf-8",
    )
    ons_rents = tmp_path / "ons.csv"
    ons_rents.write_text(
        "area_code,median_rent_gbp\nE01000950,2450\nE01001750,2100\nE01004736,3100\n",
        encoding="utf-8",
    )
    out_dir = tmp_path / "snap_buses"

    result = build_snapshot(
        out_dir=out_dir,
        tfl_archive_path=tfl_archive,
        weekday=date(2027, 1, 19),
        saturday=date(2027, 1, 23),
        ejt_path=ejt,
        osm_path=osm,
        build_buses=True,
        postcodes_path=postcodes,
        ons_rents_path=ons_rents,
        snapshot_id="buses-v1",
        built_at_utc=datetime(2027, 1, 19, 8, 0, tzinfo=UTC),
    )

    assert sorted(p.name for p in out_dir.iterdir()) == sorted(
        (*SNAPSHOT_FILES, *SNAPSHOT_BUSES_FILES)
    )
    assert result.manifest.has_buses is True
    assert result.manifest.modes == ("Tube", "Bus")
    assert result.timetable.route_modes == (0,)
    assert result.buses_timetable is not None
    assert result.buses_timetable.route_modes == (0, 5)
    # 2 EJT rail profiles + 3 calibrated Bus profiles = 5 total delay profiles.
    assert result.delays_num_profiles == 5
    assert result.manifest.delay_profiles == 5
    assert result.buses_num_stations == result.walks_num_stations + 2
    assert result.buses_num_hexes > result.walks_num_hexes

    raw_manifest = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
    assert raw_manifest["hasBuses"] is True
    assert raw_manifest["modes"] == ["Tube", "Bus"]

    # Dalston bus-unlocked hex must be present in rents.bin while SW1A is excluded.
    dalston_hex = h3.str_to_int(h3.latlng_to_cell(dalston_lat, dalston_lon, 9))
    kx_hex = h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9))
    sw1a_hex = h3.str_to_int(h3.latlng_to_cell(51.5014, -0.1419, 9))
    rents_hexes = set(read_rents_bin(out_dir / "rents.bin")["hex_h3"].to_list())
    assert dalston_hex in rents_hexes
    assert kx_hex in rents_hexes
    assert sw1a_hex not in rents_hexes

    revalidated = validate_snapshot_dir(out_dir)
    assert revalidated.manifest.has_buses is True
    assert revalidated.buses_num_stations == result.buses_num_stations


def _write_sample_tfl_archive_with_trams_and_river_bus(path: Path) -> Path:
    """Add Tram and River Bus documents to the sample Tube and Bus archive."""
    _write_sample_tfl_archive_with_buses(path)
    with zipfile.ZipFile(path) as outer:
        members = {name: outer.read(name) for name in outer.namelist()}
    rail_name = next(name for name in members if name.startswith("LULDLR"))
    with zipfile.ZipFile(io.BytesIO(members[rail_name])) as inner:
        tube_xml = inner.read("tfl_1-VIC-_-y05-1.xml").decode("utf-8")

    def variant(mode: str, line: str, stops: tuple[str, str], code: str) -> str:
        xml_text = tube_xml
        for old, new in (
            ("9400ZZLUKSX5", stops[0]),
            ("9400ZZLUEUS3", stops[1]),
            ("King's Cross St. Pancras Underground Station", f"{line} North"),
            ("Euston Underground Station", f"{line} South"),
            ("1-VIC", code),
            ("<LineName>Victoria<", f"<LineName>{line}<"),
            ("</OperatingProfile>", f"</OperatingProfile><Mode>{mode}</Mode>"),
        ):
            assert old in xml_text
            xml_text = xml_text.replace(old, new)
        return xml_text

    rail_buf = io.BytesIO()
    with zipfile.ZipFile(rail_buf, "w") as inner:
        inner.writestr("tfl_1-VIC-_-y05-1.xml", tube_xml)
        inner.writestr(
            "tfl_63-TRM-_-y05-1.xml",
            variant("tram", "Tram", ("9400ZZCRWMB1", "9400ZZCRECR1"), "63-TRM"),
        )
        inner.writestr(
            "tfl_21-RB1-_-y05-1.xml",
            variant("ferry", "RB1", ("9300GNW1", "9300CAW1"), "21-RB1"),
        )
    members[rail_name] = rail_buf.getvalue()
    with zipfile.ZipFile(path, "w") as outer:
        for name, payload in members.items():
            outer.writestr(name, payload)
    return path


def test_build_snapshot_includes_trams_and_river_bus_with_fallback_delays(
    tmp_path: Path,
) -> None:
    """Bundle Tram and River Bus routes, each with a fallback delay profile."""
    tfl_archive = _write_sample_tfl_archive_with_trams_and_river_bus(
        tmp_path / "tfl.zip"
    )
    osm = _write_sample_osm(tmp_path / "mini.osm")
    ejt = _write_sample_ejt(tmp_path / "ejt.csv")

    def build(name: str, **kwargs: Any) -> snapshot.ValidatedSnapshot:
        return build_snapshot(
            out_dir=tmp_path / name,
            tfl_archive_path=tfl_archive,
            weekday=date(2027, 1, 19),
            saturday=date(2027, 1, 23),
            ejt_path=ejt,
            osm_path=osm,
            snapshot_id=name,
            **kwargs,
        )

    result = build("all-modes", build_buses=True)
    assert result.manifest.modes == ("Tube", "Tram", "River Bus", "Bus")
    assert result.timetable.route_modes == (0, 6, 7)
    assert result.buses_timetable is not None
    assert result.buses_timetable.route_modes == (0, 5, 6, 7)
    # Expect 2 EJT, 3 Bus, 1 Tram, and 1 River Bus profiles, in that order.
    assert result.delays_num_profiles == 7
    rail_ids = _extract_trip_delay_profile_ids(
        (tmp_path / "all-modes" / "timetable.bin").read_bytes()
    )
    assert {5, 6} <= set(rail_ids)
    assert snapshot.NO_DELAY_PROFILE not in rail_ids

    # Excluding both modes drops their priors and leaves earlier IDs unchanged.
    excluded = build(
        "no-trams", build_buses=True, include_trams=False, include_river_bus=False
    )
    assert excluded.manifest.modes == ("Tube", "Bus")
    assert excluded.delays_num_profiles == 5
    delays_with = parse_delays_binary(
        (tmp_path / "all-modes" / "delays.bin").read_bytes()
    )
    delays_without = parse_delays_binary(
        (tmp_path / "no-trams" / "delays.bin").read_bytes()
    )
    assert delays_with.p_cancel_bps[:5] == delays_without.p_cancel_bps
    assert delays_with.delay_quantiles_s[:5] == delays_without.delay_quantiles_s

    # Without any delay inputs, only the fallback priors are written.
    no_inputs = build_snapshot(
        out_dir=tmp_path / "priors-only",
        tfl_archive_path=tfl_archive,
        weekday=date(2027, 1, 19),
        saturday=date(2027, 1, 23),
        osm_path=osm,
        snapshot_id="priors-only",
    )
    assert no_inputs.delays_num_profiles == 2


def test_build_snapshot_wires_ofsted_schools_and_noise_into_neighbourhood(
    tmp_path: Path,
) -> None:
    """Pass the Ofsted CSV through and report school coverage and source."""
    nb_inputs = _write_sample_neighbourhood_inputs(tmp_path)
    ofsted = tmp_path / "ofsted.csv"
    ofsted.write_text(
        "URN,School name,Postcode,Overall effectiveness\n"
        "100001,King's Cross Academy,N1C 4AG,1\n",
        encoding="utf-8",
    )
    change = {"oneYearPct": 3.9, "fiveYearPct": 39.1}
    result = build_snapshot(
        out_dir=tmp_path / "snap",
        stop_times_path=_write_sample_stop_times(tmp_path / "stop_times.parquet"),
        osm_path=_write_sample_osm(tmp_path / "mini.osm"),
        build_neighbourhood=True,
        neighbourhood_onspd_path=nb_inputs["onspd"],
        neighbourhood_ofsted_source=ofsted,
        neighbourhood_council_tax_source=nb_inputs["council_tax"],
        neighbourhood_no2_source=nb_inputs["no2"],
        neighbourhood_pm25_source=nb_inputs["pm25"],
        neighbourhood_broadband_coverage_source=nb_inputs["bb_cov"],
        rent_trends={
            "month": "2026-11",
            "boroughs": {"Camden": change, "St Albans": change},
        },
        snapshot_id="ofsted",
    )
    assert result.neighbourhood_school_hexes > 0
    assert result.neighbourhood_gp_hexes > 0
    assert result.neighbourhood_hospital_hexes > 0
    assert "NHS + Ofsted" in result.manifest.sources["neighbourhood"]
    assert "EA flood risk" in result.manifest.sources["neighbourhood"]
    # Leave out councils that no area on this map is in.
    assert result.manifest.rent_trends == {
        "month": "2026-11",
        "boroughs": {"Camden": change},
    }
    payload = (tmp_path / "snap" / SNAPSHOT_NEIGHBOURHOOD_FILE).read_bytes()
    assert struct.unpack_from("<H", payload, 4) == (8,)


def test_build_snapshot_prebuilt_buses_and_stale_cleanup_and_guards(
    tmp_path: Path,
) -> None:
    """Support pre-built bus binaries, clean stale bus files, and reject bad combos."""
    tfl_archive = _write_sample_tfl_archive_with_buses(tmp_path / "tfl_all.zip")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    built_dir = tmp_path / "built_buses"
    built = build_snapshot(
        out_dir=built_dir,
        tfl_archive_path=tfl_archive,
        weekday=date(2027, 1, 19),
        saturday=date(2027, 1, 23),
        osm_path=osm,
        build_buses=True,
        snapshot_id="buses-prebuilt-src",
    )
    # Without rail delay inputs, build_buses still writes 3 calibrated Bus profiles.
    assert built.delays_num_profiles == 3

    # Pre-built bus binaries generated by --build-buses round-trip cleanly
    # because calibrated Bus delay profiles are appended for pre-built buses too.
    prebuilt_roundtrip_out = tmp_path / "prebuilt_buses_roundtrip"
    roundtripped = build_snapshot(
        out_dir=prebuilt_roundtrip_out,
        tfl_archive_path=tfl_archive,
        weekday=date(2027, 1, 19),
        saturday=date(2027, 1, 23),
        osm_path=osm,
        buses_timetable_bin_path=built_dir / SNAPSHOT_BUSES_TIMETABLE_FILE,
        buses_walks_bin_path=built_dir / SNAPSHOT_BUSES_WALKS_FILE,
        snapshot_id="buses-prebuilt-roundtrip",
    )
    assert roundtripped.manifest.has_buses is True
    assert roundtripped.manifest.modes == ("Tube", "Bus")
    assert roundtripped.delays_num_profiles == 3
    assert (prebuilt_roundtrip_out / SNAPSHOT_BUSES_TIMETABLE_FILE).read_bytes() == (
        (built_dir / SNAPSHOT_BUSES_TIMETABLE_FILE).read_bytes()
    )

    # Pre-built bus timetable with NO_DELAY_PROFILE also validates cleanly.
    prebuilt_bus_tt = tmp_path / "prebuilt_buses_tt.bin"
    prebuilt_bus_tt.write_bytes(_pack_raw_timetable(route_mode=(5,)))
    h3_cell = h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9))
    prebuilt_bus_walks = tmp_path / "prebuilt_buses_walks.bin"
    write_walks_bin(
        WalksTable(
            hex_h3_indices=(h3_cell,),
            station_edge_offsets=(0, 1, 1),
            edge_hex_ids=(0,),
            edge_walk_mins=(2,),
        ),
        prebuilt_bus_walks,
    )
    prebuilt_out = tmp_path / "prebuilt_buses_out"
    copied = build_snapshot(
        out_dir=prebuilt_out,
        tfl_archive_path=tfl_archive,
        weekday=date(2027, 1, 19),
        saturday=date(2027, 1, 23),
        osm_path=osm,
        buses_timetable_bin_path=prebuilt_bus_tt,
        buses_walks_bin_path=prebuilt_bus_walks,
        snapshot_id="buses-prebuilt-ok",
    )
    assert copied.manifest.has_buses is True
    assert copied.manifest.modes == ("Tube", "Bus")
    assert (prebuilt_out / SNAPSHOT_BUSES_TIMETABLE_FILE).read_bytes() == (
        prebuilt_bus_tt.read_bytes()
    )

    # A genuinely out-of-bounds delay profile ID (999) is still rejected.
    oob_bus_tt = tmp_path / "prebuilt_buses_oob.bin"
    oob_bus_tt.write_bytes(
        _pack_raw_timetable(route_mode=(5,), trip_delay_profile_id=(999,))
    )
    with pytest.raises(ValueError, match="references delay profile"):
        build_snapshot(
            out_dir=tmp_path / "prebuilt_oob",
            tfl_archive_path=tfl_archive,
            weekday=date(2027, 1, 19),
            saturday=date(2027, 1, 23),
            osm_path=osm,
            buses_timetable_bin_path=oob_bus_tt,
            buses_walks_bin_path=prebuilt_bus_walks,
            snapshot_id="buses-prebuilt-oob",
        )

    # Rebuilding in-place without buses cleans stale bus files atomically.
    rebuilt = build_snapshot(
        out_dir=built_dir,
        tfl_archive_path=tfl_archive,
        weekday=date(2027, 1, 19),
        saturday=date(2027, 1, 23),
        osm_path=osm,
        build_buses=False,
        snapshot_id="rail-only-v2",
    )
    assert sorted(p.name for p in built_dir.iterdir()) == sorted(SNAPSHOT_FILES)
    assert rebuilt.manifest.has_buses is False
    assert not (built_dir / SNAPSHOT_BUSES_TIMETABLE_FILE).exists()
    assert not (built_dir / SNAPSHOT_BUSES_WALKS_FILE).exists()

    # Validation guards.
    stop_times = _write_sample_stop_times(tmp_path / "st.parquet")
    with pytest.raises(ValueError, match="--build-buses requires --tfl-archive"):
        build_snapshot(
            out_dir=tmp_path / "err1",
            stop_times_path=stop_times,
            osm_path=osm,
            build_buses=True,
        )
    dummy_bin = tmp_path / "dummy.bin"
    dummy_bin.write_bytes(b"dummy")
    with pytest.raises(ValueError, match="--build-buses requires --osm"):
        build_snapshot(
            out_dir=tmp_path / "err1",
            tfl_archive_path=tfl_archive,
            weekday=date(2027, 1, 19),
            saturday=date(2027, 1, 23),
            walks_bin_path=dummy_bin,
            build_buses=True,
        )
    with pytest.raises(ValueError, match="must be provided together"):
        build_snapshot(
            out_dir=tmp_path / "err2",
            stop_times_path=stop_times,
            osm_path=osm,
            buses_timetable_bin_path=dummy_bin,
        )
    with pytest.raises(ValueError, match="--build-buses cannot be combined"):
        build_snapshot(
            out_dir=tmp_path / "err3",
            tfl_archive_path=tfl_archive,
            weekday=date(2027, 1, 19),
            saturday=date(2027, 1, 23),
            osm_path=osm,
            build_buses=True,
            buses_timetable_bin_path=dummy_bin,
            buses_walks_bin_path=dummy_bin,
        )


def test_validate_snapshot_dir_buses_invariants(tmp_path: Path) -> None:
    """Reject half-present bus files, hasBuses mismatches, and mode/bound errors."""
    base_manifest = {
        "schemaVersion": 1,
        "snapshotId": "2027-01-19",
        "builtAtUtc": "2027-01-19T08:00:00Z",
        "modes": ["Tube", "Bus"],
        "coverageNote": "Tube & Bus",
        "stations": 2,
        "hexes": 4,
        "delayProfiles": 3,
    }
    assert parse_snapshot_manifest(base_manifest).has_buses is False
    assert (
        parse_snapshot_manifest({**base_manifest, "hasBuses": True}).has_buses is True
    )
    for bad_val in (1, "true", None, []):
        with pytest.raises(ValueError, match="'hasBuses' must be a boolean"):
            parse_snapshot_manifest({**base_manifest, "hasBuses": bad_val})

    tfl_archive = _write_sample_tfl_archive_with_buses(tmp_path / "tfl_all.zip")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    snap_dir = tmp_path / "snap_bus_val"
    build_snapshot(
        out_dir=snap_dir,
        tfl_archive_path=tfl_archive,
        weekday=date(2027, 1, 19),
        saturday=date(2027, 1, 23),
        osm_path=osm,
        build_buses=True,
        snapshot_id="bus-val",
    )
    orig_bus_tt = (snap_dir / SNAPSHOT_BUSES_TIMETABLE_FILE).read_bytes()
    orig_bus_walks = (snap_dir / SNAPSHOT_BUSES_WALKS_FILE).read_bytes()
    orig_manifest = json.loads((snap_dir / "manifest.json").read_text(encoding="utf-8"))

    # 1. Half-present: only timetable_buses.bin exists.
    (snap_dir / SNAPSHOT_BUSES_WALKS_FILE).unlink()
    with pytest.raises(ValueError, match="Incomplete bus snapshot artefacts"):
        validate_snapshot_dir(snap_dir)

    # 2. Half-present: only h3_walks_buses.bin exists.
    (snap_dir / SNAPSHOT_BUSES_WALKS_FILE).write_bytes(orig_bus_walks)
    (snap_dir / SNAPSHOT_BUSES_TIMETABLE_FILE).unlink()
    with pytest.raises(ValueError, match="Incomplete bus snapshot artefacts"):
        validate_snapshot_dir(snap_dir)

    # 3. Missing both bus files when manifest hasBuses is True.
    (snap_dir / SNAPSHOT_BUSES_WALKS_FILE).unlink()
    with pytest.raises(ValueError, match="Missing required bus snapshot files"):
        validate_snapshot_dir(snap_dir)

    # 4. Unexpected bus files when manifest hasBuses is False/omitted.
    (snap_dir / SNAPSHOT_BUSES_TIMETABLE_FILE).write_bytes(orig_bus_tt)
    (snap_dir / SNAPSHOT_BUSES_WALKS_FILE).write_bytes(orig_bus_walks)
    no_buses_manifest = {k: v for k, v in orig_manifest.items() if k != "hasBuses"}
    (snap_dir / "manifest.json").write_text(
        json.dumps(no_buses_manifest), encoding="utf-8"
    )
    with pytest.raises(ValueError, match="Unexpected bus snapshot files"):
        validate_snapshot_dir(snap_dir)

    # 5. Bus walks num_stations < walks.num_stations.
    (snap_dir / "manifest.json").write_text(json.dumps(orig_manifest), encoding="utf-8")
    h3_cell = h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9))
    write_walks_bin(
        WalksTable(
            hex_h3_indices=(h3_cell,),
            station_edge_offsets=(0, 1),
            edge_hex_ids=(0,),
            edge_walk_mins=(0,),
        ),
        snap_dir / SNAPSHOT_BUSES_WALKS_FILE,
    )
    with pytest.raises(ValueError, match="is less than baseline rail station count"):
        validate_snapshot_dir(snap_dir)

    # 6. Bus walks num_stations > timetable_buses.num_stops.
    write_walks_bin(
        WalksTable(
            hex_h3_indices=(h3_cell,),
            station_edge_offsets=(0,) + (1,) * 50,
            edge_hex_ids=(0,),
            edge_walk_mins=(0,),
        ),
        snap_dir / SNAPSHOT_BUSES_WALKS_FILE,
    )
    with pytest.raises(ValueError, match="exceeds bus timetable stop count"):
        validate_snapshot_dir(snap_dir)

    # 7. Rail timetable.bin must reject Bus mode (5).
    (snap_dir / SNAPSHOT_BUSES_WALKS_FILE).write_bytes(orig_bus_walks)
    (snap_dir / "timetable.bin").write_bytes(orig_bus_tt)
    with pytest.raises(ValueError, match="Invalid LCMT route_mode"):
        validate_snapshot_dir(snap_dir)


def test_publish_snapshot_buses_upload_order_and_stale_deletion(
    tmp_path: Path,
) -> None:
    """Upload bus binaries before manifest.json and delete stale bus files when off."""
    tfl_archive = _write_sample_tfl_archive_with_buses(tmp_path / "tfl_all.zip")
    osm = _write_sample_walk_and_cycle_osm(tmp_path / "walk_cycle.osm")
    full_dir = tmp_path / "snap_full"
    rail_dir = tmp_path / "snap_rail_only"

    build_snapshot(
        out_dir=full_dir,
        tfl_archive_path=tfl_archive,
        weekday=date(2027, 1, 19),
        saturday=date(2027, 1, 23),
        osm_path=osm,
        build_cycles=True,
        build_buses=True,
        snapshot_id="2027-01-19",
    )
    build_snapshot(
        out_dir=rail_dir,
        tfl_archive_path=tfl_archive,
        weekday=date(2027, 1, 19),
        saturday=date(2027, 1, 23),
        osm_path=osm,
        build_cycles=True,
        build_buses=False,
        snapshot_id="2027-01-19",
    )

    bucket = "commute-bucket"
    client = RecordingS3Client()
    store = R2Store(
        R2Config("https://example.r2.test", bucket, "id", "secret"),
        client=client,
    )

    publish_snapshot(
        snapshot_dir=full_dir,
        prefix="snapshots",
        update_latest=True,
        store=store,
    )
    # With cycles and buses present, absent crime/neighbourhood bins delete.
    folders = ("2027-01-19", "latest")
    others = (
        "h3_drives.bin",
        SNAPSHOT_LATE_FILE,
        SNAPSHOT_CRIME_FILE,
        SNAPSHOT_NEIGHBOURHOOD_FILE,
        SNAPSHOT_PLACES_FILE,
    )
    assert sorted(*client.delete_log) == _stale_keys(folders, *others)
    client.delete_log.clear()
    expected_order = (
        *SNAPSHOT_BINARY_FILES,
        SNAPSHOT_CYCLES_FILE,
        *SNAPSHOT_BUSES_FILES,
        "manifest.json",
    )
    assert _original_keys(client) == [
        *(f"snapshots/2027-01-19/{f}" for f in expected_order),
        *(f"snapshots/latest/{f}" for f in expected_order),
    ]

    # Publishing rail-only (no buses) deletes stale bus keys AFTER manifest heads.
    client.events.clear()
    publish_snapshot(
        snapshot_dir=rail_dir,
        prefix="snapshots",
        update_latest=True,
        store=store,
    )
    stale_bus_keys = [
        f"snapshots/2027-01-19/{SNAPSHOT_BUSES_TIMETABLE_FILE}",
        f"snapshots/2027-01-19/{SNAPSHOT_BUSES_WALKS_FILE}",
        f"snapshots/latest/{SNAPSHOT_BUSES_TIMETABLE_FILE}",
        f"snapshots/latest/{SNAPSHOT_BUSES_WALKS_FILE}",
    ]
    assert sorted(*client.delete_log) == _stale_keys(
        folders, *SNAPSHOT_BUSES_FILES, *others
    )
    for key in stale_bus_keys:
        assert (bucket, key) not in client.objects

    latest_manifest_head = client.events.index(
        ("head", "snapshots/latest/manifest.json")
    )
    first_delete_idx = next(
        idx for idx, (kind, _) in enumerate(client.events) if kind == "delete"
    )
    assert first_delete_idx > latest_manifest_head


def _write_sample_crime_inputs(tmp_path: Path) -> tuple[Path, Path]:
    """Write minimal Police UK street CSV and ONS TS001 CSV around King's Cross."""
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
        "-0.1238,51.5308,On or near Euston Rd,E01000950,Camden 021A,Burglary,,\n"
        "c2,2026-10,Metropolitan Police Service,Metropolitan Police Service,"
        "-0.1238,51.5308,On or near Euston Rd,E01000950,Camden 021A,Shoplifting,,\n",
        encoding="utf-8",
    )
    return police_csv, pop_csv


def test_build_snapshot_with_crime_build_prebuilt_and_publish(
    tmp_path: Path,
) -> None:
    """Bundle crime.bin via --build-crime or --crime-bin, validate, and publish."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    police_csv, pop_csv = _write_sample_crime_inputs(tmp_path)

    built_dir = tmp_path / "snap_crime"
    result = build_snapshot(
        out_dir=built_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        build_crime=True,
        police_source=police_csv,
        population_source=pop_csv,
        snapshot_id="2026-12-28",
        built_at_utc=datetime(2026, 12, 28, 8, 0, tzinfo=UTC),
    )

    assert sorted(p.name for p in built_dir.iterdir()) == sorted(
        (*SNAPSHOT_FILES, SNAPSHOT_CRIME_FILE)
    )
    assert result.manifest.has_crime is True
    assert result.crime_num_hexes == result.walks_num_hexes
    assert result.crime_served_hexes > 0
    assert result.crime_months_covered == 1
    assert result.crime_latest_year_month == encode_year_month(2026, 10)
    assert "data.police.uk" in result.manifest.sources["crime"]
    assert "2026-10" in result.manifest.sources["crime"]

    raw_manifest = json.loads((built_dir / "manifest.json").read_text(encoding="utf-8"))
    assert raw_manifest["hasCrime"] is True
    assert "crime" in raw_manifest["sources"]

    # Pre-built crime.bin round-trips cleanly and preserves custom source note.
    prebuilt_dir = tmp_path / "snap_prebuilt_crime"
    copied = build_snapshot(
        out_dir=prebuilt_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        crime_bin_path=built_dir / SNAPSHOT_CRIME_FILE,
        sources={"crime": "custom:crime.bin"},
        snapshot_id="2026-12-28",
    )
    assert copied.manifest.has_crime is True
    assert copied.manifest.sources["crime"] == "custom:crime.bin"
    assert (prebuilt_dir / SNAPSHOT_CRIME_FILE).read_bytes() == (
        (built_dir / SNAPSHOT_CRIME_FILE).read_bytes()
    )

    # Publish uploads crime.bin before manifest.json and deletes stale crime.bin
    # when a subsequent publish omits it.
    bucket = "commute-bucket"
    client = RecordingS3Client()
    store = R2Store(
        R2Config("https://example.r2.test", bucket, "id", "secret"),
        client=client,
    )
    publish_snapshot(
        snapshot_dir=built_dir,
        prefix="snapshots",
        update_latest=True,
        store=store,
    )
    expected_order = (*SNAPSHOT_BINARY_FILES, SNAPSHOT_CRIME_FILE, "manifest.json")
    assert _original_keys(client) == [
        *(f"snapshots/2026-12-28/{f}" for f in expected_order),
        *(f"snapshots/latest/{f}" for f in expected_order),
    ]
    assert all(
        SNAPSHOT_CRIME_FILE not in key for batch in client.delete_log for key in batch
    )

    # Rebuild in-place without crime removes local crime.bin and R2 stale keys.
    rebuilt = build_snapshot(
        out_dir=built_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        snapshot_id="2026-12-28",
    )
    assert rebuilt.manifest.has_crime is False
    assert not (built_dir / SNAPSHOT_CRIME_FILE).exists()

    client.delete_log.clear()
    publish_snapshot(
        snapshot_dir=built_dir,
        prefix="snapshots",
        update_latest=True,
        store=store,
    )
    assert (bucket, f"snapshots/2026-12-28/{SNAPSHOT_CRIME_FILE}") not in client.objects
    assert (bucket, f"snapshots/latest/{SNAPSHOT_CRIME_FILE}") not in client.objects


def test_validate_snapshot_dir_crime_invariants_and_guards(tmp_path: Path) -> None:
    """Reject hasCrime mismatches, non-overlapping crime.bin, and bad flag combos."""
    base_manifest = {
        "schemaVersion": 1,
        "snapshotId": "2026-12-28",
        "builtAtUtc": "2026-12-28T08:00:00Z",
        "modes": ["Tube"],
        "coverageNote": "Tube",
        "stations": 2,
        "hexes": 4,
        "delayProfiles": 0,
    }
    assert parse_snapshot_manifest(base_manifest).has_crime is False
    assert (
        parse_snapshot_manifest({**base_manifest, "hasCrime": True}).has_crime is True
    )
    for bad_val in (1, "true", None, []):
        with pytest.raises(ValueError, match="'hasCrime' must be a boolean"):
            parse_snapshot_manifest({**base_manifest, "hasCrime": bad_val})

    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    police_csv, pop_csv = _write_sample_crime_inputs(tmp_path)

    snap_dir = tmp_path / "snap_crime_val"
    build_snapshot(
        out_dir=snap_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        build_crime=True,
        police_source=police_csv,
        population_source=pop_csv,
        snapshot_id="crime-val",
    )
    orig_crime = (snap_dir / SNAPSHOT_CRIME_FILE).read_bytes()
    orig_manifest = json.loads((snap_dir / "manifest.json").read_text(encoding="utf-8"))

    # Missing crime.bin when hasCrime is True.
    (snap_dir / SNAPSHOT_CRIME_FILE).unlink()
    with pytest.raises(ValueError, match="Missing required snapshot file"):
        validate_snapshot_dir(snap_dir)

    # Unexpected crime.bin when hasCrime is False.
    (snap_dir / SNAPSHOT_CRIME_FILE).write_bytes(orig_crime)
    no_crime_manifest = {k: v for k, v in orig_manifest.items() if k != "hasCrime"}
    (snap_dir / "manifest.json").write_text(
        json.dumps(no_crime_manifest), encoding="utf-8"
    )
    with pytest.raises(ValueError, match="Unexpected snapshot file crime.bin"):
        validate_snapshot_dir(snap_dir)

    # 0-hex crime.bin rejected when hasCrime is True.
    (snap_dir / "manifest.json").write_text(json.dumps(orig_manifest), encoding="utf-8")
    (snap_dir / SNAPSHOT_CRIME_FILE).write_bytes(
        serialize_crime_binary(CrimeTable.empty())
    )
    with pytest.raises(ValueError, match="contains 0 hexes"):
        validate_snapshot_dir(snap_dir)

    # Reject all-no-data crime.bin (served_hexes == 0) even with overlap.
    overlap_hex = read_walks_bin(snap_dir / "h3_walks.bin").hex_h3_indices[0]
    (snap_dir / SNAPSHOT_CRIME_FILE).write_bytes(
        serialize_crime_binary(
            CrimeTable(
                months_covered=12,
                latest_year_month=encode_year_month(2026, 10),
                hex_h3_indices=(overlap_hex,),
                residential_rate_x10=(0,),
                total_rate_x10=(0,),
                violence_rate_x10=(0,),
                asb_order_rate_x10=(0,),
                burglary_robbery_rate_x10=(0,),
                vehicle_rate_x10=(0,),
                percentile_rank=(0,),
                hex_flags=(0,),
            )
        )
    )
    with pytest.raises(ValueError, match="contains 0 served hexes"):
        validate_snapshot_dir(snap_dir)

    # Disjoint H3 hexes (e.g. Edinburgh) rejected.
    edinburgh_hex = h3.str_to_int(h3.latlng_to_cell(55.9533, -3.1883, 9))
    (snap_dir / SNAPSHOT_CRIME_FILE).write_bytes(
        serialize_crime_binary(
            CrimeTable(
                months_covered=12,
                latest_year_month=encode_year_month(2026, 10),
                hex_h3_indices=(edinburgh_hex,),
                residential_rate_x10=(100,),
                total_rate_x10=(100,),
                violence_rate_x10=(100,),
                asb_order_rate_x10=(0,),
                burglary_robbery_rate_x10=(0,),
                vehicle_rate_x10=(0,),
                percentile_rank=(100,),
                hex_flags=(0,),
            )
        )
    )
    with pytest.raises(ValueError, match="no overlapping H3 cells"):
        validate_snapshot_dir(snap_dir)

    # CLI/build_snapshot guards.
    dummy_crime = tmp_path / "dummy_crime.bin"
    dummy_crime.write_bytes(orig_crime)
    with pytest.raises(ValueError, match="--build-crime cannot be combined"):
        build_snapshot(
            out_dir=tmp_path / "err1",
            stop_times_path=stop_times,
            osm_path=osm,
            build_crime=True,
            crime_bin_path=dummy_crime,
        )
    with pytest.raises(ValueError, match="require --build-crime"):
        build_snapshot(
            out_dir=tmp_path / "err2",
            stop_times_path=stop_times,
            osm_path=osm,
            police_source=police_csv,
        )
    dummy_crime_inputs = CrimeSourceData(
        months_covered=1,
        latest_year_month=encode_year_month(2026, 10),
        lsoa_population={"E01000950": 1500},
        lsoa_counts={"E01000950": (1, 1, 0, 1, 0)},
        spatial_grid={},
        unique_points=(),
    )
    with pytest.raises(ValueError, match=r"crime_inputs.*require --build-crime"):
        build_snapshot(
            out_dir=tmp_path / "err3",
            stop_times_path=stop_times,
            osm_path=osm,
            crime_inputs=dummy_crime_inputs,
        )
    assert read_crime_bin(dummy_crime).served_hexes > 0


def test_build_snapshot_crime_covers_walk_cycle_and_bus_union(
    tmp_path: Path,
) -> None:
    """Verify --build-crime covers walk-only, cycle-only, and bus-only cells."""
    tfl_archive = _write_sample_tfl_archive_with_buses(tmp_path / "tfl_all.zip")
    osm = _write_sample_walk_and_cycle_osm(tmp_path / "walk_cycle.osm")

    walk_only_pt = (51.5345, -0.1238)
    cycle_only_pt = (51.5390, -0.1238)
    bus_only_pt = (51.5462, -0.0754)
    walk_only_hex = h3.str_to_int(h3.latlng_to_cell(*walk_only_pt, 9))
    cycle_only_hex = h3.str_to_int(h3.latlng_to_cell(*cycle_only_pt, 9))
    bus_only_hex = h3.str_to_int(h3.latlng_to_cell(*bus_only_pt, 9))
    assert len({walk_only_hex, cycle_only_hex, bus_only_hex}) == 3

    pop_csv = tmp_path / "ts001.csv"
    pop_csv.write_text(
        "date,geography,geography code,Residence type: Total; measures: Value\n"
        "2021,Camden 021A,E01000950,1500\n"
        "2021,Camden 021B,E01000951,1600\n"
        "2021,Hackney 010A,E01001750,1700\n",
        encoding="utf-8",
    )
    police_csv = tmp_path / "2026-10-metropolitan-street.csv"
    police_csv.write_text(
        "Crime ID,Month,Reported by,Falls within,Longitude,Latitude,"
        "Location,LSOA code,LSOA name,Crime type,Last outcome category,Context\n"
        "c1,2026-10,Metropolitan Police Service,Metropolitan Police Service,"
        f"{walk_only_pt[1]},{walk_only_pt[0]},St,E01000950,Camden 021A,Burglary,,\n"
        "c2,2026-10,Metropolitan Police Service,Metropolitan Police Service,"
        f"{cycle_only_pt[1]},{cycle_only_pt[0]},St,E01000951,Camden 021B,Robbery,,\n"
        "c3,2026-10,Metropolitan Police Service,Metropolitan Police Service,"
        f"{bus_only_pt[1]},{bus_only_pt[0]},St,"
        "E01001750,Hackney 010A,Vehicle crime,,\n",
        encoding="utf-8",
    )

    out_dir = tmp_path / "snap_all_modes_crime"
    result = build_snapshot(
        out_dir=out_dir,
        tfl_archive_path=tfl_archive,
        weekday=date(2027, 1, 19),
        saturday=date(2027, 1, 23),
        osm_path=osm,
        build_cycles=True,
        build_buses=True,
        build_crime=True,
        police_source=police_csv,
        population_source=pop_csv,
        snapshot_id="2027-01-19-all",
        built_at_utc=datetime(2027, 1, 19, 8, 0, tzinfo=UTC),
    )

    walks_hexes = set(read_walks_bin(out_dir / "h3_walks.bin").hex_h3_indices)
    cycles_hexes = set(read_walks_bin(out_dir / SNAPSHOT_CYCLES_FILE).hex_h3_indices)
    buses_hexes = set(
        read_walks_bin(out_dir / SNAPSHOT_BUSES_WALKS_FILE).hex_h3_indices
    )

    # Confirm fixture exercises walk-only, cycle-only, and bus-only cells.
    assert walk_only_hex in walks_hexes and walk_only_hex not in cycles_hexes
    assert cycle_only_hex in cycles_hexes and cycle_only_hex not in walks_hexes
    assert cycle_only_hex not in buses_hexes
    assert bus_only_hex in buses_hexes
    assert bus_only_hex not in walks_hexes and bus_only_hex not in cycles_hexes

    crime_table = read_crime_bin(out_dir / SNAPSHOT_CRIME_FILE)
    crime_hexes = set(crime_table.hex_h3_indices)
    expected_union = walks_hexes | cycles_hexes | buses_hexes
    assert crime_hexes == expected_union
    assert walk_only_hex in crime_hexes
    assert cycle_only_hex in crime_hexes
    assert bus_only_hex in crime_hexes
    by_hex = {cell: idx for idx, cell in enumerate(crime_table.hex_h3_indices)}
    assert crime_table.residential_rate_x10[by_hex[walk_only_hex]] > 0
    assert crime_table.residential_rate_x10[by_hex[cycle_only_hex]] > 0
    assert crime_table.residential_rate_x10[by_hex[bus_only_hex]] > 0
    assert result.crime_num_hexes == len(expected_union)


def test_cli_snapshot_build_catches_crime_http_and_runtime_errors(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Return exit code 1 on httpx.ReadTimeout or RuntimeError."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")

    def raise_timeout(**_kwargs: Any) -> Any:
        raise httpx.ReadTimeout("timed out fetching police archive")

    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    monkeypatch.setattr(snapshot, "build_crime_snapshot", raise_timeout)

    code = cli.main(
        [
            "snapshot",
            "build",
            "--stop-times",
            str(stop_times),
            "--osm",
            str(osm),
            "--build-crime",
            "--out-dir",
            str(tmp_path / "out_timeout"),
        ]
    )
    assert code == 1
    assert "error: timed out fetching police archive" in capsys.readouterr().err

    def raise_runtime(**_kwargs: Any) -> Any:
        raise RuntimeError("unexpected HTTP 503 reading ZIP tail")

    monkeypatch.setattr(snapshot, "build_crime_snapshot", raise_runtime)
    code2 = cli.main(
        [
            "snapshot",
            "build",
            "--stop-times",
            str(stop_times),
            "--osm",
            str(osm),
            "--build-crime",
            "--out-dir",
            str(tmp_path / "out_runtime"),
        ]
    )
    assert code2 == 1
    assert "error: unexpected HTTP 503 reading ZIP tail" in capsys.readouterr().err

    def raise_bad_zip(**_kwargs: Any) -> Any:
        raise zipfile.BadZipFile("Corrupt deflate stream")

    monkeypatch.setattr(snapshot, "build_crime_snapshot", raise_bad_zip)
    code3 = cli.main(
        [
            "snapshot",
            "build",
            "--stop-times",
            str(stop_times),
            "--osm",
            str(osm),
            "--build-crime",
            "--out-dir",
            str(tmp_path / "out_badzip"),
        ]
    )
    assert code3 == 1
    assert "error: Corrupt deflate stream" in capsys.readouterr().err

    # Corrupt local --tfl-archive also exits consistently with code 1.
    corrupt_tfl = tmp_path / "corrupt_tfl.zip"
    corrupt_tfl.write_bytes(b"not-a-valid-zip-archive")
    code4 = cli.main(
        [
            "snapshot",
            "build",
            "--tfl-archive",
            str(corrupt_tfl),
            "--weekday",
            "2026-12-28",
            "--saturday",
            "2027-01-02",
            "--osm",
            str(osm),
            "--out-dir",
            str(tmp_path / "out_corrupt_tfl"),
        ]
    )
    assert code4 == 1
    assert "error:" in capsys.readouterr().err


def test_build_snapshot_validates_local_crime_sources_upfront(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Reject missing local crime sources before running expensive stages."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    police_csv, pop_csv = _write_sample_crime_inputs(tmp_path)

    def fail_if_called(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("expensive stage should not execute")

    monkeypatch.setattr(snapshot, "build_timetable", fail_if_called)
    monkeypatch.setattr(snapshot, "build_walks", fail_if_called)

    # Missing local police source fails up front.
    with pytest.raises(ValueError, match="--police-source does not exist"):
        build_snapshot(
            out_dir=tmp_path / "out_missing_police",
            stop_times_path=stop_times,
            osm_path=osm,
            build_crime=True,
            police_source=tmp_path / "missing_police.zip",
            population_source=pop_csv,
        )

    # Missing local population source fails up front.
    with pytest.raises(ValueError, match="--population-source does not exist"):
        build_snapshot(
            out_dir=tmp_path / "out_missing_pop",
            stop_times_path=stop_times,
            osm_path=osm,
            build_crime=True,
            police_source=police_csv,
            population_source=tmp_path / "missing_pop.zip",
        )

    # Directory passed as local population source fails up front.
    pop_dir = tmp_path / "pop_dir"
    pop_dir.mkdir()
    with pytest.raises(ValueError, match="--population-source is a directory"):
        build_snapshot(
            out_dir=tmp_path / "out_dir_pop",
            stop_times_path=stop_times,
            osm_path=osm,
            build_crime=True,
            police_source=police_csv,
            population_source=pop_dir,
        )

    # Regular file passed as crime_cache_dir fails up front.
    cache_file = tmp_path / "crime_cache_file"
    cache_file.write_text("not-a-dir", encoding="utf-8")
    with pytest.raises(
        ValueError, match="--crime-cache-dir must be a directory, got file"
    ):
        build_snapshot(
            out_dir=tmp_path / "out_file_cache",
            stop_times_path=stop_times,
            osm_path=osm,
            build_crime=True,
            police_source=police_csv,
            population_source=pop_csv,
            crime_cache_dir=cache_file,
        )


def _write_sample_neighbourhood_inputs(
    tmp_path: Path,
) -> dict[str, Path]:
    """Write local ONSPD, Council Tax, Defra, and Ofcom CSV fixtures."""
    onspd_csv = tmp_path / "onspd.csv"
    onspd_csv.write_text(
        "pcds,lat,lon,lad25cd\n"
        "N1C 4AG,51.5308,-0.1238,E09000007\n"
        "EC1R 5DF,51.5200,-0.1050,E09000019\n"
        "E8 3RH,51.5450,-0.0550,E09000012\n",
        encoding="utf-8",
    )
    ct_csv = tmp_path / "council_tax.csv"
    ct_csv.write_text(
        "ONS Code,Authority,Band D\n"
        "E09000007,Camden,1975.50\n"
        "E09000019,Islington,1990.00\n"
        "E09000012,Hackney,1920.00\n",
        encoding="utf-8",
    )
    no2_csv = tmp_path / "no2.csv"
    no2_csv.write_text(
        "no22024,,,\n2024,,,\nannual mean,,,\nug m-3,,,\n,,,\n"
        "gridcode,x,y,no22024\n"
        "1,530500,183500,24.5\n"
        "2,531500,181500,26.1\n"
        "3,535000,184500,22.0\n",
        encoding="utf-8",
    )
    pm25_csv = tmp_path / "pm25.csv"
    pm25_csv.write_text(
        "pm252024g,,,\n2024,,,\nannual mean,,,\nug m-3,,,\n,,,\n"
        "gridcode,x,y,pm252024g\n"
        "1,530500,183500,9.4\n"
        "2,531500,181500,10.1\n"
        "3,535000,184500,8.8\n",
        encoding="utf-8",
    )
    bb_cov_csv = tmp_path / "ofcom_cov.csv"
    bb_cov_csv.write_text(
        f"postcode,{_OFCOM_SHARES}\n"
        "N1C 4AG,95.0,95.0,95.0\n"
        "EC1R 5DF,88.0,88.0,88.0\n"
        "E8 3RH,91.0,91.0,91.0\n",
        encoding="utf-8",
    )
    return {
        "onspd": onspd_csv,
        "council_tax": ct_csv,
        "no2": no2_csv,
        "pm25": pm25_csv,
        "bb_cov": bb_cov_csv,
    }


def test_build_snapshot_with_neighbourhood_build_prebuilt_and_publish(
    tmp_path: Path,
) -> None:
    """Bundle neighbourhood.bin from build or pre-built, validate, publish."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    nb_inputs = _write_sample_neighbourhood_inputs(tmp_path)

    built_dir = tmp_path / "snap_nb"
    result = build_snapshot(
        out_dir=built_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        build_neighbourhood=True,
        neighbourhood_onspd_path=nb_inputs["onspd"],
        neighbourhood_council_tax_source=nb_inputs["council_tax"],
        neighbourhood_no2_source=nb_inputs["no2"],
        neighbourhood_pm25_source=nb_inputs["pm25"],
        neighbourhood_broadband_coverage_source=nb_inputs["bb_cov"],
        snapshot_id="2026-12-28",
        built_at_utc=datetime(2026, 12, 28, 8, 0, tzinfo=UTC),
    )

    assert sorted(p.name for p in built_dir.iterdir()) == sorted(
        (*SNAPSHOT_FILES, SNAPSHOT_NEIGHBOURHOOD_FILE, SNAPSHOT_PLACES_FILE)
    )
    assert result.manifest.has_neighbourhood is True
    assert result.neighbourhood_num_hexes == result.walks_num_hexes
    assert result.neighbourhood_served_hexes > 0
    assert result.neighbourhood_borough_hexes > 0
    assert result.neighbourhood_council_tax_hexes > 0
    assert result.neighbourhood_broadband_hexes > 0
    assert result.neighbourhood_air_quality_hexes > 0
    assert "ONSPD" in result.manifest.sources["neighbourhood"]
    assert "MHCLG Council Tax" in result.manifest.sources["neighbourhood"]
    assert "Defra PCM" in result.manifest.sources["neighbourhood"]

    raw_manifest = json.loads((built_dir / "manifest.json").read_text(encoding="utf-8"))
    assert raw_manifest["hasNeighbourhood"] is True
    assert raw_manifest["placesSha256"] == (
        hashlib.sha256((built_dir / SNAPSHOT_PLACES_FILE).read_bytes()).hexdigest()
    )
    assert "neighbourhood" in raw_manifest["sources"]

    # Same-file overwrite guard rejects copying out_dir/neighbourhood.bin.
    with pytest.raises(ValueError, match="would overwrite input"):
        build_snapshot(
            out_dir=built_dir,
            stop_times_path=stop_times,
            osm_path=osm,
            neighbourhood_bin_path=built_dir / SNAPSHOT_NEIGHBOURHOOD_FILE,
            snapshot_id="2026-12-28",
        )

    # Do not claim sources for a pre-built file, which may predate the NHS list.
    unlabelled = build_snapshot(
        out_dir=tmp_path / "snap_unlabelled_nb",
        stop_times_path=stop_times,
        osm_path=osm,
        neighbourhood_bin_path=built_dir / SNAPSHOT_NEIGHBOURHOOD_FILE,
        snapshot_id="2026-12-28",
    )
    assert unlabelled.manifest.sources["neighbourhood"] == "local:neighbourhood.bin"

    # Pre-built neighbourhood.bin round-trips and keeps custom source label.
    prebuilt_dir = tmp_path / "snap_prebuilt_nb"
    copied = build_snapshot(
        out_dir=prebuilt_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        neighbourhood_bin_path=built_dir / SNAPSHOT_NEIGHBOURHOOD_FILE,
        sources={"neighbourhood": "custom:neighbourhood.bin"},
        snapshot_id="2026-12-28",
    )
    assert copied.manifest.has_neighbourhood is True
    assert copied.manifest.sources["neighbourhood"] == "custom:neighbourhood.bin"
    assert (prebuilt_dir / SNAPSHOT_NEIGHBOURHOOD_FILE).read_bytes() == (
        (built_dir / SNAPSHOT_NEIGHBOURHOOD_FILE).read_bytes()
    )
    # The matching places.bin beside it comes too.
    assert copied.manifest.places_sha256 == result.manifest.places_sha256
    assert (prebuilt_dir / SNAPSHOT_PLACES_FILE).read_bytes() == (
        (built_dir / SNAPSHOT_PLACES_FILE).read_bytes()
    )

    # Publish uploads neighbourhood.bin before manifest.json and deletes stale
    # neighbourhood.bin when a subsequent publish omits it.
    bucket = "commute-bucket"
    client = RecordingS3Client()
    store = R2Store(
        R2Config("https://example.r2.test", bucket, "id", "secret"),
        client=client,
    )
    publish_snapshot(
        snapshot_dir=built_dir,
        prefix="snapshots",
        update_latest=True,
        store=store,
    )
    expected_order = (
        *SNAPSHOT_BINARY_FILES,
        SNAPSHOT_NEIGHBOURHOOD_FILE,
        SNAPSHOT_PLACES_FILE,
        "manifest.json",
    )
    assert _original_keys(client) == [
        *(f"snapshots/2026-12-28/{f}" for f in expected_order),
        *(f"snapshots/latest/{f}" for f in expected_order),
    ]
    assert all(
        SNAPSHOT_NEIGHBOURHOOD_FILE not in key
        for batch in client.delete_log
        for key in batch
    )

    # places.bin is a gzip file itself, so it must not be packed or unpacked.
    for name in (SNAPSHOT_NEIGHBOURHOOD_FILE, SNAPSHOT_PLACES_FILE):
        copy = tmp_path / "copy" / name
        store.download_file(f"snapshots/latest/{name}", copy)
        assert copy.read_bytes() == (built_dir / name).read_bytes()
    assert (
        client.objects[(bucket, f"snapshots/latest/{SNAPSHOT_PLACES_FILE}")]
        == (built_dir / SNAPSHOT_PLACES_FILE).read_bytes()
    )

    # Rebuild without neighbourhood removes local file and stale R2 keys.
    rebuilt = build_snapshot(
        out_dir=built_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        snapshot_id="2026-12-28",
    )
    assert rebuilt.manifest.has_neighbourhood is False
    assert not (built_dir / SNAPSHOT_NEIGHBOURHOOD_FILE).exists()
    assert not (built_dir / SNAPSHOT_PLACES_FILE).exists()

    client.delete_log.clear()
    publish_snapshot(
        snapshot_dir=built_dir,
        prefix="snapshots",
        update_latest=True,
        store=store,
    )
    assert (
        bucket,
        f"snapshots/2026-12-28/{SNAPSHOT_NEIGHBOURHOOD_FILE}",
    ) not in client.objects
    assert (
        bucket,
        f"snapshots/latest/{SNAPSHOT_NEIGHBOURHOOD_FILE}",
    ) not in client.objects
    assert (bucket, f"snapshots/latest/{SNAPSHOT_PLACES_FILE}") not in client.objects


def test_places_file_must_match_its_neighbourhood_file(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Leave out a stale places.bin when copying, and refuse to publish one."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    shop = (
        '<node id="90" lat="51.5300" lon="-0.1250">'
        '<tag k="shop" v="supermarket"/><tag k="name" v="Lidl"/></node></osm>'
    )
    osm.write_text(osm.read_text(encoding="utf-8").replace("</osm>", shop))
    nb_inputs = _write_sample_neighbourhood_inputs(tmp_path)
    snap_dir = tmp_path / "snap"
    built = build_snapshot(
        out_dir=snap_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        build_neighbourhood=True,
        neighbourhood_no2_source=nb_inputs["no2"],
        neighbourhood_pm25_source=nb_inputs["pm25"],
        snapshot_id="2026-12-28",
    )
    assert built.manifest.places_sha256 is not None
    nb_path = snap_dir / SNAPSHOT_NEIGHBOURHOOD_FILE
    places_path = snap_dir / SNAPSHOT_PLACES_FILE
    manifest_path = snap_dir / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    def copy(name: str) -> SnapshotManifest:
        return build_snapshot(
            out_dir=tmp_path / name,
            stop_times_path=stop_times,
            osm_path=osm,
            neighbourhood_bin_path=nb_path,
            snapshot_id="2026-12-28",
        ).manifest

    # Change the names but no walking time, as when a school is renamed.
    places = parse_places(places_path.read_bytes(), nb_path.read_bytes())
    kinds = {
        name: [place._replace(name="New Name") for place in kind]
        for name, kind in places.kinds.items()
    }
    renamed = places._replace(kinds=kinds)
    places_path.write_bytes(serialize_places(renamed, nb_path.read_bytes()))
    with pytest.raises(ValueError, match="does not match manifest placesSha256"):
        publish_snapshot(snapshot_dir=snap_dir, dry_run=True)
    assert copy("renamed").places_sha256 is None
    assert "leaving out" in capsys.readouterr().err

    # An older manifest names no places.bin, so don't trust one beside it.
    del manifest["placesSha256"]
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    assert copy("older").places_sha256 is None
    # Without a manifest, only neighbourhood.bin can be checked.
    manifest_path.unlink()
    assert copy("no-manifest").places_sha256 == (
        hashlib.sha256(places_path.read_bytes()).hexdigest()
    )

    # Lose a place, so that the names no longer lead to the walking times.
    good = places_path.read_bytes()
    kinds["supermarket_walk_mins"].clear()
    bad = serialize_places(places._replace(kinds=kinds), nb_path.read_bytes())
    places_path.write_bytes(bad)
    manifest["placesSha256"] = hashlib.sha256(bad).hexdigest()
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    with pytest.raises(ValueError, match="another supermarket_walk_mins: 255"):
        validate_snapshot_dir(snap_dir)
    places_path.write_bytes(good)

    # Change neighbourhood.bin alone, as if it came from another build.
    manifest["placesSha256"] = hashlib.sha256(places_path.read_bytes()).hexdigest()
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    table = read_neighbourhood_bin(nb_path)
    nb_path.write_bytes(
        serialize_neighbourhood_binary(replace(table, noise_db=(1,) * table.num_hexes))
    )
    with pytest.raises(ValueError, match="different neighbourhood.bin"):
        validate_snapshot_dir(snap_dir)

    copied = copy("copied")
    assert copied.has_neighbourhood is True
    assert copied.places_sha256 is None
    assert not (tmp_path / "copied" / SNAPSHOT_PLACES_FILE).exists()
    assert "leaving out" in capsys.readouterr().err

    # The manifest must say whether the file is there.
    places_path.unlink()
    with pytest.raises(ValueError, match="presence does not match manifest"):
        validate_snapshot_dir(snap_dir)
    for bad in (True, None, "", "A" * 64, "0" * 63):
        with pytest.raises(ValueError, match="'placesSha256' must be"):
            parse_snapshot_manifest({**manifest, "placesSha256": bad})


def test_validate_snapshot_dir_neighbourhood_invariants_and_guards(
    tmp_path: Path,
) -> None:
    """Reject bad hasNeighbourhood, neighbourhood.bin, and CLI flag combos."""
    base_manifest = {
        "schemaVersion": 1,
        "snapshotId": "2026-12-28",
        "builtAtUtc": "2026-12-28T08:00:00Z",
        "modes": ["Tube"],
        "coverageNote": "Tube",
        "stations": 1,
        "hexes": 1,
        "delayProfiles": 0,
    }
    assert parse_snapshot_manifest(base_manifest).has_neighbourhood is False
    assert (
        parse_snapshot_manifest(
            {**base_manifest, "hasNeighbourhood": True}
        ).has_neighbourhood
        is True
    )
    with pytest.raises(ValueError, match="'hasNeighbourhood' must be a boolean"):
        parse_snapshot_manifest({**base_manifest, "hasNeighbourhood": "yes"})

    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    nb_inputs = _write_sample_neighbourhood_inputs(tmp_path)

    snap_dir = tmp_path / "snap_nb_val"
    build_snapshot(
        out_dir=snap_dir,
        stop_times_path=stop_times,
        osm_path=osm,
        build_neighbourhood=True,
        neighbourhood_onspd_path=nb_inputs["onspd"],
        neighbourhood_council_tax_source=nb_inputs["council_tax"],
        neighbourhood_no2_source=nb_inputs["no2"],
        neighbourhood_pm25_source=nb_inputs["pm25"],
        neighbourhood_broadband_coverage_source=nb_inputs["bb_cov"],
        snapshot_id="nb-val",
    )
    orig_nb = (snap_dir / SNAPSHOT_NEIGHBOURHOOD_FILE).read_bytes()
    orig_manifest = json.loads((snap_dir / "manifest.json").read_text(encoding="utf-8"))

    # Missing neighbourhood.bin when hasNeighbourhood is True.
    (snap_dir / SNAPSHOT_NEIGHBOURHOOD_FILE).unlink()
    with pytest.raises(ValueError, match="hasNeighbourhood is true"):
        validate_snapshot_dir(snap_dir)

    # Unexpected neighbourhood.bin when hasNeighbourhood is False.
    (snap_dir / SNAPSHOT_NEIGHBOURHOOD_FILE).write_bytes(orig_nb)
    no_nb_manifest = {k: v for k, v in orig_manifest.items() if k != "hasNeighbourhood"}
    (snap_dir / "manifest.json").write_text(
        json.dumps(no_nb_manifest), encoding="utf-8"
    )
    with pytest.raises(ValueError, match="Unexpected snapshot file neighbourhood.bin"):
        validate_snapshot_dir(snap_dir)

    # 0-hex neighbourhood.bin rejected when hasNeighbourhood is True.
    (snap_dir / "manifest.json").write_text(json.dumps(orig_manifest), encoding="utf-8")
    (snap_dir / SNAPSHOT_NEIGHBOURHOOD_FILE).write_bytes(
        serialize_neighbourhood_binary(NeighbourhoodTable.empty())
    )
    with pytest.raises(ValueError, match="contains 0 hexes"):
        validate_snapshot_dir(snap_dir)

    # All-no-data neighbourhood.bin (served_hexes == 0) fails validation.
    walk_hex = read_walks_bin(snap_dir / "h3_walks.bin").hex_h3_indices[0]
    (snap_dir / SNAPSHOT_NEIGHBOURHOOD_FILE).write_bytes(
        serialize_neighbourhood_binary(
            NeighbourhoodTable(
                hex_h3_indices=(walk_hex,),
                borough_name_idx=(0,),
                outcode_idx=(0,),
                council_tax_band_d_gbp=(0,),
                park_walk_mins=(NO_DATA_U8,),
                supermarket_walk_mins=(NO_DATA_U8,),
                gym_walk_mins=(NO_DATA_U8,),
                gigabit_pct=(NO_DATA_U8,),
                median_download_mbps=(0,),
                no2_ugm3_x10=(0,),
                pm25_ugm3_x10=(0,),
                string_table=("",),
            )
        )
    )
    with pytest.raises(ValueError, match="contains 0 served hexes"):
        validate_snapshot_dir(snap_dir)

    # Non-overlapping H3 cell rejected.
    far_hex = h3.str_to_int(h3.latlng_to_cell(55.9533, -3.1883, 9))
    (snap_dir / SNAPSHOT_NEIGHBOURHOOD_FILE).write_bytes(
        serialize_neighbourhood_binary(
            NeighbourhoodTable(
                hex_h3_indices=(far_hex,),
                borough_name_idx=(1,),
                outcode_idx=(0,),
                council_tax_band_d_gbp=(1975,),
                park_walk_mins=(NO_DATA_U8,),
                supermarket_walk_mins=(NO_DATA_U8,),
                gym_walk_mins=(NO_DATA_U8,),
                gigabit_pct=(NO_DATA_U8,),
                median_download_mbps=(0,),
                no2_ugm3_x10=(245,),
                pm25_ugm3_x10=(94,),
                string_table=("", "Camden"),
            )
        )
    )
    with pytest.raises(ValueError, match="no overlapping H3 cells"):
        validate_snapshot_dir(snap_dir)

    # Conflicting and misplaced build_snapshot option guards.
    dummy_nb = tmp_path / "dummy_nb.bin"
    dummy_nb.write_bytes(orig_nb)
    with pytest.raises(ValueError, match="--build-neighbourhood cannot be combined"):
        build_snapshot(
            out_dir=tmp_path / "conflict_nb",
            stop_times_path=stop_times,
            osm_path=osm,
            build_neighbourhood=True,
            neighbourhood_bin_path=dummy_nb,
        )
    with pytest.raises(ValueError, match="require --build-neighbourhood"):
        build_snapshot(
            out_dir=tmp_path / "no_build_nb",
            stop_times_path=stop_times,
            osm_path=osm,
            neighbourhood_no2_source=nb_inputs["no2"],
        )
    with pytest.raises(ValueError, match="--neighbourhood-onspd.*is required"):
        build_snapshot(
            out_dir=tmp_path / "no_onspd_nb",
            stop_times_path=stop_times,
            osm_path=osm,
            build_neighbourhood=True,
            neighbourhood_council_tax_source=nb_inputs["council_tax"],
            neighbourhood_no2_source=nb_inputs["no2"],
            neighbourhood_pm25_source=nb_inputs["pm25"],
        )
    assert read_neighbourhood_bin(dummy_nb).num_hexes > 0


def test_build_snapshot_neighbourhood_covers_walk_cycle_and_bus_union(
    tmp_path: Path,
) -> None:
    """Verify --build-neighbourhood covers walk, cycle, and bus hex union."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    nb_inputs = _write_sample_neighbourhood_inputs(tmp_path)

    walk_only_hex = h3.str_to_int(h3.latlng_to_cell(51.5308, -0.1238, 9))
    cycle_only_hex = h3.str_to_int(h3.latlng_to_cell(51.5200, -0.1050, 9))
    bus_only_hex = h3.str_to_int(h3.latlng_to_cell(51.5450, -0.0550, 9))

    walks_bin = tmp_path / "walks.bin"
    write_walks_bin(
        WalksTable(
            hex_h3_indices=(walk_only_hex,),
            station_edge_offsets=(0, 1, 1, 1, 1),
            edge_hex_ids=(0,),
            edge_walk_mins=(3,),
        ),
        walks_bin,
    )
    cycles_bin = tmp_path / "cycles.bin"
    write_walks_bin(
        WalksTable(
            hex_h3_indices=tuple(sorted((walk_only_hex, cycle_only_hex))),
            station_edge_offsets=(0, 2, 2, 2, 2),
            edge_hex_ids=(0, 1),
            edge_walk_mins=(2, 6),
        ),
        cycles_bin,
    )
    base_dir = tmp_path / "base_snap"
    build_snapshot(
        out_dir=base_dir,
        stop_times_path=stop_times,
        walks_bin_path=walks_bin,
        snapshot_id="base",
    )
    buses_walks_bin = tmp_path / "buses_walks.bin"
    write_walks_bin(
        WalksTable(
            hex_h3_indices=tuple(sorted((walk_only_hex, bus_only_hex))),
            station_edge_offsets=(0, 2, 2, 2, 2),
            edge_hex_ids=(0, 1),
            edge_walk_mins=(3, 4),
        ),
        buses_walks_bin,
    )

    out_dir = tmp_path / "snap_all_modes_nb"
    result = build_snapshot(
        out_dir=out_dir,
        stop_times_path=stop_times,
        walks_bin_path=walks_bin,
        cycles_bin_path=cycles_bin,
        buses_timetable_bin_path=base_dir / "timetable.bin",
        buses_walks_bin_path=buses_walks_bin,
        build_neighbourhood=True,
        neighbourhood_onspd_path=nb_inputs["onspd"],
        neighbourhood_council_tax_source=nb_inputs["council_tax"],
        neighbourhood_no2_source=nb_inputs["no2"],
        neighbourhood_pm25_source=nb_inputs["pm25"],
        neighbourhood_broadband_coverage_source=nb_inputs["bb_cov"],
        snapshot_id="2026-12-28",
    )

    nb_table = read_neighbourhood_bin(out_dir / SNAPSHOT_NEIGHBOURHOOD_FILE)
    expected_union = {walk_only_hex, cycle_only_hex, bus_only_hex}
    assert set(nb_table.hex_h3_indices) == expected_union
    assert result.neighbourhood_num_hexes == len(expected_union)
    assert result.neighbourhood_borough_hexes == 3
    assert result.neighbourhood_council_tax_hexes == 3
    assert result.neighbourhood_broadband_hexes == 3
    assert result.neighbourhood_air_quality_hexes == 3


def test_cli_snapshot_build_catches_neighbourhood_source_errors(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Ensure snapshot build CLI maps NeighbourhoodSourceError to exit 1."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")

    def raise_source_error(**_kwargs: Any) -> Any:
        raise NeighbourhoodSourceError("upstream Defra 503")

    monkeypatch.setattr(snapshot, "build_neighbourhood_snapshot", raise_source_error)
    code = cli.main(
        [
            "snapshot",
            "build",
            "--stop-times",
            str(stop_times),
            "--osm",
            str(osm),
            "--build-neighbourhood",
            "--out-dir",
            str(tmp_path / "out_nb_err"),
        ]
    )
    assert code == 1
    assert "upstream Defra 503" in capsys.readouterr().err


def test_build_snapshot_validates_local_neighbourhood_sources_upfront(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Reject missing local neighbourhood sources before expensive stages."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    nb_inputs = _write_sample_neighbourhood_inputs(tmp_path)

    def fail_if_called(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("expensive stage should not execute")

    monkeypatch.setattr(snapshot, "build_timetable", fail_if_called)
    monkeypatch.setattr(snapshot, "build_walks", fail_if_called)

    with pytest.raises(ValueError, match="--neighbourhood-ofsted-csv does not exist"):
        build_snapshot(
            out_dir=tmp_path / "out_missing_ofsted",
            stop_times_path=stop_times,
            osm_path=osm,
            build_neighbourhood=True,
            neighbourhood_ofsted_source=tmp_path / "missing_ofsted.csv",
            neighbourhood_no2_source=nb_inputs["no2"],
            neighbourhood_pm25_source=nb_inputs["pm25"],
        )
    with pytest.raises(ValueError, match="require --build-neighbourhood"):
        build_snapshot(
            out_dir=tmp_path / "out_ofsted_no_build",
            stop_times_path=stop_times,
            osm_path=osm,
            neighbourhood_ofsted_source=nb_inputs["no2"],
        )

    with pytest.raises(ValueError, match="--neighbourhood-no2-source does not exist"):
        build_snapshot(
            out_dir=tmp_path / "out_missing_no2",
            stop_times_path=stop_times,
            osm_path=osm,
            build_neighbourhood=True,
            neighbourhood_no2_source=tmp_path / "missing_no2.csv",
            neighbourhood_pm25_source=nb_inputs["pm25"],
        )

    cache_file = tmp_path / "nb_cache_file"
    cache_file.write_text("not-a-dir", encoding="utf-8")
    with pytest.raises(
        ValueError, match="--neighbourhood-cache-dir must be a directory, got file"
    ):
        build_snapshot(
            out_dir=tmp_path / "out_nb_file_cache",
            stop_times_path=stop_times,
            osm_path=osm,
            build_neighbourhood=True,
            neighbourhood_no2_source=nb_inputs["no2"],
            neighbourhood_pm25_source=nb_inputs["pm25"],
            neighbourhood_cache_dir=cache_file,
        )


def test_build_snapshot_reuses_postcodes_and_osm_and_overrides_nb_osm(
    tmp_path: Path,
) -> None:
    """Reuse --postcodes and --osm for neighbourhood and override OSM."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    nb_inputs = _write_sample_neighbourhood_inputs(tmp_path)

    # OSM extract with footways plus nearby supermarket and gym nodes.
    osm_with_amenities = tmp_path / "amenities.osm"
    osm_with_amenities.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<osm version="0.6">\n'
        '  <node id="1" lat="51.5308" lon="-0.1238"/>\n'
        '  <node id="2" lat="51.5322" lon="-0.1238"/>\n'
        '  <node id="3" lat="51.5282" lon="-0.1337"/>\n'
        '  <node id="4" lat="51.5295" lon="-0.1337"/>\n'
        '  <node id="101" lat="51.5309" lon="-0.1237">'
        '<tag k="shop" v="supermarket"/><tag k="brand" v="Aldi"/></node>\n'
        '  <node id="102" lat="51.5310" lon="-0.1236">'
        '<tag k="leisure" v="fitness_centre"/></node>\n'
        '  <way id="10"><nd ref="1"/><nd ref="2"/>'
        '<tag k="highway" v="footway"/></way>\n'
        '  <way id="11"><nd ref="3"/><nd ref="4"/>'
        '<tag k="highway" v="footway"/></way>\n'
        "</osm>\n",
        encoding="utf-8",
    )

    # Postcodes CSV carrying both LSOA (for rents) and LAD (for borough).
    postcodes_csv = tmp_path / "postcodes_with_lad.csv"
    postcodes_csv.write_text(
        "postcode,lat,lon,lsoa21cd,lad25cd\n"
        "N1C 4AG,51.5308,-0.1238,E01000950,E09000007\n",
        encoding="utf-8",
    )
    ons_rents_csv = tmp_path / "ons_rents.csv"
    ons_rents_csv.write_text(
        "lsoa21cd,median_rent_gbp\nE01000950,2400\n",
        encoding="utf-8",
    )

    reused = build_snapshot(
        out_dir=tmp_path / "snap_reuse",
        stop_times_path=stop_times,
        osm_path=osm_with_amenities,
        postcodes_path=postcodes_csv,
        ons_rents_path=ons_rents_csv,
        build_neighbourhood=True,
        neighbourhood_onspd_path=None,
        neighbourhood_osm_path=None,
        neighbourhood_council_tax_source=nb_inputs["council_tax"],
        neighbourhood_no2_source=nb_inputs["no2"],
        neighbourhood_pm25_source=nb_inputs["pm25"],
        neighbourhood_broadband_coverage_source=nb_inputs["bb_cov"],
        snapshot_id="nb-reuse",
    )
    assert reused.neighbourhood_borough_hexes > 0
    assert reused.neighbourhood_council_tax_hexes > 0
    assert reused.neighbourhood_supermarket_hexes > 0
    assert reused.neighbourhood_gym_hexes > 0
    assert "ONSPD" in reused.manifest.sources["neighbourhood"]
    assert "OSM" in reused.manifest.sources["neighbourhood"]

    # Explicit neighbourhood_osm_path overrides osm_path for amenities:
    # osm_path has a supermarket only, while neighbourhood_osm_path has a gym.
    osm_super_only = tmp_path / "super_only.osm"
    osm_super_only.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<osm version="0.6">\n'
        '  <node id="1" lat="51.5308" lon="-0.1238"/>\n'
        '  <node id="2" lat="51.5322" lon="-0.1238"/>\n'
        '  <node id="101" lat="51.5309" lon="-0.1237">'
        '<tag k="shop" v="supermarket"/><tag k="brand" v="Aldi"/></node>\n'
        '  <way id="10"><nd ref="1"/><nd ref="2"/>'
        '<tag k="highway" v="footway"/></way>\n'
        "</osm>\n",
        encoding="utf-8",
    )
    nb_osm_gym_only = tmp_path / "gym_only.osm"
    nb_osm_gym_only.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<osm version="0.6">\n'
        '  <node id="201" lat="51.5310" lon="-0.1236">'
        '<tag k="leisure" v="fitness_centre"/></node>\n'
        "</osm>\n",
        encoding="utf-8",
    )

    overridden = build_snapshot(
        out_dir=tmp_path / "snap_nb_osm_override",
        stop_times_path=stop_times,
        osm_path=osm_super_only,
        build_neighbourhood=True,
        neighbourhood_onspd_path=nb_inputs["onspd"],
        neighbourhood_osm_path=nb_osm_gym_only,
        neighbourhood_council_tax_source=nb_inputs["council_tax"],
        neighbourhood_no2_source=nb_inputs["no2"],
        neighbourhood_pm25_source=nb_inputs["pm25"],
        neighbourhood_broadband_coverage_source=nb_inputs["bb_cov"],
        snapshot_id="nb-override",
    )
    assert overridden.neighbourhood_gym_hexes > 0
    assert overridden.neighbourhood_supermarket_hexes == 0
    assert "OSM" in overridden.manifest.sources["neighbourhood"]


def test_build_snapshot_multi_osm_warns_without_neighbourhood_osm(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Warn to stderr when multiple --osm extracts omit --neighbourhood-osm."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    nb_inputs = _write_sample_neighbourhood_inputs(tmp_path)
    osm_first = _write_sample_osm(tmp_path / "first.osm")
    osm_second = tmp_path / "second.osm"
    osm_second.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<osm version="0.6">\n'
        '  <node id="901" lat="51.5310" lon="-0.1236">'
        '<tag k="leisure" v="fitness_centre"/></node>\n'
        "</osm>\n",
        encoding="utf-8",
    )

    result = build_snapshot(
        out_dir=tmp_path / "snap_multi_osm_nb",
        stop_times_path=stop_times,
        osm_path=(osm_first, osm_second),
        build_neighbourhood=True,
        neighbourhood_onspd_path=nb_inputs["onspd"],
        neighbourhood_council_tax_source=nb_inputs["council_tax"],
        neighbourhood_no2_source=nb_inputs["no2"],
        neighbourhood_pm25_source=nb_inputs["pm25"],
        neighbourhood_broadband_coverage_source=nb_inputs["bb_cov"],
        snapshot_id="multi-osm-nb",
    )
    err = capsys.readouterr().err
    assert "2 --osm extracts provided without --neighbourhood-osm" in err
    assert "first.osm" in err
    assert result.neighbourhood_gym_hexes == 0


def test_build_snapshot_warns_when_neighbourhood_onspd_omitted(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Warn to stderr naming skipped ONSPD layers when ONSPD is omitted."""
    stop_times = _write_sample_stop_times(tmp_path / "stop_times.parquet")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    nb_inputs = _write_sample_neighbourhood_inputs(tmp_path)

    result = build_snapshot(
        out_dir=tmp_path / "snap_nb_no_onspd",
        stop_times_path=stop_times,
        osm_path=osm,
        build_neighbourhood=True,
        neighbourhood_onspd_path=None,
        neighbourhood_no2_source=nb_inputs["no2"],
        neighbourhood_pm25_source=nb_inputs["pm25"],
        snapshot_id="nb-no-onspd",
    )
    err = capsys.readouterr().err
    assert "warning:" in err
    for layer in ("borough", "outcode", "council tax", "broadband"):
        assert layer in err
    assert result.manifest.has_neighbourhood is True
    assert result.neighbourhood_borough_hexes == 0
    assert result.neighbourhood_council_tax_hexes == 0
    assert result.neighbourhood_broadband_hexes == 0
    assert result.neighbourhood_air_quality_hexes > 0


def test_build_snapshot_reuses_single_walk_graph_across_timetable_walks_and_buses(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Parse the pedestrian OSM graph once and share it across all three stages."""
    tfl_archive = _write_sample_tfl_archive_with_buses(tmp_path / "tfl_all.zip")
    osm = _write_sample_osm(tmp_path / "mini.osm")
    ejt = _write_sample_ejt(tmp_path / "ejt.csv")

    extract_calls: list[str] = []
    stage_order: list[str] = []
    seen_graphs: dict[str, Any] = {}
    real_extract = walks.extract_walk_graph
    real_build_timetable = snapshot.build_timetable
    real_build_walks = snapshot.build_walks
    real_build_buses = snapshot.build_buses_snapshot

    def counting_extract(*args: Any, **kwargs: Any) -> Any:
        mode = kwargs.get("access_mode", walks.DEFAULT_ACCESS_MODE)
        extract_calls.append(mode)
        return real_extract(*args, **kwargs)

    def spy_timetable(*args: Any, **kwargs: Any) -> Any:
        stage_order.append("timetable")
        seen_graphs["timetable"] = kwargs.get("walk_graph")
        return real_build_timetable(*args, **kwargs)

    def spy_walks(*args: Any, **kwargs: Any) -> Any:
        mode = kwargs.get("access_mode", walks.DEFAULT_ACCESS_MODE)
        stage_order.append(f"walks:{mode}")
        seen_graphs[f"walks:{mode}"] = kwargs.get("walk_graph")
        return real_build_walks(*args, **kwargs)

    def spy_buses(*args: Any, **kwargs: Any) -> Any:
        stage_order.append("buses")
        seen_graphs["buses"] = kwargs.get("walk_graph")
        return real_build_buses(*args, **kwargs)

    monkeypatch.setattr(walks, "extract_walk_graph", counting_extract)
    monkeypatch.setattr(snapshot, "extract_walk_graph", counting_extract)
    monkeypatch.setattr(buses, "extract_walk_graph", counting_extract)
    monkeypatch.setattr(snapshot, "build_timetable", spy_timetable)
    monkeypatch.setattr(snapshot, "build_walks", spy_walks)
    monkeypatch.setattr(snapshot, "build_buses_snapshot", spy_buses)

    result = build_snapshot(
        out_dir=tmp_path / "snap_shared_graph",
        tfl_archive_path=tfl_archive,
        weekday=date(2027, 1, 19),
        saturday=date(2027, 1, 23),
        ejt_path=ejt,
        osm_path=osm,
        build_buses=True,
        build_cycles=True,
        snapshot_id="shared-graph-v1",
        built_at_utc=datetime(2027, 1, 19, 8, 0, tzinfo=UTC),
    )

    assert result.manifest.has_buses is True
    assert result.manifest.has_cycles is True
    # Only one pedestrian OSM parse runs across timetable, walks, and buses;
    # cycles performs its own separate cycle-mode parse afterwards.
    assert extract_calls == ["walk", "cycle"]
    assert stage_order == ["timetable", "walks:walk", "buses", "walks:cycle"]
    shared = seen_graphs["timetable"]
    assert shared is not None
    assert seen_graphs["walks:walk"] is shared
    assert seen_graphs["buses"] is shared
    assert seen_graphs["walks:cycle"] is None
