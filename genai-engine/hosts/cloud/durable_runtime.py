"""
Fail-safe bootstrap for durable agent runs (see DURABLE_AGENTS_DBOS_PLAN.md).

Durable runs = DBOS durable workflows + a LangGraph Postgres checkpointer, backed
by the Supabase Postgres in DATABASE_URL. This module is enabled ONLY when
DATABASE_URL is set; if it's unset — or anything here fails — the retrieval-server
starts and serves the existing /retrieve path exactly as before, with durable
/runs simply inactive. Nothing here is allowed to crash app startup.

Lifecycle:
  import time   -> _construct_dbos(): create the DBOS singleton so @DBOS.workflow
                   decorators (runs.py) can register, and slow its idle polling.
                   Does NOT touch Postgres.
  startup()     -> open the checkpointer connection pool, run checkpointer + DBOS
                   migrations, turn on row-level security for the public tables,
                   DBOS.launch() (also recovers interrupted workflows),
                   adopt runs an earlier release left pending on this machine, delete unused
                   DBOS queues, start the run cleanup loop.
  shutdown()    -> DBOS.destroy() + close the pool.

P0-verified config for the Supabase session pooler: use_listen_notify=False
(the pooler has no working LISTEN/NOTIFY) and dbos_system_schema (DBOS tables
live in a schema of the single Supabase database).

Idle cost: DBOS polls Postgres on fixed timers whether or not a run exists, and
Supabase bills every byte those polls return as egress. At DBOS's 1-second
defaults an idle process runs ~26 statements/s, enough to exhaust the free
plan's egress; _quiet_idle_polling() brings that to about one.
"""
import asyncio
import logging
import os
import stat
import tempfile
import time
from urllib.parse import parse_qsl, quote, urlencode, urlsplit, urlunsplit

from ports.durability import RESUME_TIMEOUT_SEC

logger = logging.getLogger(__name__)

# In production the connection to Postgres must verify the server's certificate
# and its name: sslmode=verify-full, against a CA from the URL's sslrootcert or
# DATABASE_SSL_ROOT_CERT (the CA's PEM text, e.g. Supabase's). Without that,
# durable runs stay off (the proxy then streams statelessly) rather than send
# runs' content over a connection anyone on the path could read (F-21).
TLS_REFUSED_CODE = "DATABASE_TLS_UNVERIFIED"
_VERIFIED_SSLMODES = frozenset({"verify-full"})


class DatabaseTlsError(RuntimeError):
    code = TLS_REFUSED_CODE


def _verifies_database() -> bool:
    """Whether durable runs need a connection that verifies the database: on Fly (FLY_APP_NAME is set on
    every machine, development's and production's) or with APP_ENV=production; not on a laptop."""
    production = (os.getenv("APP_ENV") or "development").strip().lower() == "production"
    return production or bool((os.getenv("FLY_APP_NAME") or "").strip())


def _write_root_cert(pem: str) -> str:
    """The CA's PEM in a file only this process can read, for libpq's sslrootcert."""
    folder = tempfile.mkdtemp(prefix="pg-ca-")
    path = os.path.join(folder, "root.crt")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, stat.S_IRUSR | stat.S_IWUSR)
    with os.fdopen(fd, "w") as f:
        f.write(pem)
    return path


def tls_checked_url(url: str | None, *, required: bool, root_cert_pem: str | None = None,
                    pgsslmode: str | None = None, write_cert=_write_root_cert) -> str | None:
    """`url` as durable runs may connect with it. Unless `required` it is
    returned as it is. When required it must be a postgres URL with
    sslmode=verify-full (in the URL, or PGSSLMODE) and a CA to verify against:
    its own sslrootcert, or `root_cert_pem`, which is written to a private file
    and added as sslrootcert. Raises DatabaseTlsError otherwise, a sqlite URL
    (the tests' local durable runs) included."""
    if not url or not required:
        return url
    parts = urlsplit(url)
    if parts.scheme not in ("postgres", "postgresql", "postgresql+psycopg"):
        raise DatabaseTlsError(f"{TLS_REFUSED_CODE}: DATABASE_URL is not a postgres URL")
    query = dict(parse_qsl(parts.query, keep_blank_values=True))
    sslmode = (query.get("sslmode") or pgsslmode or "").strip().lower()
    if sslmode not in _VERIFIED_SSLMODES:
        raise DatabaseTlsError(
            f"{TLS_REFUSED_CODE}: DATABASE_URL must set sslmode=verify-full (has {sslmode or 'none'})")
    if not query.get("sslrootcert"):
        if not (root_cert_pem or "").strip():
            raise DatabaseTlsError(
                f"{TLS_REFUSED_CODE}: sslmode=verify-full needs the server's CA: set sslrootcert in "
                "DATABASE_URL or DATABASE_SSL_ROOT_CERT")
        query["sslrootcert"] = write_cert(root_cert_pem)
    query["sslmode"] = sslmode
    return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(query, quote_via=quote), parts.fragment))


