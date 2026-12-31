"""Unit tests for commute_etl.tfl."""

import json
import os
from collections.abc import Callable, Mapping
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

import polars as pl
import pytest

from commute_etl import tfl
from commute_etl.r2 import R2Config, R2Store
from commute_etl.tfl import (
    ARRIVAL_SCHEMA,
    STATUS_SCHEMA,
    TFL_MODES,
    _write_parquet_atomic,
    compact_day,
    compact_finished_days,
    delete_old_recordings,
    parse_arrivals,
    parse_line_statuses,
)


class InMemoryS3Client:
    """In-memory S3 client for testing R2 uploads and compaction."""

    def __init__(
        self,
        *,
        fail_upload_keys: set[str] | None = None,
        fail_head_keys: set[str] | None = None,
        head_size_override: dict[str, int] | None = None,
    ) -> None:
        self.objects: dict[tuple[str, str], bytes] = {}
        self.fail_upload_keys = fail_upload_keys or set()
        self.fail_head_keys = fail_head_keys or set()
        self.head_size_override = head_size_override or {}
        self.deleted_keys: list[str] = []

    def upload_file(self, Filename: str, Bucket: str, Key: str) -> None:
        """Store uploaded bytes unless configured to fail."""
        if Key in self.fail_upload_keys:
            raise RuntimeError(f"Simulated upload failure for {Key}")
        self.objects[(Bucket, Key)] = Path(Filename).read_bytes()

    def download_file(self, Bucket: str, Key: str, Filename: str) -> None:
        """Write stored bytes to Filename."""
        Path(Filename).write_bytes(self.objects[(Bucket, Key)])

    def list_objects_v2(self, **kwargs: Any) -> Mapping[str, Any]:
        """List matching keys from memory."""
        bucket = kwargs["Bucket"]
        prefix = kwargs["Prefix"]
        matching = sorted(
            key
            for obj_bucket, key in self.objects
            if obj_bucket == bucket and key.startswith(prefix)
        )
        return {
            "Contents": [{"Key": key} for key in matching],
            "IsTruncated": False,
        }

    def head_object(self, *, Bucket: str, Key: str) -> Mapping[str, Any]:
        """Return object size or raise simulated failure."""
        if Key in self.fail_head_keys:
            raise RuntimeError(f"Simulated head failure for {Key}")
        if Key in self.head_size_override:
            return {"ContentLength": self.head_size_override[Key]}
        return {"ContentLength": len(self.objects[(Bucket, Key)])}

    def delete_objects(
        self,
        *,
        Bucket: str,
        Delete: Mapping[str, Any],
    ) -> Mapping[str, Any]:
        """Delete objects and record deleted keys."""
        for item in Delete["Objects"]:
            key = item["Key"]
            self.deleted_keys.append(key)
            self.objects.pop((Bucket, key), None)
        return {}


def _make_store(
    client: InMemoryS3Client | None = None,
) -> tuple[R2Store, InMemoryS3Client]:
    """Build an R2Store backed by an InMemoryS3Client."""
    s3 = client if client is not None else InMemoryS3Client()
    config = R2Config(
        endpoint_url="https://example.r2.test",
        bucket="commute-test",
        access_key_id="id",
        secret_access_key="secret",
    )
    return R2Store(config, client=s3), s3


BUCKET = "commute-test"
MONDAY = date(2027, 1, 4)
TUESDAY = date(2027, 1, 5)
# Stand in for the 420 minutes of a real day, to keep these tests quick.
COMMUTE = [f"07{minute:02}" for minute in range(20)]


@pytest.fixture(autouse=True)
def short_day(monkeypatch: pytest.MonkeyPatch) -> None:
    """Expect as many recordings as COMMUTE has minutes."""
    assert (tfl._EXPECTED_RECORDINGS, tfl._MIN_RECORDINGS) == (420, 315)
    monkeypatch.setattr(tfl, "_EXPECTED_RECORDINGS", 20)
    monkeypatch.setattr(tfl, "_MIN_RECORDINGS", 15)


