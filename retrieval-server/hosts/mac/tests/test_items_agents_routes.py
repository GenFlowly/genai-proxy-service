"""The agent routes on the Mac's SQLite storage, in-process: the proxy's
paths, statuses and shapes for the Agents page, the editor's checks and spec
files, the helper library and the default actions."""
import json

from hosts.mac.tests.test_items_routes import SIGNED_IN, ItemRoutes

CODING = '{"agent":"codex","workspace":"repo","input_template":"{original_query}","output_key":"generated_response"}'
PLAIN = '{"output_key":"generated_response","input_template":"{original_query}"}'
AGENT_KEYS = {"graphId", "name", "isDefault", "entryPoint", "maxIterations", "edges", "nodes", "layout", "inputName",
              "isSystem", "requestType", "category", "createdAt", "updatedAt", "version", "usageCount", "lastUsedAt",
              "isTemplate"}


def create_body(node_type="CODING_AGENT", config=CODING, **extra):
    return {"name": "Fixer", "maxIterations": 3, "entryPoint": "a", "edges": '{"edges":[{"from":"a","to":"__end__"}]}',
            "nodes": [{"tempId": "a", "nodeType": node_type, "name": "Step", "config": config}], **extra}


class AgentRoutesTest(ItemRoutes):
    def test_the_list_holds_the_bundled_system_agents_in_the_proxys_shape(self):
        listed = self.call("GET", "/agents").json()["agents"]
        claude = next(a for a in listed if a["graphId"] == "bundled:claude-code")
        self.assertEqual(set(claude), AGENT_KEYS)
        self.assertEqual(set(claude["nodes"][0]), {"nodeId", "nodeType", "name", "config", "instructionName"})
        self.assertEqual((claude["isSystem"], claude["category"]), (True, "CODE"))
        self.assertEqual(self.call("GET", "/agents/bundled:codex").json()["name"], "Codex")

    def test_create_read_update_check_and_delete_an_agent_of_any_step_kind(self):
        made = self.call("POST", "/agents/graph", json=create_body("RESPONSE_GENERATOR", PLAIN))
        self.assertEqual(made.status_code, 200)
        agent = made.json()
        self.assertEqual(set(agent), AGENT_KEYS)
        graph_id, step = agent["graphId"], agent["nodes"][0]["nodeId"]
        self.assertEqual(self.call("GET", f"/agents/{graph_id}").json()["nodes"][0]["nodeId"], step)
        updated = self.call("PUT", f"/agents/{graph_id}", json={"name": "Renamed", "nodes": [{"nodeId": step, "name": "Reply"}]})
        self.assertEqual((updated.json()["name"], updated.json()["version"]), ("Renamed", 2))
        check = self.call("GET", f"/agents/{graph_id}/validation").json()
        self.assertEqual((check["valid"], check["issues"], set(check)), (True, [], {"valid", "issues", "readableKeys", "warnings"}))
        history = self.call("GET", f"/versioning/agents/{graph_id}/versions").json()
        self.assertEqual([v["version"] for v in history["versions"]], [2, 1])
        self.assertEqual(self.call("DELETE", f"/agents/{graph_id}").status_code, 204)
        gone = self.call("GET", f"/agents/{graph_id}")
        self.assertEqual((gone.status_code, gone.json()["code"]), (404, "AGENT_GRAPH_NOT_FOUND"))

    def test_an_agent_with_issues_is_the_proxys_validation_error(self):
        made = self.call("POST", "/agents/graph", json=create_body(maxIterations=0))
        self.assertEqual(made.status_code, 400)
        body = made.json()
        self.assertEqual(set(body), {"error", "issues", "code", "params"})
        self.assertEqual(body["code"], body["issues"][0]["code"])
        self.assertEqual(set(body["issues"][0]), {"stepId", "field", "message", "line", "code", "params"})
        listed = self.call("GET", "/agents?category=conversation").json()["agents"]
        self.assertEqual([a["name"] for a in listed if not a["isSystem"]], [])

    def test_refusals_carry_the_proxys_codes(self):
        bad = self.call("POST", "/agents/graph", json={"name": "x"})
        self.assertEqual((bad.status_code, bad.json()["code"]), (400, "INVALID_REQUEST_FORMAT"))
        unknown = self.call("POST", "/agents/graph", json=create_body("WEB_SEARCH", "{}"))
        self.assertEqual((unknown.status_code, unknown.json()["code"]), (400, "AGENT_NODE_TYPE_UNKNOWN"))
        system = self.call("PUT", "/agents/bundled:codex", json={"name": "Mine"})
        self.assertEqual((system.status_code, system.json()["code"]), (403, "AGENT_SYSTEM_READ_ONLY"))
        self.assertEqual(self.call("DELETE", "/agents/bundled:codex").status_code, 404)

    def test_forking_a_system_agent_is_201_and_the_copy_is_the_partitions(self):
        fork = self.call("POST", "/agents/bundled:opencode/fork", identity=SIGNED_IN)
        self.assertEqual(fork.status_code, 201)
        self.assertEqual((fork.json()["name"], fork.json()["isSystem"]), ("OpenCode-1-forked", False))
        self.assertEqual(self.call("GET", f"/agents/{fork.json()['graphId']}").status_code, 404)
        own = self.call("POST", f"/agents/{fork.json()['graphId']}/fork", identity=SIGNED_IN)
        self.assertEqual(own.status_code, 404)

    def test_test_runs_list_empty_and_an_unknown_run_is_not_found(self):
        self.assertEqual(self.call("GET", "/agents/bundled:codex/test-runs").json(), {"runs": []})
        missing = self.call("GET", "/agents/bundled:codex/test-runs/2026-12-01T00:00:00Z#run_1")
        self.assertEqual((missing.status_code, missing.json()["code"]), (404, "AGENT_TEST_RUN_NOT_FOUND"))
        self.assertEqual(self.call("DELETE", "/agents/bundled:codex/test-runs").json(), {"deleted": 0})
        refused = self.call("POST", "/agents/GRP-NONE/test-runs", json={"prompt": {"prompt": "Hi"}})
        self.assertEqual((refused.status_code, refused.json()["code"]), (404, "AGENT_GRAPH_NOT_FOUND"))

    def test_helpers_and_default_actions(self):
        helpers = self.call("GET", "/helpers").json()["helpers"]
        self.assertEqual([h["id"] for h in helpers[:2]], ["HLP_GENERAL", "HLP_REVIEWER"])
        self.assertTrue(all(h["builtIn"] for h in helpers[:2]))
        entries = self.call("GET", "/request-agents").json()["entries"]
        self.assertEqual(entries[0]["requestType"], "INSTRUCTION_PERSONA")
        self.assertIsNone(entries[0]["entry"])

    def test_the_editor_checks_and_spec_files(self):
        agent = self.call("POST", "/agents/graph", json=create_body()).json()
        graph = self.call("GET", f"/versioning/agents/{agent['graphId']}/versions/1").json()["snapshot"]
        check = self.call("POST", "/agents/check", json={"graph": graph})
        self.assertEqual((check.status_code, check.json()["valid"]), (200, True))
        spec = self.call("POST", "/agents/spec", json={"graph": graph, "format": "yaml"}).json()
        self.assertEqual(set(spec), {"spec", "stepIds"})
        checked = self.call("POST", "/agents/validate", json={"spec": spec["spec"], "format": "yaml"}).json()
        self.assertTrue(checked["valid"], checked)
        exported = self.call("GET", f"/agents/{agent['graphId']}/export?format=json")
        self.assertEqual(exported.status_code, 200)
        self.assertIn("attachment;", exported.headers["content-disposition"])
        self.assertEqual(json.loads(exported.text)["name"], "Fixer")
        imported = self.call("POST", "/agents/import", json={"spec": spec["spec"], "format": "yaml"})
        self.assertEqual(imported.status_code, 200, imported.text)
        self.assertEqual(imported.json()["agent"]["name"], "Fixer")
