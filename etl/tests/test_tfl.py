"""Unit tests for commute_etl.tfl."""

import os
from collections.abc import Callable, Mapping
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

import duckdb
import httpx
import polars as pl
import pytest

from commute_etl.r2 import R2Config, R2Store
from commute_etl.tfl import (
    ARRIVAL_SCHEMA,
    HUB_STOP_POINTS,
    STATUS_SCHEMA,
    TFL_BASE_URL,
    TFL_MODES,
    _write_parquet_atomic,
    compact_day,
    fetch_hub_arrivals,
    fetch_line_statuses,
    fetch_stop_arrivals,
    parse_line_statuses,
    parse_stop_arrivals,
    poll_tfl,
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


def _put_parquet(
    s3: InMemoryS3Client,
    tmp_path: Path,
    key: str,
    df: pl.DataFrame,
    bucket: str = "commute-test",
) -> None:
    """Write a DataFrame as ZSTD Parquet into the in-memory S3 store."""
    local_file = tmp_path / f"{abs(hash(key))}.parquet"
    df.write_parquet(local_file, compression="zstd")
    s3.objects[(bucket, key)] = local_file.read_bytes()


def test_tfl_constants_match_verified_blueprint_configuration() -> None:
    """Verify configured TfL base URL, modes, and 14 hub StopPoints."""
    assert TFL_BASE_URL == "https://api.tfl.gov.uk"
    assert TFL_MODES == ("tube", "elizabeth-line", "overground", "dlr")
    assert len(HUB_STOP_POINTS) == 7
    total_stop_points = sum(len(stops) for stops in HUB_STOP_POINTS.values())
    assert total_stop_points == 14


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


def test_parse_stop_arrivals_handles_normal_and_missing_fields() -> None:
    """Parse normal arrivals, missing optionals, and invalid timestamps."""
    polled_at = datetime(2026, 4, 1, 8, 30, 0, tzinfo=UTC)
    payload = [
        {
            "lineId": "victoria",
            "modeName": "tube",
            "direction": "inbound",
            "destinationNaptanId": "940GZZLUBXN",
            "destinationName": "Brixton Underground Station",
            "platformName": "Southbound - Platform 4",
            "vehicleId": "234",
            "expectedArrival": "2026-04-01T08:33:15.1234567Z",
            "timeToStation": 195,
        },
        {
            "lineId": "northern",
            "modeName": "tube",
            "expectedArrival": "not-a-timestamp",
            "timeToStation": True,
        },
        {
            "lineId": "piccadilly",
            "modeName": "tube",
            "expectedArrival": "",
            "timeToStation": "bad-int",
        },
    ]

    df = parse_stop_arrivals(
        payload,
        hub_key="kings_cross",
        stop_point_id="940GZZLUKSX",
        polled_at_utc=polled_at,
    )

    assert df.schema == ARRIVAL_SCHEMA
    assert df.height == 3
    rows = df.to_dicts()
    assert rows[0]["hub_key"] == "kings_cross"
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

    assert rows[2]["expected_arrival_utc"] is None
    assert rows[2]["time_to_station_s"] is None


def test_parse_stop_arrivals_empty_payload_preserves_schema() -> None:
    """Return an empty DataFrame with ARRIVAL_SCHEMA on empty payloads."""
    df = parse_stop_arrivals(
        [],
        hub_key="victoria",
        stop_point_id="940GZZLUVIC",
        polled_at_utc=datetime(2026, 4, 1, 8, 0, 0, tzinfo=UTC),
    )

    assert df.height == 0
    assert df.schema == ARRIVAL_SCHEMA


def test_fetch_requests_include_or_omit_app_key_and_filter_hubs() -> None:
    """Send app_key only when set and filter StopPoints by requested hubs."""
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        if request.url.path.endswith("/Status"):
            return httpx.Response(200, json=[])
        return httpx.Response(
            200,
            json=[
                {
                    "lineId": "victoria",
                    "modeName": "tube",
                    "expectedArrival": "2026-04-01T08:35:00Z",
                    "timeToStation": 300,
                }
            ],
        )

    polled_at = datetime(2026, 4, 1, 8, 30, 0, tzinfo=UTC)
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        fetch_line_statuses(client, polled_at_utc=polled_at, app_key="secret-k")
        fetch_line_statuses(client, polled_at_utc=polled_at, app_key="   ")
        arrivals = fetch_hub_arrivals(
            client,
            polled_at_utc=polled_at,
            hubs=["victoria", "paddington", "victoria"],
            app_key=None,
        )

    assert seen[0].url.path == ("/Line/Mode/tube,elizabeth-line,overground,dlr/Status")
    assert seen[0].url.params["app_key"] == "secret-k"
    assert "app_key" not in seen[1].url.params

    arrival_paths = [req.url.path for req in seen[2:]]
    assert arrival_paths == [
        "/StopPoint/940GZZLUVIC/Arrivals",
        "/StopPoint/940GZZLUPAC/Arrivals",
        "/StopPoint/910GPADTON/Arrivals",
    ]
    assert all("app_key" not in req.url.params for req in seen[2:])
    assert arrivals.height == 3
    assert arrivals.schema == ARRIVAL_SCHEMA


def test_fetch_rejects_non_list_json_and_unknown_hub() -> None:
    """Raise ValueError on unexpected non-list payloads or unknown hub keys."""

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"error": "not a list"})

    polled_at = datetime(2026, 4, 1, 8, 30, 0, tzinfo=UTC)
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(ValueError, match="Expected list response"):
            fetch_line_statuses(client, polled_at_utc=polled_at)

        with pytest.raises(ValueError, match="Expected list response"):
            fetch_stop_arrivals(
                client,
                hub_key="victoria",
                stop_point_id="940GZZLUVIC",
                polled_at_utc=polled_at,
            )

        with pytest.raises(ValueError, match="Unknown hub"):
            fetch_hub_arrivals(
                client,
                polled_at_utc=polled_at,
                hubs=["waterloo"],
            )