def _save_answers(
    s3: InMemoryS3Client,
    day: date,
    times: list[str],
    modes: tuple[str, ...] = TFL_MODES,
) -> None:
    """Store what the Worker in recorder/ saves at each UTC time (HHMM)."""
    for time in times:
        made_at = f"{day}T{time[:2]}:{time[2:]}:00Z"
        lines = [
            {
                "id": mode,
                "name": mode,
                "modeName": mode,
                "lineStatuses": [
                    {"statusSeverity": 10, "statusSeverityDescription": "Good Service"}
                ],
            }
            for mode in modes
        ]
        statuses_key = f"tfl/raw/statuses/dt={day}/{time}.json"
        s3.objects[(BUCKET, statuses_key)] = json.dumps(lines).encode()
        for mode in modes:
            train = {
                "naptanId": "940GZZLUKSX",
                "lineId": mode,
                "modeName": mode,
                "vehicleId": "234",
                "platformName": "Platform 4",
                "destinationNaptanId": "940GZZLUBXN",
                "expectedArrival": f"{day}T23:00:00Z",
                "timestamp": made_at,
            }
            key = f"tfl/raw/arrivals/dt={day}/{time}-{mode}.json"
            s3.objects[(BUCKET, key)] = json.dumps([train]).encode()


def _raw_keys(s3: InMemoryS3Client) -> list[str]:
    """List the saved answers still in the bucket."""
    return [key for _, key in s3.objects if key.startswith("tfl/raw/")]


def _read_daily(
    s3: InMemoryS3Client, tmp_path: Path, dataset: str, day: date
) -> pl.DataFrame:
    """Read a daily file back from the bucket."""
    path = tmp_path / "read_back.parquet"
    key = f"tfl/recordings/{dataset}/dt={day}/data.parquet"
    path.write_bytes(s3.objects[(BUCKET, key)])
    return pl.read_parquet(path)


def test_parse_line_statuses_flattens_and_handles_missing_fields() -> None:
    """Flatten lineStatuses rows and safely ignore empty status arrays."""
    polled_at = datetime(2026, 4, 1, 8, 30, 0, tzinfo=UTC)
    payload = [
        {
            "id": "victoria",
            "name": "Victoria",
            "modeName": "tube",
            "lineStatuses": [
                {
                    "statusSeverity": 10,
                    "statusSeverityDescription": "Good Service",
                },
                {
                    "statusSeverity": 6,
                    "statusSeverityDescription": "Severe Delays",
                    "reason": "Signal failure at Brixton.",
                },
            ],
        },
        {
            "id": "dlr",
            "name": "DLR",
            "modeName": "dlr",
            "lineStatuses": [],
        },
        {
            "id": "elizabeth",
            "name": "Elizabeth line",
            "modeName": "elizabeth-line",
        },
    ]

    df = parse_line_statuses(payload, polled_at)

    assert df.schema == STATUS_SCHEMA
    assert df.height == 2
    rows = df.to_dicts()
    assert rows[0] == {
        "polled_at_utc": polled_at,
        "line_id": "victoria",
        "line_name": "Victoria",
        "mode_name": "tube",
        "severity_code": 10,
        "severity_desc": "Good Service",
        "reason": None,
    }
    assert rows[1]["severity_code"] == 6
    assert rows[1]["reason"] == "Signal failure at Brixton."


def test_parse_line_statuses_empty_payload_preserves_schema() -> None:
    """Return an empty DataFrame with exact STATUS_SCHEMA on empty payloads."""
    df = parse_line_statuses([], datetime(2026, 4, 1, 8, 0, 0, tzinfo=UTC))

    assert df.height == 0
    assert df.schema == STATUS_SCHEMA


def test_parse_line_statuses_skips_non_mapping_entries() -> None:
    """Ignore non-mapping top-level items alongside valid line status rows."""
    polled_at = datetime(2026, 4, 1, 8, 15, 0, tzinfo=UTC)
    payload: Any = [
        None,
        "unexpected-string",
        42,
        {
            "id": "victoria",
            "name": "Victoria",
            "modeName": "tube",
            "lineStatuses": [
                {
                    "statusSeverity": 10,
                    "statusSeverityDescription": "Good Service",
                }
            ],
        },
    ]

    df = parse_line_statuses(payload, polled_at)

    assert df.schema == STATUS_SCHEMA
    assert df.height == 1
    assert df.to_dicts()[0]["line_id"] == "victoria"


