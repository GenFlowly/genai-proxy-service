"""The write pipeline's queue and its list of batch jobs, in SQLite.

`rag_pending` holds one row per (partition, kind, key): the item's version,
mode, state, the time it was queued, the job it went out under, its failed
attempts and when it is tried again. `rag_holds` holds the partitions nothing
is tried for now, `rag_jobs` one row per job its vendor may hold something of.
Rows carry ids, versions, counts and timestamps only: no text, no key material.

Every statement that names an item or a job is scoped by its partition;
`counts` and the lists of partitions read across partitions by design (the
sweeps).
"""
import json
import time
from typing import Callable, Optional, Sequence

from encoding_library.adapters.sqlite_db import SqliteDatabase
from encoding_library.core import metrics
from encoding_library.core.embed.protocol import BatchJob
from encoding_library.core.pipeline.stores import STATE_FAILED, STATE_PENDING, STATE_SUBMITTED, Hold, JobRow, PendingItem

PENDING_ADAPTER = "sqlite_pending"
JOBS_ADAPTER = "sqlite_jobs"

_PENDING_SCHEMA = (
    """CREATE TABLE IF NOT EXISTS rag_pending (
        partition_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        item_key TEXT NOT NULL,
        version INTEGER NOT NULL,
        mode TEXT NOT NULL,
        state TEXT NOT NULL,
        queued_at REAL NOT NULL,
        job_id TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        retry_at REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (partition_id, kind, item_key)
    ) WITHOUT ROWID""",
    "CREATE INDEX IF NOT EXISTS rag_pending_turns ON rag_pending (mode, state, partition_id, queued_at)",
    "CREATE INDEX IF NOT EXISTS rag_pending_queued ON rag_pending (partition_id, queued_at)",
    "CREATE INDEX IF NOT EXISTS rag_pending_job ON rag_pending (partition_id, job_id) WHERE job_id IS NOT NULL",
    """CREATE TABLE IF NOT EXISTS rag_holds (
        partition_id TEXT NOT NULL PRIMARY KEY,
        until REAL NOT NULL,
        waits INTEGER NOT NULL,
        code TEXT NOT NULL
    ) WITHOUT ROWID""",
)
_JOBS_SCHEMA = (
    """CREATE TABLE IF NOT EXISTS rag_jobs (
        partition_id TEXT NOT NULL,
        job_id TEXT NOT NULL,
        vendor TEXT NOT NULL,
        model TEXT NOT NULL,
        submitted_at REAL NOT NULL,
        input_count INTEGER NOT NULL,
        extra TEXT NOT NULL,
        phase TEXT NOT NULL,
        tries INTEGER NOT NULL,
        retry_at REAL NOT NULL,
        refused TEXT NOT NULL,
        PRIMARY KEY (partition_id, job_id)
    ) WITHOUT ROWID""",
)
_UPSERT = """
    INSERT INTO rag_pending (partition_id, kind, item_key, version, mode, state, queued_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (partition_id, kind, item_key) DO UPDATE SET
        version = excluded.version, mode = excluded.mode, state = excluded.state,
        queued_at = excluded.queued_at, job_id = NULL, attempts = 0, retry_at = 0
    WHERE excluded.version > rag_pending.version
        OR (excluded.version = rag_pending.version AND rag_pending.state = ?)"""
_DUE = """
    SELECT partition_id, kind, item_key, version, mode, state, queued_at, job_id, attempts, retry_at
    FROM rag_pending
    WHERE mode = ? AND state = ? AND partition_id = ? AND retry_at <= ?
    ORDER BY queued_at, kind, item_key LIMIT ?"""
_PARTITIONS_DUE = "SELECT DISTINCT partition_id FROM rag_pending WHERE mode = ? AND state = ? ORDER BY partition_id"
_PARTITIONS_OVERDUE = "SELECT DISTINCT partition_id FROM rag_pending WHERE queued_at < ? AND state != ? ORDER BY partition_id"
_OVERDUE = """
    SELECT partition_id, kind, item_key, version, mode, state, queued_at, job_id, attempts, retry_at
    FROM rag_pending
    WHERE partition_id = ? AND queued_at < ? AND state != ? AND retry_at <= ?
    ORDER BY state, queued_at, kind, item_key LIMIT ?"""
