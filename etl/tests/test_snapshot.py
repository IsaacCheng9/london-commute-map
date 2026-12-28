"""Unit and end-to-end tests for commute_etl.snapshot."""

import hashlib
import json
import struct
from collections.abc import Mapping
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

import h3
import polars as pl
import pytest

from commute_etl import snapshot
from commute_etl.delays import parse_delays_binary
from commute_etl.r2 import R2Config, R2Store
from commute_etl.rents import RENTS_SCHEMA, read_rents_bin, write_rents_bin
from commute_etl.snapshot import (
    BINARY_CONTENT_TYPE,
    IMMUTABLE_CACHE_CONTROL,
    LATEST_CACHE_CONTROL,
    MANIFEST_CONTENT_TYPE,
    SNAPSHOT_BINARY_FILES,
    SNAPSHOT_FILES,
    build_snapshot,
    parse_snapshot_manifest,
    parse_timetable_binary,
    publish_snapshot,
    validate_snapshot_dir,
    validate_snapshot_id,
)
from commute_etl.transxchange import STOP_TIMES_SCHEMA
from commute_etl.walks import WalksTable, read_walks_bin, write_walks_bin


class RecordingS3Client:
    """In-memory S3 client double recording upload order and ExtraArgs."""

    def __init__(self, *, head_overrides: dict[str, int] | None = None) -> None:
        self.objects: dict[tuple[str, str], bytes] = {}
        self.upload_log: list[tuple[str, dict[str, Any] | None]] = []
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
        self.upload_log.append(
            (Key, dict(ExtraArgs) if ExtraArgs is not None else None)
        )

    def download_file(self, Bucket: str, Key: str, Filename: str) -> None:
        """Write stored bytes to Filename."""
        Path(Filename).write_bytes(self.objects[(Bucket, Key)])

    def list_objects_v2(self, **kwargs: Any) -> Mapping[str, Any]:
        """Return empty listing."""
        return {"Contents": [], "IsTruncated": False}

    def head_object(self, *, Bucket: str, Key: str) -> Mapping[str, Any]:
        """Return overridden or actual ContentLength."""
        if Key in self.head_overrides:
            return {"ContentLength": self.head_overrides[Key]}
        return {"ContentLength": len(self.objects[(Bucket, Key)])}

    def delete_objects(
        self, *, Bucket: str, Delete: Mapping[str, Any]
    ) -> Mapping[str, Any]:
        """No-op delete."""
        return {}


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
    assert parse_delays_binary((out_dir / "delays.bin").read_bytes()).num_profiles == 0
    assert read_rents_bin(out_dir / "rents.bin").height == 0

    raw_manifest = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
    assert raw_manifest == {
        "schemaVersion": 1,
        "snapshotId": "2026-12-28",
        "builtAtUtc": "2026-12-28T23:00:00Z",
        "modes": ["Tube", "DLR"],
        "coverageNote": (
            "Tube & DLR timetables (weekday morning, evening & late Saturday)"
        ),
        "stations": 4,
        "hexes": result.walks_num_hexes,
        "delayProfiles": 0,
    }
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

    # Verify rents.bin was filtered strictly to hexes present in h3_walks.bin.
    walks_hexes = set(read_walks_bin(out_dir / "h3_walks.bin").hex_h3_indices)
    rents_df = read_rents_bin(out_dir / "rents.bin")
    assert rents_df.height == 2
    assert set(rents_df["hex_h3"].to_list()).issubset(walks_hexes)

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
                "median_price_k_gbp": [650],
            },
            schema=RENTS_SCHEMA,
        ),
        rents_bin,
    )

    out_dir = tmp_path / "out_prebuilt"
    result = build_snapshot(
        out_dir=out_dir,
        stop_times_path=stop_times,
        walks_bin_path=walks_bin,
        rents_bin_path=rents_bin,
        snapshot_id="prebuilt-v1",
    )

    assert result.manifest.stations == 4
    assert result.manifest.hexes == 1
    assert result.rents_num_hexes == 1
    assert (out_dir / "h3_walks.bin").read_bytes() == walks_bin.read_bytes()
    assert (out_dir / "rents.bin").read_bytes() == rents_bin.read_bytes()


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

    def fake_build_tfl_stop_times(
        archive: Path, *, weekday: date, saturday: date
    ) -> pl.DataFrame:
        recorded["archive"] = archive
        recorded["weekday"] = weekday
        recorded["saturday"] = saturday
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

    with pytest.raises(ValueError, match="--stop-times or --tfl-archive"):
        build_snapshot(out_dir=tmp_path / "o1", osm_path=osm)

    with pytest.raises(ValueError, match="--stop-times or --tfl-archive"):
        build_snapshot(
            out_dir=tmp_path / "o2",
            stop_times_path=stop_times,
            tfl_archive_path=archive,
            osm_path=osm,
        )

    with pytest.raises(ValueError, match="--weekday and --saturday"):
        build_snapshot(
            out_dir=tmp_path / "o3",
            tfl_archive_path=archive,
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
    assert len(result.uploads) == 10

    expected_keys = [
        *(f"snapshots/2026-12-28/{name}" for name in SNAPSHOT_BINARY_FILES),
        "snapshots/2026-12-28/manifest.json",
        *(f"snapshots/latest/{name}" for name in SNAPSHOT_BINARY_FILES),
        "snapshots/latest/manifest.json",
    ]
    assert [key for key, _ in client.upload_log] == expected_keys

    # Verify headers for immutable versioned objects.
    for key, extra in client.upload_log[:4]:
        assert key.endswith(".bin")
        assert extra == {
            "ContentType": BINARY_CONTENT_TYPE,
            "CacheControl": IMMUTABLE_CACHE_CONTROL,
        }
    assert client.upload_log[4][1] == {
        "ContentType": MANIFEST_CONTENT_TYPE,
        "CacheControl": IMMUTABLE_CACHE_CONTROL,
    }

    # Verify headers for mutable latest/ objects.
    for key, extra in client.upload_log[5:9]:
        assert key.endswith(".bin")
        assert extra == {
            "ContentType": BINARY_CONTENT_TYPE,
            "CacheControl": LATEST_CACHE_CONTROL,
        }
    assert client.upload_log[9][1] == {
        "ContentType": MANIFEST_CONTENT_TYPE,
        "CacheControl": LATEST_CACHE_CONTROL,
    }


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
    assert len(result.uploads) == 10
    assert result.uploads[0].key == "snapshots/2026-12-28/timetable.bin"
    assert result.uploads[0].cache_control == IMMUTABLE_CACHE_CONTROL
    assert result.uploads[-1].key == "snapshots/latest/manifest.json"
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
