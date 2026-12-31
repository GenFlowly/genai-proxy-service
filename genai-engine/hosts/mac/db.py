"""The one SQLite file: <dataDir>/engine.sqlite, WAL, mode 0600.

Three schema systems share it: ours (this module, forward-only migrations
numbered below), DBOS's system tables and the LangGraph saver's checkpoints and
writes. The app pins the engine version, so an engine never opens a file a
newer engine migrated: a schema newer than this code is refused.

Every data table of ours has `account_id`: the partition, `local` for This
Mac or the customer id once signed in.
"""
import os
import sqlite3
import threading
import time
import uuid
from typing import Callable, Optional, Union

from hosts.mac.config import env_int

# The WAL is truncated to this size after a checkpoint (journal_size_limit).
WAL_LIMIT_BYTES = env_int("ENGINE_WAL_LIMIT_BYTES", 64 * 1024 * 1024)
BUSY_TIMEOUT_MS = env_int("ENGINE_BUSY_TIMEOUT_MS", 30_000)


class SchemaTooNew(RuntimeError):
    pass


# In engine_meta while text that was deleted can still be read in the file (cleanup.erase).
ERASE_DUE = "erase_due"


def _drop_earlier_index(conn: sqlite3.Connection) -> None:
    there = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    if "vector_collections" in there:
        for (name,) in conn.execute("SELECT table_name FROM vector_collections").fetchall():
            conn.execute(f'DROP TABLE IF EXISTS "{name}"')
    for name in ("vector_collections", "search_docs", "search_chunks", "search_fts", "search_trigram"):
        conn.execute(f"DROP TABLE IF EXISTS {name}")
    conn.execute("DELETE FROM engine_meta WHERE key IN ('search_schema', 'search_rebuilt')")
    if "search_docs" in there:
        conn.execute("INSERT OR REPLACE INTO engine_meta (key, value) VALUES (?, ?)", (ERASE_DUE, uuid.uuid4().hex))


