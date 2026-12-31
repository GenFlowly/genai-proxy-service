"""Search in a real sidecar with granite (UA-620): a Chat turn's messages,
instructions written before the start, and agent-data turns and notes sent
by Electron are found by words and by meaning through the proxy's routes and
/engine/search. Skipped without ENGINE_TEST_MODELS_DIR."""
import json
import os
import time
import unittest

from hosts.mac import db
from hosts.mac.tests.harness import IDENTITY, MODELS_DIR, FakeHost, Script, Sidecar, cleanup, short_dir, stream_turn


def _seed(data_dir: str) -> None:
    """Instructions in the store before the sidecar starts: the boot pass indexes them."""
    os.makedirs(data_dir, mode=0o700, exist_ok=True)
    path = os.path.join(data_dir, "engine.sqlite")
    db.migrate(path)
    conn = db.connect(path)
    for iid, name, text in (("I1", "Pirate voice", "Answer like a pirate captain, with nautical slang."),
                            ("I2", "Release notes", "Write release notes in plain words for customers."),
                            ("I3", "Code reviewer", "Review the diff for correctness bugs and missing tests.")):
        conn.execute("INSERT INTO items (account_id, tbl, pk, body) VALUES ('local', 'Instructions', ?, ?)",
                     (f"{iid}#1", json.dumps({"instructionKey": f"{iid}#1", "instructionId": iid, "version": 1,
                                              "name": name, "instructions": text, "customerId": "local"})))
    conn.close()


