"""Connectors, Mac-run servers, coding preferences and this Mac's keys in the
sync client (UA-630), behaviour by behaviour as
desktop-app/src/sync/settings.test.ts had them: pushed after the rest with
`macKeys`, the server's connector names taken, a refused row kept here, removals,
a bundled agent's preference never going, a chat's preference waiting with its
chat, the clock clamp; the snapshot pulled whole with removals and what they
leave for Electron's vault; `macKeys` sent only when they change. Key values
never pass here: the sidecar holds none."""
import json
import unittest
from unittest import mock

from hosts.mac import db
from hosts.mac.sync import settings
from hosts.mac.sync.engine import BACKOFF_MS, DEBOUNCE_MS
from hosts.mac.tests import sandbox
from hosts.mac.tests.test_sync import NOW, P, RUNNER, Harness, new_id
from hosts.mac.sync.state import iso

load_tests = sandbox.whole_module(__name__)

SERVER_ID = f"lms_{'a' * 32}"
OTHER_SERVER = f"lms_{'b' * 32}"
SPEC = "https://api.example.com/openapi.json"
WORK_MAC = {"id": "88888888-8888-4888-8888-888888888888", "name": "Work Mac"}
DEVICE_NAME = "Ana's MacBook"


def operation(name: str = "list_issues") -> dict:
    return {"name": name, "description": "List the issues in the customer's tracker.", "method": "GET", "path": "/v1/issues",
            "parameters": {"type": "object", "properties": {"limit": {"type": "integer"}}, "required": []},
            "request": {"method": "GET", "url": "https://api.example.com/v1/issues", "headers": {"Authorization": "Bearer {{credential.api_key}}"},
                        "query": {"limit": "{{args.limit}}"}, "body": None},
            "responseTransform": {"mode": "json", "maxChars": 8000}}


class SettingsHarness(Harness):
    def __init__(self, test, **kw):
        super().__init__(test, device_name=DEVICE_NAME, **kw)
        from items import common

        real = common.now_iso
        common.now_iso = lambda: iso(self.clock.now)
        test.addCleanup(setattr, common, "now_iso", real)

    def mcp(self, name: str, url: str, *, label: str = "", credential_ref: str = "", headers=None, tools=None, partition: str = P) -> dict:
        from items import connectors

        body = {"serverUrl": url, "name": name, "label": label, "credentialRef": credential_ref, "headers": headers or {},
                "tools": tools or [{"name": "ask_question", "description": "Asks.", "inputSchema": {"type": "object"}}]}
        return connectors.connect_mcp(self.storage, partition, body)["connector"]

    def spec(self, ref: str = SPEC, credential_ref: str = "EXAMPLE", names=("list_issues",), partition: str = P) -> dict:
        from items import connectors

        return connectors.import_openapi(self.storage, partition, {"specUrl": ref, "credentialRef": credential_ref,
                                                                   "operations": [operation(n) for n in names]})["connector"]

    def mac_server(self, server_id: str = SERVER_ID, name: str = "Playwright", secret_names=("TOKEN",), partition: str = P) -> dict:
        from items import mcp_servers

        row = mcp_servers.create(self.storage, partition, {"name": name, "command": "npx", "args": ["@playwright/mcp"], "secretNames": list(secret_names)})
        # The id the page's create made is replaced by the one the test names, as the Build store's import keeps ids.
        stored = self.storage.get_item(partition, "CustomerLocalMcpServers", {"serverId": row["id"]})
        self.storage.delete_item(partition, "CustomerLocalMcpServers", {"serverId": row["id"]})
        self.state.unmark(partition, [("CustomerLocalMcpServers", row["id"])])
        self.storage.put_item(partition, "CustomerLocalMcpServers", {**stored, "serverId": server_id})
        return {**row, "id": server_id}

    def preference(self, scope: str, item_id: str, level: str = "edit", servers=None, partition: str = P) -> dict:
        from items import coding_preferences

        body = {"level": level, **({"mcpServers": servers} if servers is not None else {})}
        return coding_preferences.save(self.storage, partition, scope, item_id, body)

    def connectors(self, partition: str = P) -> list[dict]:
        from items import connectors

        return connectors.listing(self.storage, partition)["connectors"]

    def connector(self, connector_id: str):
        return next((c for c in self.connectors() if c["id"] == connector_id), None)

    def local_server(self, server_id: str):
        return self.storage.get_item(P, "CustomerLocalMcpServers", {"serverId": server_id})

    def saved(self, scope: str, item_id: str):
        return self.storage.get_item(P, "CodingPreferences", {"scope": f"{scope}#{item_id}"})

    def project(self, name: str = "Site", partition: str = P) -> str:
        project_id = new_id()
        self.storage.put_item(partition, "CustomerProjects", {"projectId": project_id, "name": name, "createdAt": self.stamp(), "updatedAt": self.stamp()})
        return project_id

    def pushes_with(self, table: str) -> list[dict]:
        return [p for p in self.server.pushes if table in p]


class SettingsTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.h = SettingsHarness(self)

    async def asyncTearDown(self):
        await self.h.client.stop()


class Push(SettingsTest):
    async def test_pushes_them_after_the_rest_with_this_macs_keys_and_the_server_keeps_each_then_the_snapshot_hash_is_this_macs(self):
        h = self.h
        chat = h.conversation("Chat")
        h.mcp("deepwiki", "https://mcp.deepwiki.com/mcp", label="DeepWiki")
        h.mcp("github", "https://api.githubcopilot.com/mcp/", label="GitHub", credential_ref="GITHUB",
              headers={"Authorization": "Bearer {{credential.token}}"}, tools=[{"name": "search_code", "description": "Searches code."}])
        h.spec()
        h.mac_server()
        h.sink.secrets[SERVER_ID] = {"TOKEN"}
        h.preference("chat", chat, "edit", [{"kind": "connector", "id": "github"}, {"kind": "local", "id": SERVER_ID}])
        h.sign_in()
        await h.synced()

        push = h.pushes_with("codingPreferences")[0]
        self.assertEqual(list(push), ["conversations", "pins", "connectors", "localMcpServers", "macKeys", "codingPreferences"])
        self.assertEqual(push["macKeys"], [{"deviceId": RUNNER, "deviceName": DEVICE_NAME, "localMcpServers": [SERVER_ID]}])
        self.assertEqual(h.sink.asked_servers, [{"id": SERVER_ID, "secretNames": ["TOKEN"]}])
        self.assertEqual((h.server.tools["deepwiki"]["provider"], h.server.tools["deepwiki"]["url"], h.server.tools["deepwiki"]["label"]),
                         ("mcp", "https://mcp.deepwiki.com/mcp", "DeepWiki"))
        self.assertEqual((h.server.tools["github"]["credentialRef"], h.server.tools["github"]["headers"], h.server.tools["github"]["tools"]),
                         ("GITHUB", {"Authorization": "Bearer {{credential.token}}"}, [{"name": "search_code", "description": "Searches code."}]))
        self.assertEqual((h.server.tools["list_issues"]["provider"], h.server.tools["list_issues"]["originRef"], h.server.tools["list_issues"]["credentialRef"]),
                         ("http", SPEC, "EXAMPLE"))
        self.assertEqual(h.server.tools["list_issues"]["request"], operation()["request"])
        self.assertEqual((h.server.local_servers[SERVER_ID]["name"], h.server.local_servers[SERVER_ID]["secretNames"],
                          h.server.local_servers[SERVER_ID]["devices"][RUNNER]["name"]), ("Playwright", ["TOKEN"], DEVICE_NAME))
        self.assertEqual(h.server.preferences[f"chat#{chat}"]["mcpServers"], [{"kind": "connector", "id": "github"}, {"kind": "local", "id": SERVER_ID}])
        self.assertEqual(h.state.pending_count(P), 0)
        self.assertNotIn("TOKEN\"", json.dumps(h.server.pushes).replace('"TOKEN"', ""), "secret names only, never a value")

        self.assertEqual(h.state.get(P)["settings_hash"], h.server.settings()["hash"])
        self.assertEqual(h.sink.keys, [{"account": P, "removedKeys": [], "removedServers": []}], "a run that pushed connectors: Electron uploads their keys")
        self.assertEqual(h.connector("github")["cloud"], False)
        pulls = len(h.server.pulls)
        await h.client.sync_now()
        self.assertEqual(h.server.pulls[-1]["settingsHash"], h.state.get(P)["settings_hash"])
        self.assertEqual(len(h.server.pulls), pulls + 1)
        self.assertEqual(len(h.sink.keys), 1, "nothing of the settings moved: no second word to Electron")

    async def test_keeps_which_connector_keys_the_cloud_has_and_since_when_as_the_server_wrote_it(self):
        h = self.h
        known = lambda: settings.connector_keys(h.storage, P)
        self.assertIsNone(known(), "nothing came yet")
        odd = "2026-12-28T09:15:02.123400Z"
        h.server.store_key("GITHUB", odd)
        h.server.store_key("UNUSED", "2026-12-28T09:15:02Z")
        h.sign_in()
        await h.synced()
        self.assertEqual(known(), {"GITHUB": odd, "UNUSED": "2026-12-28T09:15:02Z"})
        self.assertIsNone(settings.connector_keys(h.storage, "cus_2"))
        h.server.store_key("GITHUB", "2026-12-28T10:00:00Z")
        h.server.tool_credentials.discard("UNUSED")
        await h.client.sync_now()
        self.assertEqual(known(), {"GITHUB": "2026-12-28T10:00:00Z"})
        h.server.tool_credentials.clear()
        await h.client.sync_now()
        self.assertEqual(known(), {}, "it has none, and says so")

    async def test_asks_once_more_for_settings_an_earlier_version_applied_without_the_connector_keys(self):
        h = self.h
        h.server.store_key("GITHUB", "2026-12-28T10:00:00Z")
        h.sign_in()
        await h.synced()
        meta = settings.META_CONNECTOR_KEYS.format(partition=P)
        for key_times, kept in ((h.server.key_times, {"GITHUB": "2026-12-28T10:00:00Z"}), (None, None)):
            h.server.key_times = key_times
            await h.client.sync_now()
            h.storage.db.write(lambda conn: conn.execute("DELETE FROM engine_meta WHERE key = ?", (meta,)))
            asked = len(h.server.pulls)
            await h.client.sync_now()
            await h.client.sync_now()
            self.assertEqual([p.get("settingsHash") for p in h.server.pulls[asked:]], [None, h.server.settings()["hash"]], "once, also where the server doesn't say")
            self.assertEqual(settings.connector_keys(h.storage, P), kept)

    async def test_takes_the_name_the_server_gives_a_connector_the_preferences_following_and_the_same_name_after_a_lost_reply(self):
        h = self.h
        h.server.put_tool("github")
        chat = h.conversation("Chat")
        h.mcp("github", "https://api.githubcopilot.com/mcp/", label="GitHub")
        h.preference("chat", chat, "read", [{"kind": "connector", "id": "github"}])
        h.server.lose_replies = 1
        h.sign_in()
        await h.synced()
        self.assertIsNotNone(h.connector("github"))
        await h.timers.advance(BACKOFF_MS[0])

        self.assertEqual(h.server.tools["github_2"]["url"], "https://api.githubcopilot.com/mcp/")
        self.assertEqual([t["name"] for t in h.server.tools.values() if t["provider"] == "mcp"], ["github_2"])
        self.assertIsNone(h.connector("github"))
        self.assertEqual((h.connector("github_2")["ref"], h.connector("github_2")["label"]), ("https://api.githubcopilot.com/mcp/", "GitHub"))
        self.assertEqual(h.saved("chat", chat)["mcpServers"], [{"kind": "connector", "id": "github_2"}])
        self.assertEqual(h.server.preferences[f"chat#{chat}"]["mcpServers"], [{"kind": "connector", "id": "github_2"}])
        self.assertEqual(h.state.pending_count(P), 0)

    async def test_keeps_a_connector_the_server_refuses_on_this_mac_unremoved_by_a_snapshot_until_it_is_changed(self):
        h = self.h
        h.spec()
        h.server.put_tool("search_issues")
        clashing = h.spec("https://other.example.com/openapi.json", "OTHER", ("search_issues",))
        h.sign_in()
        await h.synced()

        self.assertEqual([(r["table"], r["id"], r["code"]) for r in h.server.refusals], [("connectors", clashing["id"], "SYNC_TOOL_NAME_TAKEN")])
        self.assertEqual(h.connector(clashing["id"])["ref"], "https://other.example.com/openapi.json")
        self.assertTrue(h.state.is_marked(P, "CustomerTools", "search_issues"))
        self.assertEqual(h.state.pending_count(P), 0)
        self.assertEqual(h.state.get(P)["settings_hash"], h.server.settings()["hash"])

        del h.server.tools["search_issues"]
        h.spec("https://other.example.com/openapi.json", "OTHER", ("search_issues",))
        await h.client.sync_now()
        self.assertEqual([t["name"] for t in h.server.connector_rows(clashing["id"])], ["search_issues"])
        self.assertFalse(h.state.is_marked(P, "CustomerTools", "search_issues"))

    async def test_pushes_a_removal_and_the_server_takes_the_connectors_key_with_it_unless_another_tool_uses_it(self):
        from items import connectors, mcp_servers

        h = self.h
        h.server.put_mcp_connector(name="linear", url="https://mcp.linear.app/mcp", credential_ref="SHARED", tools=[{"name": "list"}])
        h.server.put_mcp_connector(name="notion", url="https://mcp.notion.com/mcp", credential_ref="SHARED", tools=[{"name": "search"}])
        h.server.put_mcp_connector(name="jira", url="https://mcp.jira.example/mcp", credential_ref="JIRA", tools=[{"name": "find"}])
        h.server.store_key("SHARED")
        h.server.store_key("JIRA")
        h.server.put_local_server({"id": SERVER_ID, "name": "Playwright", "command": "npx", "args": [], "secretNames": [], "updatedAt": "2026-12-21T00:00:00Z"})
        h.sign_in()
        await h.synced()
        self.assertEqual(sorted(c["id"] for c in h.connectors()), sorted(["jira", "linear", "notion", SERVER_ID]))

        connectors.delete(h.storage, P, "linear")
        connectors.delete(h.storage, P, "jira")
        mcp_servers.delete(h.storage, P, SERVER_ID)
        await h.client.sync_now()

        self.assertEqual(sorted((t["table"], t["id"]) for t in h.server.pushes[-1]["tombstones"]),
                         [("connectors", "jira"), ("connectors", "linear"), ("localMcpServers", SERVER_ID)])
        self.assertEqual(list(h.server.tools), ["notion"])
        self.assertEqual(h.server.tool_credentials, {"SHARED"})
        self.assertEqual(len(h.server.local_servers), 0)
        self.assertEqual(h.state.pending_count(P), 0)

    async def test_never_pushes_a_bundled_agents_preference_and_no_snapshot_takes_it_away(self):
        h = self.h
        h.storage.put_item(P, "CodingPreferences", {"scope": "agent#bundled:codex", "level": "edit", "setBy": P, "setAt": h.stamp(),
                                                    "mcpServers": [], "updatedAt": h.stamp()})
        h.sign_in()
        await h.synced()
        self.assertEqual(h.pushes_with("codingPreferences"), [])
        self.assertEqual(h.saved("agent", "bundled:codex")["level"], "edit")
        self.assertEqual(h.state.pending_count(P), 0)

    async def test_keeps_a_preference_waiting_with_the_chat_it_names_rather_than_refused(self):
        h = self.h
        chat = h.conversation("Chat")
        h.preference("chat", chat, "read")
        h.server.refuse[("conversations", chat)] = "VERSION_DRAFT_CHANGED"
        h.sign_in()
        await h.synced()
        waiting = [("conversations", "VERSION_DRAFT_CHANGED"), ("pins", "SYNC_UNKNOWN_CONVERSATION"), ("codingPreferences", "CONVERSATION_NOT_FOUND")]
        self.assertEqual([(r["table"], r["code"]) for r in h.server.refusals], waiting + waiting)
        self.assertEqual(len(h.pushes_with("codingPreferences")), 2)
        self.assertEqual(h.pending("CodingPreferences"), [f"chat#{chat}"])

        h.server.refuse.clear()
        await h.client.sync_now()
        self.assertEqual(h.server.preferences[f"chat#{chat}"]["level"], "read")
        self.assertEqual(h.state.pending_count(P), 0)

    async def test_takes_the_clamp_of_a_clock_too_far_ahead_a_preference_by_its_scope_and_id(self):
        h = self.h
        project = h.project()
        h.server.put_project({"id": project, "name": "Site", "createdAt": "2026-12-01T00:00:00Z", "updatedAt": "2026-12-01T00:00:00Z"})
        h.clock.now += 10 * 60
        h.mcp("deepwiki", "https://mcp.deepwiki.com/mcp")
        h.preference("project", project, "read")
        h.clock.now -= 10 * 60
        h.sign_in()
        await h.synced()
        now = iso(NOW)
        self.assertEqual(h.server.preferences[f"project#{project}"]["updatedAt"], now)
        self.assertEqual(h.saved("project", project)["updatedAt"], now)
        self.assertEqual(h.storage.get_item(P, "CustomerTools", {"toolId": "deepwiki"})["updatedAt"], now)


