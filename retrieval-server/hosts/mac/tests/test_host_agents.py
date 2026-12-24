"""A Code agent Electron holds (one the Build store keeps, UA-614; the bundled
ones are the engine's own reference data now) runs in the sidecar's graph:
read from the host socket under the run's partition, its coding step
a job for Electron's runner with the folder the composer picked and the
conversation the level is saved for."""
import json
import unittest

from hosts.mac.tests.harness import IDENTITY
from hosts.mac.tests.test_durability import _Durable

HELD = "GRAPH-held-codex"


def _held() -> dict:
    return {
        "graph": {"graphId": HELD, "customerId": "local", "name": "Codex", "isDefault": False, "entryPoint": "code",
                  "maxIterations": 1, "edges": json.dumps({"edges": [{"from": "code", "to": "__end__"}]}),
                  "isSystem": False, "category": "CODE"},
        "nodes": [{"nodeId": "code", "nodeType": "CODING_AGENT", "name": "Codex", "config": json.dumps(
            {"agent": "codex", "workspace": "{workspace}", "input_template": "{original_query}",
             "output_key": "coding_result"})}],
    }


class HostAgentTest(_Durable):
    def test_an_agent_the_host_holds_runs_with_the_turns_folder_and_conversation(self):
        self.script.agents[HELD] = _held()
        self.script.coding["default"] = [
            ("event", {"type": "message", "text": "Working."}, 0.1),
            ("finish", {"result": {"finalAnswer": "Done the work.", "exitStatus": 0, "filesChanged": []}}, 0.1),
        ]
        body = {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-test"}, "prompt": {"prompt": "Fix the build"},
                "conversationId": "", "client": "REACT_APP", "agentId": HELD, "workspace": " /Users/me/site ",
                "projectId": "p-1"}
        with self.sidecar.client(timeout=60) as c:
            with c.stream("POST", "/api/v1/generate-text-stream", json=body, headers={"X-Identity": IDENTITY}) as r:
                self.assertEqual(r.status_code, 200)
                conversation_id = r.headers["x-conversation-id"]
                frames = [json.loads(line) for line in r.iter_lines() if line.strip()]
        self.assertEqual(frames[-1]["t"], "done")
        self.assertEqual(frames[-1]["status"], "ok")
        self.assertIn("Done the work.", "".join(f.get("v", "") for f in frames if f["t"] == "c"))
        [job] = self.script.jobs.values()
        self.assertEqual(job["_partition"], "local")
        self.assertEqual(job["settings"]["workspace"], "{workspace}")
        self.assertEqual(job["settings"]["agent"], "codex")
        self.assertEqual(job["prompt"], "Fix the build")
        self.assertEqual({k: job["preferences"].get(k) for k in ("conversationId", "projectId", "agentId", "workspace")},
                         {"conversationId": conversation_id, "projectId": "p-1", "agentId": HELD,
                          "workspace": "/Users/me/site"})
        self.assertIn("local", self.script.partitions)

    def test_an_agent_neither_the_store_nor_the_host_has_fails_the_turn(self):
        with self.sidecar.client(timeout=60) as c:
            with c.stream("POST", "/api/v1/generate-text-stream", headers={"X-Identity": IDENTITY}, json={
                    "aiConfig": {"aiVendor": "OPENAI", "model": "gpt-test"}, "prompt": {"prompt": "hi"},
                    "conversationId": "", "client": "REACT_APP", "agentId": "bundled:nope"}) as r:
                frames = [json.loads(line) for line in r.iter_lines() if line.strip()]
        self.assertEqual(frames[-1]["t"], "done")
        self.assertEqual(frames[-1]["status"], "error")
        self.assertEqual(self.script.jobs, {})


if __name__ == "__main__":
    unittest.main()


class HeldAgentEditedInPlaceTest(unittest.TestCase):
    """A Code agent edited in the Build store keeps its version: the compiled
    graph is built again from the new steps, never served from the cache."""

    def test_an_edit_that_keeps_the_version_builds_again(self):
        from unittest import mock

        from graph import dynamic_graph

        held = _held()
        edited = json.loads(json.dumps(held))
        edited["nodes"][0]["config"] = json.dumps({**json.loads(held["nodes"][0]["config"]), "agent": "claude-code"})
        built = []

        def build(record, nodes, *rest):
            built.append(json.loads(nodes[0]["config"])["agent"])
            return object(), 1

        with mock.patch.object(dynamic_graph, "build_graph_for_customer", build), \
                mock.patch.object(dynamic_graph, "build_durable_graph_for_customer", build):
            for get in (dynamic_graph.get_or_build_graph,
                        lambda c, g, n: dynamic_graph.get_or_build_durable_graph(c, g, n, None)):
                dynamic_graph.invalidate_graph_cache("local")
                get("local", held["graph"], held["nodes"])
                get("local", held["graph"], held["nodes"])
                get("local", edited["graph"], edited["nodes"])
        self.assertEqual(built, ["codex", "claude-code", "codex", "claude-code"])
