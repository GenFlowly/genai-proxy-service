"""A run whose coding job is done and that waits for a person since, across real restarts of the engine: each start
tells a run of its ended jobs, and only the person answers a Human check, a tool's approval or the model's question."""
import json
import sqlite3
import time
import unittest

from hosts.mac.tests.harness import IDENTITY, add_files_server
from hosts.mac.tests.test_durability import _Durable

GRAPH = "GRcodeask"
DIFF = "--- a\n+++ b\n"


def _node(node_id: str, kind: str, name: str, **config) -> dict:
    return {"nodeId": node_id, "nodeType": kind, "name": name, "config": json.dumps(config)}


CODE = _node("code", "CODING_AGENT", "Code", agent="codex", input_template="{original_query}", workspace="w", output_key="coding_result")


def _answer(template: str, **config) -> dict:
    return _node("final", "RESPONSE_GENERATOR", "Answer", input_template=template, output_key="generated_response",
                 is_streaming=True, include_conversation_history=False, **config)


def _checked() -> tuple[list, dict]:
    return ([CODE, _node("ask", "HUMAN_INPUT", "Check", prompt="Deploy it?"), _answer("FINAL {human_response}")],
            {"edges": [{"from": "code", "to": "ask"}, {"from": "ask", "to": "final"}, {"from": "final", "to": "__end__"}]})


def _with_tool(tool: str) -> tuple[list, dict]:
    return ([CODE, _answer("FINAL {original_query}", tools=[tool]), _node("tools", "TOOL_EXECUTOR", "Tools", tools=[tool])],
            {"edges": [{"from": "code", "to": "final"}, {"from": "tools", "to": "final"}],
             "conditional_edges": [{"from": "final", "condition_type": "tool_route",
                                    "routes": {"builtin": "tools", "caller": "__end__", "none": "__end__"}}]})


class WaitsForPeopleTest(_Durable):
    def run_waiting(self, graph: tuple[list, dict], kind: str) -> str:
        """A run past its Coding agent step that waits for a person."""
        nodes, edges = graph
        body = {"graphId": GRAPH, "customerId": "local", "name": "Code, then ask", "isDefault": False, "entryPoint": "code",
                "maxIterations": 10, "nodes": nodes, "edges": json.dumps(edges)}
        self.write("INSERT INTO items (account_id, tbl, pk, body) VALUES ('local', 'CustomerGraphs', ?, ?)", (GRAPH, json.dumps(body)))
        self.script.answers["FINAL"] = "All done."
        self.script.coding["default"] = [("finish", {"result": {"finalAnswer": "Done.", "exitStatus": 0, "diff": DIFF}}, 0)]
        run = self.turn("Fix it", graph=GRAPH)
        self.assertEqual(self.parked(run)["event"]["awaiting_input"]["type"], kind)
        return run

    def write(self, sql: str, values: tuple = ()) -> None:
        conn = sqlite3.connect(f"{self.sidecar.data_dir}/engine.sqlite", timeout=30)
        conn.execute(sql, values)
        conn.commit()
        conn.close()

    def ends_told(self, run_id: str) -> int:
        conn = self.sidecar.db()
        try:
            return conn.execute("SELECT COUNT(*) FROM notifications WHERE destination_uuid = ?", (run_id,)).fetchone()[0]
        finally:
            conn.close()

    def start_again(self, run_id: str, stop, told: int) -> None:
        """The run waits on after a restart, with `told` words of the job's end sent to it in all."""
        asked = self.parked(run_id)["seq"]
        calls = len(self.script.calls)
        stop()
        if told > 1:
            # An engine before the key sent the first word: it doesn't keep a second from coming.
            self.write("UPDATE notifications SET message_uuid = 'sent-before' WHERE destination_uuid = ?", (run_id,))
        self.sidecar.start()
        self.parked(run_id, after_seq=asked)
        deadline = time.time() + 20
        while self.ends_told(run_id) < told and time.time() < deadline:
            time.sleep(0.1)
        time.sleep(2)
        self.assertEqual(self.ends_told(run_id), told)
        self.assertFalse(any(r["terminal"] for r in self.events(run_id)), "nobody answered")
        self.assertEqual(len(self.script.calls), calls, "the model is sent nothing until the person answers")

    def answer(self, run_id: str, body: dict) -> dict:
        response = self.sidecar.post(f"/api/v1/runs/{run_id}/resume", json=body, headers={"X-Identity": IDENTITY})
        self.assertEqual(response.json(), {"resumed": True})
        end = self.done(run_id)["event"]
        self.assertEqual((end["status"], end["generated_response"]), ("completed", "All done."), end)
        return end

    def test_a_human_check_after_a_quit_and_after_a_kill(self):
        run = self.run_waiting(_checked(), "human_input")
        self.start_again(run, self.sidecar.stop, told=1)
        self.start_again(run, self.sidecar.kill9, told=2)
        self.answer(run, {"reply": "Go ahead"})
        sent = json.dumps(self.script.calls)
        self.assertIn("Go ahead", sent)
        self.assertNotIn("+++ b", sent)

    def test_a_tools_approval(self):
        server = add_files_server(self.sidecar)
        self.script.tool_calls["FINAL"] = [{"id": "call_1", "type": "function", "function": {
            "name": "files_read_file", "arguments": json.dumps({"purpose": "Read it", "path": "README.md"})}}]
        run = self.run_waiting(_with_tool("files_read_file"), "tool_approval")
        self.start_again(run, self.sidecar.kill9, told=2)
        self.assertEqual(self.script.mcp_calls, [])
        self.answer(run, {"request_id": "call_1", "decision": "approve"})
        self.assertEqual([call["server"] for call in self.script.mcp_calls], [server])

    def test_the_models_question(self):
        self.script.tool_calls["FINAL"] = [{"id": "call_q", "type": "function", "function": {
            "name": "ask_user", "arguments": json.dumps({"question": "Which day?"})}}]
        run = self.run_waiting(_with_tool("ask_user"), "ask_user")
        self.start_again(run, self.sidecar.kill9, told=2)
        self.answer(run, {"request_id": "call_q", "reply": "On Monday"})
        self.assertIn("On Monday", json.dumps(self.script.calls[-1]))


if __name__ == "__main__":
    unittest.main()
