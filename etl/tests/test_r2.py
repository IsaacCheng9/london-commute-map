"""Unit tests for commute_etl.r2."""

from collections.abc import Mapping
from pathlib import Path
from typing import Any

import boto3
import pytest
from botocore.config import Config

from commute_etl.r2 import R2Config, R2Store


class FakeS3Client:
    """In-memory S3 client double implementing the S3Client protocol."""

    def __init__(
        self,
        *,
        page_size: int = 1000,
        delete_errors: list[dict[str, str]] | None = None,
    ) -> None:
        self.objects: dict[tuple[str, str], bytes] = {}
        self.page_size = page_size
        self.delete_errors = delete_errors or []
        self.list_calls: list[dict[str, Any]] = []
        self.delete_batches: list[list[str]] = []
        self.head_overrides: dict[str, dict[str, Any]] = {}

    def upload_file(self, Filename: str, Bucket: str, Key: str) -> None:
        """Store file bytes in memory."""
        self.objects[(Bucket, Key)] = Path(Filename).read_bytes()

    def download_file(self, Bucket: str, Key: str, Filename: str) -> None:
        """Write stored bytes to Filename."""
        data = self.objects[(Bucket, Key)]
        Path(Filename).write_bytes(data)

    def list_objects_v2(self, **kwargs: Any) -> Mapping[str, Any]:
        """Return paginated slices of matching object keys."""
        self.list_calls.append(dict(kwargs))
        bucket = kwargs["Bucket"]
        prefix = kwargs["Prefix"]
        start = int(kwargs.get("ContinuationToken", "0"))

        matching = sorted(
            key
            for obj_bucket, key in self.objects
            if obj_bucket == bucket and key.startswith(prefix)
        )
        page = matching[start : start + self.page_size]
        next_start = start + len(page)
        is_truncated = next_start < len(matching)

        response: dict[str, Any] = {
            "Contents": [{"Key": key} for key in page],
            "IsTruncated": is_truncated,
        }
        if is_truncated:
            response["NextContinuationToken"] = str(next_start)
        return response

    def head_object(self, *, Bucket: str, Key: str) -> Mapping[str, Any]:
        """Return ContentLength for an existing key or raise KeyError."""
        if Key in self.head_overrides:
            return self.head_overrides[Key]
        if (Bucket, Key) not in self.objects:
            raise KeyError(f"Missing object: {Bucket}/{Key}")
        return {"ContentLength": len(self.objects[(Bucket, Key)])}

    def delete_objects(
        self,
        *,
        Bucket: str,
        Delete: Mapping[str, Any],
    ) -> Mapping[str, Any]:
        """Record batch and delete keys unless errors are injected."""
        keys = [item["Key"] for item in Delete["Objects"]]
        self.delete_batches.append(keys)
        if self.delete_errors:
            return {"Errors": list(self.delete_errors)}
        for key in keys:
            self.objects.pop((Bucket, key), None)
        return {}


