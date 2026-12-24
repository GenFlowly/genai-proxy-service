"""DBOS and LangGraph on the one SQLite file: the Mac's durable_runtime.

Lifecycle, as in the cloud's durable_runtime.py:
  import   -> _construct_dbos(): the DBOS singleton on sqlite:///<file>, with
              the engine version as application_version, so runs.py's
              workflows register before launch.
  startup  -> migrate our tables, open the saver and the event channel on the
              same file, DBOS.launch() (recovers interrupted runs), delete
              unused queues, start the retention loop and the coding watchers.
  shutdown -> stop the loops, DBOS.destroy(), close the connections.

A Mac run has no resume timeout (I-9 rule 24): it waits for its answer until
it gets one. Run events and DBOS rows of ended runs are kept RUN_RETENTION_SEC
(7 days), then swept with their checkpoints; the file is vacuumed weekly.
"""
import asyncio
import logging
import os
import time

from hosts.mac import config as launch
from hosts.mac.config import env_float, env_int

logger = logging.getLogger(__name__)

RUN_RETENTION_SEC = env_int("RUN_RETENTION_SEC", 7 * 24 * 3600)
RUN_CLEANUP_INTERVAL_SEC = env_int("RUN_CLEANUP_INTERVAL_SEC", 6 * 3600)
VACUUM_INTERVAL_SEC = env_int("ENGINE_VACUUM_INTERVAL_SEC", 7 * 24 * 3600)
DBOS_SYSTEM_SCHEMA = "main"
# Recovery re-enqueues onto DBOS's internal queue; on the Mac a recovered run
# restarts within a second of launch.
_INTERNAL_QUEUE_POLL_SEC = env_float("ENGINE_QUEUE_POLL_SEC", 1.0)
_BACKGROUND_JOBS_SEC = 30.0
_QUEUE_LIST_CACHE_SEC = 60.0
_SCHEDULER_POLL_SEC = 600.0
_TUNED_DBOS_VERSION = "3.4.0"

_dbos_constructed = False
_ready = False
_checkpointer = None
_saver_conn = None
_events_conn = None
_cleanup_task = None
_queue_list_cache: dict = {}
_launched_at: float | None = None


def config_present() -> bool:
    return launch.current() is not None


def dbos_constructed() -> bool:
    return _dbos_constructed


def is_ready() -> bool:
    return _ready


def get_checkpointer():
    return _checkpointer


def get_pool():
    return None


def database_url() -> str:
    return f"sqlite:///{launch.current().db_path}"


def application_version() -> str:
    """DBOS recovers only runs of its own application_version: the engine
    version, plus the runs format that says which earlier runs it can adopt."""
    from hosts.mac import engine_version
    from ports.durability import RUNS_FORMAT

    return f"{engine_version()}+runs{RUNS_FORMAT}"


ENGINE_UPDATED_ERROR = ("This run was started by an earlier version of the app and can't continue. "
                        "Send the message again.")


def adopt_earlier_runs(path: str) -> dict:
    """Before DBOS launches: a run left PENDING by an earlier engine version
    would never be recovered (DBOS takes only its own version's). One of the
    same runs format becomes this version's, keeping its id (= the run id the
    app reattaches and answers by; a DBOS fork would give it a new one), and
    is recovered from its recorded steps like any interrupted run. Any other
    is cancelled with its children, and its stream ends with an error event."""
    import sqlite3

    from ports.durability import RUNS_FORMAT

    current = application_version()
    suffix = f"+runs{RUNS_FORMAT}"
    conn = sqlite3.connect(path, timeout=30, isolation_level=None)
    try:
        if not conn.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workflow_status'").fetchone():
            return {"adopted": [], "cancelled": []}
        rows = conn.execute(
            "SELECT workflow_uuid, application_version, parent_workflow_id FROM workflow_status"
            " WHERE status IN ('PENDING', 'ENQUEUED') AND (application_version IS NULL OR application_version != ?)",
            (current,)).fetchall()
        adopted, cancelled = [], []
        conn.execute("BEGIN IMMEDIATE")
        try:
            for workflow_id, version, parent in rows:
                if version and version.endswith(suffix):
                    conn.execute("UPDATE workflow_status SET application_version = ? WHERE workflow_uuid = ?",
                                 (current, workflow_id))
                    adopted.append(workflow_id)
                else:
                    conn.execute("UPDATE workflow_status SET status = 'CANCELLED' WHERE workflow_uuid = ?",
                                 (workflow_id,))
                    cancelled.append(workflow_id)
                    if parent is None:
                        _end_stream(conn, workflow_id)
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise
    finally:
        conn.close()
    if adopted or cancelled:
        logger.warning("Runs of earlier engine versions: %d adopted, %d cancelled", len(adopted), len(cancelled))
    return {"adopted": adopted, "cancelled": cancelled}