MIGRATIONS: tuple[tuple[int, Union[str, Callable[[sqlite3.Connection], None]]], ...] = (
    (1, """
    CREATE TABLE engine_meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
    );
    CREATE TABLE runs (
        run_id              TEXT PRIMARY KEY,
        account_id          TEXT NOT NULL,
        kind                TEXT NOT NULL DEFAULT 'agent_run',
        conversation_id     TEXT,
        message_id          TEXT,
        response_message_id TEXT,
        generation_id       TEXT,
        created_at          INTEGER NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
    );
    CREATE INDEX runs_by_account ON runs (account_id);
    CREATE INDEX runs_by_generation ON runs (generation_id);
    CREATE INDEX runs_by_response ON runs (response_message_id);
    CREATE TABLE run_events (
        run_id     TEXT    NOT NULL,
        seq        INTEGER NOT NULL,
        event      TEXT    NOT NULL CHECK (json_valid(event)),
        terminal   INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)),
        account_id TEXT    NOT NULL DEFAULT 'local',
        PRIMARY KEY (run_id, seq)
    );
    CREATE INDEX run_events_by_account ON run_events (account_id);
    CREATE TABLE items (
        account_id TEXT    NOT NULL,
        tbl        TEXT    NOT NULL,
        pk         TEXT    NOT NULL,
        body       TEXT    NOT NULL CHECK (json_valid(body)),
        updated_at INTEGER NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)),
        PRIMARY KEY (account_id, tbl, pk)
    );
    CREATE TABLE coding_jobs (
        job_id     TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        run_id     TEXT NOT NULL,
        node_id    TEXT NOT NULL,
        status     TEXT NOT NULL,
        record     TEXT NOT NULL CHECK (json_valid(record)),
        last_seq   INTEGER NOT NULL DEFAULT 0,
        question   TEXT,
        turn_key   TEXT UNIQUE,
        updated_at INTEGER NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
    );
    CREATE INDEX coding_jobs_by_run ON coding_jobs (run_id);
    CREATE TABLE vector_collections (
        model         TEXT PRIMARY KEY,
        table_name    TEXT NOT NULL UNIQUE,
        dim           INTEGER NOT NULL,
        revision      TEXT,
        chunk_params  TEXT,
        created_at    INTEGER NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
    );
    """),
    # The sync client's local state (hosts/mac/sync, UA-630): the rows waiting to go up, and the account's cursor.
    (2, """
    CREATE TABLE sync_marks (
        account_id TEXT    NOT NULL,
        tbl        TEXT    NOT NULL,
        pk         TEXT    NOT NULL,
        marked_at  INTEGER NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)),
        PRIMARY KEY (account_id, tbl, pk)
    );
    CREATE TABLE sync_state (
        account_id    TEXT PRIMARY KEY,
        cursor        TEXT,
        last_push_at  TEXT,
        last_pull_at  TEXT,
        last_error    TEXT,
        settings_hash TEXT,
        halted        INTEGER NOT NULL DEFAULT 0
    );
    """),
    # Attachments both ways (hosts/mac/sync/blobs.py, UA-638): one row per blob key a sync named,
    # either held here and to go up once (uploaded_at), or named by a pulled message and wanted
    # here (fetched_at); skipped says why a blob never goes (too large).
    (3, """
    CREATE TABLE blob_sync (
        account_id  TEXT    NOT NULL,
        key         TEXT    NOT NULL,
        wanted      INTEGER NOT NULL DEFAULT 0,
        uploaded_at TEXT,
        fetched_at  TEXT,
        skipped     TEXT,
        marked_at   INTEGER NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)),
        PRIMARY KEY (account_id, key)
    );
    """),
    # A coding job's events and diff as the runner streamed them (hosts/mac/coding.py), kept for the sync to carry up (UA-630).
    (4, """
    CREATE TABLE coding_job_events (
        job_id     TEXT    NOT NULL,
        seq        INTEGER NOT NULL,
        account_id TEXT    NOT NULL,
        event      TEXT    NOT NULL CHECK (json_valid(event)),
        PRIMARY KEY (job_id, seq)
    );
    CREATE INDEX coding_job_events_by_account ON coding_job_events (account_id);
    CREATE TABLE coding_job_diffs (
        job_id     TEXT    NOT NULL,
        chunk      INTEGER NOT NULL,
        account_id TEXT    NOT NULL,
        text       TEXT    NOT NULL,
        PRIMARY KEY (job_id, chunk)
    );
    CREATE INDEX coding_job_diffs_by_account ON coding_job_diffs (account_id);
    """),
    # The account's embedding model (UA-637): a collection names its model_revision as the cloud's
    # collections do, and the items whose cloud vectors the sidecar still has to delete wait here.
    (5, """
    ALTER TABLE vector_collections RENAME COLUMN revision TO model_revision;
    CREATE TABLE vector_deletes (
        account_id TEXT NOT NULL,
        item_id    TEXT NOT NULL,
        PRIMARY KEY (account_id, item_id)
    );
    """),
    # Memories cross as operations (hosts/mac/sync/memory_ops.py, UA-632): a Mac pushes none before
    # it has pulled the account's memory history once.
    (6, """
    ALTER TABLE sync_state ADD COLUMN memory_history_pulled INTEGER NOT NULL DEFAULT 0;
    """),
    # The Macs' usage goes up as deltas (hosts/mac/sync/usage.py, UA-639): per rollup row, the counters the
    # cloud has (`sent`) and, while a delta is in flight, its number and the totals it was taken to.
    (7, """
    ALTER TABLE sync_state ADD COLUMN usage_seq INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE usage_sync (
        account_id TEXT    NOT NULL,
        usage_date TEXT    NOT NULL,
        sent       TEXT    NOT NULL CHECK (json_valid(sent)),
        seq        INTEGER,
        inflight   TEXT    CHECK (inflight IS NULL OR json_valid(inflight)),
        PRIMARY KEY (account_id, usage_date)
    );
    """),
    # A row the cloud refused keeps its mark, with the code: it isn't tried again until it changes, and it
    # exists only on this Mac (hosts/mac/sync/only_here.py). And an account that was never pulled has deletions
    # of what only ever was here: under a name it may have something else of its own by, as a connector's
    # (hosts/mac/sync/state.py NAMED_TABLES), such a one doesn't go up.
    (8, """
    ALTER TABLE sync_marks ADD COLUMN refused TEXT;
    DELETE FROM items WHERE tbl = 'ItemTombstones' AND (pk LIKE 'CustomerTools#%' OR pk LIKE 'CodingPreferences#%')
        AND account_id != 'local' AND account_id NOT IN (SELECT account_id FROM sync_state WHERE last_pull_at IS NOT NULL);
    DELETE FROM sync_marks WHERE tbl = 'ItemTombstones' AND (pk LIKE 'CustomerTools#%' OR pk LIKE 'CodingPreferences#%')
        AND account_id NOT IN (SELECT account_id FROM sync_state WHERE last_pull_at IS NOT NULL);
    """),
    # The vectors made here stay here: nothing of the push to the account's vector database is left.
    (9, """
    DROP TABLE vector_deletes;
    DELETE FROM engine_meta WHERE substr(key, 1, 24) = 'account_embedding_model:';
    """),
    # The search index asks for the messages of a conversation and the replies to a message at every change of one.
    (10, """
    CREATE INDEX items_by_conversation ON items (account_id, tbl, json_extract(body, '$.conversationId'));
    CREATE INDEX items_by_previous_message ON items (account_id, tbl, json_extract(body, '$.previousMessageId'));
    """),
    # The rows a pull brought that couldn't be applied (hosts/mac/sync/gaps.py), each as it came: `id` and `about` are
    # digests of the names in it, `next_at` is when it is tried again, none once it was tried often enough.
    (11, """
    CREATE TABLE sync_gaps (
        seq        INTEGER PRIMARY KEY,
        account_id TEXT    NOT NULL,
        kind       TEXT    NOT NULL,
        id         TEXT    NOT NULL,
        about      TEXT    NOT NULL,
        body       TEXT    NOT NULL,
        attempts   INTEGER NOT NULL,
        next_at    REAL,
        engine     TEXT    NOT NULL,
        UNIQUE (account_id, kind, id)
    );
    CREATE INDEX sync_gaps_about ON sync_gaps (account_id, about);
    """),
    # The index of the engines before encoding_library: hosts/mac/search.py makes the present one from the rows.
    (12, _drop_earlier_index),
)

