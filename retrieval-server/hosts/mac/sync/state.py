"""What the sync client keeps in engine.sqlite (db.py migration 2): a mark per
row waiting to go up (`sync_marks`, the pending rows) and one `sync_state` row
per account (cursor, last push and pull, last error, settings hash, halted).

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

# The storage tables a push carries, this builder's kinds; a later builder adds a
# table here and its rows in rows.py. ItemTombstones carries the deletes of the others.
PUSHED_TABLES = ("Conversation", "Message", "CustomerProjects", "ItemTombstones")
# A local tombstone's table to the wire's name for it (and back).
TOMBSTONE_WIRE = {"Conversation": "conversations", "CustomerProjects": "projects"}
WIRE_TOMBSTONE = {wire: table for table, wire in TOMBSTONE_WIRE.items()}

_applying: contextvars.ContextVar[bool] = contextvars.ContextVar("sync_applying", default=False)

_STATE_FIELDS = {"cursor": "cursor", "last_push_at": "last_push_at", "last_pull_at": "last_pull_at",
                 "last_error": "last_error", "settings_hash": "settings_hash", "halted": "halted"}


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
        keys = list(keys)
        if not keys:
            return

        def remove(conn):
            conn.executemany("DELETE FROM sync_marks WHERE account_id = ? AND tbl = ? AND pk = ?",
                             [(account_id, table, pk) for table, pk in keys])

        self.db.write(remove)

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

    @staticmethod
    def mark_moved(conn, from_account: str, to_account: str) -> int:
        """Inside an attach (storage.attach_partition): every row about to move to the
        account is pending there, before the rows change hands."""
        marks = ",".join("?" * len(PUSHED_TABLES))
        cur = conn.execute(
            f"INSERT OR REPLACE INTO sync_marks (account_id, tbl, pk, marked_at) SELECT ?, tbl, pk, ?"
            f" FROM items WHERE account_id = ? AND tbl IN ({marks})",
            (to_account, int(time.time() * 1000), from_account, *PUSHED_TABLES))
        return cur.rowcount

    # --- state -----------------------------------------------------------------
    def get(self, account_id: str) -> dict:
        row = self.db.conn().execute("SELECT * FROM sync_state WHERE account_id = ?", (account_id,)).fetchone()
        if row is None:
            return {"cursor": None, "last_push_at": None, "last_pull_at": None, "last_error": None,
                    "settings_hash": None, "halted": False}
        return {"cursor": row["cursor"], "last_push_at": row["last_push_at"], "last_pull_at": row["last_pull_at"],
                "last_error": row["last_error"], "settings_hash": row["settings_hash"], "halted": bool(row["halted"])}

    def set(self, account_id: str, **fields) -> None:
        unknown = set(fields) - set(_STATE_FIELDS)
        if unknown:
            raise ValueError(f"unknown sync state field(s): {sorted(unknown)}")
        if not fields:
            return
        columns = list(fields)
        values = [int(v) if k == "halted" else v for k, v in fields.items()]
        self.db.conn().execute(
            f"INSERT INTO sync_state (account_id, {', '.join(columns)}) VALUES (?, {', '.join('?' * len(columns))})"
            f" ON CONFLICT (account_id) DO UPDATE SET {', '.join(f'{c} = excluded.{c}' for c in columns)}",
            (account_id, *values))

    def clear(self, account_id: str) -> None:
        def remove(conn):
            conn.execute("DELETE FROM sync_marks WHERE account_id = ?", (account_id,))
            conn.execute("DELETE FROM sync_state WHERE account_id = ?", (account_id,))

        self.db.write(remove)
