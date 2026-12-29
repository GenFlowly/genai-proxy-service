"""
Unit tests for durable-run cleanup (run_cleanup) and DBOS idle-polling tuning
(durable_runtime) — no launched DBOS, and no live DB but for one optional test.

Covers: checkpoints dropped when a workflow ends but kept when its task is
cancelled for recovery, the sweep deleting ended runs then orphans (coding
jobs included, also against a real Postgres when CODING_TEST_DATABASE_URL is
set), unused queue deletion, row-level security turned on for every public
table startup creates, the DBOS internals _quiet_idle_polling sets still
existing on the pinned version, a stopped run not logged as a DBOS ERROR, the
connection caps fitting the Supabase pooler, and startup giving up promptly
on an unreachable database. Run with:
    .venv/bin/python -m unittest tests.test_run_cleanup
"""
import asyncio
import logging
import os
import re
import unittest
import uuid
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from dbos import DBOS
from dbos._error import DBOSAwaitedWorkflowCancelledError, DBOSWorkflowCancelledError

import durable_runtime
import run_cleanup


class _FakeCursor:
    def __init__(self, rowcount, rows=()):
        self.rowcount = rowcount
        self.rows = rows

    async def fetchall(self):
        return list(self.rows)


class _FakeConn:
    def __init__(self):
        self.sql = []
        self.params = []
        self.rows = ()

    async def execute(self, sql, params=None):
        self.sql.append(sql)
        self.params.append(params)
        return _FakeCursor(2, self.rows)


class _FakePool:
    def __init__(self):
        self.conn = _FakeConn()

    def connection(self):
        pool = self

        class _Ctx:
            async def __aenter__(self):
                return pool.conn

            async def __aexit__(self, *exc):
                return False

        return _Ctx()


class CheckpointsDroppedAtEndTest(unittest.IsolatedAsyncioTestCase):
    async def _run(self, body_error=None):
        delete = AsyncMock()
        with patch.object(run_cleanup, "delete_checkpoints", delete):
            try:
                async with run_cleanup.checkpoints_dropped_at_end("run_1"):
                    if body_error is not None:
                        raise body_error
            except BaseException as e:
                return delete, e
        return delete, None

    async def test_deleted_when_the_body_returns(self):
        delete, error = await self._run()
        self.assertIsNone(error)
        delete.assert_awaited_once_with("run_1")

    async def test_deleted_and_reraised_when_the_body_fails(self):
        delete, error = await self._run(RuntimeError("model not found"))
        self.assertIsInstance(error, RuntimeError)
        delete.assert_awaited_once_with("run_1")

    async def test_deleted_when_the_run_is_cancelled(self):
        delete, error = await self._run(DBOSWorkflowCancelledError("cancelled"))
        self.assertIsInstance(error, DBOSWorkflowCancelledError)
        delete.assert_awaited_once_with("run_1")

    async def test_kept_when_the_task_is_cancelled_for_recovery(self):
        delete, error = await self._run(asyncio.CancelledError())
        self.assertIsInstance(error, asyncio.CancelledError)
        delete.assert_not_awaited()


class DeleteCheckpointsTest(unittest.IsolatedAsyncioTestCase):
    async def test_deletes_the_run_thread(self):
        saver = MagicMock(adelete_thread=AsyncMock())
        with patch.object(durable_runtime, "get_checkpointer", return_value=saver):
            await run_cleanup.delete_checkpoints("run_1")
        saver.adelete_thread.assert_awaited_once_with("run_1")

    async def test_a_failed_delete_never_raises(self):
        saver = MagicMock(adelete_thread=AsyncMock(side_effect=OSError("connection lost")))
        with patch.object(durable_runtime, "get_checkpointer", return_value=saver), \
             self.assertLogs(run_cleanup.logger, level="ERROR"):
            await run_cleanup.delete_checkpoints("run_1")

    async def test_no_checkpointer_is_a_no_op(self):
        with patch.object(durable_runtime, "get_checkpointer", return_value=None):
            await run_cleanup.delete_checkpoints("run_1")


