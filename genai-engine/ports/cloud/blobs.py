"""Blobs in S3, in the bucket named by the environment (ATTACHMENTS_BUCKET by default)."""
import os
from typing import Optional

from ports.blobs import BlobNotFound
from ports.cloud.lazy import boto3


class S3Blobs:
    def __init__(self, bucket: Optional[str] = None, client=None):
        self.bucket = bucket or os.environ.get("ATTACHMENTS_BUCKET", "")
        self._client = client

    def _s3(self):
        if self._client is None:
            self._client = boto3.client("s3")
        return self._client

    @staticmethod
    def _missing(error) -> bool:
        code = getattr(error, "response", {}).get("Error", {}).get("Code")
        return code in ("NoSuchKey", "404", "NotFound")

    def size(self, key):
        try:
            return self._s3().head_object(Bucket=self.bucket, Key=key)["ContentLength"]
        except Exception as e:
            if self._missing(e):
                return None
            raise

    def read(self, key, start=None, end=None):
        kwargs = {"Bucket": self.bucket, "Key": key}
        if start is not None:
            kwargs["Range"] = f"bytes={start}-{'' if end is None else end}"
        try:
            body = self._s3().get_object(**kwargs)["Body"]
        except Exception as e:
            if self._missing(e):
                raise BlobNotFound(key) from e
            raise
        try:
            return body.read()
        finally:
            body.close()

    def write(self, key, data, content_type=None, tags=None):
        kwargs = {"Bucket": self.bucket, "Key": key, "Body": data}
        if content_type:
            kwargs["ContentType"] = content_type
        if tags:
            from urllib.parse import urlencode
            kwargs["Tagging"] = urlencode(tags)
        self._s3().put_object(**kwargs)

    def delete(self, key):
        self._s3().delete_object(Bucket=self.bucket, Key=key)

    def list(self, prefix):
        keys: list[str] = []
        kwargs = {"Bucket": self.bucket, "Prefix": prefix}
        while True:
            response = self._s3().list_objects_v2(**kwargs)
            keys += [o["Key"] for o in response.get("Contents", [])]
            if not response.get("IsTruncated"):
                return keys
            kwargs["ContinuationToken"] = response["NextContinuationToken"]