def _database_url() -> str | None:
    try:
        return tls_checked_url(
            os.getenv("DATABASE_URL"),
            required=_verifies_database(),
            root_cert_pem=os.getenv("DATABASE_SSL_ROOT_CERT"),
            pgsslmode=os.getenv("PGSSLMODE"),
        )
    except DatabaseTlsError as e:
        logger.error("Durable runs disabled: %s", e)
        return None


DATABASE_URL = _database_url()
DBOS_SYSTEM_SCHEMA = os.getenv("DBOS_SYSTEM_SCHEMA", "dbos")
# Connections per process. The Supabase session pooler refuses clients past its
# pool size (15 on the smallest compute), counted across every machine on the
# project, so two machines must stay at 7 each or under. DBOS keeps every
# connection it opens until the process exits (its default pool is 20); the
# checkpointer pool closes idle extras after 10 minutes.
_DBOS_POOL_SIZE = int(os.getenv("DBOS_POOL_SIZE", "4"))
_CHECKPOINTER_POOL_MAX = int(os.getenv("CHECKPOINTER_POOL_MAX", "3"))
# How long startup waits for the first database connection. Startup blocks the
# server from answering /health, and Fly's health-check grace period is 30 s, so
# an unreachable database must give up well before that.
_CONNECT_TIMEOUT_SEC = float(os.getenv("DATABASE_CONNECT_TIMEOUT_SEC", "10"))
# The pause between two tries to start the durable runs while the database is away.
START_AGAIN_SEC = 30.0
# Longer than a run waits for a person's answer, and so than it is silent.
LEFT_AFTER_SEC = max(2 * 3600.0, 2.0 * RESUME_TIMEOUT_SEC)
# How long an ended run's DBOS rows and events outlive it (status reads and
# reattach right after it ends), and how often the cleanup sweep runs. Their
# sum bounds how long a run's content, its coding jobs included, stays in
# Postgres after it ends, which the privacy policy states as "within an hour".
RUN_RETENTION_SEC = int(os.getenv("RUN_RETENTION_SEC", "1800"))
RUN_CLEANUP_INTERVAL_SEC = int(os.getenv("RUN_CLEANUP_INTERVAL_SEC", "600"))
# How long an ended run's streamed events (tokens, sources, tool calls,
# activity) outlive it; its terminal event, with the answer, stays for
# RUN_RETENTION_SEC. The proxy has persisted the reply by then.
RUN_EVENT_CONTENT_RETENTION_SEC = int(os.getenv("RUN_EVENT_CONTENT_RETENTION_SEC", "300"))

# The DBOS version _quiet_idle_polling() was written against; requirements pin it.
_TUNED_DBOS_VERSION = "3.4.0"
# Crash recovery re-enqueues onto DBOS's internal queue, so this bounds how long
# a recovered run waits to restart after startup. The Mac host sets 1: its
# database is a local file, and 10 s there is most of a recovery.
_INTERNAL_QUEUE_POLL_SEC = float(os.getenv("DBOS_INTERNAL_QUEUE_POLL_SEC", "10"))
# Workflow timeouts and delayed starts; runs use neither.
_BACKGROUND_JOBS_SEC = 30.0
# The queue manager re-lists database-backed queues every second; a new queue
# is noticed within this long.
_QUEUE_LIST_CACHE_SEC = 60.0
# No workflow schedules exist.
_SCHEDULER_POLL_SEC = 600.0

# The tables startup creates in the default (public) schema: the checkpointer's
# four and run_events. The Supabase Data API serves public tables to anyone with
# the anon key unless row-level security is on. DBOS's tables live in their own
# schema, which the Data API doesn't expose.
_PUBLIC_TABLES = (
    "checkpoint_migrations",
    "checkpoints",
    "checkpoint_blobs",
    "checkpoint_writes",
    "run_events",
    "coding_runners",
    "coding_jobs", "coding_questions",
)