class SweepTest(unittest.IsolatedAsyncioTestCase):
    async def test_deletes_ended_runs_in_batches_then_orphans(self):
        full = [MagicMock(workflow_id=f"run_{i}") for i in range(run_cleanup._BATCH)]
        rest = [MagicMock(workflow_id="ra-last")]
        listing = AsyncMock(side_effect=[full, rest])
        delete = AsyncMock()
        pool = _FakePool()
        with patch.object(DBOS, "list_workflows_async", listing), \
             patch.object(DBOS, "delete_workflows_async", delete), \
             patch.object(durable_runtime, "get_pool", return_value=pool):
            await run_cleanup.sweep(3600)

        self.assertEqual(listing.await_count, 2)
        kwargs = listing.await_args.kwargs
        self.assertEqual(set(kwargs["status"]), {"SUCCESS", "ERROR", "CANCELLED", "MAX_RECOVERY_ATTEMPTS_EXCEEDED"})
        cutoff = datetime.fromisoformat(kwargs["completed_before"])
        age = (datetime.now(timezone.utc) - cutoff).total_seconds()
        self.assertAlmostEqual(age, 3600, delta=5)
        self.assertFalse(kwargs["load_input"])
        self.assertFalse(kwargs["load_output"])

        self.assertEqual(delete.await_args_list[0].args[0], [w.workflow_id for w in full])
        self.assertEqual(delete.await_args_list[1].args[0], ["ra-last"])

        deleted_from = [sql.split()[2] for sql in pool.conn.sql]
        self.assertEqual(deleted_from, ["checkpoint_writes", "checkpoint_blobs", "checkpoints", "run_events", "coding_jobs"])
        for sql in pool.conn.sql:
            self.assertIn(f"{durable_runtime.DBOS_SYSTEM_SCHEMA}.workflow_status", sql)

    async def test_a_run_whose_reply_is_due_is_kept_and_holds_no_other_up(self):
        replies = ["due", "due", "saved", "due", "due", "lost", None]
        there = [SimpleNamespace(workflow_id=f"run_{i}", attributes=reply and {"reply": reply}) for i, reply in enumerate(replies)]
        due = {w.workflow_id for w in there if (w.attributes or {}).get("reply") == "due"}

        looks = iter(range(6))

        async def ended(*, offset, limit, **_):
            next(looks)
            return there[offset:offset + limit]

        async def delete(ids):
            there[:] = [w for w in there if w.workflow_id not in ids]

        with patch.object(run_cleanup, "_BATCH", 2), patch.object(DBOS, "list_workflows_async", ended), \
                patch.object(DBOS, "delete_workflows_async", delete), \
                patch.object(durable_runtime, "get_pool", return_value=_FakePool()):
            await run_cleanup.sweep(3600)
        self.assertEqual({w.workflow_id for w in there}, due)

    async def test_nothing_ended_still_clears_orphans(self):
        delete = AsyncMock()
        pool = _FakePool()
        with patch.object(DBOS, "list_workflows_async", AsyncMock(return_value=[])), \
             patch.object(DBOS, "delete_workflows_async", delete), \
             patch.object(durable_runtime, "get_pool", return_value=pool):
            await run_cleanup.sweep(3600)

        delete.assert_not_awaited()
        self.assertEqual(len(pool.conn.sql), 5)