def test_r2_config_from_env_reads_and_strips_values(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Load all four required R2 environment variables cleanly."""
    monkeypatch.setenv("R2_ENDPOINT", " https://acct.r2.cloudflarestorage.com ")
    monkeypatch.setenv("R2_BUCKET", " commute-bucket ")
    monkeypatch.setenv("R2_ACCESS_KEY_ID", " key-id ")
    monkeypatch.setenv("R2_SECRET_ACCESS_KEY", " secret-key ")

    config = R2Config.from_env()

    assert config == R2Config(
        endpoint_url="https://acct.r2.cloudflarestorage.com",
        bucket="commute-bucket",
        access_key_id="key-id",
        secret_access_key="secret-key",
    )


def test_r2_config_from_env_lists_all_missing_and_blank_variables() -> None:
    """Raise ValueError listing every missing or blank R2 variable."""
    env = {
        "R2_ENDPOINT": "https://acct.r2.cloudflarestorage.com",
        "R2_BUCKET": "   ",
    }

    with pytest.raises(ValueError) as exc_info:
        R2Config.from_env(env)

    message = str(exc_info.value)
    assert "R2_BUCKET" in message
    assert "R2_ACCESS_KEY_ID" in message
    assert "R2_SECRET_ACCESS_KEY" in message
    assert "R2_ENDPOINT" not in message


def test_r2_store_from_env_configures_boto3_client(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Create boto3 S3 client with region_name='auto' and R2 credentials."""
    captured: dict[str, Any] = {}
    fake_client = FakeS3Client()

    def fake_boto3_client(service_name: str, **kwargs: Any) -> Any:
        captured["service_name"] = service_name
        captured["kwargs"] = kwargs
        return fake_client

    monkeypatch.setattr(boto3, "client", fake_boto3_client)

    store = R2Store.from_env(
        {
            "R2_ENDPOINT": "https://acct.r2.cloudflarestorage.com",
            "R2_BUCKET": "commute-bucket",
            "R2_ACCESS_KEY_ID": "key-id",
            "R2_SECRET_ACCESS_KEY": "secret-key",
        }
    )

    assert store.bucket == "commute-bucket"
    assert captured["service_name"] == "s3"
    assert captured["kwargs"]["endpoint_url"] == (
        "https://acct.r2.cloudflarestorage.com"
    )
    assert captured["kwargs"]["aws_access_key_id"] == "key-id"
    assert captured["kwargs"]["aws_secret_access_key"] == "secret-key"
    assert captured["kwargs"]["region_name"] == "auto"
    assert isinstance(captured["kwargs"]["config"], Config)
    client_config: Any = captured["kwargs"]["config"]
    assert client_config.signature_version == "s3v4"
    assert client_config.request_checksum_calculation == "when_required"
    assert client_config.response_checksum_validation == "when_required"


def test_r2_store_upload_download_and_head(tmp_path: Path) -> None:
    """Upload a file, verify head size, and download to a nested path."""
    client = FakeS3Client()
    config = R2Config(
        endpoint_url="https://example.r2.test",
        bucket="commute-test",
        access_key_id="id",
        secret_access_key="secret",
    )
    store = R2Store(config, client=client)

    src = tmp_path / "sample.bin"
    src.write_bytes(b"hello-r2-parquet")

    store.upload_file(src, "tfl/raw/statuses/dt=2026-04-01/120000.parquet")

    assert (
        store.head_content_length("tfl/raw/statuses/dt=2026-04-01/120000.parquet") == 16
    )

    dest = tmp_path / "nested" / "out" / "sample.bin"
    store.download_file("tfl/raw/statuses/dt=2026-04-01/120000.parquet", dest)
    assert dest.read_bytes() == b"hello-r2-parquet"


def test_r2_store_head_content_length_validates_response() -> None:
    """Raise ValueError when ContentLength is missing or non-integer."""
    client = FakeS3Client()
    client.head_overrides["bad-key"] = {"ContentLength": "not-an-int"}
    client.head_overrides["bool-key"] = {"ContentLength": True}
    store = R2Store(
        R2Config("https://example.r2.test", "bucket", "id", "secret"),
        client=client,
    )

    with pytest.raises(ValueError, match="bad-key"):
        store.head_content_length("bad-key")

    with pytest.raises(ValueError, match="bool-key"):
        store.head_content_length("bool-key")

    with pytest.raises(KeyError):
        store.head_content_length("missing-key")


def test_r2_store_list_keys_paginates_beyond_1000_keys() -> None:
    """Follow NextContinuationToken across multiple pages."""
    client = FakeS3Client(page_size=500)
    bucket = "commute-test"
    for idx in range(1205):
        client.objects[(bucket, f"tfl/raw/{idx:04d}.parquet")] = b"x"
    client.objects[(bucket, "other/ignore.parquet")] = b"y"

    store = R2Store(
        R2Config("https://example.r2.test", bucket, "id", "secret"),
        client=client,
    )

    keys = store.list_keys("tfl/raw/")

    assert len(keys) == 1205
    assert keys[0] == "tfl/raw/0000.parquet"
    assert keys[-1] == "tfl/raw/1204.parquet"
    assert len(client.list_calls) == 3
    assert "ContinuationToken" not in client.list_calls[0]
    assert client.list_calls[1]["ContinuationToken"] == "500"
    assert client.list_calls[2]["ContinuationToken"] == "1000"


def test_r2_store_list_keys_raises_on_truncated_page_without_token() -> None:
    """Fail loudly if IsTruncated is True without a continuation token."""

    class BrokenListClient(FakeS3Client):
        def list_objects_v2(self, **kwargs: Any) -> Mapping[str, Any]:
            return {"Contents": [{"Key": "a"}], "IsTruncated": True}

    store = R2Store(
        R2Config("https://example.r2.test", "bucket", "id", "secret"),
        client=BrokenListClient(),
    )

    with pytest.raises(RuntimeError, match="NextContinuationToken"):
        store.list_keys("tfl/")


def test_r2_store_delete_keys_batches_at_1000_and_skips_empty() -> None:
    """No-op on empty input and batch large deletions into 1000-key chunks."""
    client = FakeS3Client()
    bucket = "commute-test"
    keys = [f"tfl/raw/k{idx:04d}.parquet" for idx in range(2050)]
    for key in keys:
        client.objects[(bucket, key)] = b"x"

    store = R2Store(
        R2Config("https://example.r2.test", bucket, "id", "secret"),
        client=client,
    )

    store.delete_keys([])
    assert client.delete_batches == []

    store.delete_keys(keys)
    assert [len(batch) for batch in client.delete_batches] == [1000, 1000, 50]
    assert client.objects == {}


def test_r2_store_delete_keys_raises_on_api_errors() -> None:
    """Raise RuntimeError if delete_objects reports Errors."""
    client = FakeS3Client(
        delete_errors=[{"Key": "tfl/raw/bad.parquet", "Code": "AccessDenied"}]
    )
    store = R2Store(
        R2Config("https://example.r2.test", "bucket", "id", "secret"),
        client=client,
    )

    with pytest.raises(RuntimeError, match="Failed to delete 1 R2 object"):
        store.delete_keys(["tfl/raw/bad.parquet"])