# The release this process runs: the git sha in the cloud, the engine version on
# the Mac (a frozen build has no source for DBOS to hash). DBOS recovers only
# runs of its own application_version, and by default that is a hash of the
# workflow source, so a deploy that changed it stranded every run in flight.
# Set, it is the application_version, runs a different release left pending on
# this machine are adopted at start-up (adopt_earlier_releases), and each Fly
# machine recovers only its own runs. Unset, DBOS keeps its defaults.
ENGINE_RELEASE = (os.getenv("ENGINE_RELEASE") or "").strip() or None
# DBOS's default executor id, which every machine shared until ENGINE_RELEASE.
_SHARED_EXECUTOR_ID = "local"
_EXECUTOR_ID = (os.getenv("FLY_MACHINE_ID") or None) if ENGINE_RELEASE else None
# The workflows a new release takes over from an earlier one.
from ports.durability import ADOPTED_WORKFLOWS as _ADOPTED_WORKFLOWS  # noqa: E402

_dbos_constructed = False  # DBOS() instance exists -> workflows may register/decorate
_ready = False             # checkpointer setup + DBOS.launch() succeeded -> runs usable
_checkpointer = None
_pool = None
_cleanup_task = None       # background run cleanup loop
_late_start = None         # starts the durable runs once the database is back
_launch_begun = False      # DBOS launches once in a process, also when that fails
_asking = None             # the open question to the database (answers)
_coding_sweep_task = None  # fails coding jobs whose Mac app went offline
_queue_list_cache: dict = {}


def config_present() -> bool:
    """DATABASE_URL is set — durable runs are configured (may not be launched yet)."""
    return bool(DATABASE_URL)


def dbos_constructed() -> bool:
    """The DBOS singleton exists, so runs.py could register its workflows."""
    return _dbos_constructed


def is_ready() -> bool:
    """Durable runs are fully up (checkpointer + DBOS launched)."""
    return _ready


async def answers(within: float) -> bool:
    """Whether the runs' database answers within this many seconds. All who ask at once share one question. The end
    of one given up isn't waited for: psycopg leaves a server that says nothing only some seconds after it is told to."""
    global _asking
    if _asking is None or _asking.done() or _asking.cancelling():
        _asking = asyncio.create_task(_ask(), name="ask-database")
    asked = _asking
    await asyncio.wait({asked}, timeout=within)
    if not asked.done():
        asked.cancel()
        return False
    return not asked.cancelled() and asked.result()


async def _ask() -> bool:
    try:
        async with _pool.connection() as conn:
            await conn.execute("SELECT 1")
        return True
    except Exception:
        return False


async def last_heard(row) -> float:
    """The time of the last event of a run, by its DBOS row, which for one that has ended is its reply's too (turn.follow)."""
    import run_events

    events = await run_events.read_since(row.workflow_id, await run_events.latest_seq(row.workflow_id) - 1)
    return events[-1]["at"] if events else (row.completed_at or row.created_at) / 1000


async def is_left(row) -> bool:
    """Whether a run that hasn't ended goes on nowhere: it was silent for longer than a run is."""
    now = time.time()
    return now - row.created_at / 1000 > LEFT_AFTER_SEC and now - await last_heard(row) > LEFT_AFTER_SEC


def get_checkpointer():
    """The AsyncPostgresSaver, or None if durable runs aren't ready."""
    return _checkpointer


def get_pool():
    """The shared async connection pool (also used by run_events and
    run_cleanup), or None if durable runs aren't ready."""
    return _pool


def _construct_dbos() -> None:
    global _dbos_constructed
    if _dbos_constructed or not config_present():
        return
    try:
        from dbos import DBOS, DBOSConfig

        from graph import durable_serializer

        DBOS(
            config=DBOSConfig(
                name="retrieval-server",
                # JSON, never pickle; every exception DBOS writes down is reduced
                # to its class name and redacted message first (UA-502, F-21).
                serializer=durable_serializer.install(),
                system_database_url=DATABASE_URL,
                use_listen_notify=False,
                dbos_system_schema=DBOS_SYSTEM_SCHEMA,
                run_migrations=True,
                sys_db_pool_size=_DBOS_POOL_SIZE,
                # A failed statement's error has its parameters otherwise: the text of a reply.
                db_engine_kwargs={"hide_parameters": True},
                scheduler_polling_interval_sec=_SCHEDULER_POLL_SEC,
                application_version=ENGINE_RELEASE,
                executor_id=_EXECUTOR_ID,
            )
        )
        _dbos_constructed = True
        logger.info("DBOS constructed (durable runs configured; pending launch)")
    except Exception:
        logger.exception("DBOS construction failed — durable runs disabled")
        return
    try:
        _quiet_idle_polling()
    except Exception:
        logger.exception("Could not slow DBOS idle polling; it keeps its 1-second loops")
    _quiet_cancelled_run_errors()


