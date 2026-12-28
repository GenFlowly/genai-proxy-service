"""
A durable run SIGKILLed and recovered in a new process, on DBOS over SQLite
(tests/durable_child.py holds the run). Postgres behaves the same: DBOS's
recovery and step records are the same code on both.

  * UA-589: after a crash LangGraph runs the graph again from START. A tool call
    that finished before the kill replays its recorded result and its side
    effect does not happen again; a call cut off mid-way runs again (DBOS steps
    are at-least-once). A run killed while parked on DBOS.recv resumes in
    another process and finishes.
  * UA-590: a run started by one release and recovered by a process of another
    release is adopted and finishes; without a release pinned it stays
    stranded, which is what deploys did.

Run with `python -m unittest tests.test_durable_recovery`.
"""
import os
import pathlib
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import closing

CHILD = pathlib.Path(__file__).resolve().parent / "durable_child.py"


class DurableRecoveryTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.db = os.path.join(self.dir.name, "dbos.sqlite")
        self.log = os.path.join(self.dir.name, "effects.log")

    def _lines(self) -> list[str]:
        try:
            return pathlib.Path(self.log).read_text().split()
        except FileNotFoundError:
            return []

    def _recorded(self) -> set[str]:
        """The steps whose result DBOS has: only those replay after a kill."""
        with closing(sqlite3.connect(f"file:{self.db}?mode=ro", uri=True)) as db:
            return {name for (name,) in db.execute("SELECT function_name FROM operation_outputs")}

    def _env(self):
        env = {k: v for k, v in os.environ.items() if k not in ("DATABASE_URL", "ENGINE_RELEASE")}
        env["PYTHONUNBUFFERED"] = "1"
        return env

    def _start_and_kill(self, release: str, mode: str, until: tuple[str, ...], recorded: tuple[str, ...] = ()):
        child = subprocess.Popen(
            [sys.executable, str(CHILD), self.db, release, mode, self.log],
            env=self._env(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        try:
            deadline = time.monotonic() + 60
            while not (set(until) <= set(self._lines()) and (not recorded or set(recorded) <= self._recorded())):
                if child.poll() is not None:
                    self.fail(f"the run's process exited early ({child.returncode})")
                if time.monotonic() > deadline:
                    self.fail(f"the run never reached {(*until, *recorded)!r}: {self._lines()}")
                time.sleep(0.05)
        finally:
            child.send_signal(signal.SIGKILL)
            child.wait(timeout=10)

    def _recover(self, release: str) -> str:
        out = subprocess.run(
            [sys.executable, str(CHILD), self.db, release, "recover", self.log],
            env=self._env(), capture_output=True, text=True, timeout=120,
        )
        status = [line for line in out.stdout.splitlines() if line.startswith("STATUS ")]
        self.assertTrue(status, out.stdout + out.stderr)
        return status[-1]

    def test_killed_while_parked_the_finished_tool_calls_replay_and_the_run_finishes(self):
        self._start_and_kill("v1", "start", until=("park",))
        self.assertEqual(self._recover("v1"), "STATUS SUCCESS v1")

        lines = self._lines()
        self.assertEqual(lines.count("workflow"), 2, lines)  # the run was rerun from START
        self.assertEqual(lines.count("charge:start"), 1, lines)
        self.assertEqual(lines.count("write_file:start"), 1, lines)
        self.assertEqual(lines.count("finished"), 1, lines)

    def test_killed_mid_call_only_the_unfinished_call_runs_again(self):
        # The calls run side by side: kill once the first has finished and the second is mid-call.
        # A call's result is recorded after its side effect; killed in between, it rightly runs again.
        self._start_and_kill("v1", "start-slow", until=("charge:done", "write_file:start"), recorded=("tool_call:charge",))
        self.assertEqual(self._recover("v1"), "STATUS SUCCESS v1")

        lines = self._lines()
        self.assertEqual(lines.count("charge:start"), 1, lines)
        self.assertEqual(lines.count("write_file:start"), 2, lines)
        self.assertEqual(lines.count("write_file:done"), 1, lines)

    def test_a_new_release_adopts_the_run_an_earlier_release_left(self):
        self._start_and_kill("v1", "start", until=("park",))
        self.assertEqual(self._recover("v2"), "STATUS SUCCESS v2")

        lines = self._lines()
        self.assertEqual(lines.count("charge:start"), 1, lines)
        self.assertEqual(lines.count("finished"), 1, lines)

    def test_without_a_pinned_release_a_changed_version_strands_the_run(self):
        self._start_and_kill("v1", "start", until=("park",))
        self.assertEqual(self._recover("-"), "STATUS PENDING v1")
        self.assertNotIn("finished", self._lines())


if __name__ == "__main__":
    unittest.main()
