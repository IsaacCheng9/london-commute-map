"""Cloudflare R2 object storage wrapper built on boto3."""

import gzip
import os
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol, cast

import boto3
import brotli
from botocore.config import Config

_REQUIRED_ENV_VARS: tuple[str, ...] = (
    "R2_ENDPOINT",
    "R2_BUCKET",
    "R2_ACCESS_KEY_ID",
    "R2_SECRET_ACCESS_KEY",
)
_MAX_DELETE_BATCH_SIZE = 1000


class S3Client(Protocol):
    """Minimal S3 client protocol required by R2Store."""

    def upload_file(self, Filename: str, Bucket: str, Key: str) -> None:
        """Upload a local file to S3."""
        ...

    def download_file(self, Bucket: str, Key: str, Filename: str) -> None:
        """Download an S3 object to a local file."""
        ...

    def list_objects_v2(self, **kwargs: Any) -> Mapping[str, Any]:
        """List objects under a prefix."""
        ...

    def head_object(self, *, Bucket: str, Key: str) -> Mapping[str, Any]:
        """Fetch object metadata without downloading content."""
        ...

    def delete_objects(
        self,
        *,
        Bucket: str,
        Delete: Mapping[str, Any],
    ) -> Mapping[str, Any]:
        """Delete a batch of objects from a bucket."""
        ...


@dataclass(frozen=True, slots=True)
class R2Config:
    """Connection configuration for a Cloudflare R2 bucket.

    Attributes:
        endpoint_url: S3-compatible R2 endpoint URL.
        bucket: Target R2 bucket name.
        access_key_id: R2 API token access key ID.
        secret_access_key: R2 API token secret access key.
    """

    endpoint_url: str
    bucket: str
    access_key_id: str
    secret_access_key: str

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> R2Config:
        """Load R2 configuration from environment variables.

        Reads R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, and
        R2_SECRET_ACCESS_KEY.

        Args:
            env: Optional mapping to read instead of os.environ.

        Returns:
            Populated R2Config instance.

        Raises:
            ValueError: If one or more required environment variables are
                missing or blank.
        """
        source = os.environ if env is None else env
        values: dict[str, str] = {}
        missing: list[str] = []
        for var_name in _REQUIRED_ENV_VARS:
            raw_value = source.get(var_name, "").strip()
            if not raw_value:
                missing.append(var_name)
            else:
                values[var_name] = raw_value

        if missing:
            missing_list = ", ".join(missing)
            raise ValueError(
                f"Missing required R2 environment variables: {missing_list}"
            )

        return cls(
            endpoint_url=values["R2_ENDPOINT"],
            bucket=values["R2_BUCKET"],
            access_key_id=values["R2_ACCESS_KEY_ID"],
            secret_access_key=values["R2_SECRET_ACCESS_KEY"],
        )


def _create_s3_client(config: R2Config) -> S3Client:
    """Build a boto3 S3 client configured for Cloudflare R2.

    Args:
        config: R2 endpoint and credential configuration.

    Returns:
        Configured S3Client instance.
    """
    # Avoid automatic CRC32 checksum headers that R2 rejects on some uploads.
    client_config = Config(
        signature_version="s3v4",
        request_checksum_calculation="when_required",
        response_checksum_validation="when_required",
    )
    client = boto3.client(
        "s3",
        endpoint_url=config.endpoint_url,
        aws_access_key_id=config.access_key_id,
        aws_secret_access_key=config.secret_access_key,
        region_name="auto",
        config=client_config,
    )
    return cast(S3Client, client)