@pytest.mark.parametrize("status_code", [403, 500])
def test_fetch_redacts_app_key_from_http_status_error(
    status_code: int,
) -> None:
    """Redact app_key from HTTPStatusError messages and suppress the cause."""
    secret_key = "SUPER_SECRET_KEY_123"
    headers = {"Retry-After": "0"} if status_code == 500 else None

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(status_code, headers=headers)

    polled_at = datetime(2026, 4, 1, 8, 30, 0, tzinfo=UTC)
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(httpx.HTTPStatusError) as status_exc:
            fetch_line_statuses(
                client,
                polled_at_utc=polled_at,
                app_key=secret_key,
            )

        with pytest.raises(httpx.HTTPStatusError) as arrivals_exc:
            fetch_stop_arrivals(
                client,
                hub_key="victoria",
                stop_point_id="940GZZLUVIC",
                polled_at_utc=polled_at,
                app_key=secret_key,
            )

    for exc_info in (status_exc, arrivals_exc):
        exc = exc_info.value
        assert exc.response.status_code == status_code
        assert secret_key not in str(exc)
        assert "app_key=REDACTED" in str(exc)
        assert exc.__cause__ is None
        assert exc.__suppress_context__ is True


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


def test_poll_tfl_writes_local_zstd_parquet_and_uploads_to_r2(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Write atomic ZSTD Parquet files with schemas and upload to R2 keys."""
    polled_at = datetime(2026, 4, 1, 9, 7, 5, tzinfo=UTC)

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/Status"):
            return httpx.Response(
                200,
                json=[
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
                    }
                ],
            )
        return httpx.Response(
            200,
            json=[
                {
                    "lineId": "victoria",
                    "modeName": "tube",
                    "direction": "outbound",
                    "destinationNaptanId": "940GZZLUWWL",
                    "destinationName": "Walthamstow Central",
                    "platformName": "Northbound - Platform 3",
                    "vehicleId": "201",
                    "expectedArrival": "2026-04-01T09:10:00Z",
                    "timeToStation": 175,
                }
            ],
        )

    store, s3 = _make_store()
    caplog.set_level("INFO")

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        result = poll_tfl(
            out_dir=tmp_path,
            upload_r2=True,
            hubs=["victoria"],
            app_key=None,
            polled_at_utc=polled_at,
            client=client,
            store=store,
        )

    expected_statuses_path = (
        tmp_path / "raw" / "statuses" / "dt=2026-04-01" / "090705.parquet"
    )
    expected_arrivals_path = (
        tmp_path / "raw" / "arrivals" / "dt=2026-04-01" / "090705.parquet"
    )
    assert result.statuses_path == expected_statuses_path
    assert result.arrivals_path == expected_arrivals_path
    assert result.status_rows == 1
    assert result.arrival_rows == 1
    assert result.uploaded_keys == (
        "tfl/raw/statuses/dt=2026-04-01/090705.parquet",
        "tfl/raw/arrivals/dt=2026-04-01/090705.parquet",
    )
    assert "anonymously" in caplog.text

    # Verify schemas and ZSTD compression on both local files.
    statuses_df = pl.read_parquet(expected_statuses_path)
    arrivals_df = pl.read_parquet(expected_arrivals_path)
    assert statuses_df.schema == STATUS_SCHEMA
    assert arrivals_df.schema == ARRIVAL_SCHEMA

    for path in (expected_statuses_path, expected_arrivals_path):
        relation = duckdb.sql(
            f"SELECT DISTINCT compression FROM parquet_metadata('{path}')"
        )
        assert relation is not None
        assert relation.fetchall() == [("ZSTD",)]
        # Ensure no temp files remain alongside atomic writes.
        assert list(path.parent.glob("*.tmp")) == []

    assert (
        "commute-test",
        "tfl/raw/statuses/dt=2026-04-01/090705.parquet",
    ) in s3.objects
    assert (
        "commute-test",
        "tfl/raw/arrivals/dt=2026-04-01/090705.parquet",
    ) in s3.objects


def test_poll_tfl_local_only_skips_r2_upload(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Write local Parquet files without requiring R2 credentials."""
    for var in (
        "R2_ENDPOINT",
        "R2_BUCKET",
        "R2_ACCESS_KEY_ID",
        "R2_SECRET_ACCESS_KEY",
    ):
        monkeypatch.delenv(var, raising=False)

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=[])

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        result = poll_tfl(
            out_dir=tmp_path,
            upload_r2=False,
            hubs=["victoria"],
            polled_at_utc=datetime(2026, 4, 1, 9, 22, 0, tzinfo=UTC),
            client=client,
        )

    assert result.uploaded_keys == ()
    assert result.statuses_path.is_file()
    assert result.arrivals_path.is_file()


