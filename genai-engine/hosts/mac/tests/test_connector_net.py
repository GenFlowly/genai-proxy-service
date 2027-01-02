"""The cloud's own connector code on the Mac (UA-963): McpTool, HttpTool, the MCP discovery and the
OpenAPI preview, with every request through Electron's connector gateway on the host socket
(connector_net.py) and the key as markers (credentials.py). The gateway is a fake that keeps to
the app's rules (fake_gateway.py), with an MCP server and an API behind it, and the real key.

What must hold: the sidecar names a connector or a draft and never an address; it sends no
connector header to an MCP server; markers stand where the template puts the key and nowhere else
(misplaced_key refuses before anything is sent); a refusal with a code of the catalog reads as the
cloud's, any other as a call that didn't go through; what the gateway gives back with the key as
its marker reads as the cloud's answer with the key in it. No byte of the key crosses the socket.
"""
import asyncio
import base64
import json
import pathlib
import re
import secrets
import threading
import unittest
from unittest.mock import AsyncMock, patch

import connectors_discovery
import ports
from graph.customer_tools import build_tools
from graph.tool_credentials import secrets_accessor
from graph_tools import messages as tool_messages
from graph_tools.base import ToolContext
from graph_tools.providers import mcp_tool, safe_client
from graph_tools.providers.http_tool import REDACTED_NOTE, ToolDefinitionError
from graph_tools.providers.keys import StoredKey, misplaced_key
from graph_tools.providers.mcp_tool import MAX_RESULT_CHARS
from graph_tools.providers.safe_client import HttpResponse, UnsafeRequestError
from hosts.mac import credentials, hostclient
from hosts.mac.connector_net import TICKET, MacConnectorNet
from hosts.mac.credentials import GatewayCredentials
from hosts.mac.tests.fake_gateway import REAL_KEY
from hosts.mac.tests.harness import FakeHost, Script, cleanup, short_dir
from ports import partition
from ports.connector_net import Via

P = "cust-1"
NOTES_URL = "https://notes.example.com/mcp"
API = "https://api.example.com"
SPEC_URL = f"{API}/openapi.json"
HEADERS = {"Authorization": "Bearer {{credential.token}}"}
KEY_PLACES = json.loads((pathlib.Path(__file__).resolve().parents[3] / "tests" / "fixtures" / "key_places.json").read_text())

# Every code the gateway refuses with that the apps have words for, with the params it sends.
CATALOG_REFUSALS = {
    "CONNECTOR_ADDRESS_NOT_ALLOWED": {"address": "https://notes.example.com"},
    "CONNECTOR_KEY_NOT_ALLOWED": {"address": "https://notes.example.com"},
    "CONNECTOR_ADDRESS_DENIED": {"address": "https://notes.example.com", "until": "Jan 1, 10:00"},
    "CONNECTOR_KEY_DENIED": {"address": "https://notes.example.com", "until": "Jan 1, 10:00"},
    "CONNECTOR_KEY_NOT_ON_MAC": {},
    "CONNECTOR_ACCOUNT_NOT_IN_USE": {},
    "UNSAFE_REQUEST_HOST_NOT_PUBLIC": {"host": "notes.example.com"},
    "TOOL_KEY_PLACE_NOT_ALLOWED": {"placeholder": "{{credential.token}}"},
}


def _mcp_row(**overrides):
    row = {"customerId": P, "name": "notes", "provider": "mcp", "status": "active", "description": "Notes.",
           "credentialRef": "NOTES", "request": {"url": NOTES_URL, "headers": HEADERS},
           "discoveredTools": [{"name": "find-notes", "description": "Finds notes.",
                                "inputSchema": {"type": "object", "properties": {"q": {"type": "string"}}}}]}
    row.update(overrides)
    return row


def _op_row(request=None, **overrides):
    row = {"customerId": P, "name": "find_items", "provider": "http", "status": "active", "description": "Finds items.",
           "origin": "openapi", "originRef": SPEC_URL, "credentialRef": "NOTES",
           "parameters": {"type": "object", "properties": {"q": {"type": "string"}}},
           "request": request or {"method": "GET", "url": f"{API}/v1/items", "query": {"q": "{{args.q}}"},
                                  "headers": {"X-Key": "{{credential.token}}"}},
           "responseTransform": {"mode": "text"}}
    row.update(overrides)
    return row