@unittest.skipUnless(os.getenv("CODING_TEST_DATABASE_URL"), "set CODING_TEST_DATABASE_URL to a throwaway Postgres")
class OrphanedCodingJobsTest(unittest.IsolatedAsyncioTestCase):
    """The orphan pass against a real Postgres, in a schema of its own: a coding job (its prompt
    and the Mac app's result, diff included) is deleted once its run's workflow row is gone,
    whatever state it ended in, and kept while its run has one."""

    async def asyncSetUp(self):
        from psycopg.rows import dict_row
        from psycopg_pool import AsyncConnectionPool

        import coding_jobs

        self.coding_jobs = coding_jobs
        self.schema = f"cleanup_test_{uuid.uuid4().hex[:8]}"
        self.pool = AsyncConnectionPool(
            conninfo=os.environ["CODING_TEST_DATABASE_URL"], min_size=1, max_size=2, open=False,
            kwargs={"autocommit": True, "prepare_threshold": 0, "row_factory": dict_row,
                    "options": f"-c search_path={self.schema}"},
        )
        await self.pool.open(wait=True, timeout=10)
        async with self.pool.connection() as conn:
            await conn.execute(f"CREATE SCHEMA {self.schema}")
            await conn.execute("CREATE TABLE workflow_status (workflow_uuid TEXT PRIMARY KEY)")
            for table in run_cleanup._CHECKPOINT_TABLES:
                await conn.execute(f"CREATE TABLE {table} (thread_id TEXT)")
            await conn.execute("CREATE TABLE run_events (run_id TEXT)")
        await coding_jobs.setup(self.pool, notify_run=AsyncMock())

    async def asyncTearDown(self):
        async with self.pool.connection() as conn:
            await conn.execute(f"DROP SCHEMA {self.schema} CASCADE")
        await self.pool.close()

    async def test_a_runs_jobs_go_once_its_workflow_row_is_gone(self):
        for run_id, status in (("run_live", "finished"), ("run_gone", "finished"), ("run_gone_2", "queued")):
            job = await self.coding_jobs.create_job("CU1", run_id, "code", "r1", {}, "Fix it.")
            async with self.pool.connection() as conn:
                await conn.execute("UPDATE coding_jobs SET status = %s WHERE job_id = %s", (status, job["jobId"]))
        async with self.pool.connection() as conn:
            await conn.execute("INSERT INTO workflow_status VALUES ('run_live')")

        with patch.object(durable_runtime, "DBOS_SYSTEM_SCHEMA", self.schema), \
             patch.object(durable_runtime, "get_pool", return_value=self.pool):
            self.assertEqual(await run_cleanup._delete_orphans(), (0, 0, 2))
            self.assertEqual(await run_cleanup._delete_orphans(), (0, 0, 0))

        async with self.pool.connection() as conn:
            cur = await conn.execute("SELECT run_id FROM coding_jobs")
            self.assertEqual([row["run_id"] for row in await cur.fetchall()], ["run_live"])


@unittest.skipUnless(os.getenv("CODING_TEST_DATABASE_URL"), "set CODING_TEST_DATABASE_URL to a throwaway Postgres")
class StreamedEventsTest(unittest.IsolatedAsyncioTestCase):
    """The content pass against a real Postgres, in a schema of its own."""

    async def test_an_ended_runs_streamed_events_go_unless_its_reply_is_still_made_of_them(self):
        from psycopg.types.json import Json
        from psycopg_pool import AsyncConnectionPool

        schema = f"cleanup_test_{uuid.uuid4().hex[:8]}"
        pool = AsyncConnectionPool(conninfo=os.environ["CODING_TEST_DATABASE_URL"], min_size=1, max_size=2, open=False,
                                   kwargs={"autocommit": True, "prepare_threshold": 0, "options": f"-c search_path={schema}"})
        await pool.open(wait=True, timeout=10)
        self.addAsyncCleanup(pool.close)
        async with pool.connection() as conn:
            await conn.execute(f"CREATE SCHEMA {schema}")
            self.addAsyncCleanup(self._drop, schema)
            await conn.execute("CREATE TABLE workflow_status (workflow_uuid TEXT PRIMARY KEY, status TEXT, completed_at BIGINT, attributes JSONB)")
            await conn.execute("CREATE TABLE run_events (run_id TEXT, seq BIGINT, terminal BOOLEAN)")
            for run_id, status, ended, attributes in (
                    ("due", "SUCCESS", 1, {"reply": "due"}), ("saved", "SUCCESS", 1, {"reply": "saved"}), ("no_reply", "ERROR", 1, {"turn": {}}),
                    ("no_attributes", "CANCELLED", 1, None), ("just_ended", "SUCCESS", 2 ** 60, None), ("goes_on", "PENDING", None, None)):
                await conn.execute("INSERT INTO workflow_status VALUES (%s, %s, %s, %s)", (run_id, status, ended, attributes and Json(attributes)))
                await conn.execute("INSERT INTO run_events VALUES (%s, 1, FALSE), (%s, 2, TRUE)", (run_id, run_id))
        with patch.object(durable_runtime, "DBOS_SYSTEM_SCHEMA", schema), patch.object(durable_runtime, "get_pool", return_value=pool):
            self.assertEqual(await run_cleanup._delete_streamed_events(300), 3)
        async with pool.connection() as conn:
            left = await (await conn.execute("SELECT run_id FROM run_events WHERE NOT terminal ORDER BY run_id")).fetchall()
            self.assertEqual([run_id for (run_id,) in left], ["due", "goes_on", "just_ended"])

    async def _drop(self, schema):
        import psycopg

        async with await psycopg.AsyncConnection.connect(os.environ["CODING_TEST_DATABASE_URL"], autocommit=True) as conn:
            await conn.execute(f"DROP SCHEMA {schema} CASCADE")