class Pull(SettingsTest):
    async def test_brings_what_the_website_and_other_macs_have_and_removes_what_they_removed_telling_electron_what_to_forget(self):
        h = self.h
        project = h.project()
        h.server.put_project({"id": project, "name": "Site", "createdAt": "2026-12-01T00:00:00Z", "updatedAt": "2026-12-01T00:00:00Z"})
        h.server.put_mcp_connector(name="linear", url="https://mcp.linear.app/mcp", label="Linear", credential_ref="LINEAR",
                                   headers={"Authorization": "Bearer {{credential.token}}"}, tools=[{"name": "list_issues", "description": "Lists."}])
        h.server.put_mcp_connector(name="search", url="https://search.example/mcp", credential_ref="WEB_SEARCH", tools=[{"name": "q"}])
        h.server.put_mcp_connector(name="shared", url="https://shared.example/mcp", credential_ref="SHARED", tools=[{"name": "s"}])
        for name in ("wiki", "wiki2"):
            h.server.put_mcp_connector(name=name, url=f"https://{name}.example/mcp", credential_ref="WIKI", tools=[{"name": "w"}])
        h.server.store_key("LINEAR")
        h.server.put_local_server({"id": SERVER_ID, "name": "Playwright", "command": "npx", "args": ["@playwright/mcp"], "secretNames": ["TOKEN"],
                                   "updatedAt": "2026-12-20T00:00:00Z", "devices": {WORK_MAC["id"]: {"name": WORK_MAC["name"], "at": "2026-12-20T00:00:00Z"}}})
        h.server.preferences[f"project#{project}"] = {"scope": "project", "id": project, "level": "edit", "mcpServers": [{"kind": "connector", "id": "linear"}],
                                                      "setAt": "2026-12-20T00:00:00Z", "updatedAt": "2026-12-20T00:00:00Z"}
        h.mcp("mine", "https://mine.example/mcp", credential_ref="SHARED", partition="local")
        h.sink.secrets[SERVER_ID] = {"TOKEN"}
        h.sign_in()
        await h.synced()

        linear = h.connector("linear")
        self.assertEqual((linear["label"], linear["credentialRef"], linear["cloud"]), ("Linear", "LINEAR", True))
        row = h.storage.get_item(P, "CustomerTools", {"toolId": "linear"})
        self.assertEqual((json.loads(row["request"])["headers"], json.loads(row["discoveredTools"])),
                         ({"Authorization": "Bearer {{credential.token}}"}, [{"name": "list_issues", "description": "Lists."}]))
        self.assertEqual(h.connector("shared")["cloud"], False)
        self.assertEqual((h.local_server(SERVER_ID)["name"], h.local_server(SERVER_ID)["secretNames"], h.local_server(SERVER_ID)["macs"]),
                         ("Playwright", ["TOKEN"], [WORK_MAC]))
        self.assertEqual((h.saved("project", project)["level"], h.saved("project", project)["mcpServers"]), ("edit", [{"kind": "connector", "id": "linear"}]))
        self.assertEqual(h.state.pending_count(P), 0)
        self.assertEqual(h.sink.keys[-1], {"account": P, "removedKeys": [], "removedServers": []}, "a snapshot: Electron looks at the keys")

        # This Mac holds the server's secret: the next run says so, and the other Mac stays named.
        await h.client.sync_now()
        self.assertEqual(sorted(h.server.local_servers[SERVER_ID]["devices"]), sorted([RUNNER, WORK_MAC["id"]]))
        self.assertEqual(sorted(m["id"] for m in h.local_server(SERVER_ID)["macs"]), sorted([RUNNER, WORK_MAC["id"]]))

        for connector_id in ("linear", "search", "shared", "wiki"):
            h.server.remove_connector(connector_id)
        h.server.remove_local_server(SERVER_ID)
        h.sink.keys.clear()
        with self.assertLogs("hosts.mac.sync.engine", level="INFO") as logs:
            await h.client.sync_now()

        self.assertEqual([c["id"] for c in h.connectors()], ["wiki2"])
        self.assertIsNone(h.local_server(SERVER_ID))
        self.assertEqual(h.saved("project", project)["mcpServers"], [])
        # The removed connectors' keys go, except one the account's own connector still uses. This Mac's key of the
        # name SHARED is another one, so its connector keeps nothing of the account's. Electron keeps the built-in tool's itself.
        self.assertEqual(h.sink.keys, [{"account": P, "removedKeys": ["LINEAR", "SHARED", "WEB_SEARCH"], "removedServers": [{"id": SERVER_ID, "secretNames": ["TOKEN"]}]}])
        self.assertTrue(any("sync settings pulled written=2 removed=5" in line for line in logs.output))

    async def test_a_pulled_name_longer_than_one_can_be_is_cut_as_it_is_kept(self):
        from hosts.mac.sync import settings

        h = SettingsHarness(self)
        long = "Home NAS " + "\u2800 " * 9000
        settings._apply_connector(h.storage, h.state, P, {"id": "nas", "kind": "mcp", "label": long, "ref": "https://nas.example/mcp", "tools": [{"name": "a"}], "updatedAt": "2026-12-20T00:00:00Z"}, h.state.begin())
        settings._apply_server(h.storage, h.state, P, {"id": SERVER_ID, "name": long, "command": "npx", "updatedAt": "2026-12-20T00:00:00Z"}, h.state.begin())
        row = h.storage.get_item(P, "CustomerTools", {"toolId": "nas"})
        self.assertEqual((row["label"], len(row["description"]) < 200), (long[:64].strip(), True))
        self.assertEqual(h.storage.get_item(P, "CustomerLocalMcpServers", {"serverId": SERVER_ID})["name"], long[:64].strip())

    async def test_a_pulled_server_keeps_the_tools_arguments_reported_here_while_its_command_is_the_same(self):
        from hosts.mac.sync import settings

        h = SettingsHarness(self)
        schema = {"type": "object", "properties": {"path": {"type": "string"}}}
        kept = {"serverId": SERVER_ID, "name": "files", "command": "npx", "args": ["server-files"], "tools": [{"name": "read_file", "inputSchema": schema}],
                "updatedAt": "2026-12-01T00:00:00Z"}
        pulled = {"id": SERVER_ID, "name": "Files", "command": "npx", "args": ["server-files"], "tools": [{"name": "read_file"}, {"name": "new"}],
                  "updatedAt": "2026-12-20T00:00:00Z"}

        def tools(row: dict) -> list:
            h.storage.put_item(P, "CustomerLocalMcpServers", kept)
            h.state.unmark(P, [("CustomerLocalMcpServers", SERVER_ID)])
            settings._apply_server(h.storage, h.state, P, row, h.state.begin())
            return h.storage.get_item(P, "CustomerLocalMcpServers", {"serverId": SERVER_ID})["tools"]

        self.assertEqual(tools(pulled), [{"name": "read_file", "description": None, "inputSchema": schema}, {"name": "new", "description": None}])
        self.assertEqual(tools({**pulled, "command": "node"}), [{"name": "read_file", "description": None}, {"name": "new", "description": None}])

    async def test_lets_the_later_change_win_either_way_and_a_removal_made_here_over_an_earlier_change_there(self):
        from items import connectors

        h = self.h
        h.server.put_mcp_connector(name="deepwiki", url="https://mcp.deepwiki.com/mcp", label="Wiki (website)", tools=[{"name": "ask_question"}],
                                   updated_at=iso(NOW + 1))
        h.mcp("deepwiki", "https://mcp.deepwiki.com/mcp", label="Wiki (Mac, first)")
        h.sign_in()
        await h.synced()
        self.assertEqual(h.connector("deepwiki")["label"], "Wiki (website)")
        self.assertEqual(h.server.tools["deepwiki"]["label"], "Wiki (website)")

        h.clock.now = NOW + 2
        h.mcp("deepwiki", "https://mcp.deepwiki.com/mcp", label="Wiki (Mac)")
        h.server.put_mcp_connector(name="deepwiki", url="https://mcp.deepwiki.com/mcp", label="Wiki (website, earlier)", tools=[{"name": "ask_question"}],
                                   updated_at=iso(NOW + 1.5))
        await h.client.sync_now()
        self.assertEqual(h.server.tools["deepwiki"]["label"], "Wiki (Mac)")
        self.assertEqual(h.connector("deepwiki")["label"], "Wiki (Mac)")

        h.server.failures = {"status": 500, "remaining": 1}
        connectors.delete(h.storage, P, "deepwiki")
        await h.client.sync_now()
        h.server.put_mcp_connector(name="deepwiki", url="https://mcp.deepwiki.com/mcp", label="Wiki again", tools=[{"name": "ask_question"}],
                                   updated_at=iso(NOW + 1.8))
        await h.client.sync_now()
        self.assertIsNone(h.connector("deepwiki"))
        self.assertNotIn("deepwiki", h.server.tools)


