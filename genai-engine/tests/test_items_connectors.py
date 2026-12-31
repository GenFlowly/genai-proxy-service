"""The item layer's connectors, Mac-run servers, key names and coding
preferences (engine/items, UA-613) against the storage port in memory. The
cases are the proxy's (LocalMcpServerRoutesTest, CodingPreferenceServiceTest,
ConnectorsImportTest, the CredentialHeaders tests as
desktop-app/test/connectors/credentialHeaders.test.ts holds them).

Run with `python -m unittest tests.test_items_connectors`.
"""
import json
import pathlib
import unittest

from graph_tools.providers.host_mcp_tool import host_mcp_tools_from_record
from items import coding_preferences, connectors, conversations, mcp_servers, projects
from items.common import Refused
from items.secret_shapes import holds_plain_secret
from tests.items_support import MemoryStorage

ME = "cust-1"
# Decoys put together at run time, so no key-shaped literal sits in the source.
KEY = "-".join(["sk", "".join(f"{c}{c.lower()}{i % 10}" for i, c in enumerate("ABCDEFGHIJKL"))])
TOKEN = "_".join(["ghp", "abcdefghijklmnopqrstuvwxyz" + "0123456789"])
PASSWORD = "".join(f"{c}{i % 10}{c.lower()}" for i, c in enumerate("ZQWXVCBNMLKJ"))
DEVICE = {"id": "mac-1", "name": "Ana's MacBook"}
KEY_NAMES = json.loads((pathlib.Path(__file__).parent / "fixtures" / "key_names.json").read_text())["names"]


class _Store(unittest.TestCase):
    def setUp(self):
        self.store = MemoryStorage()

    def refused(self, fn, *args, **kwargs) -> Refused:
        with self.assertRaises(Refused) as caught:
            fn(*args, **kwargs)
        return caught.exception

    def server(self, name="GitHub", **extra):
        return mcp_servers.create(self.store, ME, {"name": name, "command": "npx", "args": ["-y", "server-github"],
                                                   "secretNames": ["GITHUB_TOKEN"], **extra})

    def mcp(self, label="Linear", url="https://mcp.linear.example/sse", **extra):
        return connectors.connect_mcp(self.store, ME, {"serverUrl": url, "label": label, "tools": [
            {"name": "list_issues", "description": "Lists issues", "inputSchema": {"type": "object"}}], **extra})


class SecretShapesTest(unittest.TestCase):
    def test_a_credential_header_must_name_a_placeholder_and_any_other_may_hold_anything_but_a_key(self):
        self.assertFalse(holds_plain_secret("Authorization", "Bearer {{credential.token}}"))
        self.assertTrue(holds_plain_secret("authorization", "Basic abc"))
        self.assertTrue(holds_plain_secret(" X-API-Key ", "abc"))
        self.assertTrue(holds_plain_secret("Cookie", "session=1"))
        self.assertFalse(holds_plain_secret("Accept", "application/json"))
        self.assertTrue(holds_plain_secret("X-Custom", f"Bearer {TOKEN}"))
        self.assertTrue(holds_plain_secret("Authorization", f"Bearer {{{{credential.token}}}} {KEY}"))

    def test_an_argument_holding_a_key_is_caught_and_ordinary_ones_pass(self):
        for arg in (KEY, TOKEN, f"--api-key={PASSWORD}", f"token={PASSWORD}",
                    f"https://api.example.com/x?api_key={PASSWORD}", "Bearer abc.def.ghi",
                    "eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.dozjgNryP4J3jVmNHl0w5N", "sk-ab***yz9",
                    "--token=" + "Ab1" * 12, "https://mcp.example.com/sse?token=abcdefghij"):
            self.assertTrue(holds_plain_secret("", arg), arg)
        for arg in ("-y", "@modelcontextprotocol/server-github", "--port=8080", "/Users/someone/servers/notes/index.js",
                    "run", "--stdio", "3fa85f64-5717-4562-b3fc-2c963f66afa6", "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
                    "invalid_request_error", "**bold**", "{{credential.token}}"):
            self.assertFalse(holds_plain_secret("", arg), arg)

    def test_a_file_path_is_judged_one_segment_at_a_time(self):
        for arg in ("/Users/john2/Projects/mcp/server.js", "/Users/nk/workplace/gps-i9-int/desktop-app/test/fake-mcp/server.js",
                    "~/Code/Agent2/servers/Notes/index.js", "./build-2024/Server/index.js"):
            self.assertFalse(holds_plain_secret("", arg), arg)
        self.assertTrue(holds_plain_secret("", f"/Users/john2/.keys/{KEY}"))
        self.assertTrue(holds_plain_secret("", f"/tmp/{TOKEN}/server.js"))