class DeleteUnusedQueuesTest(unittest.IsolatedAsyncioTestCase):
    async def test_deletes_every_queue_and_clears_the_list_cache(self):
        queues = [MagicMock(), MagicMock()]
        queues[0].name, queues[1].name = "agent_runs", "p2_node_q"
        delete = AsyncMock()
        durable_runtime._queue_list_cache["stale"] = (0.0, queues)
        with patch.object(DBOS, "list_queues_async", AsyncMock(return_value=queues)), \
             patch.object(DBOS, "delete_queue_async", delete):
            await durable_runtime._delete_unused_queues()

        self.assertEqual([c.args[0] for c in delete.await_args_list], ["agent_runs", "p2_node_q"])
        self.assertEqual(durable_runtime._queue_list_cache, {})


class EnableRowLevelSecurityTest(unittest.IsolatedAsyncioTestCase):
    async def test_alters_only_the_tables_still_off(self):
        pool = _FakePool()
        pool.conn.rows = [{"relname": "run_events"}, {"relname": "checkpoints"}]
        with patch.object(durable_runtime, "_pool", pool):
            await durable_runtime._enable_row_level_security()

        select, *alters = pool.conn.sql
        self.assertIn("NOT c.relrowsecurity", select)
        self.assertEqual(pool.conn.params[0], (list(durable_runtime._PUBLIC_TABLES),))
        self.assertEqual([a.as_string(None) for a in alters], [
            'ALTER TABLE "run_events" ENABLE ROW LEVEL SECURITY',
            'ALTER TABLE "checkpoints" ENABLE ROW LEVEL SECURITY',
        ])

    async def test_all_on_alters_nothing(self):
        pool = _FakePool()
        with patch.object(durable_runtime, "_pool", pool):
            await durable_runtime._enable_row_level_security()

        self.assertEqual(len(pool.conn.sql), 1)

    async def test_a_failure_is_logged_and_never_raises(self):
        pool = _FakePool()
        pool.conn.execute = AsyncMock(side_effect=RuntimeError("must be owner of table"))
        with patch.object(durable_runtime, "_pool", pool), \
             self.assertLogs(durable_runtime.logger, level="ERROR"):
            await durable_runtime._enable_row_level_security()

    def test_covers_every_table_startup_creates(self):
        from langgraph.checkpoint.postgres.base import BasePostgresSaver
        import coding_jobs
        import run_events

        created = {run_events.TABLE}
        for statement in (*BasePostgresSaver.MIGRATIONS, *coding_jobs._CREATE_STATEMENTS):
            created.update(re.findall(r"CREATE TABLE IF NOT EXISTS (\w+)", statement))
        self.assertEqual(created, set(durable_runtime._PUBLIC_TABLES))


