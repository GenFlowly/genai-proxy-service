"""A Mac's data folder as each published engine left it, gone on with by this one: an app
update starts it on whatever was waiting or cut off (earlier_engine.py writes the folders).

A run of this engine's RUNS_FORMAT goes on with the person's answer. One of another format,
or one no replay can pass, ends with the engine_updated error. None stays pending."""
import json
import time
import unittest

from hosts.mac import engine_version
from hosts.mac.tests import earlier_engine as earlier
from hosts.mac.tests.harness import IDENTITY
from ports.durability import RUNS_FORMAT


class _EarlierEngine:
    version = ""
    runs_format = 0

    @classmethod
    def setUpClass(cls):
        if engine_version() == cls.version:
            raise unittest.SkipTest("an engine takes its own version's runs back without adopting them")
        cls.folder = folder = earlier.Folder()
        cls.addClassCleanup(folder.close)
        earlier.load(cls.version, folder.sidecar.data_dir)
        kinds = [*earlier.WAITING, *earlier.CUT_OFF, earlier.CODING_APPROVAL, earlier.PAST_CODING]
        cls.left = {kind: next((row["event"] for row in reversed(folder.events(kind)) if "awaiting_input" in row["event"]), None)
                    for kind in kinds}
        last = {kind: folder.events(kind)[-1]["seq"] for kind in kinds}
        folder.sidecar.start()
        answers = {kind: answer for kind, (_, _, answer, _) in {**earlier.WAITING, **earlier.CUT_OFF}.items() if answer}
        # A replay asks each answered question again on its way to the one the run waits on.
        cls.asked = {kind: folder.wait(kind, lambda row: row["terminal"] or "awaiting_input" in row["event"]
                                       and cls.left[kind] in (None, row["event"]), after=last[kind]) for kind in answers}
        cls.calls_before_answers = [c["prompt"] for c in folder.script.calls]
        cls.resumed = {kind: folder.resume(kind, answer) for kind, answer in answers.items()}
        cls.ends = {kind: (folder.wait(kind, lambda row: row["terminal"]) or {}).get("event") for kind in kinds}
        deadline = time.time() + 30
        while time.time() < deadline and cls._pending():
            time.sleep(0.1)

    @classmethod
    def _pending(cls) -> list:
        return [*cls.folder.rows("SELECT workflow_uuid, name, status FROM workflow_status WHERE status IN ('PENDING', 'ENQUEUED')"
                                 " AND name = 'agent_run'"),
                *(row for row in cls.folder.rows("SELECT body FROM items WHERE tbl = 'Conversation'")
                  if json.loads(row["body"]).get("pendingRuns"))]

    def goes_on(self) -> None:
        if self.runs_format != RUNS_FORMAT:
            self.skipTest("this engine's runs have another format")

    def reply(self, kind: str) -> dict:
        row = self.folder.rows("SELECT m.body FROM runs r JOIN items m ON m.tbl = 'Message' AND m.pk = r.response_message_id"
                               " WHERE r.generation_id = ?", kind)
        return json.loads(row[0]["body"]) if row else {}

    def assert_updated(self, kind: str) -> None:
        self.assertEqual((self.ends[kind]["status"], self.ends[kind]["error_type"]), ("error", "engine_updated"), kind)
        self.assertIn("Send the message again", self.reply(kind)["errorJson"], kind)

    def test_a_waiting_run_asks_the_same_again_and_goes_on_with_the_answer(self):
        self.goes_on()
        for kind, (_, _, _, reply) in earlier.WAITING.items():
            with self.subTest(kind):
                self.assertEqual((self.asked[kind] or {}).get("event"), self.left[kind])
                self.assertEqual(self.resumed[kind], {"resumed": True})
                self.assertEqual((self.ends[kind]["status"], self.ends[kind]["generated_response"]), ("completed", reply))
                self.assertEqual(self.reply(kind)["text"], reply)

    def test_a_run_cut_off_in_a_step_goes_on_from_it(self):
        self.goes_on()
        for kind, (_, _, _, reply) in earlier.CUT_OFF.items():
            with self.subTest(kind):
                self.assertEqual((self.ends[kind]["status"], self.ends[kind]["generated_response"]), ("completed", reply))
                self.assertEqual(self.reply(kind)["text"], reply)

    def test_no_finished_step_is_done_again(self):
        self.goes_on()
        for prefix in ("READ", "LOOK", "EMAIL"):
            self.assertEqual([p for p in self.calls_before_answers if p.strip().startswith(prefix)], [])
        self.assertEqual(self.folder.script.searches, [])
        self.assertEqual([call["arguments"]["path"] for call in self.folder.script.mcp_calls], ["README.md"])
        self.assertEqual(self.folder.script.jobs, {})

    def test_the_model_is_sent_each_tool_result_once(self):
        self.goes_on()
        [call] = self.folder.calls("LOOK")
        self.assertEqual([m["tool_call_id"] for m in call["messages"] if m["role"] == "tool"], ["call_s", "call_f", "call_q"])

    def test_a_coding_agent_the_app_no_longer_runs_ends_its_run_with_the_reason(self):
        self.goes_on()
        # Its wait for the job is over too once the folder is older than the step's time limit; either may come first.
        self.assertIn(self.ends[earlier.CODING_APPROVAL]["code"], ("CODING_AGENT_DISCONNECTED", "CODING_AGENT_TIME_LIMIT"))
        self.assertTrue(self.reply(earlier.CODING_APPROVAL)["errorJson"])

    def test_a_run_of_another_format_ends_saying_the_app_was_updated(self):
        if self.runs_format == RUNS_FORMAT:
            self.skipTest("this engine's runs have the same format")
        for kind in self.ends:
            with self.subTest(kind):
                self.assert_updated(kind)

    def test_nothing_stays_pending_and_every_conversation_is_whole_and_usable(self):
        self.assertEqual(self._pending(), [])
        self.assertEqual(self.folder.sidecar.get("/engine/health").json()["pendingRuns"], 0)
        asked = {earlier.FINISHED: "Name a colour", **{k: v[0] for k, v in {**earlier.WAITING, **earlier.CUT_OFF}.items()}}
        messages = [json.loads(row["body"]) for row in self.folder.rows("SELECT body FROM items WHERE tbl = 'Message'")]
        for kind, prompt in asked.items():
            with self.subTest(kind):
                [conversation] = [message["conversationId"] for message in messages if message["text"] == prompt]
                with self.folder.sidecar.client() as c:
                    chat = c.get(f"/api/v1/chat?conversationId={conversation}", headers={"X-Identity": IDENTITY}).json()
                [turn] = chat["promptAndResponseList"]
                self.assertEqual(turn["prompt"]["prompt"], prompt)
                self.assertEqual(len(turn["responses"]), 1)
                self.assertIsNone(chat.get("pendingRunId"))

    def test_search_finds_what_was_said_before(self):
        deadline, found = time.time() + 30, []
        while time.time() < deadline and not found:
            with self.folder.sidecar.client() as c:
                found = c.get("/api/v1/search?q=colour&types=conversation", headers={"X-Identity": IDENTITY}).json()["results"]
            time.sleep(0.2)
        self.assertEqual(len(found), 1)
        self.assertIn("Name a colour", found[0]["snippet"])

    def test_nothing_of_an_index_of_its_own_is_left(self):
        names = {row["name"] for row in self.folder.rows("SELECT name FROM sqlite_master")}
        self.assertEqual({name for name in names if name.startswith(("search_", "vec_", "vector_"))}, set())


class Engine011Test(_EarlierEngine, unittest.TestCase):
    version = "0.1.1"
    runs_format = 1

    def test_a_run_past_its_coding_step_ends_saying_the_app_was_updated(self):
        self.assert_updated(earlier.PAST_CODING)


if __name__ == "__main__":
    unittest.main()
