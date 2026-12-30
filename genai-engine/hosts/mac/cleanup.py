"""What ended runs leave in the SQLite file, deleted once nothing can use it:
the cloud's run_cleanup.py on SQLite, plus the file's upkeep (WAL truncation,
weekly VACUUM).

Run id = DBOS workflow id = checkpoint thread_id = run_events.run_id =
coding_jobs.run_id = runs.run_id. A parked run is PENDING, so its rows stay
until it is answered and has ended RUN_RETENTION_SEC ago.
"""
import asyncio
import contextlib
import logging
import time
from datetime import datetime, timedelta, timezone

from dbos._error import DBOSWorkflowCancelledError

from hosts.mac.threads import in_thread

logger = logging.getLogger(__name__)

_ENDED_STATUSES = ["SUCCESS", "ERROR", "CANCELLED", "MAX_RECOVERY_ATTEMPTS_EXCEEDED"]
_BATCH = 500
# A runs row is written just before its workflow; one without a workflow is an
# orphan only once it is this old.
_RUNS_ROW_GRACE_MS = 3600 * 1000
_ORPHAN_TABLES = (("checkpoints", "thread_id"), ("writes", "thread_id"), ("run_events", "run_id"),
                  ("coding_jobs", "run_id"))


async def delete_checkpoints(run_id: str) -> None:
    import durable_runtime

    checkpointer = durable_runtime.get_checkpointer()
    if checkpointer is None:
        return
    try:
        await checkpointer.adelete_thread(run_id)
    except Exception:
        logger.exception("Could not delete the checkpoints of run %s", run_id)


@contextlib.asynccontextmanager
async def checkpoints_dropped_at_end(run_id: str):
    try:
        yield
    except (Exception, DBOSWorkflowCancelledError):
        await delete_checkpoints(run_id)
        raise
    await delete_checkpoints(run_id)


async def sweep(retention_sec: int) -> dict:
    from dbos import DBOS

    cutoff = (datetime.now(timezone.utc) - timedelta(seconds=retention_sec)).isoformat()
    runs_deleted = 0
    while True:
        ended = await DBOS.list_workflows_async(status=_ENDED_STATUSES, completed_before=cutoff, limit=_BATCH,
                                                load_input=False, load_output=False)
        if not ended:
            break
        await DBOS.delete_workflows_async([w.workflow_id for w in ended])
        runs_deleted += len(ended)
        if len(ended) < _BATCH:
            break
    orphans = await asyncio.to_thread(_delete_orphans)
    if runs_deleted or any(orphans.values()):
        logger.info("Run cleanup: %d ended run(s), orphans %s", runs_deleted, orphans)
    return {"runs_deleted": runs_deleted, "orphans_deleted": orphans}


def _database():
    from hosts.mac import storage

    return storage.database()


def _delete_orphans() -> dict:
    db = _database()

    def delete(conn):
        out = {}
        for table, column in _ORPHAN_TABLES:
            cur = conn.execute(f"DELETE FROM {table} AS t WHERE NOT EXISTS "
                               f"(SELECT 1 FROM workflow_status w WHERE w.workflow_uuid = t.{column})")
            out[table] = cur.rowcount
        cur = conn.execute(
            "DELETE FROM runs AS r WHERE r.created_at < CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) - ?"
            " AND NOT EXISTS (SELECT 1 FROM workflow_status w WHERE w.workflow_uuid = r.run_id)",
            (_RUNS_ROW_GRACE_MS,))
        out["runs"] = cur.rowcount
        return out

    return db.write(delete)


async def erase() -> bool:
    """What was deleted leaves the file too. SQLite only marks a deleted row's page as free, the search index keeps
    a word until its parts are merged, and the WAL holds both, so all three are written anew. False when something
    else was at the file, or the search index still has what is to go: then it stays due (db.ERASE_DUE), and `maintain` does it."""
    db = _database()
    try:
        done = await in_thread(_erase, db)
    except Exception as e:
        logger.warning("Deleted rows are still in the file: %s", type(e).__name__)
        return False
    if not done:
        logger.warning("Deleted rows are still in the file or in its log")
    return done


def _erase(db) -> bool:
    from encoding_library.adapters.sqlite_text import SqliteText

    from hosts.mac import legacy_index
    from hosts.mac.db import ERASE_DUE, index_due

    if index_due(db):
        return False
    due = db.meta(ERASE_DUE)
    legacy_index.merge_words(db)
    if not SqliteText(db).erase_deleted(vacuum=True):
        return False
    db.forget_meta(ERASE_DUE, due)
    db.set_meta("last_vacuum_at", str(time.time()))
    return True


async def maintain(vacuum_interval_sec: int, *, force_vacuum: bool = False) -> dict:
    """Takes deleted words out of the search index and truncates the WAL; VACUUM once a week while no run is live, and
    an `erase` that is due."""
    import durable_runtime
    from encoding_library.adapters.sqlite_text import SqliteText

    from hosts.mac.db import ERASE_DUE

    db = _database()
    out = {"vacuumed": False}
    if db.meta(ERASE_DUE) and not await durable_runtime.pending_runs():
        out["vacuumed"] = await erase()
        return out
    await in_thread(lambda: SqliteText(db).erase_deleted())
    last = float(db.meta("last_vacuum_at") or 0)
    if not force_vacuum and time.time() - last < vacuum_interval_sec:
        return out
    if not force_vacuum and await durable_runtime.pending_runs():
        return out
    try:
        await asyncio.to_thread(lambda: db.conn().execute("VACUUM"))
    except Exception as e:
        logger.warning("VACUUM skipped: %s", e)
        return out
    await asyncio.to_thread(db.set_meta, "last_vacuum_at", str(time.time()))
    out["vacuumed"] = True
    return out
