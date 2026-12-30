"""What the sync client keeps in engine.sqlite (db.py migration 2): a mark per
row the cloud doesn't have as it is here (`sync_marks`: pending, or `refused`
with the code until the row changes again) and one `sync_state` row
per account (cursor, last push and pull, last error, settings hash, halted,
whether the memory history has been pulled once, the usage rows' last number).
The rows a pull couldn't apply are beside them (gaps.py).

A mark's number (`marked_at`) is later than every one before it, whatever the
clock says, so what a person writes while a run is under way is never taken for
what the run read: a mark is cleared or refused only while it is the one that was
read (`as_of`), and a pull leaves a row with a later one as it is (rows.kept_here).
The cloud goes by time, and gives some rows its own: a row written again while a
push carried it waits for the pull (AFTER_PULL), which brings the cloud's time for
it, and goes up with a later one.

A pull writes rows through the storage port like any route, so its writes
would be marked too: it runs under `applying()`, which the storage listener
reads to leave those alone.
"""
import contextlib
import contextvars
import datetime
import threading
import time
from typing import Iterable, Optional

from hosts.mac.sync.gaps import Gaps
from ports.storage import TABLE_KEYS

TOMBSTONES_TABLE = "ItemTombstones"
# The storage tables a push carries. ItemTombstones carries the deletes of the others.
PUSHED_TABLES = ("Conversation", "Message", "CustomerProjects", "ItemTombstones", "Parts", "Instructions", "CustomerGraphs",
                 "CustomerTools", "CustomerLocalMcpServers", "CodingPreferences")
# A helper has no row on the wire: it goes up inside the spec of an agent that lists it.
HELPERS_TABLE = "CustomerHelpers"
# Tables keyed "{itemId}#{version:010d}": their marks name the item, not the version row.
VERSIONED_TABLES = ("Parts", "Instructions")
# The coding job tables (hosts/mac/coding.py), marked by the job module itself: the record, "{jobId}#{seq}" events, "{jobId}#{chunk}" diffs.
JOB_TABLES = ("coding_jobs", "coding_job_events", "coding_job_diffs")
# The settings tables: a pull's snapshot replaces them whole; a row that still has a mark, refused ones included, stays.
SETTINGS_TABLES = ("CustomerTools", "CustomerLocalMcpServers", "CodingPreferences")
# A local tombstone's table to the wire's name for it (and back). Agents have no tombstone on the wire going up.
TOMBSTONE_WIRE = {"Conversation": "conversations", "CustomerProjects": "projects", "Parts": "parts", "Instructions": "instructions",
                  "CustomerTools": "connectors", "CustomerLocalMcpServers": "localMcpServers", "CodingPreferences": "codingPreferences"}
WIRE_TOMBSTONE = {wire: table for table, wire in TOMBSTONE_WIRE.items()}
# Known by a name, a connector's own or what a preference is for, so an account may have one under the name of another that only ever was here.
NAMED_TABLES = ("CustomerTools", "CodingPreferences")

# Codes of ours on a refused mark: a row no push has a place for, and a helper until an agent takes it along.
NO_PLACE, WITH_ITS_AGENT = "SYNC_NO_PLACE", "SYNC_WITH_ITS_AGENT"
# And of a row that goes up again once a pull has brought what the cloud made of the last one: pending, though no push takes it before.
AFTER_PULL = "SYNC_AFTER_PULL"
# The number of a mark that is no one's edit (a chat was opened): earlier than every run, so it holds nothing against a pull.
NO_EDIT = 1
# How often an edit other commits overtook goes up again: before and after the pull of three runs.
MAX_OVERTAKEN = 5
# The table of a mark that stands for a refusal naming nothing this Mac pushed.
UNKNOWN = "?"

_last_number = 0
_number_lock = threading.Lock()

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


def _number(after: int = 0) -> int:
    """A mark's number, taken inside the write that keeps it: later than `after` and every one given in
    this process, so a clock that stands still or goes back changes nothing."""
    global _last_number
    with _number_lock:
        _last_number = max(int(time.time() * 1000), after + 1, _last_number + 1)
        return _last_number