def _end_stream(conn, run_id: str) -> None:
    import json

    event = {"status": "error", "run_id": run_id, "generated_response": None, "error": ENGINE_UPDATED_ERROR,
             "error_type": "engine_updated"}
    conn.execute(
        "INSERT INTO run_events (run_id, seq, event, terminal, account_id) VALUES "
        "(?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM run_events WHERE run_id = ?), ?, 1,"
        " COALESCE((SELECT account_id FROM runs WHERE run_id = ?), 'local'))",
        (run_id, run_id, json.dumps(event), run_id))


def _construct_dbos() -> None:
    global _dbos_constructed
    if _dbos_constructed or not config_present():
        return
    from dbos import DBOS, DBOSConfig

    from graph.persisted_errors import ScrubbingSerializer

    DBOS(config=DBOSConfig(
        name="unbiase-engine",
        serializer=ScrubbingSerializer(),
        system_database_url=database_url(),
        use_listen_notify=False,
        run_migrations=True,
        application_version=application_version(),
        scheduler_polling_interval_sec=_SCHEDULER_POLL_SEC,
    ))
    _dbos_constructed = True
    _quiet_idle_polling()
    _quiet_cancelled_run_errors()


def _quiet_idle_polling() -> None:
    """The cloud's tuning (durable_runtime._quiet_idle_polling) with the Mac's
    one-second internal queue: no egress to save here, only wake-ups."""
    from importlib.metadata import version

    if version("dbos") != _TUNED_DBOS_VERSION:
        logger.warning("dbos %s installed but idle polling is tuned for %s", version("dbos"), _TUNED_DBOS_VERSION)
        return
    from dbos import _workflow_commands
    from dbos._dbos import _get_or_create_dbos_registry
    from dbos._sys_db import SystemDatabase

    _workflow_commands._BACKGROUND_JOBS_INTERVAL_SEC = _BACKGROUND_JOBS_SEC
    _get_or_create_dbos_registry().get_internal_queue()._polling_interval_sec = _INTERNAL_QUEUE_POLL_SEC
    list_queues = SystemDatabase.list_queues

    def cached_list_queues(self, **kwargs):
        key = (id(self), repr(kwargs))
        hit = _queue_list_cache.get(key)
        if hit is not None and time.monotonic() - hit[0] < _QUEUE_LIST_CACHE_SEC:
            return hit[1]
        queues = list_queues(self, **kwargs)
        _queue_list_cache[key] = (time.monotonic(), queues)
        return queues

    SystemDatabase.list_queues = cached_list_queues


def _quiet_cancelled_run_errors() -> None:
    from dbos._error import DBOSAwaitedWorkflowCancelledError

    def not_a_cancelled_run(record: logging.LogRecord) -> bool:
        return not (record.exc_info and isinstance(record.exc_info[1], DBOSAwaitedWorkflowCancelledError))

    logging.getLogger("dbos").addFilter(not_a_cancelled_run)


_construct_dbos()


