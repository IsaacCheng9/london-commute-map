"""Shared polite HTTP retry helpers built on httpx."""

import math
import random
import time
from collections.abc import Callable
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from typing import Any

import httpx

RETRYABLE_STATUS_CODES: frozenset[int] = frozenset({429, 500, 502, 503, 504})


def _default_jitter(delay_s: float) -> float:
    """Apply equal jitter to a backoff delay in seconds.

    Args:
        delay_s: Base exponential backoff delay in seconds.

    Returns:
        Jittered delay sampled uniformly from [0.5 * delay_s, delay_s].
    """
    return random.uniform(0.5 * delay_s, delay_s)


def _parse_retry_after(
    header_value: str | None,
    now: Callable[[], datetime],
) -> float | None:
    """Parse an HTTP Retry-After header into a non-negative delay in seconds.

    Supports both delta-seconds (e.g. "120") and HTTP-date formats.

    Args:
        header_value: Raw Retry-After header value, if present.
        now: Callable returning the current UTC datetime.

    Returns:
        Delay in seconds clamped to at least 0.0, or None if missing/invalid.
    """
    if header_value is None:
        return None
    stripped = header_value.strip()
    if not stripped:
        return None

    try:
        seconds = float(stripped)
    except ValueError:
        pass
    else:
        if math.isfinite(seconds):
            return max(seconds, 0.0)
        return None

    try:
        retry_at = parsedate_to_datetime(stripped)
    except TypeError, ValueError, IndexError, OverflowError:
        return None

    if retry_at.tzinfo is None:
        retry_at = retry_at.replace(tzinfo=UTC)
    return max((retry_at - now()).total_seconds(), 0.0)


def _compute_delay(
    attempt: int,
    base_backoff_s: float,
    max_backoff_s: float,
    retry_after_s: float | None,
    jitter: Callable[[float], float],
) -> float:
    """Compute the sleep duration before the next retry attempt.

    Args:
        attempt: Zero-based index of the failed attempt.
        base_backoff_s: Initial exponential backoff delay in seconds.
        max_backoff_s: Upper bound on any computed delay in seconds.
        retry_after_s: Parsed Retry-After delay in seconds, if provided.
        jitter: Callable applied to exponential backoff delays.

    Returns:
        Non-negative sleep duration capped at max_backoff_s.
    """
    if retry_after_s is not None:
        return min(max(retry_after_s, 0.0), max_backoff_s)
    exponential = min(base_backoff_s * (2**attempt), max_backoff_s)
    return min(max(jitter(exponential), 0.0), max_backoff_s)


def request_with_retry(
    client: httpx.Client,
    method: str,
    url: str,
    *,
    max_retries: int = 3,
    base_backoff_s: float = 0.5,
    max_backoff_s: float = 30.0,
    sleep: Callable[[float], None] | None = None,
    jitter: Callable[[float], float] = _default_jitter,
    now: Callable[[], datetime] | None = None,
    **request_kwargs: Any,
) -> httpx.Response:
    """Execute an HTTP request with polite retries and exponential backoff.

    Retries on HTTP 429 (honouring numeric or HTTP-date Retry-After headers),
    retryable 5xx statuses (500, 502, 503, 504), and httpx.TransportError.
    Non-retryable 4xx responses fail immediately via raise_for_status().

    Args:
        client: Active httpx.Client used to send the request.
        method: HTTP method (e.g. "GET", "POST").
        url: Target URL or path relative to client.base_url.
        max_retries: Maximum number of retry attempts after the initial try.
        base_backoff_s: Base exponential backoff delay in seconds.
        max_backoff_s: Maximum delay in seconds for backoff or Retry-After.
        sleep: Callable used to wait between attempts.
        jitter: Callable mapping raw backoff seconds to jittered seconds.
        now: Optional UTC clock callable used when parsing HTTP-date headers.
        **request_kwargs: Additional keyword arguments forwarded to
            client.request().

    Returns:
        The successful httpx.Response.

    Raises:
        ValueError: If max_retries, base_backoff_s, or max_backoff_s is
            negative.
        httpx.HTTPStatusError: On non-retryable HTTP errors or after
            exhausting retries on retryable status codes.
        httpx.TransportError: After exhausting retries on transport errors.
    """
    if max_retries < 0:
        raise ValueError("max_retries must be non-negative")
    if base_backoff_s < 0:
        raise ValueError("base_backoff_s must be non-negative")
    if max_backoff_s < 0:
        raise ValueError("max_backoff_s must be non-negative")

    clock = now if now is not None else lambda: datetime.now(UTC)
    wait = sleep if sleep is not None else time.sleep

    for attempt in range(max_retries + 1):
        try:
            response = client.request(method, url, **request_kwargs)
        except httpx.TransportError:
            if attempt == max_retries:
                raise
            delay = _compute_delay(attempt, base_backoff_s, max_backoff_s, None, jitter)
            wait(delay)
            continue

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
            wait(delay)
            continue

        response.raise_for_status()
        return response

    raise RuntimeError("Request loop exited unexpectedly")
