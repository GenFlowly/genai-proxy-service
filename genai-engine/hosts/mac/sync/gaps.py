"""What the cloud sent and this Mac couldn't apply (`sync_gaps`, db.py migration 11).

The cloud sends a change once: the cursor goes on, and there is no asking for one row. So a row that fails is kept as
it came, and the rows after it go on. Each run applies the ones that are due again, after its last page, which has what
came later than they did, this Mac's own changes among it: after RETRY_AFTER_S each, then no more, until the engine has
another version, which may know better, or the person asks for a sync. A row that comes again takes the place of the
one kept.

An account keeps MAX_KEPT rows. With more, all of it is pulled from the start again, when the engine has another version
or the person asks for a sync. Deletions and memory operations (ONCE) are kept beyond that: a pull from the start
brings neither. So the cursor stays where it is meanwhile, and the changes after it are pulled next.

When the database fails or the disk is full, nothing can be kept there either: that ends the run, whose cursor stays,
and the page comes again.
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
MAX_KEPT = int(os.environ.get("ENGINE_SYNC_GAPS_MAX", "500"))
TOMBSTONES, PINS, FILES, OPERATIONS = "tombstones", "pins", "files", "memoryOps"
# Applied again in this order: a row before what goes by it.
KINDS = ("projects", "conversations", PINS, "messages", FILES, "parts", "instructions", "agents", "connectors", "localMcpServers",
         "codingPreferences", OPERATIONS, TOMBSTONES)
ONCE = (TOMBSTONES, OPERATIONS)
# The row that says there were more than MAX_KEPT, and the one that says that a pull from the start for them is under
# way, its body where it stands.
MORE, START = "more", "start"
SETTINGS = ("connectors", "localMcpServers", "codingPreferences")
_FILE_CODES = frozenset((sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED, sqlite3.SQLITE_NOMEM, sqlite3.SQLITE_READONLY, sqlite3.SQLITE_INTERRUPT,
                         sqlite3.SQLITE_IOERR, sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_FULL, sqlite3.SQLITE_CANTOPEN, sqlite3.SQLITE_PROTOCOL,
                         sqlite3.SQLITE_NOTADB))
_DISK_FULL = frozenset((errno.ENOSPC, errno.EDQUOT))


class Waits(Exception):
    """What the row goes by isn't here yet, but kept."""