class FirstSync(unittest.IsolatedAsyncioTestCase):
    """A connector and a coding preference are known by a name, so the account may have its own under that of one
    that was only ever here: a deletion from before the account's first pull says nothing about it."""
    CONNECTOR, PREFERENCE = "CustomerTools#github", "CodingPreferences#agent#bundled:build"

    def start(self, **kw) -> SettingsHarness:
        h = SettingsHarness(self, **kw)
        self.addAsyncCleanup(h.client.stop)
        h.server.put_mcp_connector(name="github", url="https://api.githubcopilot.com/mcp/", label="GitHub", tools=[{"name": "search"}])
        return h

    async def first_sync(self, h: SettingsHarness) -> list[str]:
        """The account's connectors in the cloud after it, which are this Mac's too."""
        h.sign_in()
        await h.settle()
        self.assertEqual((h.status()["phase"], h.status()["lastError"], h.state.pending_count(P)), ("idle", None, 0))
        self.assertEqual([c["id"] for c in h.connectors()], list(h.server.tools))
        return list(h.server.tools)

    def of_0_1_1(self, pulled_at=None):
        """The file the 0.1.1 engine left: "github" and a preference added and removed on This Mac, a chat, and all of it attached."""
        def write(path: str) -> None:
            with mock.patch.object(db, "MIGRATIONS", db.MIGRATIONS[:7]):
                db.migrate(path)
            conn = db.connect(path)
            chat = {"conversationId": self.chat, "title": "Mac chat", "client": "MAC_APP", "createdAt": iso(NOW), "updatedAt": iso(NOW)}
            for account in (P, "local"):
                rows = [("Conversation", self.chat, chat)] if account == P else []
                for pk in (self.CONNECTOR, self.PREFERENCE, f"Conversation#{self.gone}"):
                    table, item_id = pk.split("#", 1)
                    rows.append(("ItemTombstones", pk, {"tombstoneKey": pk, "table": table, "itemId": item_id, "deletedAt": iso(NOW), "updatedAt": iso(NOW)}))
                for table, pk, body in rows:
                    conn.execute("INSERT INTO items (account_id, tbl, pk, body) VALUES (?, ?, ?, ?)", (account, table, pk, json.dumps({**body, "customerId": account})))
                    if account == P:
                        conn.execute("INSERT INTO sync_marks (account_id, tbl, pk) VALUES (?, ?, ?)", (account, table, pk))
            conn.execute("INSERT INTO sync_state (account_id, last_error, last_pull_at) VALUES (?, 'NETWORK', ?)", (P, pulled_at))
            conn.close()

        self.chat, self.gone = new_id(), new_id()
        return write

    def deletions(self, h: SettingsHarness, account: str) -> list[str]:
        return sorted(r["tombstoneKey"] for r in h.storage.query(account, "ItemTombstones"))

    async def test_a_mac_attached_by_an_earlier_version_removes_no_connector_of_the_account(self):
        h = self.start(before=self.of_0_1_1())
        self.assertEqual(self.deletions(h, P), [f"Conversation#{self.gone}"])
        self.assertEqual(self.deletions(h, "local"), [self.PREFERENCE, f"Conversation#{self.gone}", self.CONNECTOR])
        self.assertEqual(sorted(h.state.marked(P)), [("Conversation", self.chat), ("ItemTombstones", f"Conversation#{self.gone}")])
        self.assertEqual(await self.first_sync(h), ["github"])
        self.assertIn(self.chat, h.server.conversations)

    async def test_a_removal_of_an_account_that_was_pulled_before_the_update_still_goes_up(self):
        h = self.start(before=self.of_0_1_1(pulled_at=iso(NOW)))
        self.assertEqual(self.deletions(h, P), [self.PREFERENCE, f"Conversation#{self.gone}", self.CONNECTOR])
        self.assertEqual(await self.first_sync(h), [])

    async def test_a_connector_added_and_removed_before_the_first_pull_leaves_the_accounts_own(self):
        from items import coding_preferences, connectors

        h = self.start()
        h.sign_in(mode="cached")
        h.mcp("github", "https://elsewhere.example.com/mcp")
        connectors.delete(h.storage, P, "github")
        chat = h.conversation("Mine")
        h.preference("chat", chat)
        coding_preferences.clear(h.storage, P, "chat", chat)
        self.assertEqual(list(h.state.marked(P)), [("Conversation", chat)])
        self.assertEqual(await self.first_sync(h), ["github"])
        # From then on a removal is one of what the account has.
        connectors.delete(h.storage, P, "github")
        await h.client.sync_now()
        self.assertEqual((list(h.server.tools), h.connectors()), ([], []))


