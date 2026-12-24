"""Blobs in a folder beside the SQLite file (<dataDir>/blobs), by relative key.

Keys are checked before any file is touched: no absolute path, no `..`, no
backslash or NUL, and the resolved path must stay inside the folder (a
symlink planted inside can't lead out). Files are written 0600 through a
temporary file and a rename, so a reader never sees half a blob.
"""
import os
import tempfile
from typing import Optional

from ports.blobs import BlobNotFound


class UnsafeKey(ValueError):
    pass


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
        path = self.path(key)
        os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".blob-")
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data)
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

    def list(self, prefix):
        base = self.root
        out = []
        for folder, _, files in os.walk(base):
            for name in files:
                if name.startswith(".blob-"):
                    continue
                key = os.path.relpath(os.path.join(folder, name), base).replace(os.sep, "/")
                if key.startswith(prefix):
                    out.append(key)
        return sorted(out)
