"""Unit tests for commute_etl.hsp."""

import json
import os
from datetime import date, datetime
from pathlib import Path
from typing import Any, cast

import httpx
import polars as pl
import pytest

from commute_etl import hsp


def _make_client(
    outcomes: list[httpx.Response | Exception],
    seen_requests: list[httpx.Request] | None = None,
) -> httpx.Client:
    """Create an httpx.Client backed by a scripted MockTransport."""
    remaining = list(outcomes)

    def handler(request: httpx.Request) -> httpx.Response:
        if seen_requests is not None:
            seen_requests.append(request)
        outcome = remaining.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    return httpx.Client(transport=httpx.MockTransport(handler))


def _sample_hsp_payload(
    *,
    matched: str = "5",
    ptd: str = "0742",
    pta: str = "0808",
    toc: str = "GN",
    origin: str = "CBG",
    dest: str = "KGX",
    rids: list[str] | None = None,
    metrics: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Build a realistic HSP serviceMetrics response dictionary."""
    return {
        "header": {"from_location": "HAT", "to_location": "KGX"},
        "Services": [
            {
                "serviceAttributesMetrics": {
                    "origin_location": origin,
                    "destination_location": dest,
                    "gbtt_ptd": ptd,
                    "gbtt_pta": pta,
                    "toc_code": toc,
                    "matched_services": matched,
                    "rids": rids if rids is not None else ["202601057123456"],
                },
                "Metrics": metrics
                if metrics is not None
                else [
                    {
                        "tolerance_value": "3",
                        "num_tolerance": "4",
                        "num_not_tolerance": "1",
                        "percent_tolerance": "80.0",
                        "global_tolerance": False,
                    },
                    {
                        "tolerance_value": "5",
                        "num_tolerance": "5",
                        "num_not_tolerance": "0",
                        "percent_tolerance": "100.0",
                        "global_tolerance": True,
                    },
                ],
            }
        ],
    }


def test_build_query_normalises_valid_inputs() -> None:
    """Normalise CRS, days, TOC codes, and preserve defaults."""
    query = hsp.build_query(
        from_loc=" hat ",
        to_loc="kgx",
        from_date="2026-01-05",
        to_date="2026-01-11",
        from_time="0000",
        to_time="2359",
        days="weekday",
        toc_filter=["tl", "GN", "TL"],
        tolerance=[3, 5, 10],
    )

    assert query.from_loc == "HAT"
    assert query.to_loc == "KGX"
    assert query.from_date == date(2026, 1, 5)
    assert query.to_date == date(2026, 1, 11)
    assert query.from_time == "0000"
    assert query.to_time == "2359"
    assert query.days == "WEEKDAY"
    assert query.toc_filter == ("TL", "GN")
    assert query.tolerance == (3, 5, 10)


@pytest.mark.parametrize("bad_crs", ["", "HA", "HATF", "12A", "H-T", "e\u00e9a"])
def test_build_query_rejects_invalid_crs(bad_crs: str) -> None:
    """Reject non-3-letter ASCII CRS codes for origin and destination."""
    with pytest.raises(ValueError, match="from_loc"):
        hsp.build_query(
            from_loc=bad_crs,
            to_loc="KGX",
            from_date="2026-01-05",
            to_date="2026-01-05",
        )
    with pytest.raises(ValueError, match="to_loc"):
        hsp.build_query(
            from_loc="HAT",
            to_loc=bad_crs,
            from_date="2026-01-05",
            to_date="2026-01-05",
        )


@pytest.mark.parametrize("bad_time", ["", "730", "07300", "2400", "1260", "ab12"])
def test_build_query_rejects_invalid_hhmm(bad_time: str) -> None:
    """Reject invalid 24-hour HHMM time strings."""
    with pytest.raises(ValueError, match="from_time"):
        hsp.build_query(
            from_loc="HAT",
            to_loc="KGX",
            from_date="2026-01-05",
            to_date="2026-01-05",
            from_time=bad_time,
        )
    with pytest.raises(ValueError, match="to_time"):
        hsp.build_query(
            from_loc="HAT",
            to_loc="KGX",
            from_date="2026-01-05",
            to_date="2026-01-05",
            to_time=bad_time,
        )


def test_build_query_rejects_invalid_dates_and_inverted_range() -> None:
    """Reject non-ISO date strings, datetimes, and from_date > to_date."""
    with pytest.raises(ValueError, match="from_date"):
        hsp.build_query(
            from_loc="HAT",
            to_loc="KGX",
            from_date="20260105",
            to_date="2026-01-06",
        )
    with pytest.raises(ValueError, match="to_date"):
        hsp.build_query(
            from_loc="HAT",
            to_loc="KGX",
            from_date="2026-01-05",
            to_date="2026-02-30",
        )
    with pytest.raises(ValueError, match="from_date"):
        hsp.build_query(
            from_loc="HAT",
            to_loc="KGX",
            from_date=datetime(2026, 1, 5, 8, 0),
            to_date="2026-01-06",
        )
    with pytest.raises(ValueError, match="on or before"):
        hsp.build_query(
            from_loc="HAT",
            to_loc="KGX",
            from_date="2026-01-12",
            to_date="2026-01-05",
        )


def test_build_query_rejects_invalid_days_toc_and_tolerances() -> None:
    """Reject invalid days, malformed TOCs, >3 tolerances, and negatives."""
    with pytest.raises(ValueError, match="days"):
        hsp.build_query(
            from_loc="HAT",
            to_loc="KGX",
            from_date="2026-01-05",
            to_date="2026-01-05",
            days="FRIDAY",
        )
    with pytest.raises(ValueError, match="toc_filter"):
        hsp.build_query(
            from_loc="HAT",
            to_loc="KGX",
            from_date="2026-01-05",
            to_date="2026-01-05",
            toc_filter=["GNR"],
        )
    with pytest.raises(ValueError, match="at most 3"):
        hsp.build_query(
            from_loc="HAT",
            to_loc="KGX",
            from_date="2026-01-05",
            to_date="2026-01-05",
            tolerance=[1, 3, 5, 10],
        )
    with pytest.raises(ValueError, match="non-negative"):
        hsp.build_query(
            from_loc="HAT",
            to_loc="KGX",
            from_date="2026-01-05",
            to_date="2026-01-05",
            tolerance=[-1, 5],
        )
    with pytest.raises(ValueError, match="integers"):
        hsp.build_query(
            from_loc="HAT",
            to_loc="KGX",
            from_date="2026-01-05",
            to_date="2026-01-05",
            tolerance=[True],  # type: ignore[list-item]
        )


def test_iter_date_chunks_boundaries() -> None:
    """Split exact multiples, partial final chunks, and single-day ranges."""
    assert hsp.iter_date_chunks(
        date(2026, 1, 1),
        date(2026, 1, 14),
        chunk_days=7,
    ) == [
        (date(2026, 1, 1), date(2026, 1, 7)),
        (date(2026, 1, 8), date(2026, 1, 14)),
    ]

    assert hsp.iter_date_chunks(
        date(2026, 1, 1),
        date(2026, 1, 10),
        chunk_days=7,
    ) == [
        (date(2026, 1, 1), date(2026, 1, 7)),
        (date(2026, 1, 8), date(2026, 1, 10)),
    ]

    assert hsp.iter_date_chunks(
        date(2026, 1, 5),
        date(2026, 1, 5),
        chunk_days=7,
    ) == [(date(2026, 1, 5), date(2026, 1, 5))]

    assert hsp.iter_date_chunks(
        date(2026, 1, 5),
        date(2026, 1, 7),
        chunk_days=1,
    ) == [
        (date(2026, 1, 5), date(2026, 1, 5)),
        (date(2026, 1, 6), date(2026, 1, 6)),
        (date(2026, 1, 7), date(2026, 1, 7)),
    ]


@pytest.mark.parametrize("bad_chunk_days", [0, -5])
def test_iter_date_chunks_rejects_non_positive_chunk_days(
    bad_chunk_days: int,
) -> None:
    """Reject chunk_days values below 1."""
    with pytest.raises(ValueError, match="chunk_days"):
        hsp.iter_date_chunks(
            date(2026, 1, 1),
            date(2026, 1, 7),
            chunk_days=bad_chunk_days,
        )


def test_probe_rejects_missing_api_key_before_any_request(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Fail fast with ValueError when RDM_HSP_API_KEY is missing or blank."""
    monkeypatch.delenv("RDM_HSP_API_KEY", raising=False)
    seen: list[httpx.Request] = []
    client = _make_client([], seen)
    query = hsp.build_query(
        from_loc="HAT",
        to_loc="KGX",
        from_date="2026-01-05",
        to_date="2026-01-05",
    )

    with client:
        with pytest.raises(ValueError, match="RDM_HSP_API_KEY"):
            hsp.probe_service_metrics(query, out_dir=tmp_path, client=client)

        monkeypatch.setenv("RDM_HSP_API_KEY", "   ")
        with pytest.raises(ValueError, match="RDM_HSP_API_KEY"):
            hsp.probe_service_metrics(query, out_dir=tmp_path, client=client)

    assert seen == []


def test_probe_rejects_negative_delay(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Reject negative inter-request delay before making requests."""
    monkeypatch.setenv("RDM_HSP_API_KEY", "secret-key")
    query = hsp.build_query(
        from_loc="HAT",
        to_loc="KGX",
        from_date="2026-01-05",
        to_date="2026-01-05",
    )

    with pytest.raises(ValueError, match="delay_s"):
        hsp.probe_service_metrics(query, out_dir=tmp_path, delay_s=-0.5)


def test_request_payload_headers_and_base_url_override(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Send x-apikey, string tolerances, optional TOCs, and custom URL."""
    monkeypatch.setenv("RDM_HSP_API_KEY", "my-rdm-key")
    monkeypatch.setenv("RDM_HSP_BASE_URL", "https://custom.rdm.test/serviceMetrics")

    seen: list[httpx.Request] = []
    client = _make_client(
        [
            httpx.Response(200, json={"Services": []}),
            httpx.Response(200, json={"Services": []}),
        ],
        seen,
    )

    query_no_toc = hsp.build_query(
        from_loc="hat",
        to_loc="kgx",
        from_date="2026-01-05",
        to_date="2026-01-05",
        tolerance=[3, 5, 10],
    )
    query_with_toc = hsp.build_query(
        from_loc="HAT",
        to_loc="KGX",
        from_date="2026-01-05",
        to_date="2026-01-05",
        toc_filter=["gn", "tl"],
        tolerance=[5],
    )

    with client:
        hsp.probe_service_metrics(
            query_no_toc,
            out_dir=tmp_path,
            client=client,
            sleep=lambda _d: None,
        )
        hsp.probe_service_metrics(
            query_with_toc,
            out_dir=tmp_path,
            base_url="https://override.rdm.test/v1/serviceMetrics",
            client=client,
            sleep=lambda _d: None,
        )

    assert len(seen) == 2

    req1 = seen[0]
    assert req1.method == "POST"
    assert str(req1.url) == "https://custom.rdm.test/serviceMetrics"
    assert req1.headers["x-apikey"] == "my-rdm-key"
    body1 = json.loads(req1.content)
    assert body1 == {
        "from_loc": "HAT",
        "to_loc": "KGX",
        "from_time": "0730",
        "to_time": "0930",
        "from_date": "2026-01-05",
        "to_date": "2026-01-05",
        "days": "WEEKDAY",
        "tolerance": ["3", "5", "10"],
    }
    assert "toc_filter" not in body1

    req2 = seen[1]
    assert str(req2.url) == "https://override.rdm.test/v1/serviceMetrics"
    assert req2.headers["x-apikey"] == "my-rdm-key"
    body2 = json.loads(req2.content)
    assert body2["toc_filter"] == ["GN", "TL"]
    assert body2["tolerance"] == ["5"]


def test_parse_service_metrics_handles_strings_empty_values_and_casing() -> None:
    """Parse string-encoded numbers, empty strings, and mixed key casing."""
    query = hsp.build_query(
        from_loc="HAT",
        to_loc="KGX",
        from_date="2026-01-05",
        to_date="2026-01-11",
    )
    payload = {
        "services": [
            {
                "serviceAttributesMetrics": {
                    "origin_location": "CBG",
                    "destination_location": "",
                    "gbtt_ptd": "0742",
                    "gbtt_pta": None,
                    "toc_code": "GN",
                    "matched_services": "5.0",
                    "rids": ["202601057123456", "", "202601067123456"],
                },
                "metrics": [
                    {
                        "tolerance_value": "3.0",
                        "num_tolerance": "4.0",
                        "num_not_tolerance": "1",
                        "percent_tolerance": "88.9",
                        "global_tolerance": "false",
                    },
                    {
                        "tolerance_value": "",
                        "num_tolerance": "",
                        "num_not_tolerance": None,
                        "percent_tolerance": "",
                        "global_tolerance": "",
                    },
                ],
            }
        ]
    }

    df = hsp.parse_service_metrics_response(
        payload,
        query,
        date(2026, 1, 5),
        date(2026, 1, 11),
    )

    assert df.schema == hsp.HSP_METRICS_SCHEMA
    assert df.height == 2

    first = df.row(0, named=True)
    assert first["from_loc"] == "HAT"
    assert first["to_loc"] == "KGX"
    assert first["chunk_from_date"] == date(2026, 1, 5)
    assert first["chunk_to_date"] == date(2026, 1, 11)
    assert first["origin_location"] == "CBG"
    assert first["destination_location"] is None
    assert first["gbtt_ptd"] == "0742"
    assert first["gbtt_pta"] is None
    assert first["toc_code"] == "GN"
    assert first["matched_services"] == 5
    assert first["rids"] == ["202601057123456", "202601067123456"]
    assert first["tolerance_value"] == 3
    assert first["num_tolerance"] == 4
    assert first["num_not_tolerance"] == 1
    assert first["percent_tolerance"] == pytest.approx(88.9)
    assert first["global_tolerance"] is False

    second = df.row(1, named=True)
    assert second["tolerance_value"] is None
    assert second["num_tolerance"] is None
    assert second["num_not_tolerance"] is None
    assert second["percent_tolerance"] is None
    assert second["global_tolerance"] is None


def test_parse_service_metrics_empty_services_preserves_schema() -> None:
    """Return an empty DataFrame with exact HSP_METRICS_SCHEMA on zero rows."""
    query = hsp.build_query(
        from_loc="HAT",
        to_loc="KGX",
        from_date="2026-01-05",
        to_date="2026-01-11",
    )

    df = hsp.parse_service_metrics_response(
        {"Services": []},
        query,
        date(2026, 1, 5),
        date(2026, 1, 11),
    )

    assert df.height == 0
    assert df.schema == hsp.HSP_METRICS_SCHEMA


def test_parse_service_metrics_service_without_metrics() -> None:
    """Emit one row with null metric fields when a service has no metrics."""
    query = hsp.build_query(
        from_loc="HAT",
        to_loc="KGX",
        from_date="2026-01-05",
        to_date="2026-01-11",
    )
    payload = {
        "Services": [
            {
                "serviceAttributesMetrics": {
                    "origin_location": "CBG",
                    "destination_location": "KGX",
                    "gbtt_ptd": "0742",
                    "gbtt_pta": "0808",
                    "toc_code": "GN",
                    "matched_services": "2",
                    "rids": ["202601057123456"],
                },
                "Metrics": [],
            }
        ]
    }

    df = hsp.parse_service_metrics_response(
        payload,
        query,
        date(2026, 1, 5),
        date(2026, 1, 11),
    )

    assert df.schema == hsp.HSP_METRICS_SCHEMA
    assert df.height == 1
    row = df.row(0, named=True)
    assert row["matched_services"] == 2
    assert row["tolerance_value"] is None
    assert row["percent_tolerance"] is None


@pytest.mark.parametrize("bad_payload", [[], "not-an-object", 123, None])
def test_parse_service_metrics_rejects_non_mapping_payload(
    bad_payload: Any,
) -> None:
    """Raise ValueError when the decoded JSON payload is not a mapping."""
    query = hsp.build_query(
        from_loc="HAT",
        to_loc="KGX",
        from_date="2026-01-05",
        to_date="2026-01-11",
    )
    with pytest.raises(ValueError, match="JSON object"):
        hsp.parse_service_metrics_response(
            cast(Any, bad_payload),
            query,
            date(2026, 1, 5),
            date(2026, 1, 11),
        )


def test_parse_service_metrics_coerces_native_json_types_and_invalid_values() -> None:
    """Coerce native JSON scalars, bool strings, bad numbers, and rids shapes."""
    query = hsp.build_query(
        from_loc="HAT",
        to_loc="KGX",
        from_date="2026-01-05",
        to_date="2026-01-11",
    )
    payload = {
        "Services": [
            {
                "serviceAttributesMetrics": {
                    "origin_location": "CBG",
                    "destination_location": "KGX",
                    "gbtt_ptd": "0742",
                    "gbtt_pta": "0808",
                    "toc_code": "GN",
                    "matched_services": 5,
                    "rids": " 202601057123456 ",
                },
                "Metrics": [
                    {
                        "tolerance_value": 3,
                        "num_tolerance": 4.0,
                        "num_not_tolerance": 1,
                        "percent_tolerance": 80,
                        "global_tolerance": True,
                    },
                    {
                        "tolerance_value": 5.0,
                        "num_tolerance": True,
                        "num_not_tolerance": 1.5,
                        "percent_tolerance": 92.5,
                        "global_tolerance": "true",
                    },
                    {
                        "tolerance_value": "nan",
                        "num_tolerance": "abc",
                        "num_not_tolerance": "inf",
                        "percent_tolerance": "nan",
                        "global_tolerance": "false",
                    },
                    {
                        "tolerance_value": float("inf"),
                        "num_tolerance": "1.5",
                        "num_not_tolerance": False,
                        "percent_tolerance": True,
                        "global_tolerance": "maybe",
                    },
                    {
                        "tolerance_value": 10,
                        "num_tolerance": 0,
                        "num_not_tolerance": 0,
                        "percent_tolerance": "abc",
                        "global_tolerance": False,
                    },
                    {
                        "tolerance_value": 15,
                        "num_tolerance": 0,
                        "num_not_tolerance": 0,
                        "percent_tolerance": float("nan"),
                        "global_tolerance": None,
                    },
                ],
            },
            {
                "serviceAttributesMetrics": {
                    "origin_location": "CBG",
                    "destination_location": "KGX",
                    "gbtt_ptd": "0800",
                    "gbtt_pta": "0825",
                    "toc_code": "GN",
                    "matched_services": True,
                    "rids": None,
                },
                "Metrics": [],
            },
            {
                "serviceAttributesMetrics": {
                    "origin_location": "CBG",
                    "destination_location": "KGX",
                    "gbtt_ptd": "0810",
                    "gbtt_pta": "0835",
                    "toc_code": "GN",
                    "matched_services": 5.0,
                    "rids": "   ",
                },
                "Metrics": [],
            },
            {
                "serviceAttributesMetrics": {
                    "origin_location": "CBG",
                    "destination_location": "KGX",
                    "gbtt_ptd": "0820",
                    "gbtt_pta": "0845",
                    "toc_code": "GN",
                    "matched_services": 2,
                    "rids": 123,
                },
                "Metrics": [],
            },
        ]
    }

    df = hsp.parse_service_metrics_response(
        payload,
        query,
        date(2026, 1, 5),
        date(2026, 1, 11),
    )

    assert df.schema == hsp.HSP_METRICS_SCHEMA
    assert df.height == 9

    r0 = df.row(0, named=True)
    assert r0["matched_services"] == 5
    assert r0["rids"] == ["202601057123456"]
    assert r0["tolerance_value"] == 3
    assert r0["num_tolerance"] == 4
    assert r0["num_not_tolerance"] == 1
    assert r0["percent_tolerance"] == pytest.approx(80.0)
    assert r0["global_tolerance"] is True

    r1 = df.row(1, named=True)
    assert r1["tolerance_value"] == 5
    assert r1["num_tolerance"] is None
    assert r1["num_not_tolerance"] is None
    assert r1["percent_tolerance"] == pytest.approx(92.5)
    assert r1["global_tolerance"] is True

    r2 = df.row(2, named=True)
    assert r2["tolerance_value"] is None
    assert r2["num_tolerance"] is None
    assert r2["num_not_tolerance"] is None
    assert r2["percent_tolerance"] is None
    assert r2["global_tolerance"] is False

    r3 = df.row(3, named=True)
    assert r3["tolerance_value"] is None
    assert r3["num_tolerance"] is None
    assert r3["num_not_tolerance"] is None
    assert r3["percent_tolerance"] is None
    assert r3["global_tolerance"] is None

    r4 = df.row(4, named=True)
    assert r4["tolerance_value"] == 10
    assert r4["percent_tolerance"] is None
    assert r4["global_tolerance"] is False

    r5 = df.row(5, named=True)
    assert r5["tolerance_value"] == 15
    assert r5["percent_tolerance"] is None
    assert r5["global_tolerance"] is None

    r6 = df.row(6, named=True)
    assert r6["matched_services"] is None
    assert r6["rids"] == []

    r7 = df.row(7, named=True)
    assert r7["matched_services"] == 5
    assert r7["rids"] == []

    r8 = df.row(8, named=True)
    assert r8["matched_services"] == 2
    assert r8["rids"] == []


def test_probe_retries_429_and_503_and_applies_polite_delay(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Honour 429 Retry-After, 503 backoff, and inter-request polite delay."""
    monkeypatch.setenv("RDM_HSP_API_KEY", "test-key")
    sleeps: list[float] = []
    seen: list[httpx.Request] = []
    client = _make_client(
        [
            httpx.Response(429, headers={"Retry-After": "4"}),
            httpx.Response(200, json=_sample_hsp_payload(matched="5")),
            httpx.Response(503),
            httpx.Response(200, json=_sample_hsp_payload(matched="4")),
        ],
        seen,
    )
    query = hsp.build_query(
        from_loc="HAT",
        to_loc="KGX",
        from_date="2026-01-01",
        to_date="2026-01-14",
    )

    with client:
        result = hsp.probe_service_metrics(
            query,
            out_dir=tmp_path,
            chunk_days=7,
            delay_s=1.5,
            base_backoff_s=2.0,
            client=client,
            sleep=sleeps.append,
            jitter=lambda d: d,
        )

    assert result.fetched_chunks == 2
    assert result.resumed_chunks == 0
    assert len(seen) == 4
    # 4.0s from chunk 1 429 Retry-After, 1.5s polite delay before chunk 2,
    # 2.0s from chunk 2 503 backoff; no trailing sleep after final chunk.
    assert sleeps == [4.0, 1.5, 2.0]


def test_probe_checkpoints_resume_force_and_zero_delay_on_cache_hit(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Skip existing Parquet checkpoints with zero delay unless force=True."""
    monkeypatch.setenv("RDM_HSP_API_KEY", "test-key")
    query = hsp.build_query(
        from_loc="HAT",
        to_loc="KGX",
        from_date="2026-01-01",
        to_date="2026-01-14",
    )

    # First run fetches both chunks and writes ZSTD Parquet checkpoints.
    first_sleeps: list[float] = []
    first_seen: list[httpx.Request] = []
    first_client = _make_client(
        [
            httpx.Response(200, json=_sample_hsp_payload(matched="5")),
            httpx.Response(200, json=_sample_hsp_payload(matched="10")),
        ],
        first_seen,
    )
    with first_client:
        first = hsp.probe_service_metrics(
            query,
            out_dir=tmp_path,
            chunk_days=7,
            delay_s=1.5,
            client=first_client,
            sleep=first_sleeps.append,
        )

    assert first.fetched_chunks == 2
    assert first.resumed_chunks == 0
    assert len(first_seen) == 2
    assert first_sleeps == [1.5]
    assert len(first.checkpoint_paths) == 2
    assert all(p.is_file() for p in first.checkpoint_paths)
    # Atomic write must leave no temporary files behind.
    assert sorted(tmp_path.iterdir()) == sorted(first.checkpoint_paths)
    for path in first.checkpoint_paths:
        reloaded = pl.read_parquet(path)
        assert reloaded.schema == hsp.HSP_METRICS_SCHEMA

    # Second run resumes both chunks with zero HTTP requests and zero sleeps.
    resume_sleeps: list[float] = []
    resume_seen: list[httpx.Request] = []
    resume_client = _make_client([], resume_seen)
    with resume_client:
        resumed = hsp.probe_service_metrics(
            query,
            out_dir=tmp_path,
            chunk_days=7,
            delay_s=1.5,
            client=resume_client,
            sleep=resume_sleeps.append,
        )

    assert resumed.fetched_chunks == 0
    assert resumed.resumed_chunks == 2
    assert resume_seen == []
    assert resume_sleeps == []
    assert resumed.dataframe.height == first.dataframe.height
    assert resumed.dataframe.schema == hsp.HSP_METRICS_SCHEMA

    # Third run with force=True re-fetches all chunks and updates checkpoints.
    force_sleeps: list[float] = []
    force_seen: list[httpx.Request] = []
    force_client = _make_client(
        [
            httpx.Response(200, json=_sample_hsp_payload(matched="7")),
            httpx.Response(200, json=_sample_hsp_payload(matched="8")),
        ],
        force_seen,
    )
    with force_client:
        forced = hsp.probe_service_metrics(
            query,
            out_dir=tmp_path,
            chunk_days=7,
            delay_s=1.5,
            force=True,
            client=force_client,
            sleep=force_sleeps.append,
        )

    assert forced.fetched_chunks == 2
    assert forced.resumed_chunks == 0
    assert len(force_seen) == 2
    assert force_sleeps == [1.5]
    assert sorted(tmp_path.iterdir()) == sorted(forced.checkpoint_paths)


def test_probe_partial_resume_only_sleeps_between_http_calls(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Apply polite delay only between consecutive live HTTP requests."""
    monkeypatch.setenv("RDM_HSP_API_KEY", "test-key")
    query = hsp.build_query(
        from_loc="HAT",
        to_loc="KGX",
        from_date="2026-01-01",
        to_date="2026-01-21",
    )

    # Pre-seed only the middle chunk checkpoint.
    mid_path = hsp.checkpoint_path_for_chunk(
        tmp_path, query, date(2026, 1, 8), date(2026, 1, 14)
    )
    mid_df = hsp.parse_service_metrics_response(
        _sample_hsp_payload(matched="3"),
        query,
        date(2026, 1, 8),
        date(2026, 1, 14),
    )
    hsp._write_parquet_atomic(mid_df, mid_path)

    sleeps: list[float] = []
    seen: list[httpx.Request] = []
    client = _make_client(
        [
            httpx.Response(200, json=_sample_hsp_payload(matched="2")),
            httpx.Response(200, json=_sample_hsp_payload(matched="4")),
        ],
        seen,
    )
    with client:
        result = hsp.probe_service_metrics(
            query,
            out_dir=tmp_path,
            chunk_days=7,
            delay_s=1.5,
            client=client,
            sleep=sleeps.append,
        )

    assert result.fetched_chunks == 2
    assert result.resumed_chunks == 1
    assert len(seen) == 2
    assert sleeps == [1.5]


def test_atomic_write_cleans_up_temp_file_on_failure(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Remove temporary file and avoid corrupt target on os.replace error."""
    target = tmp_path / "checkpoint.parquet"
    df = pl.DataFrame(schema=hsp.HSP_METRICS_SCHEMA)

    def boom(_src: Path | str, _dst: Path | str) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(os, "replace", boom)

    with pytest.raises(OSError, match="disk full"):
        hsp._write_parquet_atomic(df, target)

    assert not target.exists()
    assert list(tmp_path.iterdir()) == []


def test_checkpoint_paths_are_distinct_across_query_dimensions(
    tmp_path: Path,
) -> None:
    """Encode every query dimension so distinct queries never collide."""
    base = hsp.build_query(
        from_loc="HAT",
        to_loc="KGX",
        from_date="2026-01-05",
        to_date="2026-01-11",
        from_time="0730",
        to_time="0930",
        days="WEEKDAY",
        toc_filter=["GN"],
        tolerance=[3, 5, 10],
    )
    chunk_from = date(2026, 1, 5)
    chunk_to = date(2026, 1, 11)

    variants = [
        hsp.checkpoint_path_for_chunk(tmp_path, base, chunk_from, chunk_to),
        hsp.checkpoint_path_for_chunk(
            tmp_path,
            hsp.build_query(
                from_loc="PBW",
                to_loc="KGX",
                from_date="2026-01-05",
                to_date="2026-01-11",
                toc_filter=["GN"],
            ),
            chunk_from,
            chunk_to,
        ),
        hsp.checkpoint_path_for_chunk(
            tmp_path,
            hsp.build_query(
                from_loc="HAT",
                to_loc="FPK",
                from_date="2026-01-05",
                to_date="2026-01-11",
                toc_filter=["GN"],
            ),
            chunk_from,
            chunk_to,
        ),
        hsp.checkpoint_path_for_chunk(
            tmp_path,
            base,
            date(2026, 1, 5),
            date(2026, 1, 10),
        ),
        hsp.checkpoint_path_for_chunk(
            tmp_path,
            hsp.build_query(
                from_loc="HAT",
                to_loc="KGX",
                from_date="2026-01-05",
                to_date="2026-01-11",
                from_time="0800",
                to_time="0930",
                toc_filter=["GN"],
            ),
            chunk_from,
            chunk_to,
        ),
        hsp.checkpoint_path_for_chunk(
            tmp_path,
            hsp.build_query(
                from_loc="HAT",
                to_loc="KGX",
                from_date="2026-01-05",
                to_date="2026-01-11",
                days="SATURDAY",
                toc_filter=["GN"],
            ),
            chunk_from,
            chunk_to,
        ),
        hsp.checkpoint_path_for_chunk(
            tmp_path,
            hsp.build_query(
                from_loc="HAT",
                to_loc="KGX",
                from_date="2026-01-05",
                to_date="2026-01-11",
                toc_filter=None,
            ),
            chunk_from,
            chunk_to,
        ),
        hsp.checkpoint_path_for_chunk(
            tmp_path,
            hsp.build_query(
                from_loc="HAT",
                to_loc="KGX",
                from_date="2026-01-05",
                to_date="2026-01-11",
                toc_filter=["GN"],
                tolerance=[3, 5, 15],
            ),
            chunk_from,
            chunk_to,
        ),
    ]
    assert len(set(variants)) == len(variants)


def test_format_summary_weighted_aggregation_across_chunks() -> None:
    """Weight punctuality and deduplicate matched counts across chunks."""
    query = hsp.build_query(
        from_loc="HAT",
        to_loc="KGX",
        from_date="2026-01-05",
        to_date="2026-01-18",
        toc_filter=["GN"],
    )
    chunk1 = hsp.parse_service_metrics_response(
        _sample_hsp_payload(
            matched="5",
            metrics=[
                {
                    "tolerance_value": "3",
                    "num_tolerance": "4",
                    "num_not_tolerance": "1",
                    "percent_tolerance": "80.0",
                    "global_tolerance": False,
                },
                {
                    "tolerance_value": "5",
                    "num_tolerance": "5",
                    "num_not_tolerance": "0",
                    "percent_tolerance": "100.0",
                    "global_tolerance": True,
                },
            ],
        ),
        query,
        date(2026, 1, 5),
        date(2026, 1, 11),
    )
    chunk2 = hsp.parse_service_metrics_response(
        _sample_hsp_payload(
            matched="10",
            metrics=[
                {
                    "tolerance_value": "3",
                    "num_tolerance": "5",
                    "num_not_tolerance": "5",
                    "percent_tolerance": "50.0",
                    "global_tolerance": False,
                },
                {
                    "tolerance_value": "5",
                    "num_tolerance": "8",
                    "num_not_tolerance": "2",
                    "percent_tolerance": "80.0",
                    "global_tolerance": True,
                },
            ],
        ),
        query,
        date(2026, 1, 12),
        date(2026, 1, 18),
    )
    result = hsp.HspProbeResult(
        query=query,
        dataframe=pl.concat([chunk1, chunk2], how="vertical"),
        fetched_chunks=1,
        resumed_chunks=1,
        checkpoint_paths=(),
    )

    summary = hsp.format_summary(result)

    assert "HAT -> KGX" in summary
    assert "2026-01-05 to 2026-01-18" in summary
    assert "TOC: GN" in summary
    assert "Chunks: 2 total (1 fetched, 1 resumed)" in summary
    assert "<=3m" in summary
    assert "<=5m" in summary
    # Total matched across 2 chunks is 5 + 10 = 15 (not 30 from 2 tolerances).
    # Weighted <=3m is (4 + 5) / (5 + 10) = 60.0% (not unweighted 65.0%).
    # Weighted <=5m is (5 + 8) / (5 + 10) = 86.7% (not unweighted 90.0%).
    data_lines = [line for line in summary.splitlines() if line.startswith("GN")]
    assert len(data_lines) == 1
    assert "15" in data_lines[0]
    assert "60.0%" in data_lines[0]
    assert "86.7%" in data_lines[0]


def test_format_summary_empty_results() -> None:
    """Render a clear empty-results message with chunk counts."""
    query = hsp.build_query(
        from_loc="HAT",
        to_loc="KGX",
        from_date="2026-01-05",
        to_date="2026-01-11",
    )
    result = hsp.HspProbeResult(
        query=query,
        dataframe=pl.DataFrame(schema=hsp.HSP_METRICS_SCHEMA),
        fetched_chunks=1,
        resumed_chunks=0,
        checkpoint_paths=(),
    )

    summary = hsp.format_summary(result)

    assert "Chunks: 1 total (1 fetched, 0 resumed)" in summary
    assert "No matching services found." in summary


def test_compute_weighted_punctuality_fallback_paths() -> None:
    """Cover matched-weighted, unweighted, and None punctuality fallbacks."""
    # Fallback 1a: counts are None -> weight percent_tolerance by matched.
    none_count_rows = [
        {
            "num_tolerance": None,
            "num_not_tolerance": None,
            "percent_tolerance": 80.0,
            "matched_services": 5,
        },
        {
            "num_tolerance": None,
            "num_not_tolerance": None,
            "percent_tolerance": 50.0,
            "matched_services": 10,
        },
    ]
    assert hsp._compute_weighted_punctuality(none_count_rows) == pytest.approx(60.0)

    # Fallback 1b: counts are zero -> weight percent_tolerance by matched.
    zero_count_rows = [
        {
            "num_tolerance": 0,
            "num_not_tolerance": 0,
            "percent_tolerance": 90.0,
            "matched_services": 1,
        },
        {
            "num_tolerance": 0,
            "num_not_tolerance": 0,
            "percent_tolerance": 50.0,
            "matched_services": 3,
        },
    ]
    assert hsp._compute_weighted_punctuality(zero_count_rows) == pytest.approx(60.0)

    # Fallback 2: matched_services is None or zero -> unweighted mean.
    unweighted_rows = [
        {
            "num_tolerance": None,
            "num_not_tolerance": None,
            "percent_tolerance": 80.0,
            "matched_services": None,
        },
        {
            "num_tolerance": 0,
            "num_not_tolerance": 0,
            "percent_tolerance": 60.0,
            "matched_services": 0,
        },
    ]
    assert hsp._compute_weighted_punctuality(unweighted_rows) == pytest.approx(70.0)

    # Fallback 3: empty rows or rows without percentages return None.
    assert hsp._compute_weighted_punctuality([]) is None
    assert (
        hsp._compute_weighted_punctuality(
            [
                {
                    "num_tolerance": None,
                    "num_not_tolerance": None,
                    "percent_tolerance": None,
                    "matched_services": 5,
                },
                {
                    "num_tolerance": 0,
                    "num_not_tolerance": 0,
                    "percent_tolerance": None,
                    "matched_services": 0,
                },
            ]
        )
        is None
    )


def test_format_summary_fallback_aggregation_and_missing_metrics() -> None:
    """Render fallback punctuality percentages and '-' for missing metrics."""
    query = hsp.build_query(
        from_loc="HAT",
        to_loc="KGX",
        from_date="2026-01-05",
        to_date="2026-01-18",
    )
    chunk1 = hsp.parse_service_metrics_response(
        {
            "Services": [
                # Missing counts -> matched_services-weighted fallback.
                {
                    "serviceAttributesMetrics": {
                        "origin_location": "CBG",
                        "destination_location": "KGX",
                        "gbtt_ptd": "0742",
                        "gbtt_pta": "0808",
                        "toc_code": "GN",
                        "matched_services": "5",
                        "rids": [],
                    },
                    "Metrics": [
                        {
                            "tolerance_value": "3",
                            "num_tolerance": "",
                            "num_not_tolerance": "",
                            "percent_tolerance": "80.0",
                            "global_tolerance": False,
                        }
                    ],
                },
                # Missing matched_services -> unweighted percent fallback.
                {
                    "serviceAttributesMetrics": {
                        "origin_location": "CBG",
                        "destination_location": "KGX",
                        "gbtt_ptd": "0752",
                        "gbtt_pta": "0818",
                        "toc_code": "GN",
                        "matched_services": "",
                        "rids": [],
                    },
                    "Metrics": [
                        {
                            "tolerance_value": "3",
                            "num_tolerance": "",
                            "num_not_tolerance": "",
                            "percent_tolerance": "80.0",
                            "global_tolerance": False,
                        }
                    ],
                },
                # Tolerance row with no numeric values -> renders "-".
                {
                    "serviceAttributesMetrics": {
                        "origin_location": "CBG",
                        "destination_location": "KGX",
                        "gbtt_ptd": "0802",
                        "gbtt_pta": "0828",
                        "toc_code": "GN",
                        "matched_services": "3",
                        "rids": [],
                    },
                    "Metrics": [
                        {
                            "tolerance_value": "3",
                            "num_tolerance": "",
                            "num_not_tolerance": "",
                            "percent_tolerance": "",
                            "global_tolerance": "",
                        }
                    ],
                },
                # Service with empty Metrics -> renders "-" in <=3m column.
                {
                    "serviceAttributesMetrics": {
                        "origin_location": "CBG",
                        "destination_location": "KGX",
                        "gbtt_ptd": "0812",
                        "gbtt_pta": "0838",
                        "toc_code": "GN",
                        "matched_services": "4",
                        "rids": [],
                    },
                    "Metrics": [],
                },
            ]
        },
        query,
        date(2026, 1, 5),
        date(2026, 1, 11),
    )
    chunk2 = hsp.parse_service_metrics_response(
        {
            "Services": [
                {
                    "serviceAttributesMetrics": {
                        "origin_location": "CBG",
                        "destination_location": "KGX",
                        "gbtt_ptd": "0742",
                        "gbtt_pta": "0808",
                        "toc_code": "GN",
                        "matched_services": "10",
                        "rids": [],
                    },
                    "Metrics": [
                        {
                            "tolerance_value": "3",
                            "num_tolerance": "0",
                            "num_not_tolerance": "0",
                            "percent_tolerance": "50.0",
                            "global_tolerance": False,
                        }
                    ],
                },
                {
                    "serviceAttributesMetrics": {
                        "origin_location": "CBG",
                        "destination_location": "KGX",
                        "gbtt_ptd": "0752",
                        "gbtt_pta": "0818",
                        "toc_code": "GN",
                        "matched_services": "0",
                        "rids": [],
                    },
                    "Metrics": [
                        {
                            "tolerance_value": "3",
                            "num_tolerance": "0",
                            "num_not_tolerance": "0",
                            "percent_tolerance": "60.0",
                            "global_tolerance": False,
                        }
                    ],
                },
            ]
        },
        query,
        date(2026, 1, 12),
        date(2026, 1, 18),
    )
    result = hsp.HspProbeResult(
        query=query,
        dataframe=pl.concat([chunk1, chunk2], how="vertical"),
        fetched_chunks=2,
        resumed_chunks=0,
        checkpoint_paths=(),
    )

    summary = hsp.format_summary(result)
    rows_by_ptd = {
        line.split()[3]: line.split()
        for line in summary.splitlines()
        if line.startswith("GN")
    }

    assert rows_by_ptd["0742"][-2:] == ["15", "60.0%"]
    assert rows_by_ptd["0752"][-2:] == ["0", "70.0%"]
    assert rows_by_ptd["0802"][-2:] == ["3", "-"]
    assert rows_by_ptd["0812"][-2:] == ["4", "-"]

    # Also verify a result where the only service has empty Metrics.
    empty_metrics_only = hsp.parse_service_metrics_response(
        _sample_hsp_payload(matched="2", ptd="0822", pta="0848", metrics=[]),
        query,
        date(2026, 1, 5),
        date(2026, 1, 11),
    )
    only_summary = hsp.format_summary(
        hsp.HspProbeResult(
            query=query,
            dataframe=empty_metrics_only,
            fetched_chunks=1,
            resumed_chunks=0,
            checkpoint_paths=(),
        )
    )
    only_lines = [
        line.split() for line in only_summary.splitlines() if line.startswith("GN")
    ]
    assert only_lines == [["GN", "CBG", "KGX", "0822", "0848", "2"]]


def test_format_summary_mixed_counts_falls_back_to_matched_weighted() -> None:
    """Avoid dropping count-missing chunks when aggregating mixed chunks."""
    query = hsp.build_query(
        from_loc="HAT",
        to_loc="KGX",
        from_date="2026-01-05",
        to_date="2026-01-18",
    )
    chunk1 = hsp.parse_service_metrics_response(
        _sample_hsp_payload(
            matched="5",
            metrics=[
                {
                    "tolerance_value": "3",
                    "num_tolerance": "4",
                    "num_not_tolerance": "1",
                    "percent_tolerance": "80.0",
                    "global_tolerance": False,
                }
            ],
        ),
        query,
        date(2026, 1, 5),
        date(2026, 1, 11),
    )
    chunk2 = hsp.parse_service_metrics_response(
        _sample_hsp_payload(
            matched="10",
            metrics=[
                {
                    "tolerance_value": "3",
                    "num_tolerance": "",
                    "num_not_tolerance": "",
                    "percent_tolerance": "50.0",
                    "global_tolerance": False,
                }
            ],
        ),
        query,
        date(2026, 1, 12),
        date(2026, 1, 18),
    )
    result = hsp.HspProbeResult(
        query=query,
        dataframe=pl.concat([chunk1, chunk2], how="vertical"),
        fetched_chunks=2,
        resumed_chunks=0,
        checkpoint_paths=(),
    )

    summary = hsp.format_summary(result)
    data_lines = [line for line in summary.splitlines() if line.startswith("GN")]
    assert len(data_lines) == 1
    # Weighted across both chunks: (5 * 80.0 + 10 * 50.0) / 15 = 60.0%
    # (rather than 80.0% from silently dropping chunk 2).
    assert data_lines[0].split()[-2:] == ["15", "60.0%"]


def test_resolve_base_url_precedence_and_validation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Resolve base URL from explicit arg, env var, or default."""
    monkeypatch.delenv("RDM_HSP_BASE_URL", raising=False)
    assert hsp.resolve_base_url() == hsp.DEFAULT_HSP_URL

    monkeypatch.setenv("RDM_HSP_BASE_URL", "https://env.rdm.test/serviceMetrics")
    assert hsp.resolve_base_url() == "https://env.rdm.test/serviceMetrics"
    assert (
        hsp.resolve_base_url("https://flag.rdm.test/serviceMetrics")
        == "https://flag.rdm.test/serviceMetrics"
    )

    with pytest.raises(ValueError, match="base_url"):
        hsp.resolve_base_url("   ")


def test_default_london_corridors_are_valid_unique_and_comprehensive() -> None:
    """Validate curated London corridors for format, uniqueness, and coverage."""
    corridors = hsp.DEFAULT_LONDON_CORRIDORS
    assert 35 <= len(corridors) <= 55
    assert len(set(corridors)) == len(corridors)

    for from_loc, to_loc in corridors:
        assert len(from_loc) == 3 and from_loc.isascii() and from_loc.isalpha()
        assert len(to_loc) == 3 and to_loc.isascii() and to_loc.isalpha()
        assert from_loc == from_loc.upper()
        assert to_loc == to_loc.upper()
        assert from_loc != to_loc

    destinations = {to_loc for _, to_loc in corridors}
    expected_termini = {
        "KGX",
        "STP",
        "PAD",
        "WAT",
        "LBG",
        "CHX",
        "CST",
        "VIC",
        "LST",
        "FST",
        "EUS",
        "MYB",
    }
    assert expected_termini.issubset(destinations)

    for required_pair in (
        ("HAT", "KGX"),
        ("SVG", "KGX"),
        ("SAC", "STP"),
        ("BTN", "VIC"),
        ("ECR", "VIC"),
        ("ECR", "LBG"),
        ("RDG", "PAD"),
        ("MAI", "PAD"),
        ("GLD", "WAT"),
        ("WOK", "WAT"),
        ("SEV", "LBG"),
        ("SEV", "CHX"),
        ("CHM", "LST"),
        ("WFJ", "EUS"),
        ("HWY", "MYB"),
    ):
        assert required_pair in corridors


def test_load_corridors_csv_and_json_formats_and_deduplication(
    tmp_path: Path,
) -> None:
    """Load, normalise, and deduplicate corridors from CSV and JSON files."""
    csv_path = tmp_path / "corridors.csv"
    csv_path.write_text(
        " FROM_LOC , to_loc \n hat , kgx \nSVG,KGX\nHAT,KGX\n",
        encoding="utf-8",
    )
    assert hsp.load_corridors(csv_path) == (("HAT", "KGX"), ("SVG", "KGX"))

    bom_csv = tmp_path / "corridors_bom.csv"
    bom_csv.write_text(
        "from_loc,to_loc\nHAT,KGX\nRDG,PAD\n",
        encoding="utf-8-sig",
    )
    assert hsp.load_corridors(bom_csv) == (("HAT", "KGX"), ("RDG", "PAD"))

    json_lists = tmp_path / "corridors_lists.json"
    json_lists.write_text(
        json.dumps([["hat", "kgx"], ["rdg", "pad"], ["HAT", "KGX"]]),
        encoding="utf-8",
    )
    assert hsp.load_corridors(json_lists) == (("HAT", "KGX"), ("RDG", "PAD"))

    json_objs = tmp_path / "corridors_objs.json"
    json_objs.write_text(
        json.dumps(
            [
                {"from_loc": "gld", "to_loc": "wat"},
                ["sev", "lbg"],
                {"from_loc": "GLD", "to_loc": "WAT"},
            ]
        ),
        encoding="utf-8",
    )
    assert hsp.load_corridors(json_objs) == (("GLD", "WAT"), ("SEV", "LBG"))


def test_load_corridors_rejects_invalid_files_and_entries(tmp_path: Path) -> None:
    """Reject missing files, bad extensions, malformed entries, and self-pairs."""
    with pytest.raises(ValueError, match="does not exist"):
        hsp.load_corridors(tmp_path / "missing.csv")

    with pytest.raises(ValueError, match="directory"):
        hsp.load_corridors(tmp_path)

    bad_ext = tmp_path / "corridors.txt"
    bad_ext.write_text("HAT,KGX\n", encoding="utf-8")
    with pytest.raises(ValueError, match="Unsupported corridors format"):
        hsp.load_corridors(bad_ext)

    bad_csv_cols = tmp_path / "bad_cols.csv"
    bad_csv_cols.write_text("origin,dest\nHAT,KGX\n", encoding="utf-8")
    with pytest.raises(ValueError, match="from_loc"):
        hsp.load_corridors(bad_csv_cols)

    self_pair_csv = tmp_path / "self_pair.csv"
    self_pair_csv.write_text("from_loc,to_loc\nKGX,KGX\n", encoding="utf-8")
    with pytest.raises(ValueError, match="identical"):
        hsp.load_corridors(self_pair_csv)

    bad_crs_json = tmp_path / "bad_crs.json"
    bad_crs_json.write_text(json.dumps([["H1T", "KGX"]]), encoding="utf-8")
    with pytest.raises(ValueError, match="3-letter alphabetic CRS"):
        hsp.load_corridors(bad_crs_json)

    empty_json = tmp_path / "empty.json"
    empty_json.write_text("[]", encoding="utf-8")
    with pytest.raises(ValueError, match="at least one"):
        hsp.load_corridors(empty_json)

    non_list_json = tmp_path / "dict.json"
    non_list_json.write_text('{"from_loc": "HAT", "to_loc": "KGX"}', encoding="utf-8")
    with pytest.raises(ValueError, match="must be a list"):
        hsp.load_corridors(non_list_json)

    bad_item_json = tmp_path / "bad_item.json"
    bad_item_json.write_text(json.dumps([{"from_loc": "HAT"}]), encoding="utf-8")
    with pytest.raises(ValueError, match="to_loc"):
        hsp.load_corridors(bad_item_json)


def test_backfill_multi_corridor_windows_direction_delay_and_resume(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Backfill reverses PM/Saturday corridors, sleeps politely, and resumes."""
    monkeypatch.setenv("RDM_HSP_API_KEY", "test-key")
    corridors = (("HAT", "KGX"), ("RDG", "PAD"))
    seen: list[httpx.Request] = []
    sleeps: list[float] = []
    client = _make_client(
        [httpx.Response(200, json=_sample_hsp_payload(matched="5")) for _ in range(6)],
        seen,
    )

    with client:
        result = hsp.backfill_service_metrics(
            from_date="2026-01-05",
            to_date="2026-01-11",
            corridors=corridors,
            windows=("weekday_am", "weekday_pm", "saturday_late"),
            out_dir=tmp_path,
            chunk_days=7,
            delay_s=1.25,
            client=client,
            sleep=sleeps.append,
        )

    assert result.corridors_processed == 2
    assert result.queries_completed == 6
    assert result.queries_total == 6
    assert result.fetched_chunks == 6
    assert result.resumed_chunks == 0
    assert result.total_rows == 12  # 2 tolerance rows per payload * 6 chunks
    assert result.stopped_early is False
    assert result.errors == ()
    assert len(result.checkpoint_paths) == 6
    # 5 polite delays across 6 consecutive HTTP calls across corridors/windows.
    assert sleeps == [1.25] * 5

    bodies = [json.loads(req.content) for req in seen]
    assert [
        (b["from_loc"], b["to_loc"], b["from_time"], b["to_time"], b["days"])
        for b in bodies
    ] == [
        ("HAT", "KGX", "0730", "0930", "WEEKDAY"),
        ("KGX", "HAT", "1630", "1930", "WEEKDAY"),
        ("KGX", "HAT", "2200", "2359", "SATURDAY"),
        ("RDG", "PAD", "0730", "0930", "WEEKDAY"),
        ("PAD", "RDG", "1630", "1930", "WEEKDAY"),
        ("PAD", "RDG", "2200", "2359", "SATURDAY"),
    ]

    # Second run resumes all 6 chunks with zero HTTP calls and zero sleeps.
    resume_seen: list[httpx.Request] = []
    resume_sleeps: list[float] = []
    resume_client = _make_client([], resume_seen)
    with resume_client:
        resumed = hsp.backfill_service_metrics(
            from_date="2026-01-05",
            to_date="2026-01-11",
            corridors=corridors,
            windows=("weekday_am", "weekday_pm", "saturday_late"),
            out_dir=tmp_path,
            chunk_days=7,
            delay_s=1.25,
            client=resume_client,
            sleep=resume_sleeps.append,
        )

    assert resumed.corridors_processed == 2
    assert resumed.queries_completed == 6
    assert resumed.fetched_chunks == 0
    assert resumed.resumed_chunks == 6
    assert resumed.total_rows == 12
    assert resumed.stopped_early is False
    assert resume_seen == []
    assert resume_sleeps == []


def test_backfill_max_requests_stops_mid_run_and_resumes_cleanly(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Stop cleanly after max_requests HTTP calls and resume next run."""
    monkeypatch.setenv("RDM_HSP_API_KEY", "test-key")
    corridors = (("HAT", "KGX"), ("RDG", "PAD"))

    # 2 corridors * 1 window * 2 date chunks = 4 total chunks.
    seen1: list[httpx.Request] = []
    sleeps1: list[float] = []
    client1 = _make_client(
        [
            httpx.Response(200, json=_sample_hsp_payload(matched="5")),
            httpx.Response(200, json=_sample_hsp_payload(matched="6")),
            httpx.Response(200, json=_sample_hsp_payload(matched="7")),
        ],
        seen1,
    )
    with client1:
        run1 = hsp.backfill_service_metrics(
            from_date="2026-01-01",
            to_date="2026-01-14",
            corridors=corridors,
            windows=("weekday_am",),
            out_dir=tmp_path,
            chunk_days=7,
            delay_s=0.5,
            max_requests=3,
            client=client1,
            sleep=sleeps1.append,
        )

    assert run1.stopped_early is True
    assert run1.corridors_processed == 1
    assert run1.queries_completed == 1
    assert run1.queries_total == 2
    assert run1.fetched_chunks == 3
    assert run1.resumed_chunks == 0
    assert len(seen1) == 3
    assert sleeps1 == [0.5, 0.5]

    # Resume with max_requests=3: 3 checkpoints resumed (0 budget), 1 fetched.
    seen2: list[httpx.Request] = []
    sleeps2: list[float] = []
    client2 = _make_client(
        [httpx.Response(200, json=_sample_hsp_payload(matched="8"))],
        seen2,
    )
    with client2:
        run2 = hsp.backfill_service_metrics(
            from_date="2026-01-01",
            to_date="2026-01-14",
            corridors=corridors,
            windows=("weekday_am",),
            out_dir=tmp_path,
            chunk_days=7,
            delay_s=0.5,
            max_requests=3,
            client=client2,
            sleep=sleeps2.append,
        )

    assert run2.stopped_early is False
    assert run2.corridors_processed == 2
    assert run2.queries_completed == 2
    assert run2.fetched_chunks == 1
    assert run2.resumed_chunks == 3
    assert len(seen2) == 1
    assert sleeps2 == []

    # Invalid max_requests values fail fast.
    for bad_budget in (0, -2, True):
        with pytest.raises(ValueError, match="max_requests"):
            hsp.backfill_service_metrics(
                from_date="2026-01-01",
                to_date="2026-01-07",
                corridors=corridors,
                windows=("weekday_am",),
                out_dir=tmp_path,
                max_requests=bad_budget,
            )


def test_backfill_rejects_empty_and_unknown_windows(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Reject empty windows or unknown window names before any HTTP request."""
    monkeypatch.setenv("RDM_HSP_API_KEY", "test-key")
    corridors = (("HAT", "KGX"),)

    with pytest.raises(ValueError, match="at least one commute window"):
        hsp.backfill_service_metrics(
            from_date="2026-01-05",
            to_date="2026-01-11",
            corridors=corridors,
            windows=(),
            out_dir=tmp_path,
        )

    with pytest.raises(ValueError, match="window must be one of"):
        hsp.backfill_service_metrics(
            from_date="2026-01-05",
            to_date="2026-01-11",
            corridors=corridors,
            windows=("weekday_am", "sunday_midday"),
            out_dir=tmp_path,
        )


@pytest.mark.parametrize("budget", [1, 2])
def test_backfill_max_requests_caps_retry_attempts(
    budget: int,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Count every HTTP retry attempt against max_requests."""
    monkeypatch.setenv("RDM_HSP_API_KEY", "test-key")
    corridors = (("HAT", "KGX"), ("RDG", "PAD"))
    seen: list[httpx.Request] = []

    def always_503(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(503, request=request)

    with httpx.Client(transport=httpx.MockTransport(always_503)) as client:
        res = hsp.backfill_service_metrics(
            from_date="2026-01-05",
            to_date="2026-01-11",
            corridors=corridors,
            windows=("weekday_am",),
            out_dir=tmp_path / f"budget_{budget}",
            max_requests=budget,
            max_retries=5,
            continue_on_error=True,
            client=client,
            sleep=lambda _d: None,
            jitter=lambda d: d,
        )

    assert len(seen) == budget
    assert res.stopped_early is True
    assert res.fetched_chunks == 0
    assert len(res.errors) == 1


def test_backfill_continue_on_error_records_failures_but_fails_fast_on_auth(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Record non-auth HTTP errors when requested, but fail fast on 401/403."""
    monkeypatch.setenv("RDM_HSP_API_KEY", "test-key")
    corridors = (("HAT", "KGX"), ("RDG", "PAD"))

    # Default continue_on_error=False aborts on first HTTP 404.
    client_fail = _make_client([httpx.Response(404)])
    with client_fail, pytest.raises(httpx.HTTPStatusError):
        hsp.backfill_service_metrics(
            from_date="2026-01-05",
            to_date="2026-01-11",
            corridors=corridors,
            windows=("weekday_am",),
            out_dir=tmp_path,
            client=client_fail,
            sleep=lambda _d: None,
        )

    # With continue_on_error=True, 404 is recorded and second corridor succeeds.
    sleeps: list[float] = []
    client_continue = _make_client(
        [
            httpx.Response(404),
            httpx.Response(200, json=_sample_hsp_payload(matched="5")),
        ]
    )
    with client_continue:
        res = hsp.backfill_service_metrics(
            from_date="2026-01-05",
            to_date="2026-01-11",
            corridors=corridors,
            windows=("weekday_am",),
            out_dir=tmp_path,
            delay_s=1.0,
            continue_on_error=True,
            client=client_continue,
            sleep=sleeps.append,
        )

    assert res.corridors_processed == 1
    assert res.fetched_chunks == 1
    assert res.queries_completed == 1
    assert res.queries_total == 2
    assert len(res.errors) == 1
    assert res.errors[0].from_loc == "HAT"
    assert res.errors[0].to_loc == "KGX"
    assert res.errors[0].window == "weekday_am"
    # Polite delay still applied after failed HTTP request before next corridor.
    assert sleeps == [1.0]

    # Auth errors (401 and 403) MUST fail fast even when continue_on_error=True.
    for auth_status in (401, 403):
        seen_auth: list[httpx.Request] = []
        auth_client = _make_client(
            [
                httpx.Response(auth_status),
                httpx.Response(200, json=_sample_hsp_payload(matched="5")),
            ],
            seen_auth,
        )
        with auth_client, pytest.raises(httpx.HTTPStatusError) as exc_info:
            hsp.backfill_service_metrics(
                from_date="2026-01-05",
                to_date="2026-01-11",
                corridors=corridors,
                windows=("weekday_am",),
                out_dir=tmp_path / f"auth_{auth_status}",
                continue_on_error=True,
                client=auth_client,
                sleep=lambda _d: None,
            )
        assert exc_info.value.response.status_code == auth_status
        assert len(seen_auth) == 1


def test_backfill_continue_on_error_handles_connect_json_and_validates_retries(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Handle transport/JSON failures under continue_on_error; reject bad retries."""
    monkeypatch.setenv("RDM_HSP_API_KEY", "test-key")
    corridors = (("HAT", "KGX"), ("RDG", "PAD"))

    # (a) httpx.ConnectError on corridor 1 while corridor 2 succeeds.
    connect_client = _make_client(
        [
            httpx.ConnectError("network down"),
            httpx.Response(200, json=_sample_hsp_payload(matched="5")),
        ]
    )
    with connect_client:
        connect_res = hsp.backfill_service_metrics(
            from_date="2026-01-05",
            to_date="2026-01-11",
            corridors=corridors,
            windows=("weekday_am",),
            out_dir=tmp_path / "connect",
            max_retries=0,
            continue_on_error=True,
            client=connect_client,
            sleep=lambda _d: None,
        )

    assert connect_res.corridors_processed == 1
    assert connect_res.fetched_chunks == 1
    assert connect_res.queries_completed == 1
    assert len(connect_res.errors) == 1
    assert connect_res.errors[0].from_loc == "HAT"
    assert "network down" in connect_res.errors[0].message

    # (b) Malformed non-JSON HTTP 200 response on corridor 1 while corridor 2 succeeds.
    malformed_client = _make_client(
        [
            httpx.Response(
                200,
                content=b"<html>gateway error</html>",
                headers={"content-type": "text/html"},
            ),
            httpx.Response(200, json=_sample_hsp_payload(matched="5")),
        ]
    )
    with malformed_client:
        json_res = hsp.backfill_service_metrics(
            from_date="2026-01-05",
            to_date="2026-01-11",
            corridors=corridors,
            windows=("weekday_am",),
            out_dir=tmp_path / "malformed_json",
            max_retries=0,
            continue_on_error=True,
            client=malformed_client,
            sleep=lambda _d: None,
        )

    assert json_res.corridors_processed == 1
    assert json_res.fetched_chunks == 1
    assert json_res.queries_completed == 1
    assert len(json_res.errors) == 1
    assert json_res.errors[0].from_loc == "HAT"

    # (c) Invalid retry config raises ValueError even when continue_on_error=True.
    seen_bad: list[httpx.Request] = []
    bad_client = _make_client([], seen_bad)
    with bad_client:
        for bad_kwargs, match in (
            ({"max_retries": -1}, "max_retries"),
            ({"max_retries": True}, "max_retries"),
            ({"base_backoff_s": -0.5}, "base_backoff_s"),
            ({"base_backoff_s": float("nan")}, "base_backoff_s"),
            ({"max_backoff_s": -1.0}, "max_backoff_s"),
            ({"max_backoff_s": float("inf")}, "max_backoff_s"),
        ):
            with pytest.raises(ValueError, match=match):
                hsp.backfill_service_metrics(
                    from_date="2026-01-05",
                    to_date="2026-01-11",
                    corridors=corridors,
                    windows=("weekday_am",),
                    out_dir=tmp_path / "bad_retry",
                    continue_on_error=True,
                    client=bad_client,
                    sleep=lambda _d: None,
                    **bad_kwargs,  # type: ignore[arg-type]
                )
    assert seen_bad == []


def test_backfill_reuses_single_httpx_client_across_corridors_when_client_none(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Construct only one httpx.Client across corridors when client is None."""
    monkeypatch.setenv("RDM_HSP_API_KEY", "test-key")
    real_client_cls = httpx.Client
    created_clients = 0
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json=_sample_hsp_payload(matched="5"))

    def counting_client_factory(*args: Any, **kwargs: Any) -> httpx.Client:
        nonlocal created_clients
        created_clients += 1
        return real_client_cls(
            *args,
            transport=httpx.MockTransport(handler),
            **kwargs,
        )

    monkeypatch.setattr(hsp.httpx, "Client", counting_client_factory)

    res = hsp.backfill_service_metrics(
        from_date="2026-01-05",
        to_date="2026-01-11",
        corridors=(("HAT", "KGX"), ("RDG", "PAD")),
        windows=("weekday_am", "weekday_pm"),
        out_dir=tmp_path,
        client=None,
        sleep=lambda _d: None,
    )

    assert created_clients == 1
    assert len(seen) == 4
    assert res.corridors_processed == 2
    assert res.queries_completed == 4


def test_cli_hsp_backfill_end_to_end_and_error_codes(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Wire `commute-etl hsp backfill` flags, summary output, and exit codes."""
    from commute_etl import cli

    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    corridors_file = tmp_path / "corridors.json"
    corridors_file.write_text(
        json.dumps([["HAT", "KGX"], ["RDG", "PAD"]]),
        encoding="utf-8",
    )

    recorded: dict[str, Any] = {}

    def fake_backfill(**kwargs: Any) -> hsp.HspBackfillResult:
        recorded.update(kwargs)
        return hsp.HspBackfillResult(
            corridors_processed=1,
            windows=("weekday_am", "weekday_pm"),
            queries_completed=2,
            queries_total=4,
            fetched_chunks=2,
            resumed_chunks=1,
            total_rows=18,
            stopped_early=True,
            checkpoint_paths=(),
            errors=(
                hsp.HspBackfillError(
                    from_loc="RDG",
                    to_loc="PAD",
                    window="weekday_am",
                    message="503 Service Unavailable",
                ),
            ),
        )

    monkeypatch.setattr(hsp, "backfill_service_metrics", fake_backfill)

    exit_code = cli.main(
        [
            "hsp",
            "backfill",
            "--corridors",
            str(corridors_file),
            "--windows",
            "weekday_am",
            "weekday_pm",
            "--from-date",
            "2026-01-05",
            "--to-date",
            "2026-01-18",
            "--chunk-days",
            "7",
            "--delay-s",
            "0.5",
            "--tolerance",
            "3",
            "5",
            "10",
            "--toc-filter",
            "GN",
            "TL",
            "--max-requests",
            "2",
            "--out-dir",
            str(tmp_path / "out"),
            "--base-url",
            "https://custom.rdm.test/serviceMetrics",
            "--force",
            "--continue-on-error",
        ]
    )

    assert exit_code == 0
    assert recorded == {
        "from_date": "2026-01-05",
        "to_date": "2026-01-18",
        "corridors": (("HAT", "KGX"), ("RDG", "PAD")),
        "windows": ["weekday_am", "weekday_pm"],
        "toc_filter": ["GN", "TL"],
        "tolerance": [3, 5, 10],
        "out_dir": tmp_path / "out",
        "chunk_days": 7,
        "delay_s": 0.5,
        "max_requests": 2,
        "base_url": "https://custom.rdm.test/serviceMetrics",
        "force": True,
        "continue_on_error": True,
    }
    captured = capsys.readouterr()
    assert "1 corridors processed" in captured.out
    assert "2 fetched, 1 resumed" in captured.out
    assert "Rows: 18" in captured.out
    assert "Stopped early" in captured.out
    assert "Errors: 1" in captured.out

    # Invalid corridors file returns exit code 2.
    bad_exit = cli.main(
        [
            "hsp",
            "backfill",
            "--corridors",
            str(tmp_path / "nope.csv"),
            "--from-date",
            "2026-01-05",
            "--to-date",
            "2026-01-11",
        ]
    )
    assert bad_exit == 2
    assert "does not exist" in capsys.readouterr().err

    # Uncaught HTTP errors return exit code 1.
    def boom_http(**_kwargs: Any) -> hsp.HspBackfillResult:
        req = httpx.Request("POST", "https://rdm.test/serviceMetrics")
        raise httpx.HTTPStatusError(
            "401 Unauthorized",
            request=req,
            response=httpx.Response(401, request=req),
        )

    monkeypatch.setattr(hsp, "backfill_service_metrics", boom_http)
    auth_exit = cli.main(
        [
            "hsp",
            "backfill",
            "--from-date",
            "2026-01-05",
            "--to-date",
            "2026-01-11",
        ]
    )
    assert auth_exit == 1
    assert "401 Unauthorized" in capsys.readouterr().err
