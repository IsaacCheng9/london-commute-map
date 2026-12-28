"""Unit tests for commute_etl.http."""

from datetime import UTC, datetime
from email.utils import format_datetime

import httpx
import pytest

from commute_etl.http import _default_jitter, request_with_retry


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


def test_request_with_retry_succeeds_immediately() -> None:
    """Return a 200 response on the first try without sleeping."""
    seen: list[httpx.Request] = []
    sleeps: list[float] = []
    client = _make_client([httpx.Response(200, json={"ok": True})], seen)

    with client:
        response = request_with_retry(
            client,
            "GET",
            "https://example.test/status",
            params={"line": "victoria"},
            headers={"X-Test": "1"},
            sleep=sleeps.append,
            jitter=lambda d: d,
        )

    assert response.status_code == 200
    assert response.json() == {"ok": True}
    assert sleeps == []
    assert len(seen) == 1
    assert seen[0].url.params["line"] == "victoria"
    assert seen[0].headers["X-Test"] == "1"


def test_request_with_retry_honours_numeric_retry_after_and_caps() -> None:
    """Honour numeric Retry-After on 429 and cap delays at max_backoff_s."""
    sleeps: list[float] = []
    client = _make_client(
        [
            httpx.Response(429, headers={"Retry-After": "2.5"}),
            httpx.Response(429, headers={"Retry-After": "120"}),
            httpx.Response(200, text="ok"),
        ]
    )

    with client:
        response = request_with_retry(
            client,
            "GET",
            "https://example.test/data",
            max_retries=3,
            base_backoff_s=1.0,
            max_backoff_s=10.0,
            sleep=sleeps.append,
            jitter=lambda d: d,
        )

    assert response.status_code == 200
    assert sleeps == [2.5, 10.0]


def test_request_with_retry_honours_http_date_retry_after() -> None:
    """Parse HTTP-date Retry-After headers relative to the injected clock."""
    fixed_now = datetime(2026, 6, 1, 12, 0, 0, tzinfo=UTC)
    future_date = format_datetime(
        datetime(2026, 6, 1, 12, 0, 7, tzinfo=UTC),
        usegmt=True,
    )
    past_date = format_datetime(
        datetime(2026, 6, 1, 11, 59, 50, tzinfo=UTC),
        usegmt=True,
    )
    sleeps: list[float] = []
    client = _make_client(
        [
            httpx.Response(429, headers={"Retry-After": future_date}),
            httpx.Response(429, headers={"Retry-After": past_date}),
            httpx.Response(200, text="ok"),
        ]
    )

    with client:
        response = request_with_retry(
            client,
            "GET",
            "https://example.test/data",
            max_retries=3,
            max_backoff_s=30.0,
            sleep=sleeps.append,
            jitter=lambda d: d,
            now=lambda: fixed_now,
        )

    assert response.status_code == 200
    assert sleeps == [7.0, 0.0]


@pytest.mark.parametrize("header_value", ["not-a-date", "nan", "inf", ""])
def test_request_with_retry_falls_back_on_invalid_retry_after(
    header_value: str,
) -> None:
    """Fall back to exponential backoff when Retry-After is invalid."""
    sleeps: list[float] = []
    client = _make_client(
        [
            httpx.Response(429, headers={"Retry-After": header_value}),
            httpx.Response(200, text="ok"),
        ]
    )

    with client:
        response = request_with_retry(
            client,
            "GET",
            "https://example.test/data",
            max_retries=2,
            base_backoff_s=1.5,
            max_backoff_s=10.0,
            sleep=sleeps.append,
            jitter=lambda d: d,
        )

    assert response.status_code == 200
    assert sleeps == [1.5]


@pytest.mark.parametrize("status_code", [500, 502, 503, 504])
def test_request_with_retry_retries_5xx_with_exponential_backoff(
    status_code: int,
) -> None:
    """Retry retryable 5xx responses using capped exponential backoff."""
    sleeps: list[float] = []
    client = _make_client(
        [
            httpx.Response(status_code),
            httpx.Response(status_code),
            httpx.Response(status_code),
            httpx.Response(200, text="recovered"),
        ]
    )

    with client:
        response = request_with_retry(
            client,
            "GET",
            "https://example.test/data",
            max_retries=3,
            base_backoff_s=1.0,
            max_backoff_s=3.0,
            sleep=sleeps.append,
            jitter=lambda d: d,
        )

    assert response.status_code == 200
    assert sleeps == [1.0, 2.0, 3.0]


