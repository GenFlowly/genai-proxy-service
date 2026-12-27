"""A Mac-run server set to ask before an agent uses its tools, on a real
sidecar (UA-626): the LLM step's call parks the run on a `tool_approval`
request, Approve runs it and records it in the activity, Reject ends the step
with TOOL_CALL_DENIED and the server is never called."""
import json
import sqlite3
import unittest

from hosts.mac.tests.harness import IDENTITY
from hosts.mac.tests.test_durability import _Durable

GRAPH = "GRfiles"


def _graph() -> dict:
    nodes = [
        {"nodeId": "agent", "nodeType": "RESPONSE_GENERATOR", "name": "Answer", "config": json.dumps(
            {"input_template": "{original_query}", "output_key": "generated_response", "is_streaming": True,
             "include_conversation_history": False, "tools": ["files_read_file"]})},
        {"nodeId": "tools", "nodeType": "TOOL_EXECUTOR", "name": "Tools", "config": json.dumps(
            {"tools": ["files_read_file"]})},
    ]
    return {"graphId": GRAPH, "customerId": "local", "name": "Files", "isDefault": False, "entryPoint": "agent",
            "maxIterations": 10, "nodes": nodes, "edges": json.dumps({
                "edges": [{"from": "tools", "to": "agent"}],
                "conditional_edges": [{"from": "agent", "condition_type": "tool_route",
                                       "routes": {"builtin": "tools", "caller": "__end__", "none": "__end__"}}]})}


CALL_ARGS = {"purpose": "Read it", "path": "README.md"}


class ToolApprovalOnTheMacTest(_Durable):
    def setUp(self):
        super().setUp()
        self.script.mcp_asks["files"] = True
        self.script.tool_calls["READ"] = [{"id": "call_1", "type": "function", "function": {
            "name": "files_read_file", "arguments": json.dumps(CALL_ARGS)}}]
        self.script.answers["READ"] = "It says hello."
        conn = sqlite3.connect(f"{self.sidecar.data_dir}/engine.sqlite", timeout=30)
        conn.execute("INSERT INTO items (account_id, tbl, pk, body) VALUES ('local', 'CustomerGraphs', ?, ?)",
                     (GRAPH, json.dumps(_graph())))
        conn.commit()
        conn.close()

    def answer(self, run_id: str, body: dict) -> None:
        response = self.sidecar.post(f"/api/v1/runs/{run_id}/resume", json=body, headers={"X-Identity": IDENTITY})
        self.assertEqual(response.json(), {"resumed": True})

    def asked(self, run_id: str) -> dict:
        request = self.parked(run_id, timeout=60)["event"]["awaiting_input"]
        self.assertEqual(request["type"], "tool_approval")
        self.assertEqual((request["request_id"], request["tool"], request["label"]),
                         ("call_1", "files_read_file", "files · read_file"))
        self.assertEqual(request["args"], CALL_ARGS)
        self.assertFalse(request["can_change"])
        self.assertEqual(self.script.mcp_calls, [], "nothing reaches the server while it asks")
        return request

    def tool_calls(self, run_id: str) -> list[dict]:
        return [c for r in self.events(run_id)
                for c in (r["event"].get("activity") or {}).get("calls") or []
                if isinstance(c, dict) and c.get("name") == "files_read_file"]

    def test_the_call_waits_on_the_dock_and_runs_once_approved(self):
        run = self.turn("READ the readme", graph=GRAPH)
        self.asked(run)
        self.answer(run, {"request_id": "call_1", "decision": "approve"})
        end = self.done(run, timeout=60)
        self.assertEqual(end["event"]["status"], "completed", end)
        self.assertEqual(end["event"]["generated_response"], "It says hello.")
        self.assertEqual(self.script.mcp_calls, [{"server": "files", "tool": "read_file", "arguments": CALL_ARGS,
                                                  "agentName": "Files"}])
        activity = [r["event"]["activity"] for r in self.events(run) if "activity" in r["event"]]
        self.assertTrue(any("files_read_file" in json.dumps(a) and '"approve"' in json.dumps(a) for a in activity),
                        activity)
        self.assert_in_order(run)

    def test_a_denied_call_ends_the_step_with_a_coded_message(self):
        run = self.turn("READ the readme", graph=GRAPH)
        self.asked(run)
        self.answer(run, {"request_id": "call_1", "decision": "reject"})
        end = self.done(run, timeout=60)
        self.assertEqual(end["event"]["status"], "error", end)
        self.assertEqual(end["event"]["code"], "TOOL_CALL_DENIED")
        self.assertEqual(end["event"].get("params"), {"tool": "files · read_file"})
        self.assertEqual(self.script.mcp_calls, [])
        self.assertEqual(self.calls("READ"), 1, "the model isn't asked again after the denial")
        self.assert_in_order(run)

    def test_a_server_set_not_to_ask_runs_without_parking(self):
        self.script.mcp_asks["files"] = False
        run = self.turn("READ the readme", graph=GRAPH)
        end = self.done(run, timeout=60)
        self.assertEqual(end["event"]["status"], "completed", end)
        self.assertFalse(any("awaiting_input" in r["event"] for r in self.events(run)))
        self.assertEqual(len(self.script.mcp_calls), 1)


if __name__ == "__main__":
    unittest.main()