class McpServersTest(_Store):
    def test_add_change_list_and_remove_with_names_unique_in_the_partition(self):
        made = self.server()
        self.assertTrue(made["id"].startswith("lms_"))
        self.assertEqual((made["secretNames"], made["tools"], made["macs"], made["toolsReportedAt"]),
                         (["GITHUB_TOKEN"], [], [], None))
        self.assertEqual(self.refused(self.server, name="github").body(),
                         {"code": "LOCAL_MCP_SERVER_NAME_TAKEN", "params": {"name": "github"}})
        changed = mcp_servers.update(self.store, ME, made["id"], {"name": "GitHub 2", "command": "npx",
                                                                  "args": ["-y", "server-github"]})
        self.assertEqual((changed["name"], changed["secretNames"]), ("GitHub 2", []))
        self.assertEqual([s["name"] for s in mcp_servers.listing(self.store, ME)["servers"]], ["GitHub 2"])
        mcp_servers.delete(self.store, ME, made["id"])
        self.assertEqual(mcp_servers.listing(self.store, ME)["servers"], [])
        self.assertEqual(self.refused(mcp_servers.delete, self.store, ME, made["id"]).body(),
                         {"code": "LOCAL_MCP_SERVER_NOT_FOUND", "params": {"id": made["id"]}})

    def test_another_partition_doesnt_see_the_server(self):
        made = self.server()
        self.assertEqual(mcp_servers.listing(self.store, "cust-2")["servers"], [])
        self.assertEqual(self.refused(mcp_servers.one, self.store, "cust-2", made["id"]).status, 404)

    def test_a_tools_report_is_saved_and_a_changed_command_clears_it(self):
        made = self.server()
        reported = mcp_servers.report_tools(self.store, ME, made["id"], {"tools": [{"name": "read_file", "description": "x"}]})
        self.assertEqual((reported["tools"], bool(reported["toolsReportedAt"])), ([{"name": "read_file", "description": "x"}], True))
        same = mcp_servers.update(self.store, ME, made["id"], {"name": "Renamed", "command": "npx", "args": ["-y", "server-github"]})
        self.assertEqual(len(same["tools"]), 1)
        moved = mcp_servers.update(self.store, ME, made["id"], {"name": "Renamed", "command": "node", "args": ["x.js"]})
        self.assertEqual((moved["tools"], moved["toolsReportedAt"]), ([], None))
        self.assertEqual(self.refused(mcp_servers.report_tools, self.store, ME, made["id"], {"tools": [{"name": " "}]}).code,
                         "LOCAL_MCP_SERVER_TOOLS_INVALID")

    def test_the_arguments_of_a_reported_tool_are_for_its_agents_and_not_in_the_page_s_list(self):
        made = self.server()
        schema = {"type": "object", "properties": {"path": {"type": "string"}}}
        huge = {"type": "object", "properties": {"x" * mcp_servers.MAX_TOOL_SCHEMA: {}}}
        reported = mcp_servers.report_tools(self.store, ME, made["id"], {"tools": [
            {"name": "read_file", "inputSchema": schema}, {"name": "huge", "inputSchema": huge}, {"name": "odd", "inputSchema": "x"}]})
        self.assertEqual(reported["tools"], [{"name": n, "description": None} for n in ("read_file", "huge", "odd")])
        record = mcp_servers.tool_record(mcp_servers.get(self.store, ME, made["id"]))
        self.assertEqual([t.get("inputSchema") for t in record["discoveredTools"]], [schema, None, None])

    def test_an_agent_asks_before_it_uses_a_server_unless_the_person_said_no(self):
        for row, asks in (({}, True), ({"secretNames": []}, True), ({"askBeforeAgentUse": None}, True), ({"askBeforeAgentUse": 0}, True),
                          ({"askBeforeAgentUse": "false"}, True), ({"askBeforeAgentUse": True}, True), ({"askBeforeAgentUse": False}, False)):
            row = {"serverId": "lms_1", "name": "files", "tools": [{"name": "read_file"}], **row}
            self.assertIs(mcp_servers.server_of(row)["askBeforeAgentUse"], asks, row)
            [tool] = host_mcp_tools_from_record(mcp_servers.tool_record(row)).values()
            self.assertIs(tool.asks_before_use, asks, row)

    def test_an_argument_that_looks_like_a_key_is_refused_on_add_and_change_and_never_echoed(self):
        for arg in (f"--api-key={TOKEN}", TOKEN, "Authorization: Bearer abcdefghij",
                    "https://mcp.example.com/sse?token=abcdefghij", "--token=" + "Ab1" * 12):
            refused = self.refused(mcp_servers.create, self.store, ME, {"name": "GitHub", "command": "npx", "args": ["-y", arg]})
            self.assertEqual(refused.code, "LOCAL_MCP_SERVER_ARG_SECRET", arg)
            self.assertNotIn(arg, json.dumps(refused.body()))
        plain = ["-y", "@modelcontextprotocol/server-github", "--port=8080", "/Users/me/work", "--profile",
                 "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"]
        made = mcp_servers.create(self.store, ME, {"name": "GitHub", "command": "npx", "args": plain, "secretNames": ["GITHUB_TOKEN"]})
        self.assertEqual(self.refused(mcp_servers.update, self.store, ME, made["id"],
                                      {"name": "GitHub", "command": "npx", "args": [f"--api-key={TOKEN}"]}).code,
                         "LOCAL_MCP_SERVER_ARG_SECRET")
        self.assertNotIn(TOKEN, json.dumps(list(self.store.rows.values()), default=str))

    def test_no_secret_value_is_stored_or_returned_anywhere(self):
        planted = "ghp_PLANTED_9f8e7d6c5b4a"
        for body in ({"env": {"GITHUB_TOKEN": planted}}, {"secrets": {"GITHUB_TOKEN": planted}},
                     {"secretNames": [f"GITHUB_TOKEN={planted}"]}, {"secretNames": [planted]}, {"token": planted}):
            attempt = {"name": "GitHub", "command": "npx", "args": [], "secretNames": ["GITHUB_TOKEN"], **body}
            refused = self.refused(mcp_servers.create, self.store, ME, attempt)
            self.assertEqual(refused.status, 400, body)
            self.assertNotIn(planted, json.dumps(refused.body()))
        made = self.server()
        self.store.put_item(ME, "Conversation", {"conversationId": "c1"})
        refused = self.refused(coding_preferences.save, self.store, ME, "chat", "c1",
                               {"level": "edit", "mcpServers": [{"kind": "local", "id": made["id"], "secret": planted}]})
        self.assertEqual(refused.status, 400)
        self.assertNotIn(planted, json.dumps(list(self.store.rows.values()), default=str))

    def test_a_setting_beside_the_definition_is_kept_through_changes(self):
        made = self.server(askBeforeAgentUse=False)
        self.assertFalse(made["askBeforeAgentUse"])
        changed = mcp_servers.update(self.store, ME, made["id"], {"name": "GitHub", "command": "npx", "args": ["-y", "server-github"]})
        self.assertFalse(changed["askBeforeAgentUse"])
        changed = mcp_servers.update(self.store, ME, made["id"], {"name": "GitHub", "command": "npx", "args": [],
                                                                  "askBeforeAgentUse": True})
        self.assertTrue(changed["askBeforeAgentUse"])