class R2Store:
    """Typed wrapper around an S3-compatible Cloudflare R2 client."""

    def __init__(
        self,
        config: R2Config,
        *,
        client: S3Client | None = None,
    ) -> None:
        """Initialise an R2Store for a bucket.

        Args:
            config: Bucket and credential configuration.
            client: Optional pre-built S3 client for dependency injection.
        """
        self._config = config
        self._client: S3Client = (
            client if client is not None else _create_s3_client(config)
        )

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> R2Store:
        """Build an R2Store configured from environment variables.

        Args:
            env: Optional mapping to read instead of os.environ.

        Returns:
            Configured R2Store instance.
        """
        return cls(R2Config.from_env(env))

    @property
    def config(self) -> R2Config:
        """Return the store configuration."""
        return self._config

    @property
    def bucket(self) -> str:
        """Return the configured R2 bucket name."""
        return self._config.bucket

    def upload_file(
        self,
        local_path: Path,
        key: str,
        *,
        content_type: str | None = None,
        cache_control: str | None = None,
        content_encoding: str | None = None,
    ) -> None:
        """Upload a local file to the configured R2 bucket.

        Args:
            local_path: Path to the local file to upload.
            key: Destination object key within the bucket.
            content_type: Optional HTTP Content-Type header sent via ExtraArgs.
            cache_control: Optional HTTP Cache-Control header sent via
                ExtraArgs.
            content_encoding: Optional HTTP Content-Encoding header sent via
                ExtraArgs, for a file that is already compressed.
        """
        extra_args: dict[str, str] = {}
        if content_type is not None:
            extra_args["ContentType"] = content_type
        if cache_control is not None:
            extra_args["CacheControl"] = cache_control
        if content_encoding is not None:
            extra_args["ContentEncoding"] = content_encoding
        if extra_args:
            # Cast keeps S3Client compatible with 3-arg test doubles.
            cast(Any, self._client).upload_file(
                str(local_path),
                self._config.bucket,
                key,
                ExtraArgs=extra_args,
            )
            return
        self._client.upload_file(str(local_path), self._config.bucket, key)

    def download_file(self, key: str, local_path: Path) -> None:
        """Download an object from R2 to a local file path.

        Creates parent directories for local_path if they do not exist, and
        unpacks snapshot files, which publish_snapshot compresses (gzip for
        the originals, brotli for the compact copies). boto3 does not do that
        itself, unlike a browser.

        Args:
            key: Source object key within the bucket.
            local_path: Destination local file path.
        """
        local_path.parent.mkdir(parents=True, exist_ok=True)
        self._client.download_file(self._config.bucket, key, str(local_path))
        # Leave places.bin alone, because it is a gzip file itself.
        if key.endswith(".bin") and Path(key).name != "places.bin":
            encoding = self.head_content_encoding(key)
            data = local_path.read_bytes()
            if encoding == "br":
                # Brotli has no magic bytes, so the header is the only signal.
                local_path.write_bytes(brotli.decompress(data))
            elif encoding == "gzip" or (
                encoding is None and data.startswith(b"\x1f\x8b")
            ):
                # Older snapshots are not compressed, so check for gzip's marker.
                local_path.write_bytes(gzip.decompress(data))

    def list_keys(self, prefix: str) -> list[str]:
        """List all object keys matching a prefix using paginated queries.

        Args:
            prefix: Key prefix filter.

        Returns:
            List of matching object keys across all response pages.

        Raises:
            RuntimeError: If a truncated response omits NextContinuationToken.
        """
        keys: list[str] = []
        continuation_token: str | None = None

        while True:
            request_kwargs: dict[str, Any] = {
                "Bucket": self._config.bucket,
                "Prefix": prefix,
            }
            if continuation_token is not None:
                request_kwargs["ContinuationToken"] = continuation_token

            response = self._client.list_objects_v2(**request_kwargs)
            for item in response.get("Contents", ()):
                key = item.get("Key")
                if isinstance(key, str):
                    keys.append(key)

            if not response.get("IsTruncated"):
                break

            next_token = response.get("NextContinuationToken")
            if not isinstance(next_token, str) or not next_token:
                raise RuntimeError(
                    "Truncated list_objects_v2 response missing NextContinuationToken"
                )
            continuation_token = next_token

        return keys

    def head_content_length(self, key: str) -> int:
        """Verify an object exists in R2 and return its size in bytes.

        Args:
            key: Object key within the bucket.

        Returns:
            Object size in bytes from ContentLength.

        Raises:
            ValueError: If the response does not contain an integer
                ContentLength.
        """
        response = self._client.head_object(Bucket=self._config.bucket, Key=key)
        content_length = response.get("ContentLength")
        if isinstance(content_length, bool) or not isinstance(content_length, int):
            raise ValueError(f"Missing ContentLength for R2 key: {key}")
        return content_length

    def head_content_encoding(self, key: str) -> str | None:
        """Return the normalised HTTP Content-Encoding for an R2 object.

        Args:
            key: Object key within the bucket.

        Returns:
            Lowercase ContentEncoding string (e.g. 'br', 'gzip'), or None if
            the object has no ContentEncoding metadata.
        """
        raw = self._client.head_object(Bucket=self._config.bucket, Key=key).get(
            "ContentEncoding"
        )
        if isinstance(raw, str):
            return raw.strip().lower() or None
        return None

    def delete_keys(self, keys: Sequence[str]) -> None:
        """Delete objects in batches of up to 1000 keys per API request.

        Args:
            keys: Sequence of object keys to delete.

        Raises:
            RuntimeError: If R2 reports any per-key deletion errors.
        """
        if not keys:
            return

        for start in range(0, len(keys), _MAX_DELETE_BATCH_SIZE):
            batch = keys[start : start + _MAX_DELETE_BATCH_SIZE]
            response = self._client.delete_objects(
                Bucket=self._config.bucket,
                Delete={
                    "Objects": [{"Key": key} for key in batch],
                    "Quiet": True,
                },
            )
            errors = response.get("Errors")
            if errors:
                raise RuntimeError(
                    f"Failed to delete {len(errors)} R2 object(s): {errors}"
                )
