"""Connector, Mac-run server, key-name and coding preference routes on the
Mac's SQLite storage, in-process (UA-613)."""
import json

from hosts.mac.tests.test_items_routes import ItemRoutes

DEVICE = json.dumps({"id": "mac-1", "name": "Ana's MacBook"})


class ConnectorRoutesTest(ItemRoutes):
    def test_a_mac_run_server_its_tools_and_a_preference_that_allows_it(self):
        created = self.call("POST", "/local-mcp-servers", json={"name": "files", "command": "npx",
                                                               "args": ["-y", "server-files"], "secretNames": ["TOKEN"]})
        self.assertEqual(created.status_code, 201)
        server = created.json()
        self.assertEqual(set(server) - {"askBeforeAgentUse"},
                         {"id", "name", "command", "args", "secretNames", "tools", "toolsReportedAt", "createdAt",
                          "updatedAt", "macs"})
        tools = self.call("PUT", f"/local-mcp-servers/{server['id']}/tools", json={"tools": [{"name": "read_file"}]})
        self.assertEqual(tools.json()["tools"], [{"name": "read_file", "description": None}])
        self.turn_rows("local", "c1")
        saved = self.call("PUT", "/coding-preferences/chat/c1",
                          json={"level": "edit", "mcpServers": [{"kind": "local", "id": server["id"]}]})
        self.assertEqual((saved.status_code, saved.json()["name"], saved.json()["mcpServers"]),
                         (200, "Trip", [{"kind": "local", "id": server["id"]}]))
        self.assertEqual(len(self.call("GET", "/coding-preferences").json()["preferences"]), 1)
        self.assertEqual(self.call("DELETE", f"/local-mcp-servers/{server['id']}").status_code, 204)
        self.assertEqual(self.call("GET", "/coding-preferences/chat/c1").json()["mcpServers"], [])
        self.assertEqual(self.call("DELETE", "/coding-preferences/chat/c1").status_code, 204)
        missing = self.call("DELETE", "/coding-preferences/chat/c1")
        self.assertEqual((missing.status_code, missing.json()),
                         (404, {"code": "CODING_PREFERENCE_NOT_FOUND", "params": {"scope": "chat"}}))

    def test_connect_list_and_remove_an_mcp_server_and_the_rows_a_run_reads(self):
        connected = self.call("POST", "/connectors/mcp/connect", json={
            "serverUrl": "https://mcp.linear.example/sse", "label": "Linear", "credentialRef": "linear_key",
            "headers": {"Authorization": "Bearer {{credential.linear_key}}"},
            "tools": [{"name": "list_issues", "description": "Lists issues"}]})
        self.assertEqual(connected.json()["connector"]["id"], "linear")
        self.assertEqual(self.call("POST", "/tool-credentials", json={"toolType": "linear_key"}).status_code, 200)
        listed = self.client.get("/api/v1/connectors", headers={"X-Identity": self.identity_local(), "X-Device": DEVICE})
        [connector] = listed.json()["connectors"]
        self.assertEqual((connector["kind"], connector["toolCount"], connector["macs"]),
                         ("mcp", 1, [{"id": "mac-1", "name": "Ana's MacBook"}]))
        records = self.store.tool_records("local")
        self.assertEqual([(r["name"], r["provider"], r["status"]) for r in records], [("linear", "mcp", "active")])
        self.assertEqual([s["toolType"] for s in self.call("GET", "/tool-credentials").json()["toolCredentialStatuses"]],
                         ["linear_key"])
        self.assertEqual(self.call("DELETE", "/connectors/linear").json(), {"id": "linear", "removed": 1, "rowsDeleted": 1})
        self.assertEqual(self.call("DELETE", "/tool-credentials/linear_key").status_code, 204)
        self.assertEqual(self.store.tool_records("local"), [])

    def test_a_key_value_never_reaches_the_engine(self):
        value = "-".join(["sk", "".join(f"{c}{c.lower()}{i % 10}" for i, c in enumerate("ABCDEFGHIJKL"))])
        response = self.call("POST", "/tool-credentials", json={"toolType": "pets", "credentials": {"api_key": value}})
        self.assertEqual((response.status_code, response.json()), (400, {"code": "INVALID_REQUEST"}))
        rows = self.database.conn().execute("SELECT body FROM items").fetchall()
        self.assertFalse(any(value in r[0] for r in rows))
        self.assertEqual(self.call("GET", "/tool-credentials/sealing-key").json(), {"local": True})

    def test_the_web_search_key_is_a_vendor_key_handed_to_the_keys_routes(self):
        from unittest import mock

        status = {"toolType": "WEB_SEARCH", "authType": "API_KEY", "connected": True, "connectedAt": None, "settings": None}
        kept = mock.AsyncMock(return_value={"toolCredentialStatus": status})
        dropped = mock.AsyncMock(return_value=None)
        with mock.patch("hosts.mac.keys.store_web_search", kept), mock.patch("hosts.mac.keys.delete_web_search", dropped), \
                mock.patch("hosts.mac.keys.web_search_status", return_value=status):
            body = {"toolType": "WEB_SEARCH", "authType": "API_KEY", "credentials": {"api_key": "tvly-x"}}
            self.assertEqual(self.call("POST", "/tool-credentials", json=body).json(), {"toolCredentialStatus": status})
            kept.assert_awaited_once_with("local", body)
            self.assertEqual(self.call("POST", "/tool-credentials", json={"toolType": "linear_key"}).status_code, 200)
            listed = self.call("GET", "/tool-credentials").json()["toolCredentialStatuses"]
            self.assertEqual([s["toolType"] for s in listed], ["WEB_SEARCH", "linear_key"])
            self.assertEqual(self.call("DELETE", "/tool-credentials/WEB_SEARCH").status_code, 204)
            dropped.assert_awaited_once_with("local")
        rows = self.database.conn().execute("SELECT body FROM items").fetchall()
        self.assertFalse(any("tvly-x" in r[0] for r in rows))

    def test_discovery_and_preview_are_the_apps(self):
        for path in ("/connectors/mcp/discover", "/connectors/openapi/preview"):
            response = self.call("POST", path, json={"serverUrl": "https://x.example"})
            self.assertEqual((response.status_code, response.json()), (404, {"code": "ENGINE_ROUTE_UNKNOWN"}), path)

    def identity_local(self):
        from hosts.mac.tests.test_items_routes import LOCAL

        return LOCAL
