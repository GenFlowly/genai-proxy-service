"""Try it through the real sidecar (P-UA-44): a run of an agent from the editor
runs the person's draft when there is one, and is kept with the agent once it
ends, in the proxy's SavedTestRun shape."""
import json
import sqlite3
import time
from urllib.parse import quote

from hosts.mac.tests.harness import IDENTITY, frames_of
from hosts.mac.tests.test_durability import _Durable

GRAPH = "GRanswer"


def _answer_graph(template: str) -> dict:
    node = {"nodeId": "final", "nodeType": "RESPONSE_GENERATOR", "name": "Answer", "config": json.dumps(
        {"input_template": template, "output_key": "generated_response", "is_streaming": True,
         "include_conversation_history": False})}
    return {"graphId": GRAPH, "customerId": "local", "name": "Answer", "isDefault": False, "entryPoint": "final",
            "maxIterations": 10, "nodes": [node], "edges": json.dumps({"edges": [{"from": "final", "to": "__end__"}]}),
            "latestVersion": 2}


class TryItTest(_Durable):
    def setUp(self):
        super().setUp()
        conn = sqlite3.connect(f"{self.sidecar.data_dir}/engine.sqlite", timeout=30)
        conn.execute("INSERT OR REPLACE INTO items (account_id, tbl, pk, body) VALUES ('local', 'CustomerGraphs', ?, ?)",
                     (GRAPH, json.dumps(_answer_graph("FINAL {original_query}"))))
        conn.commit()
        conn.close()

    def try_it(self, prompt: str) -> list[dict]:
        body = {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-test"}, "prompt": {"prompt": prompt}, "client": "mac"}
        with self.sidecar.client(timeout=60) as c:
            response = c.post(f"/api/v1/agents/{GRAPH}/test-runs", json=body, headers={"X-Identity": IDENTITY})
        self.assertEqual(response.status_code, 200)
        return frames_of(response.text)

    def kept(self, count: int, timeout: float = 20.0) -> list[dict]:
        deadline = time.time() + timeout
        while time.time() < deadline:
            runs = self.sidecar.get(f"/api/v1/agents/{GRAPH}/test-runs", headers={"X-Identity": IDENTITY}).json()["runs"]
            if len(runs) >= count:
                return runs
            time.sleep(0.1)
        raise AssertionError(f"{count} kept runs not seen: {runs}")

    def test_a_finished_try_it_run_is_kept_with_the_agent_in_the_proxys_shape(self):
        self.script.answers["FINAL"] = "the published answer"
        frames = self.try_it("Where to?")
        self.assertEqual(frames[-1]["status"], "ok")
        self.assertEqual("".join(f["v"] for f in frames if f["t"] == "c"), "the published answer")

        [run] = self.kept(1)
        self.assertEqual((run["graphId"], run["question"], run["version"], run["draft"], run["vendor"], run["model"],
                          run["status"]), (GRAPH, "Where to?", 2, False, "OPENAI", "gpt-test", "done"))
        self.assertRegex(run["id"], r"^\d{4}-\d{2}-\d{2}T.*#run_[0-9a-f]+$")
        self.assertEqual(run["startedAt"], run["id"].split("#")[0])
        self.assertIsInstance(run["durationMs"], int)
        self.assertEqual(set(run), {"id", "graphId", "question", "version", "draft", "vendor", "model", "startedAt",
                                    "durationMs", "status", "inputTokens", "outputTokens", "costUsd"})
        detail = self.sidecar.get(f"/api/v1/agents/{GRAPH}/test-runs/{quote(run['id'], safe='')}", headers={"X-Identity": IDENTITY}).json()
        self.assertEqual(detail["run"], run)
        self.assertEqual(detail["response"], "the published answer")
        self.assertEqual(detail["activity"][-1]["type"], "turn.end")
        self.assertIsNone(detail["error"])
        self.assertEqual(self.sidecar.get("/api/v1/conversations?space=chat", headers={"X-Identity": IDENTITY}).json()
                         ["conversations"], [])

    def test_with_a_draft_the_run_runs_it_and_says_so(self):
        self.script.answers["FINAL"] = "the published answer"
        self.script.answers["DRAFT"] = "the draft's answer"
        draft = _answer_graph("DRAFT {original_query}")
        snapshot = {"name": "Answer (draft)", "category": None, "maxIterations": 10, "inputName": None,
                    "entryPoint": "final", "edges": draft["edges"], "nodes": draft["nodes"], "layout": None}
        row = {"versionKey": f"agents#{GRAPH}#DRAFT", "entityKey": f"agents#{GRAPH}", "type": "agents", "entityId": GRAPH,
               "authorId": "local", "baseVersion": 2, "rev": 1, "updatedAt": "2026-12-24T00:00:00Z",
               "snapshot": json.dumps(snapshot), "customerId": "local"}
        conn = sqlite3.connect(f"{self.sidecar.data_dir}/engine.sqlite", timeout=30)
        conn.execute("INSERT INTO items (account_id, tbl, pk, body) VALUES ('local', 'EntityVersions', ?, ?)",
                     (row["versionKey"], json.dumps(row)))
        conn.commit()
        conn.close()

        frames = self.try_it("Where to?")
        self.assertEqual("".join(f["v"] for f in frames if f["t"] == "c"), "the draft's answer")
        [run] = self.kept(1)
        self.assertEqual((run["version"], run["draft"], run["status"]), (2, True, "done"))
        detail = self.sidecar.get(f"/api/v1/agents/{GRAPH}/test-runs/{quote(run['id'], safe='')}", headers={"X-Identity": IDENTITY}).json()
        self.assertEqual(detail["response"], "the draft's answer")
        with self.sidecar.client() as c:
            gone = c.delete(f"/api/v1/agents/{GRAPH}/test-runs/{quote(run['id'], safe='')}", headers={"X-Identity": IDENTITY})
        self.assertIn(gone.status_code, (200, 204))
        self.assertEqual(self.sidecar.get(f"/api/v1/agents/{GRAPH}/test-runs", headers={"X-Identity": IDENTITY}).json(),
                         {"runs": []})