class ThisMacsKeys(SettingsTest):
    async def test_tells_the_server_which_servers_it_holds_every_secret_of_again_when_that_changes_and_nothing_when_it_doesnt(self):
        h = self.h
        h.mac_server(SERVER_ID, "Playwright", ("TOKEN",))
        h.mac_server(OTHER_SERVER, "Files", ())
        h.sign_in()
        await h.synced()
        self.assertEqual([p["macKeys"] for p in h.pushes_with("macKeys")], [[{"deviceId": RUNNER, "deviceName": DEVICE_NAME, "localMcpServers": [OTHER_SERVER]}]])
        self.assertEqual(h.server.local_servers[SERVER_ID]["devices"], {})
        self.assertEqual(h.server.local_servers[OTHER_SERVER]["devices"][RUNNER]["name"], DEVICE_NAME)

        await h.client.sync_now()
        self.assertEqual(len(h.pushes_with("macKeys")), 1)

        h.sink.secrets[SERVER_ID] = {"TOKEN"}
        h.client.local_changed()
        await h.timers.advance(DEBOUNCE_MS)
        self.assertEqual(h.pushes_with("macKeys")[-1]["macKeys"][0]["localMcpServers"], sorted([SERVER_ID, OTHER_SERVER]))
        self.assertEqual(h.server.local_servers[SERVER_ID]["devices"][RUNNER]["name"], DEVICE_NAME)
        self.assertEqual(h.local_server(SERVER_ID)["macs"], [{"id": RUNNER, "name": DEVICE_NAME}])

    async def test_sends_nothing_of_what_this_mac_kept_apart_and_its_settings_once_attached(self):
        h = self.h
        h.mcp("github", "https://api.githubcopilot.com/mcp/", credential_ref="GITHUB", partition="local")
        h.mac_server(SERVER_ID, partition="local")
        h.sign_in()
        await h.synced()
        self.assertEqual(h.status()["local"], {"conversations": 0, "projects": 0, "agents": 0, "jobs": 0, "instructions": 0, "parts": 0, "connectors": 2})
        self.assertEqual(h.pushes_with("connectors") + h.pushes_with("localMcpServers"), [])
        self.assertEqual(len(h.server.tools) + len(h.server.local_servers), 0)

        h.storage.attach_partition("local", P)
        h.client.run("attach")
        await h.synced()
        self.assertEqual(h.server.tools["github"]["url"], "https://api.githubcopilot.com/mcp/")
        self.assertEqual(h.server.local_servers[SERVER_ID]["name"], "Playwright")
        self.assertEqual(h.status()["local"]["connectors"], 0)
        self.assertEqual(h.state.pending_count(P), 0)

    async def test_attaches_a_connector_the_account_has_under_the_same_id_the_same_address_is_the_same_connector(self):
        h = self.h
        h.server.put_mcp_connector(name="notion", url="https://mcp.notion.com/mcp", tools=[{"name": "search"}], updated_at="2026-12-01T00:00:00Z")
        h.server.put_mcp_connector(name="deepwiki", url="https://mcp.deepwiki.com/mcp", label="Old label", tools=[{"name": "ask_question"}],
                                   updated_at="2026-12-01T00:00:00Z")
        chat = h.conversation("Chat", partition="local")
        h.mcp("notion", "https://notes.example/mcp", label="My notes", partition="local")
        h.mcp("deepwiki", "https://mcp.deepwiki.com/mcp", label="DeepWiki", partition="local")
        h.preference("chat", chat, "read", [{"kind": "connector", "id": "notion"}, {"kind": "connector", "id": "deepwiki"}], partition="local")
        h.sign_in()
        await h.synced()
        self.assertEqual(sorted(c["id"] for c in h.connectors()), ["deepwiki", "notion"])

        h.storage.attach_partition("local", P)
        h.client.run("attach")
        await h.synced()

        self.assertEqual(sorted((c["id"], c["ref"], c["label"]) for c in h.connectors()), sorted([
            ("deepwiki", "https://mcp.deepwiki.com/mcp", "DeepWiki"), ("notion", "https://mcp.notion.com/mcp", "mcp.notion.com"),
            ("notion_2", "https://notes.example/mcp", "My notes")]))
        self.assertEqual(h.server.tools["notion_2"]["url"], "https://notes.example/mcp")
        self.assertEqual(h.server.tools["deepwiki"]["label"], "DeepWiki")
        self.assertEqual(h.saved("chat", chat)["mcpServers"], [{"kind": "connector", "id": "notion_2"}, {"kind": "connector", "id": "deepwiki"}])
        self.assertEqual(h.server.preferences[f"chat#{chat}"]["mcpServers"], [{"kind": "connector", "id": "notion_2"}, {"kind": "connector", "id": "deepwiki"}])
        self.assertEqual(h.state.pending_count(P), 0)


if __name__ == "__main__":
    unittest.main()