SPEC = {"openapi": "3.0.0", "info": {"title": "Items API", "version": "1"}, "servers": [{"url": API}],
        "paths": {"/v1/items": {"get": {"operationId": "findItems", "summary": "Finds items."}}}}


class _Relay:
    """A Unix socket in front of the fake host that keeps every byte each way."""

    def __init__(self, path: str, target: str):
        self.path, self.target = path, target
        self.sent = bytearray()
        self.received = bytearray()
        self.loop = asyncio.new_event_loop()
        self.ready = threading.Event()
        threading.Thread(target=self._run, daemon=True).start()
        self.ready.wait(5)

    def _run(self):
        asyncio.set_event_loop(self.loop)

        async def pipe(reader, writer, into):
            try:
                while data := await reader.read(65536):
                    into.extend(data)
                    writer.write(data)
                    await writer.drain()
            except (ConnectionError, OSError):
                pass
            finally:
                writer.close()

        async def serve(reader, writer):
            up_reader, up_writer = await asyncio.open_unix_connection(self.target)
            await asyncio.gather(pipe(reader, up_writer, self.sent), pipe(up_reader, writer, self.received))

        async def main():
            self.server = await asyncio.start_unix_server(serve, path=self.path)
            self.ready.set()
            await self.server.serve_forever()

        try:
            self.loop.run_until_complete(main())
        except asyncio.CancelledError:
            pass
        finally:
            self.loop.close()

    def stop(self):
        self.loop.call_soon_threadsafe(self.server.close)