def test_request_with_retry_retries_transport_errors() -> None:
    """Retry transient httpx.TransportError failures and return on recovery."""
    sleeps: list[float] = []
    client = _make_client(
        [
            httpx.ConnectError("connection reset"),
            httpx.ReadTimeout("timed out"),
            httpx.Response(200, text="ok"),
        ]
    )

    with client:
        response = request_with_retry(
            client,
            "GET",
            "https://example.test/data",
            max_retries=2,
            base_backoff_s=0.5,
            max_backoff_s=10.0,
            sleep=sleeps.append,
            jitter=lambda d: d * 0.5,
        )

    assert response.status_code == 200
    assert sleeps == [0.25, 0.5]


@pytest.mark.parametrize("status_code", [400, 401, 403, 404, 422])
def test_request_with_retry_fails_immediately_on_non_retryable_4xx(
    status_code: int,
) -> None:
    """Raise HTTPStatusError immediately without retrying on non-429 4xx."""
    seen: list[httpx.Request] = []
    sleeps: list[float] = []
    client = _make_client([httpx.Response(status_code)], seen)

    with client, pytest.raises(httpx.HTTPStatusError) as exc_info:
        request_with_retry(
            client,
            "GET",
            "https://example.test/missing",
            max_retries=3,
            sleep=sleeps.append,
            jitter=lambda d: d,
        )

    assert exc_info.value.response.status_code == status_code
    assert len(seen) == 1
    assert sleeps == []


def test_request_with_retry_exhausts_status_retries() -> None:
    """Raise HTTPStatusError after exhausting retries on 503 responses."""
    seen: list[httpx.Request] = []
    sleeps: list[float] = []
    client = _make_client(
        [httpx.Response(503), httpx.Response(503), httpx.Response(503)],
        seen,
    )

    with client, pytest.raises(httpx.HTTPStatusError) as exc_info:
        request_with_retry(
            client,
            "GET",
            "https://example.test/down",
            max_retries=2,
            base_backoff_s=0.5,
            max_backoff_s=10.0,
            sleep=sleeps.append,
            jitter=lambda d: d,
        )

    assert exc_info.value.response.status_code == 503
    assert len(seen) == 3
    assert sleeps == [0.5, 1.0]


def test_request_with_retry_exhausts_transport_retries() -> None:
    """Re-raise TransportError after exhausting all retry attempts."""
    seen: list[httpx.Request] = []
    sleeps: list[float] = []
    client = _make_client(
        [
            httpx.ConnectError("boom 1"),
            httpx.ConnectError("boom 2"),
        ],
        seen,
    )

    with client, pytest.raises(httpx.ConnectError, match="boom 2"):
        request_with_retry(
            client,
            "GET",
            "https://example.test/down",
            max_retries=1,
            base_backoff_s=0.25,
            sleep=sleeps.append,
            jitter=lambda d: d,
        )

    assert len(seen) == 2
    assert sleeps == [0.25]


def test_request_with_retry_zero_retries_makes_single_attempt() -> None:
    """Perform exactly one attempt and no sleeps when max_retries is zero."""
    sleeps: list[float] = []
    client = _make_client([httpx.Response(500)])

    with client, pytest.raises(httpx.HTTPStatusError):
        request_with_retry(
            client,
            "GET",
            "https://example.test/fail",
            max_retries=0,
            sleep=sleeps.append,
            jitter=lambda d: d,
        )

    assert sleeps == []


@pytest.mark.parametrize(
    ("max_retries", "base_backoff_s", "max_backoff_s", "message"),
    [
        (-1, 0.5, 30.0, "max_retries"),
        (3, -0.1, 30.0, "base_backoff_s"),
        (3, 0.5, -1.0, "max_backoff_s"),
    ],
)
def test_request_with_retry_rejects_negative_config(
    max_retries: int,
    base_backoff_s: float,
    max_backoff_s: float,
    message: str,
) -> None:
    """Validate retry and backoff parameters before sending requests."""
    client = _make_client([])

    with client, pytest.raises(ValueError, match=message):
        request_with_retry(
            client,
            "GET",
            "https://example.test",
            max_retries=max_retries,
            base_backoff_s=base_backoff_s,
            max_backoff_s=max_backoff_s,
        )


def test_default_jitter_stays_within_bounds() -> None:
    """Keep default equal jitter within [0.5 * delay, delay]."""
    sample = _default_jitter(4.0)
    assert 2.0 <= sample <= 4.0