_BY_JOB = """
    SELECT partition_id, kind, item_key, version, mode, state, queued_at, job_id, attempts, retry_at
    FROM rag_pending
    WHERE partition_id = ? AND job_id = ? ORDER BY kind, item_key"""
_MARK = """
    UPDATE rag_pending SET state = ?, job_id = ?
    WHERE partition_id = ? AND kind = ? AND item_key = ? AND version = ? AND state = ?"""
_RELEASE = "UPDATE rag_pending SET state = ?, job_id = NULL WHERE partition_id = ? AND job_id = ?"
_PUT_BACK = """
    UPDATE rag_pending SET state = ?, mode = COALESCE(?, mode), attempts = ?, retry_at = ?, job_id = NULL
    WHERE partition_id = ? AND kind = ? AND item_key = ? AND version = ? AND job_id IS ? AND attempts = ?
        AND state != ?"""
_CLOSE = "DELETE FROM rag_pending WHERE partition_id = ? AND kind = ? AND item_key = ? AND version = ?"
_SETTLE = _CLOSE + " AND queued_at = ?"
_CANCEL = "DELETE FROM rag_pending WHERE partition_id = ? AND kind = ? AND item_key = ?"
_CANCEL_PARTITION = "DELETE FROM rag_pending WHERE partition_id = ?"
_HOLD = "INSERT OR REPLACE INTO rag_holds (partition_id, until, waits, code) VALUES (?, ?, ?, ?)"
_HELD = "SELECT until, waits, code FROM rag_holds WHERE partition_id = ?"
_END_HOLD = "DELETE FROM rag_holds WHERE partition_id = ?"
_CANCEL_KIND = "DELETE FROM rag_pending WHERE partition_id = ? AND kind = ?"
_GET = """
    SELECT partition_id, kind, item_key, version, mode, state, queued_at, job_id, attempts, retry_at
    FROM rag_pending
    WHERE partition_id = ? AND kind = ? AND item_key = ?"""
_OF_KIND = """
    SELECT partition_id, kind, item_key, version, mode, state, queued_at, job_id, attempts, retry_at
    FROM rag_pending
    WHERE partition_id = ? AND kind = ?"""
_COUNTS = "SELECT mode, state, COUNT(*) FROM rag_pending GROUP BY mode, state"

_PUT_JOB = """
    INSERT OR REPLACE INTO rag_jobs
        (partition_id, job_id, vendor, model, submitted_at, input_count, extra, phase, tries, retry_at, refused)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"""
_CHANGE_JOB = """
    UPDATE rag_jobs SET vendor = ?, model = ?, submitted_at = ?, input_count = ?, extra = ?, phase = ?, tries = ?,
        retry_at = ?, refused = ?
    WHERE partition_id = ? AND job_id = ? AND phase = ? AND tries = ?"""
_GET_JOB = """
    SELECT partition_id, job_id, vendor, model, submitted_at, input_count, extra, phase, tries, retry_at, refused
    FROM rag_jobs WHERE partition_id = ? AND job_id = ?"""
_JOBS_OF = """
    SELECT partition_id, job_id, vendor, model, submitted_at, input_count, extra, phase, tries, retry_at, refused
    FROM rag_jobs WHERE partition_id = ? ORDER BY submitted_at, job_id"""
_JOB_PARTITIONS = "SELECT DISTINCT partition_id FROM rag_jobs ORDER BY partition_id"
_FINISH = "DELETE FROM rag_jobs WHERE partition_id = ? AND job_id = ?"


def _ensure(db: SqliteDatabase, statements: Sequence[str]) -> None:
    def create(conn):
        for statement in statements:
            conn.execute(statement)

    db.write(create)


def _item(row) -> PendingItem:
    return PendingItem(row[0], row[1], row[2], int(row[3]), row[4], row[5], float(row[6]), row[7],
                       int(row[8]), float(row[9]))


