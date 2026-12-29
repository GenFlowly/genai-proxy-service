"""
Whose a turn is, on the engine's side (runs.start_run, routes/turns.py): the row of its run says it, for a start and a
withdrawal that meet, and for the reply of a run whose engine was restarted (hosts/cloud/replies_due.py). On a real DBOS
over SQLite, in processes of its own (tests/turn_record_child.py).

Run with `python -m unittest tests.test_turn_record`."""
import json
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

CHILD = pathlib.Path(__file__).resolve().parent / "turn_record_child.py"
RUN = f"eng_cust-1_{1:032x}"
THREE_HOURS = 3 * 3600


class RecordCase(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.dir = pathlib.Path(directory.name)

    def _child(self, machine: str, release: str, mode: str, later: float = 0) -> subprocess.Popen:
        env = {k: v for k, v in os.environ.items() if k not in ("DATABASE_URL", "ENGINE_RELEASE", "FLY_MACHINE_ID")}
        return subprocess.Popen([sys.executable, "-B", str(CHILD), str(self.dir), machine, release, mode, str(later)],
                                env={**env, "PYTHONUNBUFFERED": "1"}, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    def _result(self, child: subprocess.Popen) -> dict:
        try:
            out, err = child.communicate(timeout=300)
        finally:
            child.kill()
        self.assertEqual(child.returncode, 0, err[-3000:])
        self.log = err
        return json.loads(out.strip().splitlines()[-1])

    def _run(self, *args) -> dict:
        return self._result(self._child(*args))

    def _ended(self) -> bool:
        with closing(sqlite3.connect(f"file:{self.dir / 'dbos.sqlite'}?mode=ro", uri=True)) as db:
            return db.execute("SELECT status FROM workflow_status WHERE workflow_uuid = ?", (RUN,)).fetchone() == ("SUCCESS",)

    def _killed(self, ended: bool = False) -> dict:
        """A turn whose engine is killed: while the model answers or, `ended`, while its reply waits for the database."""
        if ended:
            (self.dir / "away").touch()
            (self.dir / "go").touch()
        child = self._child("m1", "r1", "start")
        try:
            started = json.loads(child.stdout.readline() or "null")
            self.assertIsNotNone(started, "the engine ended early")
            deadline = time.monotonic() + 60
            while ended and not self._ended():
                self.assertLess(time.monotonic(), deadline, "the run never ended")
                time.sleep(0.05)
        finally:
            child.send_signal(signal.SIGKILL)
            child.communicate(timeout=10)
        self.assertEqual(len(started["marks"]), 1)
        (self.dir / "go").touch()
        (self.dir / "away").unlink(missing_ok=True)
        return started


class WhoHasTheTurnTest(RecordCase):
    @classmethod
    def setUpClass(cls):
        with tempfile.TemporaryDirectory() as directory:
            case = cls()
            case.dir = pathlib.Path(directory)
            cls.seen = case._run("m1", "r1", "claims")

    def runTest(self):
        """For setUpClass."""

    def test_the_row_of_a_run_has_the_ids_that_its_reply_is_saved_by_and_no_text(self):
        row, ids = self.seen["row"], self.seen["started"]["ids"]
        self.assertEqual((row["reply"], row["keeper"]), ("saved", "m1"))
        self.assertEqual((row["turn"]["conversation_id"], row["turn"]["message_id"], row["turn"]["response_message_id"]),
                         (ids["x-conversation-id"], ids["x-message-id"], ids["x-response-message-id"]))
        self.assertNotIn("Ada", json.dumps(row))
        self.assertEqual(set(row["turn"]), {
            "account_id", "conversation_id", "message_id", "response_message_id", "ai_vendor", "model", "client", "previous_message_id",
            "instruction_id", "instruction_version", "sequence", "test_run", "ai_config", "project_id"})

    def test_a_turn_that_has_started_is_the_engines_with_the_same_ids(self):
        self.assertEqual(self.seen["started"]["status"], 200)
        self.assertEqual(self.seen["asked after"], {"status": 200, "ids": self.seen["started"]["ids"], "text": ""})
        self.assertEqual(self.seen["asked again to start"]["status"], 409)

    def test_a_turn_that_was_taken_back_never_starts(self):
        self.assertEqual([self.seen[k]["status"] for k in ("asked before", "started after", "asked twice")], [204, 409, 204])

    def test_a_run_that_the_server_starts_for_a_turn_of_its_own_is_one_run_under_its_id_too(self):
        """Asked for twice it starts once; taken back it never starts; another account's answers as one that nobody ran, and stays as it is."""
        self.assertEqual(self.seen["server's"], [200, 200, 200, 204, 409, 200])
        self.assertEqual(self.seen["another's"], [{"status": 204, "ids": {}, "text": ""}] * 2)
        self.assertEqual(self.seen["server's models"], [1, 0])

    def test_of_a_start_and_a_withdrawal_that_meet_one_gets_the_turn(self):
        self.assertEqual({tuple(m) for m in self.seen["meets"]}, {(200, 200, 1), (409, 204, 0)})

    def test_a_run_of_another_account_answers_as_one_that_does_not_exist_and_stays_as_it_is(self):
        self.assertEqual({k: (a["status"], a["text"]) for k, a in self.seen["refused"].items()},
                         {k: (404, '{"code":"GENERATION_RUN_NOT_FOUND"}') for k in self.seen["refused"]})
        self.assertEqual(set(self.seen["refused to start"].values()), {400})
        self.assertEqual(self.seen["not taken by it"], 200)

    def test_a_start_whose_answer_got_lost_is_found_and_its_reply_saved(self):
        self.assertEqual((self.seen["start lost"], self.seen["asked about it"]["status"]), (500, 200))
        self.assertEqual(self.seen["its reply"], ["Hello Ada"])

    def test_a_start_that_waits_for_the_database_until_after_the_turn_was_taken_back_runs_no_model(self):
        self.assertEqual((self.seen["asked during a start"], self.seen["started late"]), (204, [409, 0]))

    def test_a_turn_that_started_and_was_not_answered_is_found_and_its_reply_saved(self):
        self.assertEqual((self.seen["started, not answered"], self.seen["asked about its answer"]), (500, [200, ["Hello Ada"]]))

    def test_a_run_that_never_started_leaves_nothing_behind(self):
        self.assertEqual((self.seen["not started"], self.seen["asked about that"]), (500, 204))
        self.assertEqual((self.seen["marks"], self.seen["rows"]), ([], ["-", "saved"]))


class RestartTest(RecordCase):
    def _saved_once(self, seen: dict, started: dict, taken: int = 1):
        self.assertEqual((seen["taken"], seen["again"]), (taken, 0), self.log[-2000:])
        self.assertEqual([(r["messageId"], r["text"]) for r in seen["replies"]], [(started["reply"], "Hello Ada")])
        self.assertEqual((seen["stored"], seen["usage"], seen["marks"], seen["row"]), ([started["reply"]], ["1"], [], "saved"))

    def test_a_reply_that_a_deploy_cut_off_is_saved_once(self):
        started = self._killed()
        seen = self._run("m1", "r2", "take-up")
        self._saved_once(seen, started)
        self.assertEqual(len(seen["models"]), 2, "DBOS runs it again")

    def test_a_reply_that_waited_for_the_database_is_saved_once_with_the_time_its_run_ended(self):
        started, before = self._killed(ended=True), time.time()
        seen = self._run("m1", "r2", "take-up")
        self._saved_once(seen, started)
        self.assertEqual(len(seen["models"]), 1)
        self.assertLess(seen["replies"][0]["createdAt"], time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(before + 1)))

    def test_a_machine_that_stays_away_leaves_its_ended_runs_to_one_of_the_others(self):
        started = self._killed(ended=True)
        self.assertEqual(self._run("m2", "r2", "take-up")["taken"], 0, "it may come back")
        both = [self._child(machine, "r2", "take-up", 700) for machine in ("m2", "m3")]
        seen = [self._result(child) for child in both]
        self.assertEqual(sorted(s["taken"] for s in seen), [0, 1])
        self._saved_once(self._run("m1", "r2", "take-up"), started, taken=0)

    def test_a_reply_that_comes_after_its_chat_was_deleted_leaves_only_its_cost(self):
        for ended in (False, True):
            with self.subTest(ended=ended):
                self.setUp()
                self._killed(ended)
                with closing(sqlite3.connect(self.dir / "world.sqlite")) as world, world:
                    world.execute("DELETE FROM items WHERE tab IN ('Conversation', 'Message')")
                seen = self._run("m1", "r2", "take-up")
                self.assertEqual((seen["taken"], seen["replies"], seen["usage"], seen["row"]), (1, [], ["1"], "saved"))

    def test_a_run_that_nobody_brings_to_its_end_is_counted_and_logged_without_its_text(self):
        self._killed()
        self.assertEqual(self._run("m2", "r2", "take-up")["left"], 0, "its machine may come back")
        for machine, release, later in (("m2", "r2", THREE_HOURS), ("m1", "-", 0)):
            with self.subTest(machine):
                seen = self._run(machine, release, "take-up", later)
                self.assertEqual((seen["taken"], seen["left"], seen["replies"]), (0, 1, []))
                self.assertIn(RUN, next(line for line in self.log.splitlines() if "nobody brings to their end" in line))
                self.assertNotIn("Ada", self.log)


if __name__ == "__main__":
    unittest.main()
