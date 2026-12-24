"""What the sync client keeps in engine.sqlite (db.py migration 2): a mark per
row waiting to go up (`sync_marks`, the pending rows) and one `sync_state` row
per account (cursor, last push and pull, last error, settings hash, halted,
whether the memory history has been pulled once, the usage rows' last number).

A pull writes rows through the storage port like any route, so its writes
would be marked too: it runs under `applying()`, which the storage listener
reads to leave those alone.
"""
import contextlib
import contextvars
import datetime
import time
from typing import Iterable, Optional

from ports.storage import TABLE_KEYS

TOMBSTONES_TABLE = "ItemTombstones"
# The storage tables a push carries. ItemTombstones carries the deletes of the others.
PUSHED_TABLES = ("Conversation", "Message", "CustomerProjects", "ItemTombstones", "Parts", "Instructions", "CustomerGraphs",
                 "CustomerTools", "CustomerLocalMcpServers", "CodingPreferences")
# Tables keyed "{itemId}#{version:010d}": their marks name the item, not the version row.
VERSIONED_TABLES = ("Parts", "Instructions")
# The coding job tables (hosts/mac/coding.py), marked by the job module itself: the record, "{jobId}#{seq}" events, "{jobId}#{chunk}" diffs.
JOB_TABLES = ("coding_jobs", "coding_job_events", "coding_job_diffs")
# The settings tables: a pull's snapshot replaces them whole; a row the server refused stays, marked `syncRefused`.
SETTINGS_TABLES = ("CustomerTools", "CustomerLocalMcpServers", "CodingPreferences")
# A local tombstone's table to the wire's name for it (and back). Agents have no tombstone on the wire going up.
TOMBSTONE_WIRE = {"Conversation": "conversations", "CustomerProjects": "projects", "Parts": "parts", "Instructions": "instructions",
                  "CustomerTools": "connectors", "CustomerLocalMcpServers": "localMcpServers", "CodingPreferences": "codingPreferences"}
WIRE_TOMBSTONE = {wire: table for table, wire in TOMBSTONE_WIRE.items()}

_applying: contextvars.ContextVar[bool] = contextvars.ContextVar("sync_applying", default=False)

_STATE_FIELDS = {"cursor": "cursor", "last_push_at": "last_push_at", "last_pull_at": "last_pull_at",
                 "last_error": "last_error", "settings_hash": "settings_hash", "halted": "halted",
                 "memory_history_pulled": "memory_history_pulled", "usage_seq": "usage_seq"}
_FLAGS = ("halted", "memory_history_pulled")


@contextlib.contextmanager
def applying():
    """Rows written inside are the cloud's: the listener marks none of them."""
    token = _applying.set(True)
    try:
        yield
    finally:
        _applying.reset(token)


def is_applying() -> bool:
    return _applying.get()


def key_of(table: str, pk: str) -> dict:
    return {TABLE_KEYS[table]: pk}


def mark_pk(table: str, pk: str) -> str:
    """What a mark names for a row: the item id of a versioned table's row, else the row's key."""
    return pk.split("#", 1)[0] if table in VERSIONED_TABLES else pk


def tombstone_table(pk: str) -> Optional[str]:
    """The storage table a tombstone key (`<table>#<id>`) names, when the wire carries it."""
    table = pk.split("#", 1)[0]
    return table if table in TOMBSTONE_WIRE else None


