"""Memory in a real sidecar (UA-619): a Chat turn and a Build turn as This Mac
each teach a fact through the gateway with the turn's model, the /memories
routes list them, and a later turn gets them in its prompt. Skipped without
ENGINE_TEST_MODELS_DIR, as test_search_live is."""
import json
import time
import unittest
from urllib.parse import quote

from hosts.mac.tests.harness import IDENTITY, MODELS_DIR, FakeHost, Script, Sidecar, cleanup, short_dir, stream_turn

EXTRACTION = "Existing memories (JSON array"


def _system_of(call: dict) -> str:
    return "\n".join(m.get("content") if isinstance(m.get("content"), str) else json.dumps(m.get("content"))
                     for m in call["messages"] if m.get("role") == "system")


@unittest.skipUnless(MODELS_DIR, "needs ENGINE_TEST_MODELS_DIR with granite")
class MemoryLiveTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.base = short_dir("mml")
        cls.sidecar = Sidecar(cls.base, models_dir=MODELS_DIR, env={"MEMORY_FLUSH_DELAY_SEC": "0.5"})
        cls.script = Script()
        cls.host = FakeHost(cls.sidecar.host_socket, cls.sidecar.token, cls.script).start()
        cls.health = cls.sidecar.start()

    @classmethod
    def tearDownClass(cls):
        cls.sidecar.stop()
        cls.host.stop()
        cleanup(cls.base)

    def get(self, path, **params):
        response = self.sidecar.get(path, params=params, headers={"X-Identity": IDENTITY})
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def turn(self, prompt, conversation="", **extra):
        body = {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-test"},
                "prompt": {"instructionId": "", "instructionVersion": "", "prompt": prompt},
                "selectedResponseId": "", "conversationId": conversation, "client": "mac",
                "generationId": f"gen-{time.time_ns()}", **extra}
        response, frames = stream_turn(self.sidecar, body)
        self.assertEqual(frames[-1].get("status"), "ok", frames[-3:])
        return response.headers["x-conversation-id"], response.headers["x-response-message-id"]

    def facts_of(self, conversation, reply, timeout=30):
        deadline = time.time() + timeout
        while time.time() < deadline:
            facts = self.get("/api/v1/conversation/learned-facts", conversationId=conversation, messageId=reply)
            if facts["status"] == "done":
                return facts["facts"]
            time.sleep(0.1)
        self.fail("no learned facts")

    def test_chat_and_build_turns_teach_facts_that_a_later_turn_recalls(self):
        self.script.answers["I moved to Porto"] = "Welcome to Porto."
        self.script.answers[EXTRACTION] = json.dumps({"operations": [
            {"op": "ADD", "text": "Lives in Porto.", "kind": "CORE", "category": "profile",
             "reason": "States where they live", "messageIndex": 1}]})
        chat, reply = self.turn("I moved to Porto last month.")
        self.assertEqual([f["text"] for f in self.facts_of(chat, reply)], ["Lives in Porto."], self.sidecar.logs()[-6000:])
        extraction = next(c for c in self.script.calls if c["prompt"].startswith(EXTRACTION))
        self.assertEqual(extraction["auth"], "Bearer gateway")
        self.assertIn("[1] User: I moved to Porto last month.", extraction["prompt"])

        self.script.answers["The build uses pnpm"] = "Noted."
        self.script.answers[EXTRACTION] = json.dumps({"operations": [
            {"op": "ADD", "text": "Builds the app with pnpm.", "kind": "EPISODIC", "category": "work",
             "reason": "States their tooling", "messageIndex": 1}]})
        build, build_reply = self.turn("The build uses pnpm, not npm.", space="build")
        self.assertEqual([f["text"] for f in self.facts_of(build, build_reply)], ["Builds the app with pnpm."])

        memories = self.get("/api/v1/memories")["memories"]
        self.assertEqual(sorted(m["text"] for m in memories), ["Builds the app with pnpm.", "Lives in Porto."])
        porto = next(m for m in memories if m["text"] == "Lives in Porto.")
        detail = self.get(f"/api/v1/memories/{quote(porto['memoryId'], safe='')}")
        self.assertEqual(detail["changes"][0]["type"], "LEARNED")
        self.assertEqual(detail["changes"][0]["youSaid"], "I moved to Porto last month.")

        self.script.answers["Where should I eat tonight"] = "Try a francesinha."
        self.script.answers[EXTRACTION] = json.dumps({"operations": []})
        later, _ = self.turn("Where should I eat tonight?")
        # The title and the extraction quote the question too, and may come before or after the answer's call.
        call = next(c for c in self.script.calls if "Where should I eat tonight" in c["prompt"]
                    and not c["prompt"].startswith((EXTRACTION, "Title for this conversation")))
        self.assertIn("Lives in Porto.", _system_of(call) + json.dumps(call["messages"]))
        deadline = time.time() + 30
        while time.time() < deadline and not self.get(f"/api/v1/memories/{quote(porto['memoryId'], safe='')}/usage")["items"]:
            time.sleep(0.1)
        usage = self.get(f"/api/v1/memories/{quote(porto['memoryId'], safe='')}/usage")
        self.assertEqual(usage["items"][0]["conversationId"], later)
        self.assertEqual(usage["items"][0]["how"], "core")

        edited = self.sidecar.client().put(f"/api/v1/memories/{quote(porto['memoryId'], safe='')}", headers={"X-Identity": IDENTITY},
                                           json={"text": "Lives in Porto, Portugal.", "baseVersion": porto["version"]})
        self.assertEqual(edited.json()["memory"]["version"], 2)
        stale = self.sidecar.client().put(f"/api/v1/memories/{quote(porto['memoryId'], safe='')}", headers={"X-Identity": IDENTITY},
                                          json={"text": "x", "baseVersion": 1})
        self.assertEqual((stale.status_code, stale.json()["code"]), (409, "MEMORY_VERSION_CONFLICT"))
        deadline = time.time() + 30
        while time.time() < deadline:
            chunks = self.sidecar.get("/engine/search/status").json()["chunks"]
            if chunks["indexed"] == chunks["total"]:
                break
            time.sleep(0.1)
        found = self.get("/api/v1/search", q="where do I live", types="memory")["results"]
        self.assertIn(porto["memoryId"], [r["key"] for r in found])


if __name__ == "__main__":
    unittest.main()