class QuietIdlePollingTest(unittest.TestCase):
    def setUp(self):
        from dbos import _workflow_commands
        from dbos._dbos import _get_or_create_dbos_registry
        from dbos._sys_db import SystemDatabase

        self.commands = _workflow_commands
        self.internal_queue = _get_or_create_dbos_registry().get_internal_queue()
        self.system_db = SystemDatabase
        saved = (_workflow_commands._BACKGROUND_JOBS_INTERVAL_SEC,
                 self.internal_queue._polling_interval_sec, SystemDatabase.list_queues)

        def restore():
            (_workflow_commands._BACKGROUND_JOBS_INTERVAL_SEC,
             self.internal_queue._polling_interval_sec, SystemDatabase.list_queues) = saved
            durable_runtime._queue_list_cache.clear()

        self.addCleanup(restore)
        self.list_queues = MagicMock(return_value=["q"])
        SystemDatabase.list_queues = self.list_queues

    def test_slows_the_one_second_loops_on_the_pinned_version(self):
        durable_runtime._quiet_idle_polling()

        self.assertEqual(self.commands._BACKGROUND_JOBS_INTERVAL_SEC, durable_runtime._BACKGROUND_JOBS_SEC)
        self.assertEqual(self.internal_queue._polling_interval_sec, durable_runtime._INTERNAL_QUEUE_POLL_SEC)

        sys_db = object()
        first = self.system_db.list_queues(sys_db, application_name="retrieval-server")
        second = self.system_db.list_queues(sys_db, application_name="retrieval-server")
        self.assertEqual(first, ["q"])
        self.assertIs(second, first)
        self.list_queues.assert_called_once_with(sys_db, application_name="retrieval-server")

    def test_other_versions_keep_dbos_defaults(self):
        before = self.commands._BACKGROUND_JOBS_INTERVAL_SEC
        with patch("importlib.metadata.version", return_value="9.9.9"), \
             self.assertLogs(durable_runtime.logger, level="WARNING"):
            durable_runtime._quiet_idle_polling()

        self.assertEqual(self.commands._BACKGROUND_JOBS_INTERVAL_SEC, before)
        self.assertIs(self.system_db.list_queues, self.list_queues)


class QuietCancelledRunErrorsTest(unittest.TestCase):
    def setUp(self):
        self.dbos_logger = logging.getLogger("dbos")
        saved = list(self.dbos_logger.filters)
        self.addCleanup(setattr, self.dbos_logger, "filters", saved)
        durable_runtime._quiet_cancelled_run_errors()

    def _workflow_raised(self, error):
        # What DBOS 3.4's _execute_workflow_async logs when an async workflow raises.
        try:
            raise error
        except Exception as e:
            self.dbos_logger.error("Exception encountered in asynchronous workflow:", exc_info=e)

    def test_a_stopped_run_is_not_an_error(self):
        with self.assertNoLogs(self.dbos_logger, level="ERROR"):
            self._workflow_raised(DBOSAwaitedWorkflowCancelledError("run_x"))

    def test_a_failed_run_is_still_an_error(self):
        with self.assertLogs(self.dbos_logger, level="ERROR"):
            self._workflow_raised(RuntimeError("llm step failed"))


class ConnectionBudgetTest(unittest.TestCase):
    def test_dbos_pool_is_capped_and_two_machines_fit_the_pooler(self):
        from dbos._dbos_config import process_config, translate_dbos_config_to_config_file

        dbos_cls = MagicMock()
        with patch.object(durable_runtime, "_dbos_constructed", False), \
             patch.object(durable_runtime, "DATABASE_URL", "postgresql://user:pw@localhost:5432/postgres"), \
             patch("dbos.DBOS", dbos_cls), \
             patch.object(durable_runtime, "_quiet_idle_polling"):
            durable_runtime._construct_dbos()

        config = dbos_cls.call_args.kwargs["config"]
        engine_kwargs = process_config(
            data=translate_dbos_config_to_config_file(config))["database"]["sys_db_engine_kwargs"]
        self.assertEqual(engine_kwargs["pool_size"], durable_runtime._DBOS_POOL_SIZE)
        self.assertEqual(engine_kwargs["max_overflow"], 0)
        per_machine = durable_runtime._DBOS_POOL_SIZE + durable_runtime._CHECKPOINTER_POOL_MAX
        self.assertLessEqual(2 * per_machine, 15)