class ConnectorsTest(_Store):
    def test_connect_saves_one_active_mcp_row_with_the_approved_manifest(self):
        result = self.mcp(headers={"Authorization": "Bearer {{credential.linear_key}}"}, credentialRef="linear_key")
        self.assertEqual((result["connector"]["id"], result["connector"]["kind"], result["connector"]["toolCount"]),
                         ("linear", "mcp", 1))
        row = self.store.get_item(ME, "CustomerTools", {"toolId": "linear"})
        self.assertEqual((row["provider"], row["status"], row["credentialRef"], row["originRef"]),
                         ("mcp", "active", "linear_key", "https://mcp.linear.example/sse"))
        self.assertEqual(json.loads(row["request"]), {"url": "https://mcp.linear.example/sse",
                                                      "headers": {"Authorization": "Bearer {{credential.linear_key}}"}})
        self.assertEqual(json.loads(row["discoveredTools"])[0]["inputSchema"], {"type": "object"})
        self.assertEqual(result["tool"]["name"], "linear")

    def test_a_plain_words_label_becomes_a_tool_name_and_a_name_typed_is_kept(self):
        self.assertEqual(self.mcp(label="My Notes!")["connector"]["id"], "my_notes")
        self.assertEqual(self.mcp(label="x", url="https://notes.example/mcp", name="team_notes")["connector"]["id"], "team_notes")
        self.assertEqual(self.mcp(label="", url="https://www.docs.example/mcp")["connector"]["label"], "docs.example")

    def test_a_long_label_is_cut_and_the_connector_keeps_the_id_the_whole_one_gives(self):
        long = "Home NAS " + "x" * 300
        made = self.mcp(label=long)["connector"]
        self.assertEqual(made["label"], long[:64])
        self.assertEqual(made["id"], connectors.connector_name_from(long, ""))
        self.assertNotIn("x" * 100, self.store.get_item(ME, connectors.TABLE, {"toolId": made["id"]})["description"])
        self.assertEqual(self.mcp(label=" 日" * 100, url="https://other.example/mcp")["connector"]["label"], ("日" + " 日" * 99)[:64].strip())
        # A row from before the limit is listed as it is.
        row = self.store.get_item(ME, connectors.TABLE, {"toolId": made["id"]})
        self.store.put_item(ME, connectors.TABLE, {**row, "label": long})
        self.assertIn(long, [c["label"] for c in connectors.listing(self.store, ME, DEVICE)["connectors"]])

    def test_another_server_deriving_the_same_name_gets_a_suffix_and_reconnecting_reuses_the_row(self):
        self.mcp(label="Linear", url="https://a.example/sse")
        self.assertEqual(self.mcp(label="Linear", url="https://b.example/sse")["connector"]["id"], "linear_2")
        again = self.mcp(label="Linear", url="https://a.example/sse")
        self.assertEqual(again["connector"]["id"], "linear")
        self.assertEqual(self.store.get_item(ME, "CustomerTools", {"toolId": "linear"})["version"], 2)

    def test_connect_refuses_no_tools_a_plain_key_and_a_plaintext_server(self):
        self.assertEqual(self.refused(connectors.connect_mcp, self.store, ME, {"serverUrl": "https://a.example", "tools": []}).code,
                         "CONNECTOR_MCP_NO_TOOLS_APPROVED")
        refused = self.refused(self.mcp, headers={"Authorization": f"Bearer {KEY}"})
        self.assertEqual((refused.code, refused.params["header"]), ("CONNECTOR_HEADER_PLAIN_TEXT_KEY", "Authorization"))
        self.assertNotIn(KEY, json.dumps(refused.body()))
        self.assertEqual(self.refused(self.mcp, url="http://a.example/sse").body(),
                         {"code": "UNSAFE_REQUEST_NOT_HTTPS", "params": {"scheme": "http"}})
        self.assertEqual(self.refused(connectors.connect_mcp, self.store, ME, {"tools": []}).code,
                         "CONNECTOR_MCP_CONNECT_URL_MISSING")
        self.assertEqual(self.store.query(ME, "CustomerTools"), [])

    def _operation(self, name, path="/pets/{id}"):
        return {"name": name, "description": f"Gets {name}", "method": "GET", "path": path,
                "parameters": {"type": "object", "properties": {"id": {"type": "string"}}, "required": ["id"]},
                "request": {"method": "GET", "url": "https://petstore.example/pets/{{args.id}}"},
                "responseTransform": {}}

    def test_a_valid_import_is_saved_as_active_openapi_rows_pointing_back_at_the_spec(self):
        spec = "https://petstore.example/openapi.json"
        result = connectors.import_openapi(self.store, ME, {"specUrl": spec, "credentialRef": "pets",
                                                            "operations": [self._operation("get_pet"), self._operation("get_owner")]})
        self.assertEqual((result["connector"]["kind"], result["connector"]["toolCount"], result["connector"]["label"]),
                         ("openapi", 2, "petstore.example"))
        self.assertEqual(result["connector"]["id"], connectors.slug_for(spec))
        rows = self.store.query(ME, "CustomerTools")
        self.assertEqual({(r["name"], r["origin"], r["originRef"], r["status"], r["credentialRef"]) for r in rows},
                         {("get_pet", "openapi", spec, "active", "pets"), ("get_owner", "openapi", spec, "active", "pets")})
        listed = connectors.listing(self.store, ME)["connectors"]
        self.assertEqual([(c["kind"], c["toolCount"]) for c in listed], [("openapi", 2)])
        self.assertEqual({t["name"] for t in connectors.tools(self.store, ME)["tools"]}, {"get_pet", "get_owner"})

    def test_an_import_is_refused_whole_for_duplicates_nothing_too_many_or_a_bad_operation(self):
        spec = "https://petstore.example/openapi.json"
        self.assertEqual(self.refused(connectors.import_openapi, self.store, ME, {
            "specUrl": spec, "operations": [self._operation("a1x"), self._operation("a1x")]}).body(),
            {"code": "CONNECTOR_IMPORT_DUPLICATE_NAMES", "params": {"names": "a1x"}})
        self.assertEqual(self.refused(connectors.import_openapi, self.store, ME, {"specUrl": spec, "operations": []}).code,
                         "CONNECTOR_IMPORT_NOTHING_SELECTED")
        many = [self._operation(f"op_{i:02d}") for i in range(21)]
        self.assertEqual(self.refused(connectors.import_openapi, self.store, ME, {"specUrl": spec, "operations": many}).params,
                         {"count": "21", "max": "20"})
        bad = {**self._operation("broken"), "request": "not json", "parameters": "{"}
        refused = self.refused(connectors.import_openapi, self.store, ME, {"specUrl": spec, "operations": [self._operation("fine"), bad]})
        self.assertEqual((refused.code, refused.params["failed"], refused.params["total"]),
                         ("CONNECTOR_IMPORT_OPERATIONS_INVALID", "1", "2"))
        self.assertEqual(self.refused(connectors.import_openapi, self.store, ME, {"operations": [self._operation("x1y")]}).code,
                         "CONNECTOR_IMPORT_SPEC_URL_MISSING")
        self.assertEqual(self.store.query(ME, "CustomerTools"), [])

    def test_the_list_holds_every_kind_by_label_and_names_this_mac_where_it_holds_the_key(self):
        self.mcp(label="Zeta", url="https://z.example/sse", credentialRef="zeta_key")
        self.mcp(label="Alpha", url="https://a.example/sse")
        self.server(name="Mid")
        connectors.store_credential(self.store, ME, {"toolType": "zeta_key"})
        listed = connectors.listing(self.store, ME, DEVICE)["connectors"]
        self.assertEqual([(c["label"], c["kind"]) for c in listed], [("Alpha", "mcp"), ("Mid", "local"), ("Zeta", "mcp")])
        self.assertEqual(listed[0]["macs"], [DEVICE])
        self.assertEqual(listed[2]["macs"], [DEVICE])
        self.assertEqual(listed[1]["local"]["secretNames"], ["GITHUB_TOKEN"])
        self.assertEqual(listed[1]["macs"], [])
        connectors.delete_credential(self.store, ME, "zeta_key")
        self.assertEqual(connectors.listing(self.store, ME, DEVICE)["connectors"][2]["macs"], [])

    def test_removing_a_connector_or_a_server_takes_it_out_of_every_preference(self):
        self.mcp()
        server = self.server()
        conversations_row = {"conversationId": "c1", "title": "Chat"}
        self.store.put_item(ME, "Conversation", conversations_row)
        coding_preferences.save(self.store, ME, "chat", "c1", {"level": "edit", "mcpServers": [
            {"kind": "connector", "id": "linear"}, {"kind": "local", "id": server["id"]}]})
        self.assertEqual(connectors.delete(self.store, ME, "linear"), {"id": "linear", "removed": 1, "rowsDeleted": 1})
        self.assertEqual(connectors.delete(self.store, ME, server["id"]), {"id": server["id"], "removed": 0, "rowsDeleted": 1})
        self.assertEqual(coding_preferences.one(self.store, ME, "chat", "c1")["mcpServers"], [])
        self.assertEqual(self.refused(connectors.delete, self.store, ME, "linear").body(),
                         {"code": "CONNECTOR_NOT_FOUND", "params": {"id": "linear"}})

    def test_a_connector_and_its_key_have_the_same_name_or_are_refused(self):
        spec = "https://petstore.example.com/openapi.json"
        ways = {
            "connect": lambda ref: self.mcp(credentialRef=ref)["connector"]["credentialRef"],
            "import": lambda ref: connectors.import_openapi(self.store, ME, {
                "specUrl": spec, "credentialRef": ref, "operations": [self._operation("list_pets")]})["connector"]["credentialRef"],
            "key": lambda ref: connectors.store_credential(self.store, ME, {"toolType": ref})["toolCredentialStatus"]["toolType"],
        }
        for case in KEY_NAMES:
            for way, name in ways.items():
                with self.subTest(way=way, ref=case["credentialRef"]):
                    self.store = MemoryStorage()
                    if case["name"] is not None:
                        self.assertEqual(name(case["credentialRef"]), case["name"])
                        continue
                    refused = self.refused(name, case["credentialRef"])
                    self.assertEqual((refused.status, refused.body()), (400, {"code": "KEY_NAME_INVALID"}))
                    self.assertEqual(self.store.query(ME, "CustomerTools") + self.store.query(ME, connectors.CREDENTIALS), [])

    def test_a_key_name_is_kept_and_a_value_is_refused_unread(self):
        status = connectors.store_credential(self.store, ME, {"toolType": "pets", "authType": "api_key"})["toolCredentialStatus"]
        self.assertEqual((status["toolType"], status["connected"]), ("pets", True))
        self.assertEqual([s["toolType"] for s in connectors.credentials(self.store, ME)["toolCredentialStatuses"]], ["pets"])
        refused = self.refused(connectors.store_credential, self.store, ME, {"toolType": "x", "credentials": {"api_key": KEY}})
        self.assertEqual(refused.code, "INVALID_REQUEST")
        self.assertNotIn(KEY, json.dumps(list(self.store.rows.values()), default=str))
        self.assertEqual(self.refused(connectors.store_credential, self.store, ME, {"toolType": " "}).code, "MISSING_PARAMETER")