def _quiet_idle_polling() -> None:
    """Slow the DBOS loops that poll every second: the internal queue's worker,
    the background-jobs sweep, and the queue manager's queue list. DBOS 3.4 has
    no setting for these, so this sets its internals, and leaves any other
    version at its defaults with a warning. Must run before DBOS.launch()."""
    from importlib.metadata import version

    installed = version("dbos")
    if installed != _TUNED_DBOS_VERSION:
        logger.warning(
            "dbos %s installed but idle polling is tuned for %s; DBOS keeps its 1-second loops",
            installed, _TUNED_DBOS_VERSION,
        )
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
    """DBOS logs every async workflow that ends in an exception at ERROR, with a
    traceback. A run the user stopped (POST /runs/{id}/cancel) ends that way too,
    in DBOSAwaitedWorkflowCancelledError, so each Stop logged an ERROR. Drop that
    record: a cancel isn't a failure, and DBOS's "Cancelling workflow(s)" INFO and
    "was cancelled during execution" WARNING still log it."""
    from dbos._error import DBOSAwaitedWorkflowCancelledError

    def not_a_cancelled_run(record: logging.LogRecord) -> bool:
        return not (record.exc_info and isinstance(record.exc_info[1], DBOSAwaitedWorkflowCancelledError))

    logging.getLogger("dbos").addFilter(not_a_cancelled_run)


# Construct at import so runs.py's @DBOS.workflow can register before launch.
_construct_dbos()


async def _publish_coding_events(job: dict, events: list[dict]) -> None:
    """A coding job's new events go into its run's open Coding agent step, live."""
    import run_events
    from activity import schema

    step_id = (job.get("settings") or {}).get("activityStepId")
    if step_id:
        # Stamped with the run's own clock, so a step that never ends (Stop) still shows how long it ran.
        at = await run_events.elapsed_ms(job["runId"])
        await run_events.publish(job["runId"], {"activity": schema.step_coding(at, step_id, job["nodeId"], events)})


async def _publish_coding_question(job: dict, request: dict) -> None:
    """A coding agent's question goes in front of the person as the run's awaiting_input."""
    import run_events

    await run_events.publish(job["runId"], {"awaiting_input": {**request, "run_id": job["runId"], "node": job["nodeId"], "job": job["jobId"]}})


async def startup() -> None:
    """FastAPI startup hook. Fail-safe: on any error the server continues serving /retrieve normally, and the
    durable runs start later, once the database is back."""
    global _late_start
    if not _dbos_constructed:
        logger.info("Durable runs disabled (DATABASE_URL unset or DBOS init failed)")
        return
    await _start()
    if not _ready:
        _late_start = asyncio.create_task(_start_later(), name="durable-runs-late-start")


async def _start_later() -> None:
    while not _ready and not _launch_begun:
        await asyncio.sleep(START_AGAIN_SEC)
        await _start()
    if not _ready:
        logger.error("Durable runs stay disabled until this process is started again: DBOS didn't launch")


