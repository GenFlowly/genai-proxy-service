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
ELEVEN_MINUTES = 11 * 60


class RecordCase(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.dir = pathlib.Path(directory.name)

    def _child(self, machine: str, release: str, mode: str) -> subprocess.Popen:
        env = {k: v for k, v in os.environ.items() if k not in ("DATABASE_URL", "ENGINE_RELEASE", "FLY_MACHINE_ID")}
        return subprocess.Popen([sys.executable, "-B", str(CHILD), str(self.dir), machine, release, mode],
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

    def _world(self, statement: str, *values) -> list:
        with closing(sqlite3.connect(self.dir / "world.sqlite", timeout=30)) as db, db:
            return db.execute(statement, values).fetchall()

    def _later(self, seconds: float):
        """Moves everything the runs' rows say this far into the past."""
        with closing(sqlite3.connect(self.dir / "dbos.sqlite", timeout=30)) as db, db:
            db.execute("UPDATE workflow_status SET created_at = created_at - ?1, updated_at = updated_at - ?1, completed_at = completed_at - ?1",
                       (int(seconds * 1000),))

    def _ended(self) -> bool:
        with closing(sqlite3.connect(f"file:{self.dir / 'dbos.sqlite'}?mode=ro", uri=True)) as db:
            return db.execute("SELECT status FROM workflow_status WHERE workflow_uuid = ?", (RUN,)).fetchone() == ("SUCCESS",)

    def _killed(self, ended: bool = False, unnoted: bool = False, release: str = "r1") -> dict:
        """A turn whose engine is killed: while the model answers or, `ended`, while its reply waits for the database or,
        `unnoted`, once that has it and before the run's row says so."""
        if ended or unnoted:
            (self.dir / ("away" if ended else "unnoted")).touch()
            (self.dir / "go").touch()
        child = self._child("m1", release, "start")
        try:
            started = json.loads(child.stdout.readline() or "null")
            self.assertIsNotNone(started, "the engine ended early")
            deadline = time.monotonic() + 60
            while ended and not self._ended() or unnoted and not self._world("SELECT 1 FROM log WHERE what = 'usage'"):
                self.assertLess(time.monotonic(), deadline, "the run never ended")
                time.sleep(0.05)
        finally:
            child.send_signal(signal.SIGKILL)
            child.communicate(timeout=10)
        self.assertEqual(len(started["marks"]), 1)
        (self.dir / "go").touch()
        (self.dir / "away").unlink(missing_ok=True)
        (self.dir / "unnoted").unlink(missing_ok=True)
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


class NoRowTest(RecordCase):
    """While the runs' database is away the proxy runs every turn itself, so it must hear in time that the engine doesn't."""

    def test_a_start_without_a_row_is_given_up_in_time_and_runs_no_model_later(self):
        seen = self._run("m1", "r1", "no-rows")
        for answer in (*seen["started"], *seen["at once"]):
            self.assertEqual((answer["status"], answer["code"]), (503, "ENGINE_RUNS_AWAY"))
            self.assertFalse(answer["database"], "it is told while the database is still away")
        self.assertEqual([a["no second ask"] for a in seen["started"]], [False, True])
        self.assertEqual((len(seen["given up in time"]), seen["waited for again"], seen["chats made"]), (2, 0, 0),
                         "a turn refused at once waits for no row and leaves nothing behind")
        self.assertEqual(seen["their rows"], ["never_ran"] * 2)
        self.assertEqual((seen["started again"], seen["asked"]), ([409, 409], [204, 204]))
        self.assertEqual((seen["taken up while they start"], seen["taken up"], seen["models"], seen["replies"], seen["marks"]), (0, 0, [], 0, []))
        self.assertEqual((seen["back"], seen["replies then"]), ([200, 200], ["Hello Ada"]))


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
        self._later(ELEVEN_MINUTES)
        both = [self._child(machine, "r2", "take-up") for machine in ("m2", "m3")]
        seen = [self._result(child) for child in both]
        self.assertEqual(sorted(s["taken"] for s in seen), [0, 1])
        self._saved_once(self._run("m1", "r2", "take-up"), started, taken=0)

    def test_a_machine_that_was_away_for_hours_saves_its_reply_when_it_is_back(self):
        started = self._killed(ended=True)
        self._later(THREE_HOURS)
        self._saved_once(self._run("m1", "r2", "take-up"), started)

    def test_a_reply_that_is_stored_and_was_not_noted_is_only_noted(self):
        started = self._killed(unnoted=True)
        stored = self._world("SELECT item FROM items WHERE tab = 'Message'")
        self._later(ELEVEN_MINUTES)
        self._saved_once(self._run("m2", "r2", "take-up"), started, taken=0)
        self.assertEqual(self._world("SELECT item FROM items WHERE tab = 'Message'"), stored)

    def test_a_reply_some_of_whose_events_are_gone_has_its_whole_text(self):
        started = self._killed(ended=True)
        self._world("DELETE FROM events WHERE seq = 1")
        self._saved_once(self._run("m1", "r2", "take-up"), started)

    def test_a_reply_that_a_machine_took_up_and_died_with_is_counted_logged_and_waited_for_no_longer(self):
        self._killed(ended=True)
        self._later(ELEVEN_MINUTES)
        self.assertTrue(self._run("m2", "r2", "take"))
        self.assertEqual([self._run(m, "r2", "take-up")["row"] for m in ("m1", "m3")], ["due", "due"], "m2 may still be saving it")
        self._later(ELEVEN_MINUTES)
        seen = self._run("m3", "r2", "take-up")
        self.assertEqual((seen["taken"], seen["replies"], seen["marks"], seen["row"]), (0, [], [], "lost"))
        self.assertEqual(len([line for line in self.log.splitlines() if RUN in line and "was not saved" in line]), 1)

    def test_a_row_of_another_release_holds_no_other_reply_up(self):
        """Of what a reply is saved by, one row lacks an id; one can't be read; the others lack what a reply can do without."""
        seen = self._run("m1", "r1", "odd-rows")
        self.assertEqual(seen, {"taken": 3, "replies": 3, "rows": ["saved", "saved", "saved", "lost", "due"]})

    def test_a_run_that_names_no_machine_is_ended_and_not_run_again(self):
        self._killed(release="-")
        self._later(3 * 24 * 3600)
        self.assertEqual(self._run("m1", "r2", "nameless"), {"models": [RUN], "status": "CANCELLED", "machine": "local"})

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
        self._later(THREE_HOURS)
        self.assertEqual(self._run("m2", "r2", "take-up")["left"], 0, "it was heard of just now: it waited for a person's answers")
        self._world("UPDATE events SET at = at - ?", THREE_HOURS)
        for machine, release in (("m2", "r2"), ("m1", "-")):
            with self.subTest(machine):
                seen = self._run(machine, release, "take-up")
                self.assertEqual((seen["taken"], seen["left"], seen["replies"]), (0, 1, []))
                self.assertIn(RUN, next(line for line in self.log.splitlines() if "nobody brings to their end" in line))
                self.assertNotIn("Ada", self.log)


if __name__ == "__main__":
    unittest.main()
