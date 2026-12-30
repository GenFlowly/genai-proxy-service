"""What the cloud sent and this Mac couldn't apply (`sync_gaps`, db.py migration 11).

The cloud sends a change once: the cursor goes on, and there is no asking for one row. So a row that fails is kept as
it came, and the rows after it go on. Each run applies the ones that are due again, before it pulls: after
RETRY_AFTER_S each, then no more, until the engine has another version, which may know better, or the person asks for a
sync. A row that comes again takes the place of the one kept.

When the file itself is the trouble (locked, full), nothing can be kept in it either: that ends the run, whose cursor
stays, and the page comes again.
"""
import errno
import hashlib
import json
import logging
import os
import sqlite3
import time
import traceback
from typing import Callable, Optional

logger = logging.getLogger(__name__)

RETRY_AFTER_S = tuple(int(v) for v in os.environ.get("ENGINE_SYNC_GAP_RETRY_S", "60,600,3600,21600,86400").split(","))
TOMBSTONES, PINS, FILES, OPERATIONS = "tombstones", "pins", "files", "memoryOps"
# Applied again in this order: a row before what goes by it.
KINDS = ("projects", "conversations", PINS, "messages", FILES, "parts", "instructions", "agents", "connectors", "localMcpServers",
         "codingPreferences", OPERATIONS, TOMBSTONES)
SETTINGS = ("connectors", "localMcpServers", "codingPreferences")
_FILE_CODES = frozenset((sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED, sqlite3.SQLITE_NOMEM, sqlite3.SQLITE_READONLY, sqlite3.SQLITE_INTERRUPT,
                         sqlite3.SQLITE_IOERR, sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_FULL, sqlite3.SQLITE_CANTOPEN, sqlite3.SQLITE_PROTOCOL,
                         sqlite3.SQLITE_NOTADB))
_DISK_ERRORS = frozenset((errno.ENOSPC, errno.EDQUOT, errno.EROFS, errno.EIO, errno.EMFILE, errno.ENFILE, errno.ENOMEM))


def is_the_files(error: BaseException) -> bool:
    """Whether it is the disk or the database that failed, not the row."""
    if isinstance(error, sqlite3.Error):
        return (getattr(error, "sqlite_errorcode", None) or 0) & 0xFF in _FILE_CODES
    return isinstance(error, MemoryError) or isinstance(error, OSError) and error.errno in _DISK_ERRORS


def where(error: BaseException) -> str:
    """The error for the log: its type and the line it comes from. Its words may be the row's."""
    frames = traceback.extract_tb(error.__traceback__)
    return f"{type(error).__name__} at {os.path.basename(frames[-1].filename)}:{frames[-1].lineno}" if frames else type(error).__name__


def _key(*parts) -> str:
    """A name of any shape as a key that can always be kept."""
    return hashlib.sha256(json.dumps(parts, sort_keys=True).encode()).hexdigest()


def _names(kind: str, row: dict) -> tuple[str, str]:
    """The row's key, and that of the thing it is about: a chat for its messages, a memory for its operations."""
    item = row.get("id")
    if kind == TOMBSTONES:
        return _key(row.get("table"), item), _key(item)
    if kind == "codingPreferences":
        return _key(row.get("scope"), item), _key(row.get("scope"), item)
    about = {"messages": "conversationId", FILES: "conversationId", OPERATIONS: "target"}.get(kind)
    return _key(item), _key(row.get(about) if about else item)