async def _start() -> None:
    global _ready, _checkpointer, _pool, _cleanup_task, _coding_sweep_task, _launch_begun
    try:
        from dbos import DBOS
        from dbos._dbos import _get_dbos_instance
        from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver

        from graph import durable_serializer
        from psycopg.rows import dict_row
        from psycopg_pool import AsyncConnectionPool

        # Connection settings match AsyncPostgresSaver.from_conn_string; a pool
        # (not a single connection) so concurrent runs don't contend, and
        # prepare_threshold=0 keeps it safe over the Supabase pooler.
        _pool = AsyncConnectionPool(
            conninfo=DATABASE_URL,
            min_size=1,
            max_size=_CHECKPOINTER_POOL_MAX,
            open=False,
            kwargs={"autocommit": True, "prepare_threshold": 0, "row_factory": dict_row},
        )
        await _pool.open(wait=True, timeout=_CONNECT_TIMEOUT_SEC)
        _checkpointer = AsyncPostgresSaver(_pool, serde=durable_serializer.checkpoint_serde())
        await _checkpointer.setup()

        # Reattach events table (poll-based stream channel) shares this pool.
        import run_events
        await run_events.setup(_pool)
        # Coding jobs (Mac app runners) share it too.
        import coding_jobs
        await coding_jobs.setup(_pool)
        coding_jobs.set_event_listener(_publish_coding_events)
        coding_jobs.set_question_listener(_publish_coding_question)
        await _enable_row_level_security()
        await _expire_unreadable_runs()

        # Runs migrations and recovers any interrupted workflows, in a thread: a late start holds no request up.
        # The runs themselves belong on this loop, where the pool is.
        _launch_begun = True
        _get_dbos_instance()._background_event_loop.set_main_loop()
        await asyncio.to_thread(DBOS.launch)
        await _enable_dbos_row_level_security()
        if ENGINE_RELEASE:
            try:
                await asyncio.to_thread(adopt_earlier_releases, ENGINE_RELEASE, _own_executor_ids())
            except Exception:
                logger.exception("Could not adopt the runs an earlier release left pending")
        await _delete_unused_queues()

        _cleanup_task = asyncio.create_task(_cleanup_loop())
        _coding_sweep_task = asyncio.create_task(coding_jobs.sweep_loop())

        _ready = True
        logger.info("Durable runs ENABLED (checkpointer ready, DBOS launched)")
    except Exception:
        logger.exception("Durable runtime startup failed: no durable runs for now")
        _ready = False
        _checkpointer = None
        # An open pool keeps reconnecting in the background forever.
        await _close_pool()


def _own_executor_ids() -> list[str]:
    """The executor id whose pending runs are this process's to recover. A Fly
    machine keeps its id across deploys, so a run it left pending is its own."""
    from dbos._utils import GlobalParams

    return [GlobalParams.executor_id]


async def _end_shared_runs() -> None:
    """Ends, CANCELLED, what a release without ENGINE_RELEASE left pending: it
    may be days old, nobody waits for it, and run again it would call its models
    and tools again. Its runs name no machine, so one of them may still be live
    on a machine that the deploy hasn't reached, or that went back to that
    release: only one that is_left ends."""
    from dbos import DBOS

    if not ENGINE_RELEASE or _own_executor_ids() == [_SHARED_EXECUTOR_ID]:
        return
    unnamed = await DBOS.list_workflows_async(
        status=["PENDING", "ENQUEUED"], executor_id=_SHARED_EXECUTOR_ID, load_input=False, load_output=False)
    if left := [row.workflow_id for row in unnamed if await is_left(row)]:
        await DBOS.cancel_workflows_async(left)
        logger.warning("Ended %d run(s) that an earlier release left without a machine", len(left))


def adopt_earlier_releases(release: str, executor_ids: list[str], workflow_names=_ADOPTED_WORKFLOWS) -> list[str]:
    """The cloud adopts every run an earlier release left pending (ports.durability)."""
    from ports.durability import adopt_earlier_runs

    adopted, _ = adopt_earlier_runs(release, executor_ids, workflow_names=workflow_names)
    return adopted


async def _close_pool() -> None:
    global _pool
    if _pool is not None:
        try:
            await _pool.close()
        except Exception:
            logger.exception("Checkpointer pool close error")
        _pool = None


async def _enable_row_level_security() -> None:
    """Turn on row-level security for each of _PUBLIC_TABLES that has it off.
    With no policies the Data API's roles see and change no rows, while this
    server connects as the tables' owner, which bypasses it. Not FORCE: that
    would apply to the owner too and block every run.

    Only tables still off are altered, because ALTER TABLE locks the table
    against the other machine's running runs during a deploy."""
    from psycopg import sql

    try:
        async with _pool.connection() as conn:
            cur = await conn.execute(
                "SELECT c.relname FROM pg_class c"
                " JOIN pg_namespace n ON n.oid = c.relnamespace"
                " WHERE n.nspname = current_schema() AND c.relname = ANY(%s)"
                " AND NOT c.relrowsecurity",
                (list(_PUBLIC_TABLES),),
            )
            for row in await cur.fetchall():
                await conn.execute(
                    sql.SQL("ALTER TABLE {} ENABLE ROW LEVEL SECURITY").format(
                        sql.Identifier(row["relname"])))
                logger.info("Enabled row-level security on %s", row["relname"])
    except Exception:
        logger.exception("Could not enable row-level security on the durable-run tables")