@unittest.skipUnless(MODELS_DIR, "needs ENGINE_TEST_MODELS_DIR with granite")
class SearchLiveTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.base = short_dir("srl")
        cls.sidecar = Sidecar(cls.base, models_dir=MODELS_DIR)
        _seed(cls.sidecar.data_dir)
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

    def settled(self, timeout=60):
        deadline = time.time() + timeout
        while time.time() < deadline:
            status = self.sidecar.get("/engine/search/status").json()
            if status["model"] and status["model"]["ready"] and status["chunks"]["total"] and \
                    status["chunks"]["indexed"] == status["chunks"]["total"]:
                return status
            time.sleep(0.1)
        self.fail(f"the index never settled: {status}")

    def test_everything_is_found_by_meaning_and_by_words(self):
        deadline = time.time() + 60
        while not self.sidecar.get("/engine/health").json()["modelLoaded"] and time.time() < deadline:
            time.sleep(0.1)
        self.script.answers["Which ferry goes to the islands"] = "The morning ferry leaves the harbour at seven."
        body = {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-test"},
                "prompt": {"instructionId": "", "instructionVersion": "", "prompt": "Which ferry goes to the islands?"},
                "selectedResponseId": "", "conversationId": "", "client": "mac", "generationId": "gen-s1"}
        response, _ = stream_turn(self.sidecar, body)
        conversation = response.headers["x-conversation-id"]
        docs = {"kind": "turn", "documents": [
            {"conversationId": "imp-1", "seq": 1, "text": "Refactor the useVersionedDraft hook to drop the stale cache",
             "workspaceId": "ws-a", "vendor": "claude", "createdAt": "2026-12-01T10:00:00Z", "rev": "r1"},
            {"conversationId": "imp-1", "seq": 2, "text": "Bake sourdough bread with a long cold proof",
             "workspaceId": "ws-b", "vendor": "codex", "createdAt": "2026-12-02T10:00:00Z", "rev": "r2"}]}
        self.assertEqual(self.sidecar.post("/engine/search/documents", json=docs).json()["changed"], 2)
        self.assertEqual(self.sidecar.post("/engine/search/documents", json=docs).json()["skipped"], 2)
        note = {"kind": "note", "documents": [{"path": "global/memory/boats.md", "text": "# Boats\n\nI sail a small dinghy.",
                                               "workspaceId": "global", "vendor": "unbiase", "title": "Boats", "rev": "10:1"}]}
        self.sidecar.post("/engine/search/documents", json=note)
        status = self.settled()
        self.assertEqual(status["model"]["id"], "granite-embedding-small-english-r2")

        started = time.perf_counter()
        found = self.get("/api/v1/instructions/search", q="pirate")["instructions"]
        picker_ms = (time.perf_counter() - started) * 1000
        self.assertEqual(found[0]["instructionId"], "I1")
        by_meaning = self.get("/api/v1/instructions/search", q="check my pull request")["instructions"]
        self.assertEqual(by_meaning[0]["instructionId"], "I3")
        self.assertEqual(len(self.get("/api/v1/instructions/search", q="")["instructions"]), 3)
        print(f"\n  instruction picker: {picker_ms:.1f} ms")

        results = self.get("/api/v1/search", q="boat to the islands", types="conversation,notes")["results"]
        self.assertEqual(results[0]["key"], conversation)
        self.assertEqual(results[0]["match"], "semantic")
        self.assertNotIn("notes", [r["type"] for r in results])
        self.assertEqual(self.get("/api/v1/search", q="boat", types="notes")["results"], [])
        of_the_folder = self.sidecar.post("/engine/search/query", json={"q": "small dinghy", "kinds": ["note"]}).json()
        self.assertEqual(of_the_folder["hits"][0]["sourceId"], "global/memory/boats.md")
        self.assertEqual(self.get("/api/v1/search", q="ferry", space="build", types="conversation")["results"], [])

        recall = self.sidecar.post("/engine/search/query", json={"q": "VersionedDraft", "kinds": ["turn"],
                                                                 "workspaceIds": ["ws-a"], "limit": 5}).json()
        self.assertEqual([(h["sourceId"], h["sourceRef"]) for h in recall["hits"]], [("imp-1", "1")])
        bread = self.sidecar.post("/engine/search/query", json={"q": "baking a loaf", "workspaceIds": ["ws-b"]}).json()
        self.assertEqual(bread["mode"], "semantic")
        self.assertEqual(bread["hits"][0]["sourceRef"], "2")
        self.assertEqual(self.sidecar.post("/engine/search/keep", json={"kind": "turn", "ids": ["imp-1:1"]}).json(),
                         {"removed": 1})
        revs = self.sidecar.get("/engine/search/revs", params={"kind": "turn"}).json()["revs"]
        self.assertEqual(revs, {"turn:imp-1:1": "r1"})

    def test_a_pause_is_reported_and_lifted(self):
        status = self.sidecar.post("/engine/search/pause", json={"reasons": ["battery", "job"]}).json()
        self.assertEqual(status["pausedBy"], ["battery", "job"])
        self.assertEqual(self.sidecar.post("/engine/search/pause", json={"reasons": []}).json()["pausedBy"], [])
        self.assertEqual(self.sidecar.post("/engine/search/pause", json={"reasons": ["nap"]}).status_code, 400)

    def test_refusals_and_unknown_routes(self):
        response = self.sidecar.get("/api/v1/search", params={"q": " "}, headers={"X-Identity": IDENTITY})
        self.assertEqual((response.status_code, response.json()["code"]), (400, "MISSING_PARAMETER"))
        response = self.sidecar.get("/api/v1/search", params={"q": "x", "space": "moon"}, headers={"X-Identity": IDENTITY})
        self.assertEqual(response.json()["code"], "SPACE_INVALID")
        response = self.sidecar.get("/api/v1/parts/search", params={"scope": "nope"}, headers={"X-Identity": IDENTITY})
        self.assertEqual(response.json()["code"], "PART_SCOPE_UNKNOWN")
        self.assertEqual(self.sidecar.get("/api/v1/search", params={"q": "x"}).json()["code"], "ENGINE_IDENTITY_MISSING")
        response = self.sidecar.get("/api/v1/nothing-here", headers={"X-Identity": IDENTITY})
        self.assertEqual((response.status_code, response.json()["code"]), (404, "ENGINE_ROUTE_UNKNOWN"))


if __name__ == "__main__":
    unittest.main()