class SqlitePending:
    def __init__(self, db: SqliteDatabase, *, clock: Callable[[], float] = time.time):
        self._db = db
        self._clock = clock
        self.ensure_schema()

    def ensure_schema(self) -> None:
        _ensure(self._db, _PENDING_SCHEMA)

    def _rows(self, sql: str, params: Sequence) -> list[PendingItem]:
        return [_item(row) for row in self._db.conn().execute(sql, tuple(params)).fetchall()]

    def upsert(self, item: PendingItem) -> bool:
        row = (item.partition, item.kind, item.key, int(item.version), item.mode, STATE_PENDING,
               float(item.queued_at or self._clock()), STATE_FAILED)
        with metrics.adapter_call(PENDING_ADAPTER, "upsert"):
            return self._db.write(lambda conn: conn.execute(_UPSERT, row).rowcount > 0)

    def _partitions(self, sql: str, wanted: tuple) -> list[str]:
        with metrics.adapter_call(PENDING_ADAPTER, "partitions"):
            return [row[0] for row in self._db.conn().execute(sql, wanted).fetchall()]

    def _oldest(self, sql: str, wanted: tuple, now: Optional[float], limit: int) -> list[PendingItem]:
        now = self._clock() if now is None else now
        return self._rows(sql, (*wanted, float(now), max(0, int(limit))))

    def partitions_due(self, mode: str) -> list[str]:
        return self._partitions(_PARTITIONS_DUE, (mode, STATE_PENDING))

    def due(self, mode: str, partition: str, limit: int, *, now: Optional[float] = None) -> list[PendingItem]:
        with metrics.adapter_call(PENDING_ADAPTER, "due"):
            return self._oldest(_DUE, (mode, STATE_PENDING, partition), now, limit)

    def partitions_overdue(self, queued_before: float) -> list[str]:
        return self._partitions(_PARTITIONS_OVERDUE, (float(queued_before), STATE_FAILED))

    def overdue(self, queued_before: float, partition: str, limit: int, *, now: Optional[float] = None) -> list[PendingItem]:
        with metrics.adapter_call(PENDING_ADAPTER, "overdue"):
            return self._oldest(_OVERDUE, (partition, float(queued_before), STATE_FAILED), now, limit)

    def mark_submitted(self, items: Sequence[PendingItem], job_id: str) -> int:
        rows = [(STATE_SUBMITTED, job_id, i.partition, i.kind, i.key, int(i.version), STATE_PENDING) for i in items]
        with metrics.adapter_call(PENDING_ADAPTER, "mark_submitted"):
            return self._db.write(lambda conn: max(0, conn.executemany(_MARK, rows).rowcount)) if rows else 0

    def by_job(self, job_id: str, partition: str) -> list[PendingItem]:
        with metrics.adapter_call(PENDING_ADAPTER, "by_job"):
            return self._rows(_BY_JOB, (partition, job_id))

    def release(self, job_id: str, partition: str) -> int:
        with metrics.adapter_call(PENDING_ADAPTER, "release"):
            return self._db.write(lambda conn: conn.execute(_RELEASE, (STATE_PENDING, partition, job_id)).rowcount)

    def put_back(self, row: PendingItem, *, attempts: int, retry_at: float, mode: Optional[str] = None,
                 state: str = STATE_PENDING) -> bool:
        params = (state, mode, int(attempts), float(retry_at), row.partition, row.kind, row.key, int(row.version),
                  row.job_id, int(row.attempts), STATE_FAILED)
        with metrics.adapter_call(PENDING_ADAPTER, "put_back"):
            return self._db.write(lambda conn: conn.execute(_PUT_BACK, params).rowcount > 0)

    def close(self, partition: str, kind: str, key: str, version: int) -> bool:
        with metrics.adapter_call(PENDING_ADAPTER, "close"):
            return self._db.write(lambda conn: conn.execute(_CLOSE, (partition, kind, key, int(version))).rowcount > 0)

    def settle(self, row: PendingItem) -> bool:
        params = (row.partition, row.kind, row.key, int(row.version), float(row.queued_at))
        with metrics.adapter_call(PENDING_ADAPTER, "settle"):
            return self._db.write(lambda conn: conn.execute(_SETTLE, params).rowcount > 0)

    def cancel(self, partition: str, kind: str, key: str) -> bool:
        with metrics.adapter_call(PENDING_ADAPTER, "cancel"):
            return self._db.write(lambda conn: conn.execute(_CANCEL, (partition, kind, key)).rowcount > 0)

    def cancel_partition(self, partition: str, kind: Optional[str] = None) -> int:
        def remove(conn) -> int:
            if kind is not None:
                return conn.execute(_CANCEL_KIND, (partition, kind)).rowcount
            conn.execute(_END_HOLD, (partition,))
            return conn.execute(_CANCEL_PARTITION, (partition,)).rowcount

        with metrics.adapter_call(PENDING_ADAPTER, "cancel_partition"):
            return self._db.write(remove)

    def get(self, partition: str, kind: str, key: str) -> Optional[PendingItem]:
        with metrics.adapter_call(PENDING_ADAPTER, "get"):
            rows = self._rows(_GET, (partition, kind, key))
            return rows[0] if rows else None

    def of_kind(self, partition: str, kind: str) -> list[PendingItem]:
        with metrics.adapter_call(PENDING_ADAPTER, "of_kind"):
            return self._rows(_OF_KIND, (partition, kind))

    def counts(self, most: Optional[int] = None) -> dict[tuple[str, str], int]:
        with metrics.adapter_call(PENDING_ADAPTER, "counts"):
            rows = self._db.conn().execute(_COUNTS).fetchall()
            return {(mode, state): int(count if most is None else min(count, most)) for mode, state, count in rows}

    def hold(self, partition: str, hold: Optional[Hold]) -> None:
        with metrics.adapter_call(PENDING_ADAPTER, "hold"):
            if hold is None:
                self._db.write(lambda conn: conn.execute(_END_HOLD, (partition,)).rowcount)
            else:
                row = (partition, float(hold.until), int(hold.waits), hold.code)
                self._db.write(lambda conn: conn.execute(_HOLD, row).rowcount)

    def held(self, partition: str) -> Optional[Hold]:
        with metrics.adapter_call(PENDING_ADAPTER, "held"):
            row = self._db.conn().execute(_HELD, (partition,)).fetchone()
            return Hold(float(row[0]), int(row[1]), row[2]) if row else None