async def _expire_unreadable_runs() -> None:
    """Runs left pending by a release whose serializer this one doesn't read
    (pickle) end CANCELLED here, before DBOS.launch() would recover them: their
    rows are never read back, and the cleanup sweep deletes them. Never raises;
    a database DBOS hasn't set up yet has none."""
    from psycopg import sql

    from graph.durable_serializer import NAME

    now_ms = int(time.time() * 1000)
    try:
        async with _pool.connection() as conn:
            cur = await conn.execute("SELECT to_regclass(%s) AS t", (f"{DBOS_SYSTEM_SCHEMA}.workflow_status",))
            if (await cur.fetchone())["t"] is None:
                return
            cur = await conn.execute(
                sql.SQL(
                    "UPDATE {}.workflow_status SET status = 'CANCELLED', completed_at = %s, updated_at = %s"
                    " WHERE status IN ('PENDING', 'ENQUEUED') AND serialization IS DISTINCT FROM %s"
                ).format(sql.Identifier(DBOS_SYSTEM_SCHEMA)),
                (now_ms, now_ms, NAME),
            )
            if cur.rowcount:
                logger.warning("Ended %d pending run(s) whose rows an earlier serializer wrote", cur.rowcount)
    except Exception:
        logger.exception("Could not end the runs an earlier serializer left pending")


async def _enable_dbos_row_level_security() -> None:
    """Row-level security on every table of DBOS's schema, as _PUBLIC_TABLES
    have it: no policies, so the Data API's roles see no rows while this server,
    their owner, is unaffected. After DBOS.launch(), whose migrations may add
    tables. Never raises."""
    from psycopg import sql

    try:
        async with _pool.connection() as conn:
            cur = await conn.execute(
                "SELECT c.relname FROM pg_class c"
                " JOIN pg_namespace n ON n.oid = c.relnamespace"
                " WHERE n.nspname = %s AND c.relkind IN ('r', 'p') AND NOT c.relrowsecurity",
                (DBOS_SYSTEM_SCHEMA,),
            )
            for row in await cur.fetchall():
                await conn.execute(
                    sql.SQL("ALTER TABLE {}.{} ENABLE ROW LEVEL SECURITY").format(
                        sql.Identifier(DBOS_SYSTEM_SCHEMA), sql.Identifier(row["relname"])))
                logger.info("Enabled row-level security on %s.%s", DBOS_SYSTEM_SCHEMA, row["relname"])
    except Exception:
        logger.exception("Could not enable row-level security on DBOS's tables")


async def _delete_unused_queues() -> None:
    """Runs start directly (runs.start_run), so this server consumes no
    database-backed queue, yet DBOS gives every queue registered under its
    application a worker that polls every second."""
    from dbos import DBOS

    try:
        for queue in await DBOS.list_queues_async():
            await DBOS.delete_queue_async(queue.name)
            logger.info("Deleted unused DBOS queue %s", queue.name)
    except Exception:
        logger.exception("Could not delete unused DBOS queues")
    _queue_list_cache.clear()


async def _cleanup_loop() -> None:
    """Sweep ended runs at startup and then every RUN_CLEANUP_INTERVAL_SEC.
    Every delete is idempotent, so each process running its own loop is safe."""
    import run_cleanup

    while True:
        try:
            await _end_shared_runs()
        except Exception:
            logger.exception("Could not end the runs that name no machine")
        try:
            await run_cleanup.sweep(RUN_RETENTION_SEC, RUN_EVENT_CONTENT_RETENTION_SEC)
        except asyncio.CancelledError:
            break
        except Exception:
            logger.exception("Run cleanup failed")
        try:
            await asyncio.sleep(RUN_CLEANUP_INTERVAL_SEC)
        except asyncio.CancelledError:
            break


async def shutdown() -> None:
    global _cleanup_task, _coding_sweep_task, _late_start
    for task in (_late_start, _cleanup_task, _coding_sweep_task):
        if task is not None:
            task.cancel()
    _late_start = _cleanup_task = _coding_sweep_task = None
    try:
        if _dbos_constructed:
            import runs
            from dbos import DBOS

            await runs.engine_stops()

            DBOS.destroy()
    except Exception:
        logger.exception("DBOS shutdown error")
    await _close_pool()