class Gaps:
    def __init__(self, db):
        self.db = db
        self.clock: Callable[[], float] = time.time
        self._version: Optional[str] = None

    def _engine(self) -> str:
        if self._version is None:
            from hosts.mac import engine_version

            self._version = engine_version()
        return self._version

    def apply(self, account: str, kind: str, row: dict, fn: Callable[[], int], *, again: bool = False) -> int:
        """`fn()`, which writes the pulled `row` and says how much; 0 when it can't, and the row is kept. Inside a
        write, what `fn` wrote until then goes back and the rest of that write stands."""
        conn = self.db.conn()
        inside = conn.in_transaction
        if kind == PINS and self._has(account, "conversations", row):
            # Pinned is said of a chat that is here.
            self._keep(account, kind, row, None, again)
            return 0
        if inside:
            conn.execute("SAVEPOINT pulled_row")
        try:
            written = fn()
        except Exception as e:
            if is_the_files(e):
                raise
            if inside:
                conn.execute("ROLLBACK TO pulled_row")
                conn.execute("RELEASE pulled_row")
            self._keep(account, kind, row, e, again)
            return 0
        if inside:
            conn.execute("RELEASE pulled_row")
        self._applied(account, kind, row)
        return written

    def _has(self, account: str, kind: str, row: dict) -> bool:
        return self.db.conn().execute("SELECT 1 FROM sync_gaps WHERE account_id = ? AND kind = ? AND id = ?",
                                      (account, kind, _names(kind, row)[0])).fetchone() is not None

    def _keep(self, account: str, kind: str, row: dict, error: Optional[Exception], again: bool) -> None:
        item, about = _names(kind, row)

        def write(conn) -> int:
            before = conn.execute("SELECT attempts, engine FROM sync_gaps WHERE account_id = ? AND kind = ? AND id = ?", (account, kind, item)).fetchone()
            attempts = 0 if error is None else (before["attempts"] if again and before and before["engine"] == self._engine() else 0) + 1
            wait = 0 if error is None else RETRY_AFTER_S[attempts - 1] if attempts <= len(RETRY_AFTER_S) else None
            if self._ends(kind, row):
                conn.execute("DELETE FROM sync_gaps WHERE account_id = ? AND about = ?", (account, about))
            conn.execute("INSERT OR REPLACE INTO sync_gaps (account_id, kind, id, about, body, attempts, next_at, engine) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                         (account, kind, item, about, json.dumps(row), attempts, None if wait is None else self.clock() + wait, self._engine()))
            return attempts

        attempts = self.db.write(write)
        if error is not None:
            logger.warning("A pulled row could not be applied, and is kept kind=%s attempt=%s error=%s", kind, attempts, where(error))

    @staticmethod
    def _ends(kind: str, row: dict) -> bool:
        return kind == TOMBSTONES or kind == OPERATIONS and row.get("op") == "DELETE"

    def _applied(self, account: str, kind: str, row: dict) -> None:
        if not self.count(account, all_kinds=True):
            return
        item, about = _names(kind, row)
        if self._ends(kind, row):
            self.db.conn().execute("DELETE FROM sync_gaps WHERE account_id = ? AND about = ?", (account, about))
            return
        # A deletion that was kept came before the row that is here now.
        self.db.conn().execute("DELETE FROM sync_gaps WHERE account_id = ? AND ((kind = ? AND id = ?) OR (kind = ? AND about = ?))",
                               (account, kind, item, TOMBSTONES, item))

    def drop(self, account: str, kinds: tuple[str, ...]) -> None:
        self.db.conn().executemany("DELETE FROM sync_gaps WHERE account_id = ? AND kind = ?", [(account, kind) for kind in kinds])

    def apply_due(self, account: str, appliers: dict[str, Callable[[dict], int]], everything: bool = False) -> int:
        """The rows that are due, or all of them, applied again, each by its kind's applier; how much they wrote."""
        rows = self.db.conn().execute("SELECT kind, body, next_at, engine FROM sync_gaps WHERE account_id = ? ORDER BY rowid", (account,)).fetchall()
        due = [r for r in rows if r["kind"] in appliers and (everything or r["engine"] != self._engine() or r["next_at"] is not None and r["next_at"] <= self.clock())]
        written = 0
        for kept in sorted(due, key=lambda r: KINDS.index(r["kind"])):
            row = json.loads(kept["body"])
            written += self.apply(account, kept["kind"], row, lambda: appliers[kept["kind"]](row), again=True)
        if due:
            logger.info("sync kept rows applied again tried=%s left=%s", len(due), self.count(account))
        return written

    def count(self, account: str, all_kinds: bool = False) -> int:
        """How many things of the cloud's aren't here as they are there; a pin goes with its chat."""
        return self.db.conn().execute("SELECT COUNT(*) FROM sync_gaps WHERE account_id = ? AND kind != ?",
                                      (account, "" if all_kinds else PINS)).fetchone()[0]