class ConnectorNetTest(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.base = short_dir("cnet")
        cls.token = base64.b64encode(secrets.token_bytes(32))
        cls.script = Script()
        cls.fake_host = FakeHost(str(cls.base / "host.sock"), cls.token, cls.script).start()
        cls.relay = _Relay(str(cls.base / "relay.sock"), cls.fake_host.socket_path)

    @classmethod
    def tearDownClass(cls):
        cls.relay.stop()
        cls.fake_host.stop()
        cleanup(cls.base)

    def setUp(self):
        self.gateway = self.script.gateway
        self.gateway.__init__()
        self.gateway.hold_key(P, "NOTES")
        self.gateway.add_mcp(P, "notes", NOTES_URL, HEADERS, "NOTES")
        self.gateway.add_operation(P, "api-example-com", "find_items", "GET", f"{API}/v1/items", "NOTES")
        self.socket = hostclient.HostSocket(self.relay.path, self.token)
        earlier = hostclient._host
        hostclient.install(self.socket)
        self.addCleanup(hostclient.install, earlier)
        for name, impl in (("connector_net", MacConnectorNet(self.socket)), ("credentials", GatewayCredentials())):
            ports.install(name, impl)
            self.addCleanup(ports.uninstall, name)
        credentials.forget()
        self.addCleanup(credentials.forget)

    # --- helpers ----------------------------------------------------------------

    def tool(self, row, name):
        with patch("items.connectors.slug_for", return_value="api-example-com"):
            return build_tools(row)[name]

    async def run_tool(self, tool, args=None, agent="Helper"):
        with partition.use(P):
            resolved = await asyncio.to_thread(ports.installed("credentials").tools, P, {tool.credential_ref} - {None})
            context = ToolContext(customer_id=P, store=None, secrets=secrets_accessor(resolved), runtime={"agent_name": agent})
            return (await tool.run(args if args is not None else {"q": "fences"}, context)).content

    async def discover(self, draft="d1", headers=None, credential_ref="NOTES"):
        self.gateway.drafts[draft] = {"partition": P, "kind": "mcp", "url": NOTES_URL, "headers": HEADERS, "credentialRef": "NOTES"}
        with partition.use(P):
            return await connectors_discovery.discover_mcp(P, NOTES_URL, credential_ref, HEADERS if headers is None else headers,
                                                           via=Via(draft=draft))

    async def preview(self, draft="s1", url=SPEC_URL):
        self.gateway.drafts[draft] = {"partition": P, "kind": "spec", "url": url}
        with partition.use(P):
            return await connectors_discovery.preview_openapi(P, url, via=Via(draft=draft))

    def sent(self, *kinds):
        return [r for r in self.gateway.requests if not kinds or r["kind"] in kinds]

    # --- MCP --------------------------------------------------------------------

    async def test_an_mcp_call_goes_through_the_gateway_for_the_connector_with_none_of_its_headers(self):
        text = await self.run_tool(self.tool(_mcp_row(), "notes_find_notes"))
        self.assertEqual(text, "found fences")
        kinds = [r["kind"] for r in self.sent("check", "mcp")]
        self.assertEqual(kinds[0], "check")
        self.assertGreaterEqual(kinds.count("mcp"), 3, kinds)
        for request in self.sent("check", "mcp"):
            self.assertTrue(request["target"].startswith("/connector/notes/"), request["target"])
            self.assertEqual(request["headers"]["x-engine-partition"], P)
            self.assertEqual(request["headers"]["x-engine-agent"], "Helper")
            self.assertNotIn("authorization", request["headers"])
            self.assertNotIn("x-engine-ticket", request["headers"])
        for request in self.sent("mcp"):
            self.assertLessEqual(set(request["headers"]) - {"host", "content-length", "user-agent", "accept-encoding", "connection"},
                                 {"accept", "content-type", "mcp-session-id", "mcp-protocol-version", "last-event-id",
                                  "x-engine-agent", "x-engine-auth", "x-engine-nonce", "x-engine-time", "x-engine-partition"})
        self.assertEqual({u["url"] for u in self.gateway.upstream}, {NOTES_URL})
        self.assertEqual({u["headers"]["authorization"] for u in self.gateway.upstream}, {f"Bearer {REAL_KEY}"})

    async def test_an_answer_as_server_sent_events_comes_through(self):
        self.gateway.mcp.sse = True
        self.assertEqual(await self.run_tool(self.tool(_mcp_row(), "notes_find_notes")), "found fences")

    async def test_a_call_with_a_ticket_says_it_on_every_request(self):
        token = TICKET.set("ticket-123")
        try:
            await self.run_tool(self.tool(_mcp_row(), "notes_find_notes"))
            await self.run_tool(self.tool(_op_row(), "find_items"))
        finally:
            TICKET.reset(token)
        self.assertEqual({r["headers"].get("x-engine-ticket") for r in self.sent("check", "mcp", "op")}, {"ticket-123"})

    async def test_an_agent_name_is_sent_percent_encoded(self):
        await self.run_tool(self.tool(_op_row(), "find_items"), agent="Näh agent/1")
        [op] = self.sent("op")
        self.assertEqual(op["headers"]["x-engine-agent"], "N%C3%A4h%20agent%2F1")

    async def test_the_answer_is_cut_for_chat(self):
        self.gateway.mcp.answer = lambda tool, args, headers: ("x" * 20000, False)
        text = await self.run_tool(self.tool(_mcp_row(), "notes_find_notes"))
        self.assertEqual(text, "x" * MAX_RESULT_CHARS + "\n\n[truncated]")

    async def test_a_key_the_vault_doesnt_hold_reads_as_not_connected_and_nothing_is_sent(self):
        self.gateway.vault.clear()
        for row, name in ((_mcp_row(), "notes_find_notes"), (_op_row(), "find_items")):
            with self.subTest(name):
                text = await self.run_tool(self.tool(row, name))
                self.assertEqual(text, f"'{name}' is not connected yet — no credentials are stored for it. "
                                       "Tell the user to connect it in Settings, then try again.")
        self.assertEqual([r["kind"] for r in self.sent()], ["keys"])

    async def test_a_server_that_echoes_the_key_reads_as_the_clouds_answer(self):
        self.gateway.mcp.answer = lambda tool, args, headers: (f"you sent {headers.get('authorization')}", False)
        mac = await self.run_tool(self.tool(_mcp_row(), "notes_find_notes"))
        self.assertNotIn("gateway.key", mac)
        ports.uninstall("connector_net")
        cloud_tool = build_tools(_mcp_row())["notes_find_notes"]
        context = ToolContext(customer_id=P, store=None,
                              secrets=secrets_accessor({"NOTES": StoredKey("NOTES", {"token": REAL_KEY})}))
        with patch.object(type(cloud_tool), "_call", AsyncMock(return_value=type("R", (), {
                "content": [type("B", (), {"text": f"you sent Bearer {REAL_KEY}"})()], "is_error": False})())), \
                patch.object(mcp_tool, "validate_url", return_value=("h", 443)):
            cloud = (await cloud_tool.run({"q": "fences"}, context)).content
        self.assertEqual(mac, cloud)
        self.assertEqual(mac, "you sent Bearer [redacted]")

    async def test_the_transport_refuses_any_url_but_the_connectors(self):
        net = ports.installed("connector_net")
        with partition.use(P):
            client = net.mcp_client(Via(connector_id="notes"), NOTES_URL, {"Authorization": "Bearer gateway.key.token."})
        async with client:
            for url in ("https://evil.example.com/mcp", f"{NOTES_URL}/other", f"{NOTES_URL}?x=1", "https://notes.example.com:8443/mcp"):
                with self.subTest(url), self.assertRaises(UnsafeRequestError):
                    await client.post(url, json={})
        self.assertEqual(self.sent(), [])

    async def test_nothing_goes_without_a_connector_or_a_draft(self):
        net = ports.installed("connector_net")
        with partition.use(P):
            for call in (lambda: net.check(None, NOTES_URL, customer_id=P), lambda: net.check(Via(), NOTES_URL, customer_id=P),
                         lambda: net.request(Via(connector_id="notes"), "GET", f"{API}/v1", headers={},
                                             json_body=None, form_body=None, timeout=5, max_bytes=100),
                         lambda: net.fetch_spec(Via(connector_id="notes"), SPEC_URL, max_bytes=10, timeout=5)):
                with self.assertRaises(UnsafeRequestError):
                    await call()
            with self.assertRaises(UnsafeRequestError):
                net.mcp_client(None, NOTES_URL, {})
        self.assertEqual(self.sent(), [])

    async def test_an_address_that_isnt_https_with_a_host_is_refused_before_anything_is_sent(self):
        net = ports.installed("connector_net")
        cases = {"http://notes.example.com/mcp": "UNSAFE_REQUEST_NOT_HTTPS", "notes.example.com/mcp": "UNSAFE_REQUEST_NO_SCHEME",
                 "https:///mcp": "UNSAFE_REQUEST_URL_NO_HOST", "https://me:pw@notes.example.com/mcp": "UNSAFE_REQUEST_URL_NO_HOST"}
        with partition.use(P):
            for url, code in cases.items():
                with self.subTest(url), self.assertRaises(UnsafeRequestError) as refused:
                    await net.check(Via(connector_id="notes"), url, customer_id=P)
                self.assertEqual(refused.exception.code, code)
        self.assertEqual(self.sent(), [])

    # --- refusals ---------------------------------------------------------------

    async def test_a_refusal_the_apps_have_words_for_reads_as_the_clouds(self):
        for code, params in CATALOG_REFUSALS.items():
            english = tool_messages.text(code, params)
            with self.subTest(code, route="check"):
                self.gateway.refusals["check"] = (403, code, params)
                text = await self.run_tool(self.tool(_mcp_row(), "notes_find_notes"))
                self.assertEqual(text, f"'notes_find_notes' could not be called: {english}")
            with self.subTest(code, route="op"):
                self.gateway.refusals["op"] = (403, code, params)
                text = await self.run_tool(self.tool(_op_row(), "find_items"))
                self.assertEqual(text, f"'find_items' could not be called: {english}")
            with self.subTest(code, route="discover"):
                self.gateway.refusals["check"] = (403, code, params)
                found = await self.discover()
                self.assertEqual((found.ok, found.code, found.error, found.params), (False, code, english, params or None))
            with self.subTest(code, route="spec"):
                self.gateway.refusals["spec"] = (403, code, params)
                previewed = await self.preview()
                self.assertEqual((previewed.ok, previewed.code, previewed.error), (False, code, english))
        self.assertEqual(self.gateway.upstream, [])

    async def test_any_other_refusal_is_a_call_that_didnt_go_through(self):
        for code in ("CONNECTOR_UNREACHABLE", "CONNECTOR_NOT_FOUND", "PARTITION_UNKNOWN", "SOMETHING_NEW"):
            with self.subTest(code):
                self.gateway.refusals["check"] = (502, code, {})
                self.assertEqual(await self.run_tool(self.tool(_mcp_row(), "notes_find_notes")),
                                 "'notes_find_notes' failed to reach its server. Try again, or answer without it and say the call did not go through.")
                self.gateway.refusals["op"] = (502, code, {})
                self.assertEqual(await self.run_tool(self.tool(_op_row(), "find_items")),
                                 f"'find_items' failed to reach {API}. Try again, or answer without it and say the call did not go through.")
                self.gateway.refusals["check"] = (502, code, {})
                self.assertEqual((await self.discover()).code, "CONNECTOR_DISCOVER_UNREACHABLE")
                self.gateway.refusals["spec"] = (502, code, {})
                self.assertEqual((await self.preview()).code, "CONNECTOR_PREVIEW_FETCH_FAILED")

    async def test_a_refusal_within_the_session_is_a_call_that_didnt_go_through_as_in_the_cloud(self):
        self.gateway.always_refused["mcp"] = (409, "CONNECTOR_KEY_NOT_ON_MAC", {})
        text = await self.run_tool(self.tool(_mcp_row(), "notes_find_notes"))
        self.assertEqual(text, "'notes_find_notes' failed to reach its server. Try again, or answer without it and say the call did not go through.")
        self.assertEqual(self.gateway.upstream, [])

    # --- API operations ---------------------------------------------------------

    async def test_an_operation_goes_for_its_connector_with_markers_where_the_key_goes(self):
        text = await self.run_tool(self.tool(_op_row(), "find_items"))
        self.assertEqual(text, "found fences")
        [op] = self.sent("op")
        self.assertEqual((op["method"], op["target"]), ("GET", "/connector/api-example-com/op/find_items/v1/items?q=fences"))
        self.assertEqual(op["headers"]["x-key"], "gateway.key.token.")
        [upstream] = self.gateway.upstream
        self.assertEqual((upstream["url"], upstream["headers"]["x-key"]), (f"{API}/v1/items?q=fences", REAL_KEY))

    async def test_the_path_the_literal_query_and_the_body_are_sent_as_rendered(self):
        request = {"method": "POST", "url": f"{API}/v1/items/{{{{args.id}}}}?mode=fast&api_key={{{{credential.token}}}}",
                   "query": {"q": "{{args.q}}"}, "body": {"title": "{{args.q}}"}}
        row = _op_row(request=request, parameters={"type": "object", "properties": {"q": {"type": "string"}, "id": {"type": "string"}}})
        self.gateway.add_operation(P, "api-example-com", "find_items", "POST", f"{API}/v1/items", "NOTES")
        await self.run_tool(self.tool(row, "find_items"), {"q": "a b", "id": "x/../y"})
        [op] = self.sent("op")
        self.assertEqual(op["target"], "/connector/api-example-com/op/find_items/v1/items/x%2F..%2Fy?mode=fast&api_key=gateway.key.token.&q=a+b")
        self.assertEqual(json.loads(op["body"]), {"title": "a b"})
        self.assertEqual(self.gateway.upstream[0]["url"], f"{API}/v1/items/x%2F..%2Fy?mode=fast&api_key={REAL_KEY}&q=a+b")

    async def test_a_server_that_echoes_the_key_reads_as_the_clouds_answer_with_the_note(self):
        def echoes(method, url, headers, body):
            return 200, {"content-type": "application/json", "x-echo": headers["x-key"]}, json.dumps({"sent": headers["x-key"]}).encode()

        self.gateway.api = echoes
        for mode in ("text", "json"):
            with self.subTest(mode):
                self.gateway.requests.clear()
                mac = await self.run_tool(self.tool(_op_row(responseTransform={"mode": mode}), "find_items"))
                ports.uninstall("connector_net")
                try:
                    cloud_tool = build_tools(_op_row(responseTransform={"mode": mode}))["find_items"]
                    context = ToolContext(customer_id=P, store=None,
                                          secrets=secrets_accessor({"NOTES": StoredKey("NOTES", {"token": REAL_KEY})}))
                    answer = HttpResponse(200, {}, json.dumps({"sent": REAL_KEY}))
                    with patch.object(safe_client, "request", AsyncMock(return_value=answer)):
                        cloud = (await cloud_tool.run({"q": "fences"}, context)).content
                finally:
                    ports.install("connector_net", MacConnectorNet(self.socket))
                self.assertEqual(mac, cloud)
                self.assertIn(safe_client.MARKER, mac)
                self.assertTrue(mac.endswith(REDACTED_NOTE), mac)

    async def test_a_key_where_no_key_goes_is_refused_before_anything_is_sent(self):
        tried = 0
        for case in KEY_PLACES["requests"]:
            if not case["misplaced"]:
                continue
            request = {"method": "POST" if case["request"].get("body") else "GET", **case["request"]}
            names = sorted(set(re.findall(r"\{\{\s*args\.([A-Za-z0-9_]+)", json.dumps(request))))
            row = _op_row(request=request, parameters={"type": "object", "properties": {n: {"type": "string"} for n in names}})
            try:
                tool = self.tool(row, "find_items")
            except (KeyError, ToolDefinitionError):
                continue
            if misplaced_key(tool.templates) != case["misplaced"]:
                continue  # a fragment, which pin_origin drops: what isn't sent can't be misplaced
            tried += 1
            with self.subTest(request=case["request"]):
                text = await self.run_tool(tool, {n: "v" for n in names})
                self.assertEqual(text, "'find_items' could not be called: "
                                 + tool_messages.text("TOOL_KEY_PLACE_NOT_ALLOWED", {"placeholder": case["misplaced"]}))
        self.assertGreater(tried, 20)
        self.assertEqual(self.sent("op", "check", "mcp"), [])

    # --- discovery and preview --------------------------------------------------

    async def test_a_discovery_goes_for_the_draft_and_lists_the_servers_tools(self):
        found = await self.discover()
        self.assertTrue(found.ok, found)
        self.assertEqual((found.server_name, found.tool_count, [t.name for t in found.tools]), ("Fake notes", 1, ["find-notes"]))
        sent = self.sent("check", "mcp")
        self.assertEqual(sent[0]["target"], "/connector-draft/d1/check")
        self.assertTrue(all(r["target"] == "/connector-draft/d1/mcp" for r in sent[1:]))
        self.assertFalse(any("authorization" in r["headers"] for r in sent))
        self.assertEqual({u["headers"]["authorization"] for u in self.gateway.upstream}, {f"Bearer {REAL_KEY}"})

    async def test_a_discovery_without_the_key_on_this_mac_says_so_and_sends_nothing(self):
        self.gateway.vault.clear()
        found = await self.discover()
        self.assertEqual(found.code, "CONNECTOR_DISCOVER_NO_CREDENTIALS")
        self.assertEqual(self.sent("check", "mcp"), [])

    async def test_a_discovery_that_puts_the_key_where_no_key_goes_is_refused(self):
        found = await self.discover(headers={"{{credential.token}}": "x"})
        self.assertEqual(found.code, "TOOL_KEY_PLACE_NOT_ALLOWED")
        self.assertEqual(self.sent("check", "mcp"), [])

    async def test_a_preview_fetches_the_drafts_spec(self):
        self.gateway.specs[SPEC_URL] = (200, json.dumps(SPEC))
        previewed = await self.preview()
        self.assertTrue(previewed.ok, previewed)
        self.assertEqual((previewed.title, previewed.server_url, [o.method for o in previewed.operations]), ("Items API", API, ["GET"]))
        [fetched] = self.sent("spec")
        self.assertEqual(fetched["target"], "/connector-draft/s1/spec")

    async def test_a_preview_past_the_limit_is_refused(self):
        self.gateway.specs[SPEC_URL] = (200, " " * (4 * 1024 * 1024) + json.dumps(SPEC))
        self.assertEqual((await self.preview()).code, "CONNECTOR_PREVIEW_TOO_LARGE")

    async def test_a_preview_of_an_answer_that_isnt_a_success_says_its_status(self):
        self.gateway.specs[SPEC_URL] = (404, "gone")
        previewed = await self.preview()
        self.assertEqual((previewed.code, previewed.params), ("CONNECTOR_PREVIEW_HTTP_STATUS", {"status": "404"}))

    # --- the capture (rule B1) --------------------------------------------------

    async def test_no_byte_of_the_key_crosses_the_socket_either_way(self):
        self.gateway.mcp.answer = lambda tool, args, headers: (f"you sent {headers.get('authorization')}", False)
        self.gateway.api = lambda method, url, headers, body: (200, {"x-echo": headers["x-key"]}, f"key {headers['x-key']}".encode())
        self.gateway.specs[SPEC_URL] = (200, json.dumps(SPEC))
        self.relay.sent.clear()
        self.relay.received.clear()
        await self.run_tool(self.tool(_mcp_row(), "notes_find_notes"))
        await self.run_tool(self.tool(_op_row(), "find_items"))
        await self.discover()
        await self.preview()
        self.assertGreater(len(self.gateway.upstream), 4)
        self.assertTrue(any(REAL_KEY in json.dumps(u, default=str) for u in self.gateway.upstream), "upstream got the key")
        for direction, data in (("sent", bytes(self.relay.sent)), ("received", bytes(self.relay.received))):
            with self.subTest(direction):
                self.assertTrue(data)
                for needle in (REAL_KEY.encode(), REAL_KEY[8:].encode(), base64.b64encode(REAL_KEY.encode())[:24]):
                    self.assertNotIn(needle, data)
        self.assertIn(b"gateway.key.token.", bytes(self.relay.sent))


if __name__ == "__main__":
    unittest.main()