class SyncState:
    def __init__(self, db):
        self.db = db
        self.gaps = Gaps(db)
        self._overtaken: dict[tuple[str, str, str], tuple[int, int]] = {}
        # What went up and hasn't come back since: the cloud gave it a time that isn't known here.
        self._went: set[tuple[str, str, str]] = set()

    # --- marks -----------------------------------------------------------------
    def mark(self, account_id: str, table: str, pk: str, edit: bool = True) -> None:
        """The row waits to go up as it is now. One that waits for a pull goes on waiting for it, and one
        that went() waits for the pull too. Not an `edit`: nothing of the person's changed, so a mark
        there is stays what it is."""
        def write(conn):
            if not edit:
                conn.execute("INSERT INTO sync_marks (account_id, tbl, pk, marked_at) VALUES (?, ?, ?, ?)"
                             " ON CONFLICT (account_id, tbl, pk) DO NOTHING", (account_id, table, pk, NO_EDIT))
                return
            conn.execute(
                "INSERT INTO sync_marks (account_id, tbl, pk, marked_at, refused) VALUES (?, ?, ?, ?, ?)"
                " ON CONFLICT (account_id, tbl, pk) DO UPDATE SET marked_at = MAX(excluded.marked_at, marked_at + 1),"
                " refused = CASE WHEN refused = ? THEN refused ELSE excluded.refused END",
                (account_id, table, pk, _number(), AFTER_PULL if self.is_away(account_id, table, pk) else None, AFTER_PULL))

        self.db.write(write)

    def begin(self) -> int:
        """The number a run begins with: every mark written until now is earlier, every one from now on later."""
        return self.db.write(lambda conn: _number(conn.execute("SELECT MAX(marked_at) FROM sync_marks").fetchone()[0] or 0))

    def unmark(self, account_id: str, keys: Iterable[tuple[str, str]], as_of: Optional[dict] = None) -> None:
        """The marks of `keys` go; with `as_of` (marked()), only one that is still what it was then."""
        def write(conn):
            if as_of is None:
                conn.executemany("DELETE FROM sync_marks WHERE account_id = ? AND tbl = ? AND pk = ?",
                                 [(account_id, table, pk) for table, pk in keys])
            else:
                conn.executemany("DELETE FROM sync_marks WHERE account_id = ? AND tbl = ? AND pk = ? AND marked_at = ?",
                                 [(account_id, table, pk, as_of.get((table, pk))) for table, pk in keys])

        self.db.write(write)

    def refuse(self, account_id: str, keys: Iterable[tuple[str, str]], code: str, as_of: Optional[dict] = None) -> None:
        """Rows that don't go up as they are: no push tries them until they change here, and none of them is
        in the cloud. With `as_of` (marked()), only one whose mark is still what it was then."""
        def write(conn):
            if as_of is None:
                conn.executemany(
                    "INSERT INTO sync_marks (account_id, tbl, pk, marked_at, refused) VALUES (?, ?, ?, ?, ?)"
                    " ON CONFLICT (account_id, tbl, pk) DO UPDATE SET refused = excluded.refused",
                    [(account_id, table, pk, _number(), code) for table, pk in keys])
            else:
                conn.executemany("UPDATE sync_marks SET refused = ? WHERE account_id = ? AND tbl = ? AND pk = ? AND marked_at = ?",
                                 [(code, account_id, table, pk, as_of.get((table, pk))) for table, pk in keys])

        self.db.write(write)

    def once_more(self, account_id: str, table: str, pk: str) -> bool:
        """Whether an edit that lost to other commits there may go again as it is: MAX_OVERTAKEN times since it changed here."""
        at = self.changed_at(account_id, table, pk) or 0
        known, times = self._overtaken.get((account_id, table, pk), (at, 0))
        times = times + 1 if known == at else 1
        self._overtaken[(account_id, table, pk)] = (at, times)
        return times <= MAX_OVERTAKEN

    def retry(self, account_id: str, keys: Iterable[tuple[str, str]]) -> None:
        """These refused rows wait to go up again."""
        self.db.conn().executemany("UPDATE sync_marks SET refused = NULL WHERE account_id = ? AND tbl = ? AND pk = ?",
                                   [(account_id, table, pk) for table, pk in keys])

    def hold(self, account_id: str, keys: Iterable[tuple[str, str]]) -> None:
        """These go up after the next pull, not before."""
        self.db.conn().executemany("UPDATE sync_marks SET refused = ? WHERE account_id = ? AND tbl = ? AND pk = ?",
                                   [(AFTER_PULL, account_id, table, pk) for table, pk in keys])

    def went(self, account_id: str, keys: Iterable[tuple[str, str]]) -> None:
        """A push took these, or may have: the cloud's time for each comes with the next pull, and by this
        Mac's clock a change made here until then could be the earlier one."""
        self._went.update((account_id, table, pk) for table, pk in keys)

    def is_away(self, account_id: str, table: str, pk: str) -> bool:
        return (account_id, table, pk) in self._went

    def release(self, account_id: str) -> int:
        """A pull is in: what waited for it may go. Returns how many did."""
        self._went = {key for key in self._went if key[0] != account_id}
        return self.db.conn().execute("UPDATE sync_marks SET refused = NULL WHERE account_id = ? AND refused = ?",
                                      (account_id, AFTER_PULL)).rowcount

    def moved(self, account_id: str, table: str, old: str, new: str) -> None:
        """The row has another key now: its mark, if it has one, goes with it as it is."""
        self.db.conn().execute("UPDATE OR REPLACE sync_marks SET pk = ? WHERE account_id = ? AND tbl = ? AND pk = ?",
                               (new, account_id, table, old))

    def written_since(self, account_id: str, table: str, pk: str, began: int) -> bool:
        """Whether the row was written here after `began` (begin()), or while a push carried it (hold())."""
        return self.db.conn().execute(
            "SELECT 1 FROM sync_marks WHERE account_id = ? AND tbl = ? AND pk = ? AND (refused = ? OR (refused IS NULL AND marked_at > ?))",
            (account_id, table, pk, AFTER_PULL, began)).fetchone() is not None

    def changed_at(self, account_id: str, table: str, pk: str) -> Optional[int]:
        """The number of the row's mark, which is when it was last changed here; None when the cloud has it as it is."""
        row = self.db.conn().execute("SELECT marked_at FROM sync_marks WHERE account_id = ? AND tbl = ? AND pk = ?",
                                     (account_id, table, pk)).fetchone()
        return row[0] if row else None

    def marked(self, account_id: str) -> dict[tuple[str, str], int]:
        """Every marked key, refused ones included, with when it was last written."""
        return {(r["tbl"], r["pk"]): r["marked_at"] for r in
                self.db.conn().execute("SELECT tbl, pk, marked_at FROM sync_marks WHERE account_id = ?", (account_id,))}

    def pending(self, account_id: str, table: str) -> list[str]:
        """The keys of one table the next push may take, oldest mark first."""
        rows = self.db.conn().execute("SELECT pk FROM sync_marks WHERE account_id = ? AND tbl = ? AND refused IS NULL"
                                      " ORDER BY marked_at, pk", (account_id, table)).fetchall()
        return [r[0] for r in rows]

    def pending_count(self, account_id: str) -> int:
        return self.db.conn().execute("SELECT COUNT(*) FROM sync_marks WHERE account_id = ? AND (refused IS NULL OR refused = ?)",
                                      (account_id, AFTER_PULL)).fetchone()[0]

    def is_pending(self, account_id: str, table: str, pk: str) -> bool:
        """Waiting to go up, whether for the next push or for a pull first."""
        return self.db.conn().execute(
            "SELECT 1 FROM sync_marks WHERE account_id = ? AND tbl = ? AND pk = ? AND (refused IS NULL OR refused = ?)",
            (account_id, table, pk, AFTER_PULL)).fetchone() is not None

    def is_marked(self, account_id: str, table: str, pk: str) -> bool:
        """Pending, or refused as it is."""
        return self.db.conn().execute("SELECT 1 FROM sync_marks WHERE account_id = ? AND tbl = ? AND pk = ?",
                                      (account_id, table, pk)).fetchone() is not None

    def refused(self, account_id: str) -> dict[tuple[str, str], str]:
        """The rows no push takes as they are, each with its refusal."""
        return {(r["tbl"], r["pk"]): r["refused"] for r in self.db.conn().execute(
            "SELECT tbl, pk, refused FROM sync_marks WHERE account_id = ? AND refused IS NOT NULL AND refused != ?", (account_id, AFTER_PULL))}

    def is_refused(self, account_id: str, table: str, pk: str) -> bool:
        return self.is_marked(account_id, table, pk) and not self.is_pending(account_id, table, pk)

    def pending_prefix(self, account_id: str, table: str, prefix: str) -> list[str]:
        """The keys of one table starting with `prefix` (a job's events) that wait to go up, in key order."""
        rows = self.db.conn().execute("SELECT pk FROM sync_marks WHERE account_id = ? AND tbl = ? AND substr(pk, 1, ?) = ?"
                                      " AND refused IS NULL ORDER BY pk", (account_id, table, len(prefix), prefix)).fetchall()
        return [r[0] for r in rows]

    @staticmethod
    def mark_moved(conn, from_account: str, to_account: str) -> int:
        """Inside an attach (storage.attach_partition): every row about to move to the
        account is pending there, before the rows change hands; a versioned row's mark
        names its item, a coding job's its record, events and diff chunks."""
        now = _number()
        marks = ",".join("?" * len(PUSHED_TABLES))
        versioned = ",".join("?" * len(VERSIONED_TABLES))
        cur = conn.execute(
            f"INSERT OR REPLACE INTO sync_marks (account_id, tbl, pk, marked_at) SELECT DISTINCT ?, tbl,"
            f" CASE WHEN tbl IN ({versioned}) AND instr(pk, '#') > 0 THEN substr(pk, 1, instr(pk, '#') - 1) ELSE pk END, ?"
            f" FROM items WHERE account_id = ? AND tbl IN ({marks})",
            (to_account, *VERSIONED_TABLES, now, from_account, *PUSHED_TABLES))
        count = cur.rowcount
        cur = conn.execute("INSERT OR REPLACE INTO sync_marks (account_id, tbl, pk, marked_at, refused)"
                           " SELECT ?, tbl, pk, ?, ? FROM items WHERE account_id = ? AND tbl = ?",
                           (to_account, now, WITH_ITS_AGENT, from_account, HELPERS_TABLE))
        count += cur.rowcount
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

    def was_pulled(self, account_id: str) -> bool:
        """Whether what the account has in the cloud has been here at all."""
        return self.get(account_id)["last_pull_at"] is not None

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

    def pull_from_the_start(self, account_id: str, keep_cursor: bool = False) -> None:
        """The next pull brings all that the cloud has, its settings among it. `keep_cursor`: for the rows that are too
        many to keep; what changed since the cursor, deletions among it, is pulled after that."""
        def reset(_conn):
            self.set(account_id, settings_hash=None, **({} if keep_cursor else {"cursor": None}))
            self.gaps.from_the_start(account_id)
            if keep_cursor:
                self.gaps.start(account_id)

        self.db.write(reset)

    def clear(self, account_id: str) -> None:
        def remove(conn):
            conn.execute("DELETE FROM sync_marks WHERE account_id = ?", (account_id,))
            conn.execute("DELETE FROM sync_state WHERE account_id = ?", (account_id,))
            conn.execute("DELETE FROM sync_gaps WHERE account_id = ?", (account_id,))
            conn.execute("DELETE FROM usage_sync WHERE account_id = ?", (account_id,))

        self.db.write(remove)
