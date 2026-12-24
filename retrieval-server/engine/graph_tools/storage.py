"""Artifact storage backends.

Tools never talk to storage APIs directly — they receive an ArtifactStore via
ToolContext, so the same tool works against S3 in production and a local
directory in tests or open-source deployments.
"""
import logging
import os
from typing import Optional, Protocol
from urllib.parse import urlencode

logger = logging.getLogger(__name__)


class ArtifactStore(Protocol):
    def put(self, key: str, data: bytes, content_type: str, tags: Optional[dict[str, str]] = None) -> None:
        """Persist `data` under `key`, with object `tags` where the backend
        has them (S3 lifecycle rules can expire objects by tag). Raises on
        failure."""
        ...

    def get(self, key: str) -> bytes:
        """Read the object at `key`. Raises KeyError when it does not exist,
        any other exception on infrastructure failure."""
        ...

    def list(self, prefix: str) -> list[dict]:
        """Objects under `prefix` as [{"key": str, "size": int}, ...]."""
        ...


class LocalDiskArtifactStore:
    """Stores artifacts under a base directory, mirroring the key as a path."""

    def __init__(self, base_dir: str):
        self._base_dir = base_dir

    def _path(self, key: str) -> str:
        return os.path.join(self._base_dir, *key.split("/"))

    def put(self, key: str, data: bytes, content_type: str, tags: Optional[dict[str, str]] = None) -> None:
        path = self._path(key)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            f.write(data)
        logger.info("Stored artifact %s (%d bytes) at %s", key, len(data), path)

    def get(self, key: str) -> bytes:
        path = self._path(key)
        if not os.path.isfile(path):
            raise KeyError(key)
        with open(path, "rb") as f:
            return f.read()

    def list(self, prefix: str) -> list[dict]:
        base = self._path(prefix)
        out: list[dict] = []
        if not os.path.isdir(base):
            return out
        for root, _dirs, files in os.walk(base):
            for name in files:
                path = os.path.join(root, name)
                rel = os.path.relpath(path, self._base_dir).replace(os.sep, "/")
                out.append({"key": rel, "size": os.path.getsize(path)})
        return sorted(out, key=lambda o: o["key"])


class BlobArtifactStore:
    """Artifacts in a host's blob port (ports/blobs.py): the Mac's folder."""

    def __init__(self, blobs):
        self._blobs = blobs

    def put(self, key: str, data: bytes, content_type: str, tags: Optional[dict[str, str]] = None) -> None:
        self._blobs.write(key, data, content_type, tags)

    def get(self, key: str) -> bytes:
        from ports.blobs import BlobNotFound

        try:
            return self._blobs.read(key)
        except BlobNotFound as e:
            raise KeyError(key) from e

    def list(self, prefix: str) -> list[dict]:
        return [{"key": key, "size": self._blobs.size(key) or 0} for key in self._blobs.list(prefix)]


class S3ArtifactStore:
    """Stores artifacts in an S3 bucket. boto3 is imported lazily so the
    package stays installable without AWS dependencies."""

    def __init__(self, bucket: str, client=None):
        if not bucket:
            raise ValueError("S3ArtifactStore requires a bucket name")
        self._bucket = bucket
        self._client = client

    def _s3(self):
        if self._client is None:
            import boto3

            self._client = boto3.client("s3")
        return self._client

    def put(self, key: str, data: bytes, content_type: str, tags: Optional[dict[str, str]] = None) -> None:
        extra = {"Tagging": urlencode(tags)} if tags else {}
        self._s3().put_object(
            Bucket=self._bucket, Key=key, Body=data, ContentType=content_type, **extra
        )
        logger.info(
            "Stored artifact %s (%d bytes) in s3://%s", key, len(data), self._bucket
        )

    def get(self, key: str) -> bytes:
        try:
            response = self._s3().get_object(Bucket=self._bucket, Key=key)
        except Exception as e:
            # Missing-key surfaces uniformly as KeyError; anything else
            # (permissions, networking) propagates as the infrastructure
            # failure it is.
            if type(e).__name__ in ("NoSuchKey",) or "NoSuchKey" in str(e):
                raise KeyError(key) from e
            raise
        return response["Body"].read()

    def list(self, prefix: str) -> list[dict]:
        out: list[dict] = []
        paginator = self._s3().get_paginator("list_objects_v2")
        for page in paginator.paginate(Bucket=self._bucket, Prefix=prefix):
            for obj in page.get("Contents", []):
                out.append({"key": obj["Key"], "size": obj["Size"]})
        return out
