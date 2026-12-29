"""A SQLite file for the sqlite adapters: one connection per thread, writes in
one IMMEDIATE transaction. A host with its own handle of this shape (the Mac
sidecar's) passes that instead.

The file is opened once per thread and never reopened: closing any descriptor
of a SQLite file drops the process's POSIX locks on it.

What a write deletes is overwritten with zeros (secure_delete), or it would
stay readable in the file's free pages. The write-ahead log keeps the pages as
they were until a checkpoint has emptied it (SqliteText.erase_deleted).
"""
import sqlite3
import threading
import time
from typing import Any, Callable, Protocol

BUSY_TIMEOUT_MS = 5000
_LOCK_RETRIES = 5
OVERWRITE = "PRAGMA secure_delete = ON"


class SqliteDatabase(Protocol):
    def conn(self) -> sqlite3.Connection: ...

    def write(self, fn: Callable[[sqlite3.Connection], Any]) -> Any:
        """Runs fn(conn) in one transaction and returns what it returns."""


def overwriting(fn: Callable[[sqlite3.Connection], Any]) -> Callable[[sqlite3.Connection], Any]:
    """`fn` for SqliteDatabase.write, whoever opened the connection: what it
    deletes is overwritten. The setting is the connection's and stays on, since
    FTS5 writes its part when the transaction commits."""
    def run(conn: sqlite3.Connection) -> Any:
        conn.execute(OVERWRITE)
        return fn(conn)

    return run


class Database:
    def __init__(self, path: str, *, busy_timeout_ms: int = BUSY_TIMEOUT_MS):
        self.path = path
        self._busy_timeout_ms = busy_timeout_ms
        self._local = threading.local()
        self._all: list[sqlite3.Connection] = []
        self._lock = threading.Lock()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.path, timeout=self._busy_timeout_ms / 1000, isolation_level=None,
                               check_same_thread=False)
        conn.execute(f"PRAGMA busy_timeout = {int(self._busy_timeout_ms)}")
        if self.path != ":memory:":
            conn.execute("PRAGMA journal_mode = WAL")
        conn.execute("PRAGMA synchronous = NORMAL")
        conn.execute(OVERWRITE)
        return conn

    def conn(self) -> sqlite3.Connection:
        conn = getattr(self._local, "conn", None)
        if conn is None:
            conn = self._connect()
            self._local.conn = conn
            with self._lock:
                self._all.append(conn)
        return conn

    def write(self, fn):
        conn = self.conn()
        for attempt in range(_LOCK_RETRIES):
            try:
                conn.execute("BEGIN IMMEDIATE")
                break
            except sqlite3.OperationalError as e:
                if "locked" not in str(e) or attempt == _LOCK_RETRIES - 1:
                    raise
                time.sleep(0.05 * (attempt + 1))
        try:
            out = fn(conn)
            conn.execute("COMMIT")
            return out
        except BaseException:
            conn.execute("ROLLBACK")
            raise

    def close(self) -> None:
        with self._lock:
            for conn in self._all:
                try:
                    conn.close()
                except Exception:
                    pass
            self._all.clear()
        self._local = threading.local()