async def _publish_coding_events(job: dict, events: list[dict]) -> None:
    import run_events
    from activity import schema

    step_id = (job.get("settings") or {}).get("activityStepId")
    if step_id:
        at = await run_events.elapsed_ms(job["runId"])
        await run_events.publish(job["runId"], {"activity": schema.step_coding(at, step_id, job["nodeId"], events)})


async def _publish_coding_question(job: dict, request: dict) -> None:
    import run_events

    await run_events.publish(job["runId"], {"awaiting_input": {**request, "run_id": job["runId"],
                                                                "node": job["nodeId"], "job": job["jobId"]}})


async def startup() -> None:
    """Brings durable runs up. Unlike the cloud this raises: a sidecar that
    can't run turns reports failure to its supervisor instead of limping."""
    global _ready, _checkpointer, _saver_conn, _events_conn, _cleanup_task, _launched_at
    if not _dbos_constructed:
        raise RuntimeError("DBOS is not constructed: no launch settings")
    import aiosqlite
    from dbos import DBOS
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    from hosts.mac import coding, db, events

    path = launch.current().db_path
    await asyncio.to_thread(db.migrate, path)
    await asyncio.to_thread(adopt_earlier_runs, path)
    _saver_conn = await aiosqlite.connect(path, timeout=db.BUSY_TIMEOUT_MS / 1000)
    await _saver_conn.execute(f"PRAGMA busy_timeout = {db.BUSY_TIMEOUT_MS}")
    _checkpointer = AsyncSqliteSaver(_saver_conn)
    await _checkpointer.setup()
    _events_conn = await aiosqlite.connect(path, timeout=db.BUSY_TIMEOUT_MS / 1000, isolation_level=None)
    await _events_conn.execute(f"PRAGMA busy_timeout = {db.BUSY_TIMEOUT_MS}")
    await events.setup(_events_conn)
    coding.set_event_listener(_publish_coding_events)
    coding.set_question_listener(_publish_coding_question)

    DBOS.launch()
    await _delete_unused_queues()
    _launched_at = time.time()
    _cleanup_task = asyncio.create_task(_cleanup_loop())
    await coding.resume_watchers()
    _ready = True
    logger.info("Durable runs ready on %s", os.path.basename(path))


async def _delete_unused_queues() -> None:
    from dbos import DBOS

    for queue in await DBOS.list_queues_async():
        await DBOS.delete_queue_async(queue.name)
    _queue_list_cache.clear()


async def _cleanup_loop() -> None:
    import run_cleanup

    while True:
        try:
            await run_cleanup.sweep(RUN_RETENTION_SEC)
            await run_cleanup.maintain(VACUUM_INTERVAL_SEC)
        except asyncio.CancelledError:
            break
        except Exception:
            logger.exception("Run cleanup failed")
        try:
            await asyncio.sleep(RUN_CLEANUP_INTERVAL_SEC)
        except asyncio.CancelledError:
            break


async def pending_runs() -> int:
    """Runs not ended: running, recovering or parked on the person."""
    from dbos import DBOS

    if not _ready:
        return 0
    runs = await DBOS.list_workflows_async(status=["PENDING", "ENQUEUED"], name="agent_run",
                                           app_version=application_version(), load_input=False, load_output=False)
    return len(runs)


async def shutdown() -> None:
    global _ready, _cleanup_task, _checkpointer, _saver_conn, _events_conn
    _ready = False
    if _cleanup_task is not None:
        _cleanup_task.cancel()
        _cleanup_task = None
    from hosts.mac import coding

    await coding.stop_watchers()
    if _dbos_constructed:
        from dbos import DBOS

        try:
            DBOS.destroy()
        except Exception:
            logger.exception("DBOS shutdown error")
    for conn in (_events_conn, _saver_conn):
        if conn is not None:
            try:
                await conn.close()
            except Exception:
                logger.exception("Could not close a database connection")
    _events_conn = _saver_conn = _checkpointer = None
