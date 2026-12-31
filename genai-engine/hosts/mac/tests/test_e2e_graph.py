"""A graph with an LLM step, a Mac-run MCP tool and a Coding agent step, run
end to end on the Mac host against the fake Electron host (UA-597)."""
import json
import sqlite3
import time
import unittest

from hosts.mac.tests.harness import add_files_server
from hosts.mac.tests.test_durability import _Durable

GRAPH = "GRcode"


def _graph() -> dict:
    nodes = [
        {"nodeId": "agent", "nodeType": "RESPONSE_GENERATOR", "name": "Plan", "config": json.dumps(
            {"input_template": "{original_query}", "output_key": "plan", "is_streaming": True,
             "include_conversation_history": False, "tools": ["files_read_file"]})},
        {"nodeId": "tools", "nodeType": "TOOL_EXECUTOR", "name": "Tools", "config": json.dumps(
            {"tools": ["files_read_file"]})},
        {"nodeId": "code", "nodeType": "CODING_AGENT", "name": "Code", "config": json.dumps(
            {"agent": "claude-code", "input_template": "Implement: {plan}", "workspace": "/tmp/ws",
             "max_level": "edit", "time_limit_minutes": 5})},
        {"nodeId": "final", "nodeType": "RESPONSE_GENERATOR", "name": "Answer", "config": json.dumps(
            {"input_template": "FINAL {coding_result}", "output_key": "generated_response", "is_streaming": True,
             "include_conversation_history": False})},
    ]
    return {"graphId": GRAPH, "customerId": "local", "name": "Code", "isDefault": False, "entryPoint": "agent",
            "maxIterations": 10, "nodes": nodes, "edges": json.dumps({
                "edges": [{"from": "tools", "to": "agent"}, {"from": "code", "to": "final"},
                          {"from": "final", "to": "__end__"}],
                "conditional_edges": [{"from": "agent", "condition_type": "tool_route",
                                       "routes": {"builtin": "tools", "caller": "__end__", "none": "code"}}]})}


class GraphOnTheMacTest(_Durable):
    def setUp(self):
        super().setUp()
        conn = sqlite3.connect(f"{self.sidecar.data_dir}/engine.sqlite", timeout=30)
        conn.execute("INSERT INTO items (account_id, tbl, pk, body) VALUES ('local', 'CustomerGraphs', ?, ?)",
                     (GRAPH, json.dumps(_graph())))
        conn.commit()
        conn.close()
        self.server = add_files_server(self.sidecar, askBeforeAgentUse=False)

    def test_an_llm_step_a_local_mcp_tool_and_a_coding_step(self):
        self.script.tool_calls["PLAN"] = [{"id": "call_1", "type": "function", "function": {
            "name": "files_read_file", "arguments": json.dumps({"purpose": "Read it", "path": "README.md"})}}]
        self.script.answers["PLAN"] = "Add a greeting."
        self.script.answers["FINAL"] = "The greeting is in."
        self.script.coding["default"] = [
            ("event", {"seq": 1, "type": "text", "text": "Reading the repo"}, 0.2),
            ("question", {"request_id": "q1", "question": "Use English?", "options": ["Yes", "No"]}, 0.2),
            ("event", {"seq": 3, "type": "text", "text": "Writing"}, "answer"),
            ("finish", {"result": {"finalAnswer": "Added hello().", "exitStatus": 0,
                                   "filesChanged": [{"path": "hello.py", "status": "added"}]}}, 0.2),
        ]
        run = self.turn("PLAN the change", graph=GRAPH)
        question = self.parked(run, timeout=60)["event"]["awaiting_input"]
        self.assertEqual(question["request_id"], "q1")
        self.assertEqual(question["node"], "code")
        self.assertTrue(question["job"].startswith("job_"))
        self.resume(run, "Yes")
        end = self.done(run, timeout=60)
        self.assertEqual(end["event"]["status"], "completed", end)
        self.assertEqual(end["event"]["generated_response"], "The greeting is in.")

        self.assertEqual(set(self.script.partitions), {"local"})
        self.assertEqual(self.script.jobs[question["job"]]["_partition"], "local")
        self.assertEqual(self.script.mcp_calls, [{"server": self.server, "tool": "read_file",
                                                  "arguments": {"purpose": "Read it", "path": "README.md"},
                                                  "agentName": "Code"}])
        job = self.script.jobs[question["job"]]
        self.assertEqual(job["runId"], run)
        self.assertEqual(job["nodeId"], "code")
        self.assertIn("Add a greeting.", job["prompt"])
        self.assertEqual(job["settings"]["agent"], "claude-code")
        self.assertEqual(self.script.answers_to_questions,
                         [{"job": question["job"], "requestId": "q1", "reply": "Yes", "selections": None}])
        final_prompt = next(c["prompt"] for c in self.script.calls if c["prompt"].startswith("FINAL"))
        self.assertIn("Added hello().", final_prompt)
        coding_activity = [r["event"]["activity"] for r in self.events(run)
                           if r["event"].get("activity", {}).get("type") == "step.coding"]
        self.assertTrue(coding_activity)
        conn = self.sidecar.db()
        status = conn.execute("SELECT status FROM coding_jobs WHERE job_id = ?", (question["job"],)).fetchone()[0]
        conn.close()
        self.assertEqual(status, "finished")
        self.assert_in_order(run)

    def test_a_failed_coding_job_fails_the_run_with_its_code(self):
        self.script.answers["PLAN"] = "Do it."
        self.script.coding["default"] = [("fail", {"code": "CODING_AGENT_CLI_MISSING", "params": {"agent": "codex"}},
                                          0.2)]
        run = self.turn("PLAN without a CLI", graph=GRAPH)
        end = self.done(run, timeout=60)
        self.assertEqual(end["event"]["status"], "error")
        self.assertEqual(end["event"]["code"], "CODING_AGENT_CLI_MISSING")

    def test_a_run_past_its_coding_step_goes_on_after_a_crash_without_a_second_job(self):
        self.script.answers["PLAN"] = "Add a greeting."
        self.script.answers["FINAL"] = "The greeting is in."
        self.script.hold["FINAL"] = 30.0
        self.script.coding["default"] = [("finish", {"result": {"finalAnswer": "Added hello().", "exitStatus": 0}}, 0.2)]
        run = self.turn("PLAN then crash", graph=GRAPH)
        deadline = time.time() + 30
        while not self.calls("FINAL") and time.time() < deadline:
            time.sleep(0.05)
        self.assertEqual(self.calls("FINAL"), 1)
        self.sidecar.kill9()
        self.script.hold["FINAL"] = 0.1
        self.sidecar.start()
        end = self.done(run, timeout=60)
        self.assertEqual((end["event"]["status"], end["event"]["generated_response"]), ("completed", "The greeting is in."))
        self.assertEqual(len(self.script.jobs), 1, "the finished coding step isn't run again")
        self.assertEqual((self.calls("PLAN"), self.calls("FINAL")), (1, 2))


if __name__ == "__main__":
    unittest.main()