class ReleasePinTest(unittest.TestCase):
    """UA-590: ENGINE_RELEASE is DBOS's application_version, and with it each Fly
    machine recovers under its own executor id; unset, DBOS keeps its defaults."""

    def _config(self, release, executor_id):
        dbos_cls = MagicMock()
        with patch.object(durable_runtime, "_dbos_constructed", False), \
             patch.object(durable_runtime, "DATABASE_URL", "postgresql://user:pw@localhost:5432/postgres"), \
             patch.object(durable_runtime, "ENGINE_RELEASE", release), \
             patch.object(durable_runtime, "_EXECUTOR_ID", executor_id), \
             patch("dbos.DBOS", dbos_cls), \
             patch.object(durable_runtime, "_quiet_idle_polling"):
            durable_runtime._construct_dbos()
        return dbos_cls.call_args.kwargs["config"]

    def test_the_release_is_the_application_version(self):
        config = self._config("abc123", "machine-1")
        self.assertEqual(config["application_version"], "abc123")
        self.assertEqual(config["executor_id"], "machine-1")

    def test_unset_keeps_dbos_defaults(self):
        config = self._config(None, None)
        self.assertIsNone(config["application_version"])
        self.assertIsNone(config["executor_id"])

    def test_runs_that_name_no_machine_are_ended_once_and_only_when_the_deploy_has_reached_every_machine(self):
        """At its start a machine adopts what it left itself: a run without a machine's name may be live on the other one."""
        from dbos._utils import GlobalParams

        def ended(release, executor_id, looks):
            seen, waits, there = [], [], [SimpleNamespace(workflow_id="old")]

            async def pending(executor_id, **_):
                self.assertEqual(executor_id, "local")
                return list(there)

            async def cancel(ids):
                seen.append((len(waits), ids))
                there.clear()

            async def sleep(seconds):
                waits.append(seconds)
                if len(waits) == looks:
                    raise asyncio.CancelledError

            with patch.object(GlobalParams, "executor_id", executor_id), patch.object(durable_runtime, "ENGINE_RELEASE", release), \
                    patch.object(DBOS, "list_workflows_async", pending), patch.object(DBOS, "cancel_workflows_async", cancel), \
                    patch.object(run_cleanup, "sweep", AsyncMock()), patch.object(durable_runtime.asyncio, "sleep", sleep):
                self.assertEqual(durable_runtime._own_executor_ids(), [executor_id])
                asyncio.run(durable_runtime._cleanup_loop())
            self.assertEqual(set(waits), {durable_runtime.RUN_CLEANUP_INTERVAL_SEC})
            return seen

        self.assertGreaterEqual(durable_runtime.RUN_CLEANUP_INTERVAL_SEC, 600)
        self.assertEqual(ended("abc123", "machine-1", 1), [])
        self.assertEqual(ended("abc123", "machine-1", 4), [(1, ["old"])])
        self.assertEqual(ended("abc123", "local", 3), [], "a single machine has adopted them at its start")
        self.assertEqual(ended(None, "local", 3), [])

    def test_the_queue_poll_follows_its_setting(self):
        import importlib
        import os

        with patch.dict(os.environ, {"DBOS_INTERNAL_QUEUE_POLL_SEC": "1"}):
            fresh = importlib.reload(durable_runtime)
            self.assertEqual(fresh._INTERNAL_QUEUE_POLL_SEC, 1.0)
        importlib.reload(durable_runtime)
        self.assertEqual(durable_runtime._INTERNAL_QUEUE_POLL_SEC, 10.0)


class StartupUnreachableDatabaseTest(unittest.IsolatedAsyncioTestCase):
    async def test_gives_up_within_the_connect_timeout_and_closes_the_pool(self):
        unreachable = "postgresql://user:pw@127.0.0.1:1/postgres?connect_timeout=1"
        with patch.object(durable_runtime, "_dbos_constructed", True), \
             patch.object(durable_runtime, "DATABASE_URL", unreachable), \
             patch.object(durable_runtime, "_CONNECT_TIMEOUT_SEC", 1.0), \
             patch.object(DBOS, "launch") as launch, \
             self.assertLogs(durable_runtime.logger, level="ERROR"):
            started = asyncio.get_running_loop().time()
            await durable_runtime.startup()
            elapsed = asyncio.get_running_loop().time() - started

        self.assertLess(elapsed, 5)
        self.assertFalse(durable_runtime.is_ready())
        self.assertIsNone(durable_runtime.get_pool())
        self.assertIsNone(durable_runtime.get_checkpointer())
        launch.assert_not_called()


if __name__ == "__main__":
    unittest.main()
