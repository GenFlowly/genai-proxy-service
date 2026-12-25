"""Blobs: attachments, generated files and agent scratch, by key.

A key is a relative path (`<account>/<conversation>/<file>`); implementations
refuse absolute keys and `..`. Cloud: S3 (graph/s3_images.py, graph_tools/
storage.py). Mac: a folder beside the SQLite file.
"""
from typing import Optional, Protocol


class BlobNotFound(KeyError):
    pass


class BlobPort(Protocol):
    def size(self, key: str) -> Optional[int]:
        """The blob's size in bytes, or None when it doesn't exist."""

    def read(self, key: str, start: Optional[int] = None, end: Optional[int] = None) -> bytes:
        """The blob's bytes, or the inclusive byte range [start, end]. Raises BlobNotFound."""

    def write(self, key: str, data: bytes, content_type: Optional[str] = None,
              tags: Optional[dict] = None) -> None: ...

    def delete(self, key: str) -> None: ...

    def list(self, prefix: str) -> list[str]: ...