def test_parse_arrivals_handles_normal_and_missing_fields() -> None:
    """Parse normal arrivals, missing optionals, and invalid timestamps."""
    polled_at = datetime(2026, 4, 1, 8, 30, 0, tzinfo=UTC)
    payload = [
        {
            "naptanId": "940GZZLUKSX",
            "lineId": "victoria",
            "modeName": "tube",
            "direction": "inbound",
            "destinationNaptanId": "940GZZLUBXN",
            "destinationName": "Brixton Underground Station",
            "platformName": "Southbound - Platform 4",
            "vehicleId": "234",
            "expectedArrival": "2026-04-01T08:33:15.1234567Z",
            "timestamp": "2026-04-01T08:30:00.1Z",
        },
        {
            "lineId": "northern",
            "modeName": "tube",
            "expectedArrival": "not-a-timestamp",
            "timestamp": "2026-04-01T08:30:00Z",
        },
        {
            "lineId": "piccadilly",
            "modeName": "tube",
            "expectedArrival": "2026-04-01T08:33:15Z",
        },
    ]

    df = parse_arrivals(payload, polled_at)

    assert df.schema == ARRIVAL_SCHEMA
    assert df.height == 3
    rows = df.to_dicts()
    assert rows[0]["stop_point_id"] == "940GZZLUKSX"
    assert rows[0]["line_id"] == "victoria"
    assert rows[0]["destination_naptan_id"] == "940GZZLUBXN"
    assert rows[0]["expected_arrival_utc"] == datetime(
        2026, 4, 1, 8, 33, 15, 123456, tzinfo=UTC
    )
    assert rows[0]["time_to_station_s"] == 195

    assert rows[1]["direction"] is None
    assert rows[1]["destination_name"] is None
    assert rows[1]["expected_arrival_utc"] is None
    assert rows[1]["time_to_station_s"] is None

    assert rows[2]["time_to_station_s"] is None


def test_parse_arrivals_empty_payload_preserves_schema() -> None:
    """Return an empty DataFrame with ARRIVAL_SCHEMA on empty payloads."""
    df = parse_arrivals([], datetime(2026, 4, 1, 8, 0, 0, tzinfo=UTC))

    assert df.height == 0
    assert df.schema == ARRIVAL_SCHEMA