def test_poll_tfl_default_paths_poll_all_hubs_and_upload_to_r2(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Use owned httpx.Client, R2Store.from_env, and all 14 hub StopPoints."""
    polled_at = datetime(2026, 4, 1, 9, 37, 0, tzinfo=UTC)
    seen_paths: list[str] = []
    client_timeouts: list[Any] = []
    real_client_cls = httpx.Client

    def handler(request: httpx.Request) -> httpx.Response:
        seen_paths.append(request.url.path)
        if request.url.path.endswith("/Status"):
            return httpx.Response(
                200,
                json=[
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
                    }
                ],
            )
        return httpx.Response(
            200,
            json=[
                {
                    "lineId": "victoria",
                    "modeName": "tube",
                    "expectedArrival": "2026-04-01T09:40:00Z",
                    "timeToStation": 180,
                }
            ],
        )

    def fake_client_factory(*args: Any, **kwargs: Any) -> httpx.Client:
        client_timeouts.append(kwargs.get("timeout"))
        return real_client_cls(
            *args,
            transport=httpx.MockTransport(handler),
            **kwargs,
        )

    store, s3 = _make_store()
    monkeypatch.setattr(httpx, "Client", fake_client_factory)
    monkeypatch.setattr(R2Store, "from_env", classmethod(lambda cls: store))

    result = poll_tfl(
        out_dir=tmp_path,
        upload_r2=True,
        hubs=None,
        polled_at_utc=polled_at,
        client=None,
        store=None,
    )

    expected_stop_paths = [
        f"/StopPoint/{stop_point_id}/Arrivals"
        for stop_point_ids in HUB_STOP_POINTS.values()
        for stop_point_id in stop_point_ids
    ]
    assert len(expected_stop_paths) == 14
    assert client_timeouts == [30.0]
    assert seen_paths[0] == "/Line/Mode/tube,elizabeth-line,overground,dlr/Status"
    assert seen_paths[1:] == expected_stop_paths
    assert result.status_rows == 1
    assert result.arrival_rows == 14
    expected_keys = (
        "tfl/raw/statuses/dt=2026-04-01/093700.parquet",
        "tfl/raw/arrivals/dt=2026-04-01/093700.parquet",
    )
    assert result.uploaded_keys == expected_keys
    for key in expected_keys:
        assert ("commute-test", key) in s3.objects


def test_poll_tfl_upload_r2_fails_fast_on_missing_env_before_http(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Raise ValueError for missing R2 env vars before any HTTP request."""
    for var in (
        "R2_ENDPOINT",
        "R2_BUCKET",
        "R2_ACCESS_KEY_ID",
        "R2_SECRET_ACCESS_KEY",
    ):
        monkeypatch.delenv(var, raising=False)

    http_requests: list[str] = []

    def fail_if_called(*args: Any, **kwargs: Any) -> Any:
        http_requests.append("client_created")
        raise AssertionError("httpx.Client must not be created before R2 check")

    monkeypatch.setattr(httpx, "Client", fail_if_called)

    with pytest.raises(ValueError, match="Missing required R2 environment variables"):
        poll_tfl(
            out_dir=tmp_path,
            upload_r2=True,
            polled_at_utc=datetime(2026, 4, 1, 9, 52, 0, tzinfo=UTC),
        )

    assert http_requests == []


def test_compact_day_deduplicates_sorts_merges_existing_and_prunes(
    tmp_path: Path,
) -> None:
    """Compact raw files, merge pre-existing daily file, and prune raw keys."""
    target = date(2026, 4, 1)
    store, s3 = _make_store()

    t1 = datetime(2026, 4, 1, 7, 7, 0, tzinfo=UTC)
    t2 = datetime(2026, 4, 1, 7, 22, 0, tzinfo=UTC)
    t3 = datetime(2026, 4, 1, 7, 37, 0, tzinfo=UTC)

    # Pre-existing daily file with an earlier row (t1) and overlapping row.
    existing_statuses = pl.DataFrame(
        [
            {
                "polled_at_utc": t1,
                "line_id": "central",
                "line_name": "Central",
                "mode_name": "tube",
                "severity_code": 10,
                "severity_desc": "Good Service",
                "reason": None,
            },
            {
                "polled_at_utc": t2,
                "line_id": "victoria",
                "line_name": "Victoria",
                "mode_name": "tube",
                "severity_code": 10,
                "severity_desc": "Good Service",
                "reason": None,
            },
        ],
        schema=STATUS_SCHEMA,
    )
    _put_parquet(
        s3,
        tmp_path,
        "tfl/daily/statuses/dt=2026-04-01/data.parquet",
        existing_statuses,
    )

    # Two raw status snapshots (duplicate t2 + new t3) plus a non-parquet key.
    raw_status_1 = pl.DataFrame(
        [
            {
                "polled_at_utc": t2,
                "line_id": "victoria",
                "line_name": "Victoria",
                "mode_name": "tube",
                "severity_code": 10,
                "severity_desc": "Good Service",
                "reason": None,
            },
        ],
        schema=STATUS_SCHEMA,
    )
    raw_status_2 = pl.DataFrame(
        [
            {
                "polled_at_utc": t3,
                "line_id": "bakerloo",
                "line_name": "Bakerloo",
                "mode_name": "tube",
                "severity_code": 9,
                "severity_desc": "Minor Delays",
                "reason": "Train cancellation.",
            },
        ],
        schema=STATUS_SCHEMA,
    )
    _put_parquet(
        s3,
        tmp_path,
        "tfl/raw/statuses/dt=2026-04-01/072200.parquet",
        raw_status_1,
    )
    _put_parquet(
        s3,
        tmp_path,
        "tfl/raw/statuses/dt=2026-04-01/073700.parquet",
        raw_status_2,
    )
    s3.objects[("commute-test", "tfl/raw/statuses/dt=2026-04-01/_SUCCESS")] = b""

    # Raw arrivals with a duplicate row across two snapshots.
    arrival_row_a = {
        "polled_at_utc": t2,
        "hub_key": "victoria",
        "stop_point_id": "940GZZLUVIC",
        "line_id": "victoria",
        "mode_name": "tube",
        "direction": "inbound",
        "destination_naptan_id": "940GZZLUBXN",
        "destination_name": "Brixton",
        "platform_name": "Platform 4",
        "vehicle_id": "204",
        "expected_arrival_utc": datetime(2026, 4, 1, 7, 25, 0, tzinfo=UTC),
        "time_to_station_s": 180,
    }
    arrival_row_b = {
        **arrival_row_a,
        "polled_at_utc": t1,
        "vehicle_id": "199",
    }
    _put_parquet(
        s3,
        tmp_path,
        "tfl/raw/arrivals/dt=2026-04-01/072200.parquet",
        pl.DataFrame([arrival_row_a, arrival_row_b], schema=ARRIVAL_SCHEMA),
    )
    _put_parquet(
        s3,
        tmp_path,
        "tfl/raw/arrivals/dt=2026-04-01/073700.parquet",
        pl.DataFrame([arrival_row_a], schema=ARRIVAL_SCHEMA),
    )

    results = compact_day(target, store, prune_raw=True)

    assert results["statuses"].raw_files == 2
    assert results["statuses"].existing_daily_merged is True
    assert results["statuses"].rows_written == 3
    assert (
        results["statuses"].daily_key == "tfl/daily/statuses/dt=2026-04-01/data.parquet"
    )
    assert results["statuses"].pruned_keys == 2

    assert results["arrivals"].raw_files == 2
    assert results["arrivals"].existing_daily_merged is False
    assert results["arrivals"].rows_written == 2
    assert results["arrivals"].pruned_keys == 2

    # Verify raw parquet files were pruned while non-parquet marker stayed.
    assert (
        "commute-test",
        "tfl/raw/statuses/dt=2026-04-01/072200.parquet",
    ) not in s3.objects
    assert (
        "commute-test",
        "tfl/raw/statuses/dt=2026-04-01/_SUCCESS",
    ) in s3.objects

    # Read compacted daily statuses and verify ordering & deduplication.
    daily_statuses_file = tmp_path / "daily_statuses.parquet"
    daily_statuses_file.write_bytes(
        s3.objects[("commute-test", "tfl/daily/statuses/dt=2026-04-01/data.parquet")]
    )
    compacted_statuses = pl.read_parquet(daily_statuses_file)
    assert compacted_statuses.schema == STATUS_SCHEMA
    assert compacted_statuses["polled_at_utc"].to_list() == [t1, t2, t3]
    assert compacted_statuses["line_id"].to_list() == [
        "central",
        "victoria",
        "bakerloo",
    ]

    daily_arrivals_file = tmp_path / "daily_arrivals.parquet"
    daily_arrivals_file.write_bytes(
        s3.objects[("commute-test", "tfl/daily/arrivals/dt=2026-04-01/data.parquet")]
    )
    compacted_arrivals = pl.read_parquet(daily_arrivals_file)
    assert compacted_arrivals.schema == ARRIVAL_SCHEMA
    assert compacted_arrivals["vehicle_id"].to_list() == ["199", "204"]


def test_compact_day_skips_empty_date_cleanly() -> None:
    """Skip datasets with no raw files without uploading or deleting."""
    store, s3 = _make_store()

    results = compact_day(date(2026, 4, 2), store, prune_raw=True)

    assert results["statuses"].raw_files == 0
    assert results["statuses"].daily_key is None
    assert results["statuses"].pruned_keys == 0
    assert results["arrivals"].raw_files == 0
    assert results["arrivals"].daily_key is None
    assert results["arrivals"].pruned_keys == 0
    assert s3.objects == {}
    assert s3.deleted_keys == []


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
            lambda key: InMemoryS3Client(head_size_override={key: 0}),
            "invalid size: 0",
        ),
    ],
)
def test_compact_day_never_prunes_raw_if_upload_or_head_fails(
    tmp_path: Path,
    client_factory: Callable[[str], InMemoryS3Client],
    error_pattern: str,
) -> None:
    """Preserve all raw keys when upload or head verification fails."""
    daily_key = "tfl/daily/statuses/dt=2026-04-01/data.parquet"
    raw_key = "tfl/raw/statuses/dt=2026-04-01/070700.parquet"

    s3 = client_factory(daily_key)
    store, _ = _make_store(s3)
    _put_parquet(
        s3,
        tmp_path,
        raw_key,
        pl.DataFrame(
            [
                {
                    "polled_at_utc": datetime(2026, 4, 1, 7, 7, 0, tzinfo=UTC),
                    "line_id": "victoria",
                    "line_name": "Victoria",
                    "mode_name": "tube",
                    "severity_code": 10,
                    "severity_desc": "Good Service",
                    "reason": None,
                }
            ],
            schema=STATUS_SCHEMA,
        ),
    )

    with pytest.raises(RuntimeError, match=error_pattern):
        compact_day(date(2026, 4, 1), store, prune_raw=True)

    assert s3.deleted_keys == []
    assert ("commute-test", raw_key) in s3.objects


def test_compact_day_keeps_raw_keys_when_prune_raw_is_false(
    tmp_path: Path,
) -> None:
    """Keep raw objects intact when prune_raw is False."""
    store, s3 = _make_store()
    raw_key = "tfl/raw/statuses/dt=2026-04-01/070700.parquet"
    _put_parquet(
        s3,
        tmp_path,
        raw_key,
        pl.DataFrame(
            [
                {
                    "polled_at_utc": datetime(2026, 4, 1, 7, 7, 0, tzinfo=UTC),
                    "line_id": "victoria",
                    "line_name": "Victoria",
                    "mode_name": "tube",
                    "severity_code": 10,
                    "severity_desc": "Good Service",
                    "reason": None,
                }
            ],
            schema=STATUS_SCHEMA,
        ),
    )

    results = compact_day(date(2026, 4, 1), store, prune_raw=False)

    assert results["statuses"].rows_written == 1
    assert results["statuses"].pruned_keys == 0
    assert s3.deleted_keys == []
    assert ("commute-test", raw_key) in s3.objects
    assert (
        "commute-test",
        "tfl/daily/statuses/dt=2026-04-01/data.parquet",
    ) in s3.objects