class CodingPreferencesTest(_Store):
    def setUp(self):
        super().setUp()
        self.project = projects.create(self.store, ME, {"name": "Repo", "space": "build"})
        self.store.put_item(ME, "Conversation", {"conversationId": "c1", "title": "Chat", "projectId": self.project["projectId"]})
        self.store.put_item(ME, "CustomerGraphs", {"graphId": "g1", "name": "Fixer", "nodes": []})

    def test_a_chats_preference_beats_its_projects_and_the_project_applies_otherwise(self):
        coding_preferences.save(self.store, ME, "project", self.project["projectId"], {"level": "read"})
        self.assertEqual(coding_preferences.resolve(self.store, ME, "c1", None, False)["source"], "project")
        coding_preferences.save(self.store, ME, "chat", "c1", {"level": "edit_and_run"})
        resolved = coding_preferences.resolve(self.store, ME, "c1", None, False)
        self.assertEqual((resolved["level"], resolved["source"], resolved["projectId"]),
                         ("edit_and_run", "chat", self.project["projectId"]))

    def test_a_try_it_run_uses_the_agents_and_nothing_saved_is_none(self):
        self.assertEqual(coding_preferences.resolve(self.store, ME, "c1", "g1", True)["source"], "none")
        coding_preferences.save(self.store, ME, "agent", "g1", {"level": "edit"})
        self.assertEqual(coding_preferences.resolve(self.store, ME, None, "g1", True)["level"], "edit")
        self.assertEqual(coding_preferences.resolve(self.store, ME, "c1", "g1", False)["source"], "none")

    def test_save_read_list_and_clear_with_names(self):
        saved = coding_preferences.save(self.store, ME, "agent", "g1", {"level": "edit"})
        self.assertEqual((saved["scope"], saved["id"], saved["name"], saved["setBy"], saved["mcpServers"]),
                         ("agent", "g1", "Fixer", ME, []))
        self.assertEqual(coding_preferences.listing(self.store, ME)["preferences"][0]["name"], "Fixer")
        coding_preferences.clear(self.store, ME, "agent", "g1")
        self.assertEqual(self.refused(coding_preferences.one, self.store, ME, "agent", "g1").body(),
                         {"code": "CODING_PREFERENCE_NOT_FOUND", "params": {"scope": "agent"}})

    def test_another_partitions_targets_are_not_found_and_bad_scope_or_level_is_refused(self):
        self.assertEqual(self.refused(coding_preferences.save, self.store, "cust-2", "chat", "c1", {"level": "edit"}).code,
                         "CONVERSATION_NOT_FOUND")
        self.assertEqual(self.refused(coding_preferences.save, self.store, ME, "project", "nope", {"level": "edit"}).code,
                         "PROJECT_NOT_FOUND")
        self.assertEqual(self.refused(coding_preferences.save, self.store, ME, "agent", "nope", {"level": "edit"}).body(),
                         {"code": "AGENT_GRAPH_NOT_FOUND", "params": {"graphId": "nope"}})
        self.assertEqual(self.refused(coding_preferences.one, self.store, ME, "team", "x").code, "CODING_PREFERENCE_SCOPE_INVALID")
        self.assertEqual(self.refused(coding_preferences.save, self.store, ME, "chat", "c1", {"level": "admin"}).body(),
                         {"code": "CODING_PREFERENCE_LEVEL_INVALID", "params": {"level": "admin"}})

    def test_servers_are_kept_when_none_are_sent_and_must_be_the_partitions(self):
        server = mcp_servers.create(self.store, ME, {"name": "files", "command": "npx"})
        coding_preferences.save(self.store, ME, "chat", "c1", {"level": "edit", "mcpServers": [{"kind": "local", "id": server["id"]}]})
        kept = coding_preferences.save(self.store, ME, "chat", "c1", {"level": "read"})
        self.assertEqual(kept["mcpServers"], [{"kind": "local", "id": server["id"]}])
        resolved = coding_preferences.resolve(self.store, ME, "c1", None, False)
        self.assertEqual(resolved["mcpServers"][0], {"kind": "local", "id": server["id"], "name": "files", "command": "npx",
                                                     "args": [], "secretNames": []})
        self.assertEqual(self.refused(coding_preferences.save, self.store, ME, "chat", "c1",
                                      {"level": "edit", "mcpServers": [{"kind": "cloud", "id": "x"}]}).code,
                         "CODING_MCP_SERVER_KIND_INVALID")
        self.assertEqual(self.refused(coding_preferences.save, self.store, ME, "chat", "c1",
                                      {"level": "edit", "mcpServers": [{"kind": "connector", "id": "nope"}]}).body(),
                         {"code": "CODING_MCP_SERVER_NOT_FOUND", "params": {"id": "nope"}})

    def test_deleting_the_project_or_the_chat_forgets_its_preference(self):
        coding_preferences.save(self.store, ME, "project", self.project["projectId"], {"level": "read"})
        coding_preferences.save(self.store, ME, "chat", "c1", {"level": "edit"})
        projects.delete(self.store, ME, self.project["projectId"])
        conversations.delete(self.store, ME, "c1")
        self.assertEqual(coding_preferences.listing(self.store, ME)["preferences"], [])


if __name__ == "__main__":
    unittest.main()