def test_write_parquet_atomic_removes_tmp_file_on_replace_failure(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Delete the temporary Parquet file when os.replace fails."""
    target = tmp_path / "raw" / "statuses" / "090000.parquet"
    df = pl.DataFrame(schema=STATUS_SCHEMA)

    def fail_replace(src: Any, dst: Any) -> None:
        raise OSError("Simulated replace failure")

    monkeypatch.setattr(os, "replace", fail_replace)

    with pytest.raises(OSError, match="Simulated replace failure"):
        _write_parquet_atomic(df, target)

    assert not target.exists()
    assert list(target.parent.glob("*.tmp")) == []


def test_compact_day_reads_back_saved_answers_and_deletes_them(
    tmp_path: Path,
) -> None:
    """Keep every train and status in the daily files, and then the answers go."""
    store, s3 = _make_store()
    _save_answers(s3, MONDAY, COMMUTE)
    s3.objects[(BUCKET, "tfl/daily/arrivals/dt=2026-12-29/data.parquet")] = b"old"

    assert compact_day(MONDAY, store) == []

    assert _raw_keys(s3) == []
    arrivals = _read_daily(s3, tmp_path, "arrivals", MONDAY)
    assert arrivals.schema == ARRIVAL_SCHEMA
    assert arrivals.height == 20 * 4
    assert arrivals.filter(
        (pl.col("line_id") == "tube")
        & (pl.col("polled_at_utc") == datetime(2027, 1, 4, 7, 10, tzinfo=UTC))
    ).to_dicts() == [
        {
            "polled_at_utc": datetime(2027, 1, 4, 7, 10, tzinfo=UTC),
            "stop_point_id": "940GZZLUKSX",
            "line_id": "tube",
            "mode_name": "tube",
            "direction": None,
            "destination_naptan_id": "940GZZLUBXN",
            "destination_name": None,
            "platform_name": "Platform 4",
            "vehicle_id": "234",
            "expected_arrival_utc": datetime(2027, 1, 4, 23, 0, tzinfo=UTC),
            "time_to_station_s": 57000,
        }
    ]
    assert _read_daily(s3, tmp_path, "statuses", MONDAY).height == 20 * 4
    # The weekly map refresh reads tfl/daily/, so nothing new may go there.
    assert [key for _, key in s3.objects if key.startswith("tfl/daily/")] == [
        "tfl/daily/arrivals/dt=2026-12-29/data.parquet"
    ]


def test_compact_day_adds_late_answers_to_an_earlier_daily_file(
    tmp_path: Path,
) -> None:
    """Merge without losing or repeating rows when a day is compacted twice."""
    store, s3 = _make_store()
    _save_answers(s3, MONDAY, COMMUTE[:18])
    assert compact_day(MONDAY, store) == []
    _save_answers(s3, MONDAY, COMMUTE[15:])
    assert compact_day(MONDAY, store) == []

    assert _read_daily(s3, tmp_path, "arrivals", MONDAY).height == 20 * 4


def test_compact_day_never_shrinks_the_daily_file_of_an_overlapping_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Stop when another run compacts the day between this run's requests."""
    store, s3 = _make_store()
    other_store, _ = _make_store(s3)
    _save_answers(s3, MONDAY, COMMUTE)
    list_keys = store.list_keys
    calls: list[str] = []

    def list_while_the_other_run_works(prefix: str) -> list[str]:
        keys = list_keys(prefix)
        calls.append(prefix)
        if len(calls) == 1:
            late_key = "tfl/raw/statuses/dt=2027-01-04/0719.json"
            late = s3.objects[(BUCKET, late_key)]
            assert compact_day(MONDAY, other_store) == []
            # The other run has not deleted this one yet.
            s3.objects[(BUCKET, late_key)] = late
        return keys

    monkeypatch.setattr(store, "list_keys", list_while_the_other_run_works)

    with pytest.raises(KeyError, match="0700"):
        compact_day(MONDAY, store)

    assert _read_daily(s3, tmp_path, "statuses", MONDAY).height == 20 * 4


def test_compact_day_reads_parquet_from_the_old_workflow(tmp_path: Path) -> None:
    """Read recordings that the GitHub workflow left behind."""
    store, s3 = _make_store()
    row = {"polled_at_utc": datetime(2027, 1, 4, 7, 7, 12, tzinfo=UTC)}
    old = pl.DataFrame([row], schema=ARRIVAL_SCHEMA).with_columns(
        hub_key=pl.lit("victoria")
    )
    old.write_parquet(tmp_path / "old.parquet")
    old_key = "tfl/raw/arrivals/dt=2027-01-04/070712.parquet"
    s3.objects[(BUCKET, old_key)] = (tmp_path / "old.parquet").read_bytes()

    compact_day(MONDAY, store)

    assert _raw_keys(s3) == []
    arrivals = _read_daily(s3, tmp_path, "arrivals", MONDAY)
    assert arrivals["polled_at_utc"].to_list() == [row["polled_at_utc"]]


@pytest.mark.parametrize(
    ("client_factory", "error_pattern"),
    [
        (
            lambda key: InMemoryS3Client(fail_upload_keys={key}),
            "Simulated upload failure",
        ),
        (
            lambda key: InMemoryS3Client(fail_head_keys={key}),
            "Simulated head failure",
        ),
        (
            lambda key: InMemoryS3Client(head_size_override={key: 9}),
            "did not upload in full",
        ),
    ],
)
def test_compact_day_deletes_nothing_until_the_daily_file_is_verified(
    client_factory: Callable[[str], InMemoryS3Client],
    error_pattern: str,
) -> None:
    """Keep every answer when the upload or its check fails."""
    s3 = client_factory("tfl/recordings/statuses/dt=2027-01-04/data.parquet")
    store, _ = _make_store(s3)
    _save_answers(s3, MONDAY, COMMUTE)
    before = _raw_keys(s3)

    with pytest.raises(RuntimeError, match=error_pattern):
        compact_day(MONDAY, store)

    assert s3.deleted_keys == []
    assert _raw_keys(s3) == before


@pytest.mark.parametrize("content", [b"<html>busy</html>", b'{"message": "busy"}'])
def test_compact_day_keeps_and_reports_an_answer_it_cannot_read(
    content: bytes,
) -> None:
    """Save the other answers, and leave the odd one for the owner."""
    store, s3 = _make_store()
    _save_answers(s3, MONDAY, COMMUTE)
    bad_key = "tfl/raw/arrivals/dt=2027-01-04/0710-dlr.json"
    s3.objects[(BUCKET, bad_key)] = content

    assert compact_day(MONDAY, store) == [f"could not read {bad_key}, so kept it"]
    assert _raw_keys(s3) == [bad_key]


@pytest.mark.parametrize(("count", "enough"), [(20, True), (15, True), (14, False)])
def test_compact_day_reports_too_few_recordings(count: int, enough: bool) -> None:
    """Report a weekday that lost more than a quarter of its recordings."""
    store, s3 = _make_store()
    _save_answers(s3, MONDAY, COMMUTE[:count])

    problems = compact_day(MONDAY, store)

    assert (problems == []) is enough
    if not enough:
        assert "only 14 of 20 recordings held any tube arrivals" in problems


def test_compact_day_reports_one_mode_that_is_missing() -> None:
    """Notice a mode that failed all day while the others worked."""
    store, s3 = _make_store()
    _save_answers(s3, MONDAY, COMMUTE, modes=TFL_MODES[:3])

    assert compact_day(MONDAY, store) == [
        "only 0 of 20 recordings held any dlr statuses",
        "only 0 of 20 recordings held any dlr arrivals",
    ]


@pytest.mark.parametrize(
    ("day", "expected"),
    [
        (date(2027, 1, 1), 8),  # New Year's Day still has trains.
        (date(2027, 1, 2), 0),  # Saturday.
        (date(2026, 12, 25), 0),  # Christmas Day has none.
    ],
)
def test_compact_day_expects_trains_on_bank_holidays(day: date, expected: int) -> None:
    """Report an empty bank holiday, but not a weekend or Christmas Day."""
    store, _ = _make_store()
    assert len(compact_day(day, store)) == expected


def test_compact_finished_days_catches_up_and_leaves_today_alone() -> None:
    """Compact each missed day, but not the one still being recorded."""
    store, s3 = _make_store()
    for day in (MONDAY, TUESDAY, date(2027, 1, 6)):
        _save_answers(s3, day, COMMUTE)

    results = list(compact_finished_days(store, date(2027, 1, 6)))

    assert results == [(MONDAY, []), (TUESDAY, [])]
    assert {key.split("dt=")[1][:10] for key in _raw_keys(s3)} == {"2027-01-06"}


def test_compact_finished_days_reports_a_recorder_that_stopped() -> None:
    """Report days with nothing saved until recording starts again."""
    store, s3 = _make_store()
    # Before the first recording, only yesterday is due.
    first = list(compact_finished_days(store, TUESDAY))
    assert [(day, len(problems)) for day, problems in first] == [(MONDAY, 8)]

    _save_answers(s3, MONDAY, COMMUTE)
    assert list(compact_finished_days(store, TUESDAY)) == [(MONDAY, [])]
    assert list(compact_finished_days(store, TUESDAY)) == []

    # Nothing on Tuesday or Wednesday, and then a good Thursday.
    thursday = date(2027, 1, 7)
    assert len(list(compact_finished_days(store, thursday))) == 2
    _save_answers(s3, thursday, COMMUTE)
    friday = [
        (day, len(problems))
        for day, problems in compact_finished_days(store, date(2027, 1, 8))
    ]
    assert friday == [(TUESDAY, 8), (date(2027, 1, 6), 8), (thursday, 0)]
    assert list(compact_finished_days(store, date(2027, 1, 8))) == []


def _recordings(*days: str) -> list[str]:
    """Name a daily file of arrivals for each day."""
    return [f"tfl/recordings/arrivals/dt={day}/data.parquet" for day in days]


def test_delete_old_recordings_keeps_six_months_and_everything_else() -> None:
    """Delete only daily files from over 183 days before the newest."""
    store, s3 = _make_store()
    kept = [
        *_recordings("2027-01-04", "2027-07-06"),
        *_recordings("2026-13-01", "2026-02-30"),
        "tfl/recordings/arrivals/dt=2026-01-05/notes.txt",
        "tfl/recordings/keep/dt=2026-01-05/data.parquet",
        "tfl/daily/arrivals/dt=2026-01-05/data.parquet",
        "tfl/raw/arrivals/dt=2026-01-05/0830-tube.json",
        "snapshots/2026-01-05/manifest.json",
    ]
    old = [
        *_recordings("2026-12-31"),
        "tfl/recordings/statuses/dt=2027-01-03/data.parquet",
    ]
    for key in kept + old:
        s3.objects[(BUCKET, key)] = b""

    assert delete_old_recordings(store, date(2027, 7, 6)) == old
    assert {key for _, key in s3.objects} == set(kept)


@pytest.mark.parametrize(
    ("newest", "today", "deleted"),
    [
        ("2027-01-05", date(2028, 1, 5), []),
        ("2029-01-05", date(2027, 1, 5), []),
        ("2027-07-07", date(2027, 7, 7), ["2027-01-04"]),
    ],
    ids=["recorder stopped", "newest from the future", "normal"],
)
def test_delete_old_recordings_counts_back_from_the_newest(
    newest: str, today: date, deleted: list[str]
) -> None:
    """Keep the last recordings, however long ago the recorder stopped."""
    store, s3 = _make_store()
    for key in _recordings("2027-01-04", newest):
        s3.objects[(BUCKET, key)] = b""
    assert delete_old_recordings(store, today) == _recordings(*deleted)