def is_the_files(error: BaseException) -> bool:
    """Whether it is the database that failed, or the disk that is full, and not the row or a file that it names."""
    if isinstance(error, sqlite3.Error):
        return (getattr(error, "sqlite_errorcode", None) or 0) & 0xFF in _FILE_CODES
    return isinstance(error, OSError) and error.errno in _DISK_FULL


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

    def apply(self, account: str, kind: str, row: dict, fn: Callable[[], int], *, seq: Optional[int] = None) -> int:
        """`fn()`, which writes the pulled `row` and says how much; 0 when it can't, and the row is kept. Inside a
        write, what `fn` wrote until then goes back and the rest of that write stands. `seq`: the kept row's own."""
        conn = self.db.conn()
        inside = conn.in_transaction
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
            self._keep(account, kind, row, e, seq)
            return 0
        if inside:
            conn.execute("RELEASE pulled_row")
        self._applied(account, kind, row, seq)
        return written

    def has(self, account: str, kind: str, row: dict) -> bool:
        return self.db.conn().execute("SELECT 1 FROM sync_gaps WHERE account_id = ? AND kind = ? AND id = ?",
                                      (account, kind, _names(kind, row)[0])).fetchone() is not None

    def _keep(self, account: str, kind: str, row: dict, error: Exception, seq: Optional[int]) -> None:
        item, about = _names(kind, row)
        waits = isinstance(error, Waits)

        def write(conn) -> Optional[int]:
            before = None if seq is None else conn.execute("SELECT attempts, engine FROM sync_gaps WHERE seq = ?", (seq,)).fetchone()
            attempts = 0 if waits else (before["attempts"] if before and before["engine"] == self._engine() else 0) + 1
            wait = 0 if waits else RETRY_AFTER_S[attempts - 1] if attempts <= len(RETRY_AFTER_S) else None
            next_at = None if wait is None else self.clock() + wait
            if before is not None:
                # In its place: what is kept after it came after it.
                conn.execute("UPDATE sync_gaps SET attempts = ?, next_at = ?, engine = ? WHERE seq = ?", (attempts, next_at, self._engine(), seq))
                return attempts
            if self._deletes(kind, row):
                conn.execute("DELETE FROM sync_gaps WHERE account_id = ? AND about = ?", (account, about))
            else:
                # The thing is there again: with the deletion done later, the row would find it deleted.
                conn.execute("DELETE FROM sync_gaps WHERE account_id = ? AND about = ? AND kind = ?", (account, item, TOMBSTONES))
            if kind not in ONCE:
                others = conn.execute("SELECT COUNT(*) FROM sync_gaps WHERE account_id = ? AND kind NOT IN (?, ?, ?, ?) AND NOT (kind = ? AND id = ?)",
                                      (account, *ONCE, MORE, START, kind, item)).fetchone()[0]
                if others >= MAX_KEPT:
                    conn.execute("INSERT OR REPLACE INTO sync_gaps (account_id, kind, id, about, body, attempts, engine)"
                                 " VALUES (?, ?, '', '', '', 0, ?)", (account, MORE, self._engine()))
                    return None
            conn.execute("INSERT OR REPLACE INTO sync_gaps (account_id, kind, id, about, body, attempts, next_at, engine)"
                         " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                         (account, kind, item, about, json.dumps(row), attempts, next_at, self._engine()))
            return attempts

        attempts = self.db.write(write)
        if attempts is None:
            logger.warning("A pulled row could not be applied, and too many are kept kind=%s error=%s", kind, where(error))
        elif not waits:
            logger.warning("A pulled row could not be applied, and is kept kind=%s attempt=%s error=%s", kind, attempts, where(error))

    @staticmethod
    def _deletes(kind: str, row: dict) -> bool:
        return kind == TOMBSTONES or kind == OPERATIONS and row.get("op") == "DELETE"

    def _applied(self, account: str, kind: str, row: dict, seq: Optional[int]) -> None:
        """The row is done with, and so is what was kept before it: about the same thing for a deletion, a deletion of
        it for another. What was kept after it stays."""
        if not self.count(account):
            return
        item, about = _names(kind, row)
        conn = self.db.conn()
        if self._deletes(kind, row):
            conn.execute("DELETE FROM sync_gaps WHERE account_id = ? AND about = ? AND seq <= coalesce(?, seq)", (account, about, seq))
            return
        conn.execute("DELETE FROM sync_gaps WHERE account_id = ? AND kind = ? AND id = ?", (account, kind, item))
        conn.execute("DELETE FROM sync_gaps WHERE account_id = ? AND about = ? AND kind = ? AND seq <= coalesce(?, seq)", (account, item, TOMBSTONES, seq))

    def drop(self, account: str, kinds: tuple[str, ...]) -> None:
        self.db.conn().executemany("DELETE FROM sync_gaps WHERE account_id = ? AND kind = ?", [(account, kind) for kind in kinds])

    def apply_due(self, account: str, appliers: dict[str, Callable[[dict], int]], everything: bool = False) -> int:
        """The rows that are due, or all of them, applied again, each by its kind's applier; how many were tried."""
        due = [r for r in self.db.conn().execute(
            "SELECT seq, kind FROM sync_gaps WHERE account_id = ? AND (? OR engine != ? OR next_at <= ?) ORDER BY seq",
            (account, everything, self._engine(), self.clock())) if r["kind"] in appliers]
        tried = 0
        for kind, seq in sorted(((r["kind"], r["seq"]) for r in due), key=lambda r: (KINDS.index(r[0]), r[1])):
            # One applied before it may have taken it away.
            kept = self.db.conn().execute("SELECT body FROM sync_gaps WHERE seq = ?", (seq,)).fetchone()
            if kept is None:
                continue
            row = json.loads(kept["body"])
            tried += 1
            self.apply(account, kind, row, lambda: appliers[kind](row), seq=seq)
        if tried:
            logger.info("sync kept rows applied again tried=%s left=%s", tried, self.count(account))
        return tried

    def need_all(self, account: str, everything: bool) -> bool:
        """Whether there were more than are kept, and it is time to pull from the start for them."""
        more = self.db.conn().execute("SELECT engine FROM sync_gaps WHERE account_id = ? AND kind = ?", (account, MORE)).fetchone()
        return more is not None and (everything or more["engine"] != self._engine())

    def started(self, account: str) -> Optional[str]:
        """Where the pull from the start stands, '' at its beginning; None when none is under way."""
        start = self.db.conn().execute("SELECT body FROM sync_gaps WHERE account_id = ? AND kind = ?", (account, START)).fetchone()
        return start["body"] if start else None

    def start(self, account: str, cursor: str = "") -> None:
        self.db.conn().execute("INSERT OR REPLACE INTO sync_gaps (account_id, kind, id, about, body, attempts, engine)"
                               " VALUES (?, ?, '', '', ?, 0, ?)", (account, START, cursor, self._engine()))

    def from_the_start(self, account: str) -> None:
        """All that the cloud has comes again. What doesn't stays: the deletions, and the operations on a memory that
        is here. One that isn't comes again whole, or is deleted there by now."""
        from hosts.mac import memory

        conn = self.db.conn()
        conn.execute("DELETE FROM sync_gaps WHERE account_id = ? AND kind NOT IN (?, ?)", (account, *ONCE))
        for kept in conn.execute("SELECT seq, body FROM sync_gaps WHERE account_id = ? AND kind = ?", (account, OPERATIONS)).fetchall():
            target = json.loads(kept["body"]).get("target")
            if not isinstance(target, str) or conn.execute("SELECT 1 FROM items WHERE account_id = ? AND tbl = ? AND pk = ?",
                                                           (account, memory.TABLE, target)).fetchone() is None:
                conn.execute("DELETE FROM sync_gaps WHERE seq = ?", (kept["seq"],))

    def count(self, account: str) -> int:
        """How many things of the cloud's aren't here as they are there."""
        return self.db.conn().execute("SELECT COUNT(*) FROM sync_gaps WHERE account_id = ?", (account,)).fetchone()[0]
