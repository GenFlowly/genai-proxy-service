"""
What the cloud host says of its runs' database (hosts/cloud/durable_runtime.py), without one.

Run with `python -m unittest tests.test_durable_start`."""
import asyncio
import contextlib
import os
import pathlib
import subprocess
import sys
import time
import unittest
from unittest.mock import AsyncMock, patch

import hosts.cloud  # noqa: F401
import durable_runtime


class _Pool:
    """Its connections answer when `answers` is set; a question that is given up ends `leaves` seconds later."""

    def __init__(self, leaves: float = 0.0):
        self.answers, self.leaves, self.asked = asyncio.Event(), leaves, 0

    @contextlib.asynccontextmanager
    async def connection(self):
        yield self

    async def execute(self, _statement):
        self.asked += 1
        try:
            await self.answers.wait()
        except asyncio.CancelledError:
            await asyncio.sleep(self.leaves)
            raise


class AnswersTest(unittest.IsolatedAsyncioTestCase):
    async def _timed(self, within: float) -> tuple:
        begun = time.monotonic()
        return await durable_runtime.answers(within), time.monotonic() - begun

    async def test_a_database_that_says_nothing_is_away_in_time_however_long_its_question_takes_to_end(self):
        for together in (1, 10):
            pool = _Pool(leaves=5.0)
            with self.subTest(together=together), patch.object(durable_runtime, "_pool", pool), patch.object(durable_runtime, "_asking", None):
                for there, took in await asyncio.gather(*(self._timed(0.2) for _ in range(together))):
                    self.assertFalse(there)
                    self.assertLess(took, 2)
                self.assertEqual(pool.asked, 1, "those who ask together hold one connection")

    async def test_it_is_there_again_with_its_first_answer(self):
        pool = _Pool()
        with patch.object(durable_runtime, "_pool", pool), patch.object(durable_runtime, "_asking", None):
            self.assertFalse(await durable_runtime.answers(0.05))
            pool.answers.set()
            self.assertTrue(await durable_runtime.answers(5))

    async def test_one_that_fails_or_was_never_there_is_away(self):
        for pool in (None, AsyncMock(connection=lambda: 1 / 0)):
            with patch.object(durable_runtime, "_pool", pool), patch.object(durable_runtime, "_asking", None):
                self.assertFalse(await durable_runtime.answers(5))


class LateStartTest(unittest.IsolatedAsyncioTestCase):
    async def _starts(self, launch_begun: bool) -> int:
        tries = 0

        async def start():
            nonlocal tries
            tries += 1
            durable_runtime._ready = tries == 3

        with patch.multiple(durable_runtime, _start=start, _ready=False, _launch_begun=launch_begun, _dbos_constructed=True,
                            _late_start=None, START_AGAIN_SEC=0.01):
            await durable_runtime.startup()
            await asyncio.wait_for(durable_runtime._late_start, 10)
        return tries

    async def test_the_runs_start_once_their_database_is_there(self):
        self.assertEqual(await self._starts(launch_begun=False), 3)

    async def test_dbos_is_launched_once_in_a_process(self):
        with self.assertLogs(durable_runtime.logger, level="ERROR"):
            self.assertEqual(await self._starts(launch_begun=True), 1)


class LeftRunTest(unittest.TestCase):
    """No run is taken for left while it may still wait for a person's answer."""

    def test_a_run_may_be_silent_for_twice_as_long_as_it_waits_for_an_answer(self):
        for wait, left in (("60", 7200), ("3600", 7200), ("36000", 72000)):
            env = {k: v for k, v in os.environ.items() if k != "DATABASE_URL"} | {"RUN_RESUME_TIMEOUT_SEC": wait}
            out = subprocess.run(
                [sys.executable, "-B", "-c",
                 "import tests, durable_runtime, runs; print(durable_runtime.LEFT_AFTER_SEC, runs._RESUME_TIMEOUT_SEC)"],
                cwd=pathlib.Path(__file__).resolve().parents[1], env=env, capture_output=True, text=True, timeout=120)
            self.assertEqual(out.stdout.split(), [str(float(left)), wait], out.stderr[-2000:])


class StopTest(unittest.IsolatedAsyncioTestCase):
    async def test_the_runs_rows_say_that_the_engine_is_stopped_in_order_before_dbos_is_gone(self):
        import runs

        done = []
        with patch.object(durable_runtime, "_dbos_constructed", True), patch("dbos.DBOS.destroy", lambda: done.append("dbos gone")), \
             patch.object(runs, "engine_stops", AsyncMock(side_effect=lambda: done.append("noted"))), \
             patch.object(durable_runtime, "_close_pool", AsyncMock()):
            await durable_runtime.shutdown()
        self.assertEqual(done, ["noted", "dbos gone"])


class CleanupLoopTest(unittest.IsolatedAsyncioTestCase):
    async def test_every_look_ends_what_names_no_machine_and_sweeps_though_the_first_fails(self):
        looks = AsyncMock(side_effect=ConnectionError("no database"))
        sweeps = AsyncMock(side_effect=[None, None, asyncio.CancelledError()])
        with patch.multiple(durable_runtime, _end_shared_runs=looks, RUN_CLEANUP_INTERVAL_SEC=0), \
                patch("run_cleanup.sweep", sweeps), self.assertLogs(durable_runtime.logger, level="ERROR"):
            await asyncio.wait_for(durable_runtime._cleanup_loop(), 10)
        self.assertEqual((looks.await_count, sweeps.await_count), (3, 3))


if __name__ == "__main__":
    unittest.main()