SCHEMA_VERSION = MIGRATIONS[-1][0]
# In engine_meta while a partition's rows are gone, or are another's now, and the search index still has them (hosts/mac/search.py).
INDEX_DUE = "index_due:"
# engine_meta, one per attach or removal under way: the files that follow its rows (storage.SqliteStorage.finish_files).
FILES_DUE = "files_due:"
# Our tables that hold account rows. The search index's are encoding_library's (hosts/mac/rag.py).
ACCOUNT_TABLES = ("runs", "run_events", "items", "coding_jobs", "coding_job_events", "coding_job_diffs", "sync_marks", "sync_state", "sync_gaps",
                  "blob_sync", "usage_sync")


def prepare_file(path: str) -> None:
    """Create the file 0600 before SQLite does, so its first byte is private.

    A file that exists is only chmod-ed, never opened: closing any descriptor
    of a file drops every POSIX lock the process holds on it, SQLite's shared
    lock included, and migrate() runs again at startup with connections open.
    Without that lock a connection closing in another process takes the file
    for the last one and deletes the WAL under the engine.
    """
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    try:
        fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        os.chmod(path, 0o600)
        return
    os.close(fd)
    os.chmod(path, 0o600)


def configure(conn: sqlite3.Connection) -> None:
    conn.execute(f"PRAGMA busy_timeout = {BUSY_TIMEOUT_MS}")
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA synchronous = NORMAL")
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute(f"PRAGMA journal_size_limit = {WAL_LIMIT_BYTES}")