def _job(row) -> JobRow:
    return JobRow(row[0], BatchJob(row[2], row[1], row[3], float(row[4]), int(row[5]), json.loads(row[6])), row[7],
                  int(row[8]), float(row[9]), json.loads(row[10]))


def _job_values(row: JobRow) -> tuple:
    job = row.job
    return (job.vendor, job.model, float(job.submitted_at), int(job.input_count),
            json.dumps({str(k): str(v) for k, v in dict(job.extra).items()}, sort_keys=True), row.phase, int(row.tries),
            float(row.retry_at), json.dumps({mark: float(since) for mark, since in row.refused.items()}, sort_keys=True))


class SqliteJobs:
    def __init__(self, db: SqliteDatabase):
        self._db = db
        self.ensure_schema()

    def ensure_schema(self) -> None:
        _ensure(self._db, _JOBS_SCHEMA)

    def put(self, row: JobRow) -> None:
        values = (row.partition, row.job.job_id, *_job_values(row))
        with metrics.adapter_call(JOBS_ADAPTER, "put"):
            self._db.write(lambda conn: conn.execute(_PUT_JOB, values).rowcount)

    def change(self, row: JobRow, new: JobRow) -> bool:
        values = (*_job_values(new), row.partition, row.job.job_id, row.phase, int(row.tries))
        with metrics.adapter_call(JOBS_ADAPTER, "change"):
            return self._db.write(lambda conn: conn.execute(_CHANGE_JOB, values).rowcount > 0)

    def get(self, job_id: str, partition: str) -> Optional[JobRow]:
        with metrics.adapter_call(JOBS_ADAPTER, "get"):
            row = self._db.conn().execute(_GET_JOB, (partition, job_id)).fetchone()
            return _job(row) if row else None

    def of_partition(self, partition: str) -> list[JobRow]:
        with metrics.adapter_call(JOBS_ADAPTER, "of_partition"):
            return [_job(row) for row in self._db.conn().execute(_JOBS_OF, (partition,)).fetchall()]

    def partitions(self) -> list[str]:
        with metrics.adapter_call(JOBS_ADAPTER, "partitions"):
            return [row[0] for row in self._db.conn().execute(_JOB_PARTITIONS).fetchall()]

    def finish(self, job_id: str, partition: str) -> bool:
        with metrics.adapter_call(JOBS_ADAPTER, "finish"):
            return self._db.write(lambda conn: conn.execute(_FINISH, (partition, job_id)).rowcount > 0)
