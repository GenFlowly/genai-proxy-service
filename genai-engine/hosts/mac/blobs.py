"""Blobs in a folder beside the SQLite file (<dataDir>/blobs), by relative key.

Keys are checked before any file is touched: no absolute path, no `..`, no
backslash or NUL, and the resolved path must stay inside the folder (a
symlink planted inside can't lead out). Files are written 0600 through a
temporary file and a rename, so a reader never sees half a blob.
"""
import os
import tempfile
from contextlib import contextmanager
from typing import Optional

from ports.blobs import BlobNotFound


class UnsafeKey(ValueError):
    pass


PDF_MEDIA_TYPE = "application/pdf"
DEFAULT_MEDIA_TYPE = "application/octet-stream"
# Magic numbers of what the Mac serves and syncs: a PDF and the image formats a person attaches.
_SNIFF = ((b"%PDF-", PDF_MEDIA_TYPE), (b"\x89PNG\r\n\x1a\n", "image/png"), (b"\xff\xd8\xff", "image/jpeg"),
          (b"GIF87a", "image/gif"), (b"GIF89a", "image/gif"))


def sniff(head: bytes) -> str:
    """The media type a blob's first bytes say, as S3's HEAD would give it; octet-stream when unknown."""
    for magic, media_type in _SNIFF:
        if head.startswith(magic):
            return media_type
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    if head[4:8] == b"ftyp" and head[8:12] in (b"heic", b"heix", b"mif1", b"msf1", b"heif"):
        return "image/heic"
    return DEFAULT_MEDIA_TYPE


class FolderBlobs:
    def __init__(self, root: str):
        self.root = os.path.realpath(root)
        os.makedirs(self.root, mode=0o700, exist_ok=True)

    def path(self, key: str) -> str:
        if not isinstance(key, str) or not key or "\x00" in key or "\\" in key or key.startswith("/"):
            raise UnsafeKey(key)
        parts = key.split("/")
        if any(part in ("", ".", "..") for part in parts):
            raise UnsafeKey(key)
        path = os.path.join(self.root, *parts)
        resolved = os.path.realpath(path)
        if os.path.commonpath([resolved, self.root]) != self.root or resolved == self.root:
            raise UnsafeKey(key)
        return resolved

    def size(self, key):
        try:
            return os.stat(self.path(key)).st_size
        except FileNotFoundError:
            return None

    def read(self, key, start: Optional[int] = None, end: Optional[int] = None):
        try:
            with open(self.path(key), "rb") as f:
                if start is None:
                    return f.read()
                f.seek(start)
                return f.read(None if end is None else end - start + 1)
        except FileNotFoundError as e:
            raise BlobNotFound(key) from e

    def write(self, key, data, content_type=None, tags=None):
        with self.writing(key) as f:
            f.write(data)

    @contextmanager
    def writing(self, key):
        """A file to write the blob into; the blob is there once the block ends, and not at all when it raises."""
        path = self.path(key)
        os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".blob-")
        try:
            with os.fdopen(fd, "wb") as f:
                yield f
            os.chmod(tmp, 0o600)
            os.replace(tmp, path)
        except BaseException:
            try:
                os.unlink(tmp)
            except FileNotFoundError:
                pass
            raise

    def delete(self, key):
        try:
            os.unlink(self.path(key))
        except FileNotFoundError:
            pass

    def remove_prefix(self, partition: str) -> int:
        """Delete a partition's folder (<root>/<partition>/) and everything in it."""
        import shutil

        folder = self.path(partition)
        if not os.path.isdir(folder):
            return 0
        count = sum(len(files) for _, _, files in os.walk(folder))
        shutil.rmtree(folder)
        return count

    def move_prefix(self, from_prefix: str, to_prefix: str) -> int:
        """Every blob under <root>/<from_prefix>/ moves under <root>/<to_prefix>/, replacing a blob
        already there under the same key (an attach: this Mac's blobs become the account's)."""
        source = self.path(from_prefix)
        if not os.path.isdir(source):
            return 0
        moved = 0
        for folder, _, files in os.walk(source):
            for name in files:
                if name.startswith(".blob-"):
                    continue
                relative = os.path.relpath(os.path.join(folder, name), source).replace(os.sep, "/")
                target = self.path(f"{to_prefix}/{relative}")
                os.makedirs(os.path.dirname(target), mode=0o700, exist_ok=True)
                os.replace(os.path.join(folder, name), target)
                moved += 1
        import shutil

        shutil.rmtree(source, ignore_errors=True)
        return moved

    def move(self, key: str, to: str) -> bool:
        """One blob under another key, replacing the one there; False when it isn't here (any more)."""
        target = self.path(to)
        os.makedirs(os.path.dirname(target), mode=0o700, exist_ok=True)
        try:
            os.replace(self.path(key), target)
        except FileNotFoundError:
            return False
        return True

    def prune(self, prefix: str) -> None:
        """The folder of a prefix without its empty folders, itself among them."""
        for folder, _, _ in os.walk(self.path(prefix), topdown=False):
            try:
                os.rmdir(folder)
            except OSError:
                pass

    def list(self, prefix, unfinished=False):
        """The keys that begin with the prefix; `unfinished`: also of files a write was cut off in."""
        base = self.root
        out = []
        for folder, _, files in os.walk(base):
            for name in files:
                if name.startswith(".blob-") and not unfinished:
                    continue
                key = os.path.relpath(os.path.join(folder, name), base).replace(os.sep, "/")
                if key.startswith(prefix):
                    out.append(key)
        return sorted(out)
