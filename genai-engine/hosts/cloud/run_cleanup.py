"""
Deletes what durable runs leave in Postgres once nothing can use it again.

A run's LangGraph checkpoints exist only so a run that is still going can go on
after a wait for input; a run that starts again empties them first (runs.py).
Its DBOS rows (input, output, cached LLM replies), run_events and the jobs of
its Coding agent steps (coding_jobs: the prompt and the Mac app's result, diff
included) serve recovery, status reads, reattach and the Mac app while it runs
and briefly after; once it ends, the proxy has persisted the result. So:

  * each workflow drops its own checkpoints the moment it ends
    (checkpoints_dropped_at_end),
  * sweep() deletes the DBOS rows of runs that ended more than the retention
    window ago, then every checkpoint row, run event and coding job whose run no
    longer has a workflow row,
  * and, sooner, the streamed events of an ended run (its tokens, sources, tool
    calls, activity) once the content window has passed: only the terminal
    event, which carries the answer, stays for status reads and reattach.

A run whose reply is still due (Turn.record) keeps all of it: the reply is made
of its events. replies_due ends that, for every such run that has ended.

The orphan pass relies on run id = DBOS workflow id = checkpoint thread_id =
run_events.run_id = coding_jobs.run_id (runs.start_run / runs.run_request_agent),
and on DBOS recording a workflow before its body runs, so a live run is never an
orphan.
"""
import contextlib
import logging
import time
from datetime import datetime, timedelta, timezone

from dbos._error import DBOSWorkflowCancelledError

import coding_jobs
import durable_runtime
from turn_semantics.turn import REPLY_DUE

logger = logging.getLogger(__name__)

_ENDED_STATUSES = ["SUCCESS", "ERROR", "CANCELLED", "MAX_RECOVERY_ATTEMPTS_EXCEEDED"]
_BATCH = 500
_CHECKPOINT_TABLES = ("checkpoint_writes", "checkpoint_blobs", "checkpoints")


async def delete_checkpoints(run_id: str) -> None:
    """Delete a run's checkpoint thread. Never raises: a failure is logged and
    the sweep removes the rows later."""
    checkpointer = durable_runtime.get_checkpointer()
    if checkpointer is None:
        return
    try:
        await checkpointer.adelete_thread(run_id)
    except Exception:
        logger.exception("Could not delete the checkpoints of run %s", run_id)


@contextlib.asynccontextmanager
async def checkpoints_dropped_at_end(run_id: str):
    """Wrap a workflow body: drop the run's checkpoints when it returns, raises,
    or is cancelled. Any other BaseException (task cancelled by a shutdown or
    redeploy, another executor owning the run) keeps them: the run isn't over,
    and another executor may be writing them."""
    try:
        yield
    except (Exception, DBOSWorkflowCancelledError):
        await delete_checkpoints(run_id)
        raise
    await delete_checkpoints(run_id)


async def sweep(retention_sec: int, content_retention_sec: int | None = None) -> None:
    """Delete runs that ended more than retention_sec ago, then orphaned
    checkpoints, events and coding jobs, then the non-terminal events of runs
    that ended more than content_retention_sec ago. Every delete is idempotent,
    so processes sweeping concurrently is harmless."""
    from dbos import DBOS

    cutoff = (datetime.now(timezone.utc) - timedelta(seconds=retention_sec)).isoformat()
    runs_deleted = kept = 0
    while True:
        ended = await DBOS.list_workflows_async(
            status=_ENDED_STATUSES,
            completed_before=cutoff,
            limit=_BATCH,
            offset=kept,
            load_input=False,
            load_output=False,
        )
        over = [w.workflow_id for w in ended if (w.attributes or {}).get("reply") != REPLY_DUE]
        if over:
            await DBOS.delete_workflows_async(over)
        runs_deleted += len(over)
        kept += len(ended) - len(over)
        if len(ended) < _BATCH:
            break

    checkpoint_rows, event_rows, job_rows = await _delete_orphans()
    if content_retention_sec is not None:
        event_rows += await _delete_streamed_events(content_retention_sec)
    if runs_deleted or checkpoint_rows or event_rows or job_rows:
        logger.info(
            "Run cleanup: deleted %d ended run(s), %d orphaned checkpoint row(s), %d orphaned run event(s),"
            " %d orphaned coding job(s)",
            runs_deleted, checkpoint_rows, event_rows, job_rows,
        )


async def _delete_streamed_events(content_retention_sec: int) -> int:
    """The non-terminal events of runs that ended more than
    content_retention_sec ago, without those a reply is still made of."""
    from psycopg import sql

    cutoff_ms = int((time.time() - content_retention_sec) * 1000)
    statement = sql.SQL(
        "DELETE FROM run_events e WHERE NOT e.terminal AND EXISTS "
        "(SELECT 1 FROM {}.workflow_status w WHERE w.workflow_uuid = e.run_id"
        " AND w.status = ANY(%s) AND w.completed_at <= %s AND w.attributes->>'reply' IS DISTINCT FROM %s)"
    ).format(sql.Identifier(durable_runtime.DBOS_SYSTEM_SCHEMA))
    async with durable_runtime.get_pool().connection() as conn:
        cur = await conn.execute(statement, (_ENDED_STATUSES, cutoff_ms, REPLY_DUE))
        return cur.rowcount


async def _delete_orphans() -> tuple[int, int, int]:
    workflows = f"{durable_runtime.DBOS_SYSTEM_SCHEMA}.workflow_status"
    checkpoint_rows = 0
    async with durable_runtime.get_pool().connection() as conn:
        for table in _CHECKPOINT_TABLES:
            cur = await conn.execute(
                f"DELETE FROM {table} t WHERE NOT EXISTS "
                f"(SELECT 1 FROM {workflows} w WHERE w.workflow_uuid = t.thread_id)"
            )
            checkpoint_rows += cur.rowcount
        cur = await conn.execute(
            f"DELETE FROM run_events e WHERE NOT EXISTS "
            f"(SELECT 1 FROM {workflows} w WHERE w.workflow_uuid = e.run_id)"
        )
        event_rows = cur.rowcount
        cur = await conn.execute(
            f"DELETE FROM {coding_jobs.JOBS_TABLE} j WHERE NOT EXISTS "
            f"(SELECT 1 FROM {workflows} w WHERE w.workflow_uuid = j.run_id)"
        )
        return checkpoint_rows, event_rows, cur.rowcount
