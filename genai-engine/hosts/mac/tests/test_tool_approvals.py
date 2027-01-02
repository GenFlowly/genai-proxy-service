"""The tools of a Mac-run server and of remote connectors in the hands of a Chat
agent, on a real sidecar (UA-626, UA-831, UA-832). The sidecar has them from its own rows: the fake host answers
no list, as the app doesn't. The LLM step's call parks the run on a
`tool_approval` request unless the person turned that off, Approve runs it and
records it in the activity, Reject ends the step with TOOL_CALL_DENIED and the
server is never called. A remote connector's call is the engine's own (UA-963), every
request of it through the app's connector gateway: the sidecar names the connector and
sends markers where the key goes, and never has an address to go to or a key to send."""
import json
import sqlite3
import unittest

from hosts.mac.tests.fake_gateway import REAL_KEY
from hosts.mac.tests.harness import FILES_TOOLS, IDENTITY, add_files_server
from hosts.mac.tests.test_durability import _Durable

GRAPH = "GRfiles"


def _graph(tool: str = "files_read_file") -> dict:
    nodes = [
        {"nodeId": "agent", "nodeType": "RESPONSE_GENERATOR", "name": "Answer", "config": json.dumps(
            {"input_template": "{original_query}", "output_key": "generated_response", "is_streaming": True,
             "include_conversation_history": False, "tools": [tool]})},
        {"nodeId": "tools", "nodeType": "TOOL_EXECUTOR", "name": "Tools", "config": json.dumps(
            {"tools": [tool]})},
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
        self.script.tool_calls["READ"] = [{"id": "call_1", "type": "function", "function": {
            "name": "files_read_file", "arguments": json.dumps(CALL_ARGS)}}]
        self.script.answers["READ"] = "It says hello."
        conn = sqlite3.connect(f"{self.sidecar.data_dir}/engine.sqlite", timeout=30)
        conn.execute("INSERT INTO items (account_id, tbl, pk, body) VALUES ('local', 'CustomerGraphs', ?, ?)",
                     (GRAPH, json.dumps(_graph())))
        conn.commit()
        conn.close()
        self.server = add_files_server(self.sidecar)

    def ask_before(self, asks: bool) -> None:
        with self.sidecar.client() as c:
            c.put(f"/api/v1/local-mcp-servers/{self.server}", headers={"X-Identity": IDENTITY},
                  json={"name": "files", "command": "npx", "args": ["server-files"], "askBeforeAgentUse": asks}).raise_for_status()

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
        self.assertEqual(self.script.mcp_calls, [{"server": self.server, "tool": "read_file", "arguments": CALL_ARGS,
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

    def test_a_server_set_not_to_ask_runs_without_parking_and_one_set_to_ask_again_asks_at_once(self):
        self.ask_before(False)
        run = self.turn("READ the readme", graph=GRAPH)
        end = self.done(run, timeout=60)
        self.assertEqual(end["event"]["status"], "completed", end)
        self.assertFalse(any("awaiting_input" in r["event"] for r in self.events(run)))
        self.assertEqual(len(self.script.mcp_calls), 1)

        self.ask_before(True)
        self.script.mcp_calls.clear()
        self.asked(self.turn("READ the readme", graph=GRAPH))

    def test_the_model_is_offered_the_tool_with_its_arguments(self):
        self.asked(self.turn("READ the readme", graph=GRAPH))
        [offered] = [call["parameters"]["files_read_file"] for call in self.script.calls if call["prompt"].startswith("READ")]
        wanted = FILES_TOOLS[0]["inputSchema"]
        self.assertEqual(offered["properties"]["path"], wanted["properties"]["path"])
        self.assertLessEqual(set(wanted["required"]), set(offered["required"]))


NOTES_URL = "https://notes.example.com/mcp"
SPEC_URL = "https://api.example.com/openapi.json"
CONNECTOR_ARGS = {"purpose": "Find it", "q": "fences"}


class ConnectorToolsOnTheMacTest(_Durable):
    """Remote connectors that need a key (UA-832), added as the web app does it."""

    def setUp(self):
        super().setUp()
        self.post("/api/v1/tool-credentials", {"toolType": "NOTES", "authType": "api_key"})
        schema = {"type": "object", "properties": {"q": {"type": "string"}}, "required": ["q"]}
        notes = self.post("/api/v1/connectors/mcp/connect", {
            "serverUrl": NOTES_URL, "label": "Notes", "credentialRef": "NOTES", "headers": {"Authorization": "Bearer {{credential.token}}"},
            "tools": [{"name": "find-notes", "description": "Finds notes.", "inputSchema": schema}]})
        items = self.post("/api/v1/connectors/openapi/import", {"specUrl": SPEC_URL, "credentialRef": "NOTES", "operations": [{
            "name": "find_items", "description": "Finds items.", "parameters": schema,
            "request": {"method": "GET", "url": "https://api.example.com/v1/items", "query": {"q": "{{args.q}}"},
                        "headers": {"X-Key": "{{credential.token}}"}}}]})
        self.kinds = {"notes_find_notes": (notes["connector"]["id"], "mcp"), "find_items": (items["connector"]["id"], "op")}
        gateway = self.script.gateway
        gateway.hold_key("local", "NOTES")
        gateway.add_mcp("local", notes["connector"]["id"], NOTES_URL, {"Authorization": "Bearer {{credential.token}}"}, "NOTES")
        gateway.add_operation("local", items["connector"]["id"], "find_items", "GET", "https://api.example.com/v1/items", "NOTES")

    def post(self, path: str, body: dict) -> dict:
        response = self.sidecar.post(path, json=body, headers={"X-Identity": IDENTITY})
        response.raise_for_status()
        return response.json()

    def test_the_call_goes_through_the_gateway_for_the_connector_with_markers_where_the_key_goes(self):
        gateway = self.script.gateway
        for tool, (connector, kind) in self.kinds.items():
            with self.subTest(tool):
                graph_id = f"GR{tool}"
                self.sidecar_graph(graph_id, tool)
                self.script.tool_calls[f"USE {tool}"] = [{"id": "call_1", "type": "function", "function": {
                    "name": tool, "arguments": json.dumps(CONNECTOR_ARGS)}}]
                self.script.answers[f"USE {tool}"] = "Two fences."
                gateway.requests.clear()
                gateway.upstream.clear()
                end = self.done(self.turn(f"USE {tool}", graph=graph_id), timeout=60)
                self.assertEqual((end["event"]["status"], end["event"]["generated_response"]), ("completed", "Two fences."), end)
                sent = [r for r in gateway.requests if r["kind"] != "keys"]
                self.assertTrue(sent)
                self.assertTrue(all(r["target"].startswith(f"/connector/{connector}/") for r in sent), sent)
                self.assertTrue(all(r["headers"]["x-engine-partition"] == "local" for r in sent))
                self.assertTrue(all(r["headers"].get("x-engine-agent") == "Files" for r in sent))
                self.assertFalse(any(REAL_KEY in json.dumps(r, default=str) for r in sent))
                if kind == "mcp":
                    self.assertEqual([r["kind"] for r in sent][:2], ["check", "mcp"])
                    self.assertFalse(any("authorization" in r["headers"] for r in sent))
                    self.assertEqual({u["headers"]["authorization"] for u in gateway.upstream}, {f"Bearer {REAL_KEY}"})
                else:
                    [op] = sent
                    self.assertEqual(op["target"], f"/connector/{connector}/op/find_items/v1/items?q=fences")
                    self.assertEqual(op["headers"]["x-key"], "gateway.key.token.")
                    self.assertEqual([(u["url"], u["headers"]["x-key"]) for u in gateway.upstream],
                                     [("https://api.example.com/v1/items?q=fences", REAL_KEY)])
                read = [c for c in self.script.calls if c["prompt"].startswith(f"USE {tool}")][-1]
                self.assertIn("found fences", json.dumps(read["messages"]))

    def call(self, connector: str, tool: str, ticket: str | None = "ticket-1", account: str = "local"):
        return self.sidecar.post(f"/engine/partitions/{account}/connectors/{connector}/call",
                                 json={"tool": tool, "arguments": {"q": "fences"}},
                                 headers={"x-engine-ticket": ticket} if ticket else {})

    def test_a_coding_runs_call_is_the_engines_own_and_its_answer_comes_whole(self):
        gateway = self.script.gateway
        gateway.mcp.answer = lambda tool, args, headers: ("x" * 20000, False)
        (notes, _), (items, _) = self.kinds["notes_find_notes"], self.kinds["find_items"]
        gateway.requests.clear()
        answered = self.call(notes, "find-notes")
        self.assertEqual((answered.status_code, answered.json()), (200, {"text": "x" * 20000, "isError": False, "code": None}))
        self.assertEqual(self.call(items, "find_items").json(), {"text": "found fences", "isError": False, "code": None})
        sent = [r for r in gateway.requests if r["kind"] != "keys"]
        self.assertTrue(sent)
        self.assertEqual({r["headers"].get("x-engine-ticket") for r in sent}, {"ticket-1"})
        self.assertFalse(any("x-engine-agent" in r["headers"] for r in sent))

    def test_a_coding_runs_call_that_gets_no_answer_says_why(self):
        gateway = self.script.gateway
        notes, _ = self.kinds["notes_find_notes"]
        gateway.refusals["check"] = (403, "CONNECTOR_ACCOUNT_NOT_IN_USE", {})
        answered = self.call(notes, "find-notes", ticket=None).json()
        self.assertEqual(answered, {"text": "'notes_find_notes' could not be called: The connector wasn't called: the app is no "
                                            "longer signed in to the account it belongs to.", "isError": True, "code": "MCP_URL_REFUSED"})

    def test_a_connector_or_a_tool_the_partition_hasnt_is_not_found(self):
        notes, _ = self.kinds["notes_find_notes"]
        self.assertEqual((self.call("nothing", "find-notes").status_code, self.call("nothing", "find-notes").json()),
                         (404, {"code": "CONNECTOR_NOT_FOUND"}))
        self.assertEqual(self.call(notes, "delete-everything").json(), {"code": "CONNECTOR_TOOL_NOT_FOUND"})
        self.assertEqual(self.call(notes, "find-notes", account="cust-other").json(), {"code": "CONNECTOR_NOT_FOUND"})
        self.assertEqual(self.call(notes, "find-notes", ticket="has space").json(), {"code": "INVALID_BODY"})

    def test_a_removed_connectors_key_isnt_listed_once_the_vault_dropped_it(self):
        """UA-994, on a real sidecar against the fake host's vault."""
        def listed():
            response = self.sidecar.get("/api/v1/tool-credentials", headers={"X-Identity": IDENTITY})
            return [s["toolType"] for s in response.json()["toolCredentialStatuses"]]

        notes, _ = self.kinds["notes_find_notes"]
        self.assertIn("NOTES", listed())
        with self.sidecar.client() as c:
            self.assertEqual(c.delete(f"/api/v1/connectors/{notes}", headers={"X-Identity": IDENTITY}).status_code, 200)
        self.script.gateway.vault.clear()
        self.assertNotIn("NOTES", listed())

    def sidecar_graph(self, graph_id: str, tool: str) -> None:
        conn = sqlite3.connect(f"{self.sidecar.data_dir}/engine.sqlite", timeout=30)
        conn.execute("INSERT INTO items (account_id, tbl, pk, body) VALUES ('local', 'CustomerGraphs', ?, ?)",
                     (graph_id, json.dumps({**_graph(tool), "graphId": graph_id})))
        conn.commit()
        conn.close()


if __name__ == "__main__":
    unittest.main()