def iso(seconds: float) -> str:
    return datetime.datetime.fromtimestamp(seconds, datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class SyncState:
    def __init__(self, db):
        self.db = db

    # --- marks -----------------------------------------------------------------
    def mark(self, account_id: str, table: str, pk: str) -> None:
        self.db.conn().execute(
            "INSERT INTO sync_marks (account_id, tbl, pk, marked_at) VALUES (?, ?, ?, ?)"
            " ON CONFLICT (account_id, tbl, pk) DO UPDATE SET marked_at = excluded.marked_at",
            (account_id, table, pk, int(time.time() * 1000)))

    def unmark(self, account_id: str, keys: Iterable[tuple[str, str]]) -> None:
        """One statement, so it also runs inside a caller's transaction (rows.accept)."""
        keys = list(keys)
        if keys:
            self.db.conn().executemany("DELETE FROM sync_marks WHERE account_id = ? AND tbl = ? AND pk = ?",
                                       [(account_id, table, pk) for table, pk in keys])

    def pending(self, account_id: str, table: str) -> list[str]:
        """The marked keys of one table, oldest mark first."""
        rows = self.db.conn().execute("SELECT pk FROM sync_marks WHERE account_id = ? AND tbl = ? ORDER BY marked_at, pk",
                                      (account_id, table)).fetchall()
        return [r[0] for r in rows]

    def pending_count(self, account_id: str) -> int:
        return self.db.conn().execute("SELECT COUNT(*) FROM sync_marks WHERE account_id = ?", (account_id,)).fetchone()[0]

    def is_pending(self, account_id: str, table: str, pk: str) -> bool:
        return self.db.conn().execute("SELECT 1 FROM sync_marks WHERE account_id = ? AND tbl = ? AND pk = ?",
                                      (account_id, table, pk)).fetchone() is not None

    def pending_prefix(self, account_id: str, table: str, prefix: str) -> list[str]:
        """The marked keys of one table starting with `prefix` (a job's events), in key order."""
        rows = self.db.conn().execute("SELECT pk FROM sync_marks WHERE account_id = ? AND tbl = ? AND substr(pk, 1, ?) = ?"
                                      " ORDER BY pk", (account_id, table, len(prefix), prefix)).fetchall()
        return [r[0] for r in rows]

    @staticmethod
    def mark_moved(conn, from_account: str, to_account: str) -> int:
        """Inside an attach (storage.attach_partition): every row about to move to the
        account is pending there, before the rows change hands; a versioned row's mark
        names its item, a coding job's its record, events and diff chunks."""
        now = int(time.time() * 1000)
        marks = ",".join("?" * len(PUSHED_TABLES))
        versioned = ",".join("?" * len(VERSIONED_TABLES))
        cur = conn.execute(
            f"INSERT OR REPLACE INTO sync_marks (account_id, tbl, pk, marked_at) SELECT DISTINCT ?, tbl,"
            f" CASE WHEN tbl IN ({versioned}) AND instr(pk, '#') > 0 THEN substr(pk, 1, instr(pk, '#') - 1) ELSE pk END, ?"
            f" FROM items WHERE account_id = ? AND tbl IN ({marks})",
            (to_account, *VERSIONED_TABLES, now, from_account, *PUSHED_TABLES))
        count = cur.rowcount
        for table, pk in (("coding_jobs", "job_id"), ("coding_job_events", "job_id || '#' || seq"),
                          ("coding_job_diffs", "job_id || '#' || chunk")):
            cur = conn.execute(f"INSERT OR REPLACE INTO sync_marks (account_id, tbl, pk, marked_at) SELECT ?, ?, {pk}, ?"
                               f" FROM {table} WHERE account_id = ?", (to_account, table, now, from_account))
            count += cur.rowcount
        return count

    # --- state -----------------------------------------------------------------
    def get(self, account_id: str) -> dict:
        row = self.db.conn().execute("SELECT * FROM sync_state WHERE account_id = ?", (account_id,)).fetchone()
        if row is None:
            return {"cursor": None, "last_push_at": None, "last_pull_at": None, "last_error": None,
                    "settings_hash": None, "halted": False, "memory_history_pulled": False, "usage_seq": 0}
        return {"cursor": row["cursor"], "last_push_at": row["last_push_at"], "last_pull_at": row["last_pull_at"],
                "last_error": row["last_error"], "settings_hash": row["settings_hash"], "halted": bool(row["halted"]),
                "memory_history_pulled": bool(row["memory_history_pulled"]), "usage_seq": int(row["usage_seq"] or 0)}

    def next_usage_seq(self, account_id: str) -> int:
        """The next number for a usage delta of this account, taken durably before the delta goes."""
        return self.db.conn().execute(
            "INSERT INTO sync_state (account_id, usage_seq) VALUES (?, 1)"
            " ON CONFLICT (account_id) DO UPDATE SET usage_seq = usage_seq + 1 RETURNING usage_seq", (account_id,)).fetchone()[0]

    def set(self, account_id: str, **fields) -> None:
        unknown = set(fields) - set(_STATE_FIELDS)
        if unknown:
            raise ValueError(f"unknown sync state field(s): {sorted(unknown)}")
        if not fields:
            return
        columns = list(fields)
        values = [int(v) if k in _FLAGS else v for k, v in fields.items()]
        self.db.conn().execute(
            f"INSERT INTO sync_state (account_id, {', '.join(columns)}) VALUES (?, {', '.join('?' * len(columns))})"
            f" ON CONFLICT (account_id) DO UPDATE SET {', '.join(f'{c} = excluded.{c}' for c in columns)}",
            (account_id, *values))

    def clear(self, account_id: str) -> None:
        def remove(conn):
            conn.execute("DELETE FROM sync_marks WHERE account_id = ?", (account_id,))
            conn.execute("DELETE FROM sync_state WHERE account_id = ?", (account_id,))
            conn.execute("DELETE FROM usage_sync WHERE account_id = ?", (account_id,))

        self.db.write(remove)