def connect(path: str) -> sqlite3.Connection:
    conn = sqlite3.connect(path, timeout=BUSY_TIMEOUT_MS / 1000, isolation_level=None, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    configure(conn)
    return conn


def schema_version(conn: sqlite3.Connection) -> int:
    exists = conn.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'engine_meta'").fetchone()
    if not exists:
        return 0
    row = conn.execute("SELECT value FROM engine_meta WHERE key = 'schema_version'").fetchone()
    return int(row[0]) if row else 0


def migrate(path: str) -> int:
    """Bring the file to SCHEMA_VERSION; returns the version it had."""
    prepare_file(path)
    conn = connect(path)
    try:
        found = schema_version(conn)
        if found > SCHEMA_VERSION:
            raise SchemaTooNew(f"engine.sqlite is at schema {found}; this engine knows {SCHEMA_VERSION}")
        for version, script in MIGRATIONS:
            if version <= found:
                continue
            conn.execute("BEGIN IMMEDIATE")
            try:
                if callable(script):
                    script(conn)
                else:
                    for statement in _statements(script):
                        conn.execute(statement)
                conn.execute("INSERT INTO engine_meta (key, value) VALUES ('schema_version', ?)"
                             " ON CONFLICT (key) DO UPDATE SET value = excluded.value", (str(version),))
                conn.execute("COMMIT")
            except BaseException:
                conn.execute("ROLLBACK")
                raise
        return found
    finally:
        conn.close()


def _statements(script: str) -> list[str]:
    return [s.strip() for s in script.split(";") if s.strip()]


class Database:
    """Synchronous access for the ports: one connection per thread."""

    def __init__(self, path: str):
        self.path = path
        self._local = threading.local()
        self._all: list[sqlite3.Connection] = []
        self._lock = threading.Lock()

    def conn(self) -> sqlite3.Connection:
        conn = getattr(self._local, "conn", None)
        if conn is None:
            conn = connect(self.path)
            self._local.conn = conn
            with self._lock:
                self._all.append(conn)
        return conn

    def write(self, fn):
        """Run fn(conn) in one IMMEDIATE transaction, retrying a busy file; inside another write on this
        thread, in that one."""
        conn = self.conn()
        if conn.in_transaction:
            return fn(conn)
        for attempt in range(5):
            try:
                conn.execute("BEGIN IMMEDIATE")
                break
            except sqlite3.OperationalError as e:
                if "locked" not in str(e) or attempt == 4:
                    raise
                time.sleep(0.05 * (attempt + 1))
        self._local.after = after = []
        try:
            out = fn(conn)
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise
        for run in after:
            run()
        return out

    def once_written(self, fn) -> None:
        """Run fn() once the write this thread is in is in the file, where other threads can read it; at
        once outside a write, and never when it is rolled back."""
        if self.conn().in_transaction:
            self._local.after.append(fn)
        else:
            fn()

    def meta(self, key: str):
        row = self.conn().execute("SELECT value FROM engine_meta WHERE key = ?", (key,)).fetchone()
        return row[0] if row else None

    def set_meta(self, key: str, value: str) -> None:
        self.conn().execute("INSERT INTO engine_meta (key, value) VALUES (?, ?)"
                            " ON CONFLICT (key) DO UPDATE SET value = excluded.value", (key, value))

    def forget_meta(self, key: str, was: Optional[str]) -> None:
        """Removes the value, but not one written since `was` was read."""
        self.conn().execute("DELETE FROM engine_meta WHERE key = ? AND value = ?", (key, was))

    def swap_meta(self, key: str, was: Optional[str], value: str) -> None:
        """Sets the value, but not over what another write made of it since `was` was read."""
        if was is None:
            self.conn().execute("INSERT INTO engine_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING", (key, value))
        else:
            self.conn().execute("UPDATE engine_meta SET value = ? WHERE key = ? AND value = ?", (value, key, was))

    def close(self) -> None:
        with self._lock:
            for conn in self._all:
                try:
                    conn.close()
                except Exception:
                    pass
            self._all.clear()
        self._local = threading.local()


def index_due(db) -> list[str]:
    """The partitions the search index is still to let go of."""
    return [r[0][len(INDEX_DUE):] for r in db.conn().execute(
        "SELECT key FROM engine_meta WHERE substr(key, 1, ?) = ?", (len(INDEX_DUE), INDEX_DUE)).fetchall()]
