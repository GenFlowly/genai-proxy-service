"""
A stored key goes only to the addresses it was typed for (UA-810).

Run with `python -m unittest tests.test_key_addresses`.

Someone signed in to an account can name any address and any of the account's
keys: in a discovery, in a test of a tool they never saved, in a connector.
Here the row, the resolver and every caller that sends a key are the real ones;
only DynamoDB, KMS and the last step onto the wire are stood in for. A new
caller that sends a key belongs in CALLERS.
"""
import base64
import hashlib
import json
import pathlib
import unittest
from unittest.mock import AsyncMock, patch

from encoding_library.utils import secrets_cache

import graph.tool_credentials as tool_credentials
import mcp_bridge
import routes.connectors as connectors
from graph.nodes.tool_executor import tool_executor
from graph_tools.providers.keys import KeyAddressError, StoredKey, key_address
from graph_tools.providers import mcp_tool, safe_client
from graph_tools.providers.http_tool import HttpTool
from graph_tools.providers.mcp_tool import McpTool, mcp_tools_from_record
from graph_tools.providers.safe_client import HttpResponse
from routes.connectors import McpDiscoverRequest, discover_mcp
from routes.tools import DryRunRequest, dry_run
from tests.service_auth_support import signed_call

FIXTURE = json.loads((pathlib.Path(__file__).parent / "fixtures" / "key_addresses.json").read_text())["addresses"]

ME = "cus_1"
CRM = "https://crm.example.com"
EVIL = "https://evil.example.com"
VALUE = "crm-key-value"
STORED = base64.b64encode(json.dumps({"token": VALUE}).encode()).decode()
REFUSED = "TOOL_KEY_NOT_FOR_ADDRESS"


def listed(*addresses, stored=STORED):
    return json.dumps({"key": hashlib.sha256(stored.encode()).hexdigest(), "addresses": list(addresses)})


class _Aws:
    """The one table, and a KMS whose ciphertext is its plaintext."""

    def __init__(self):
        self.rows = {}
        self.fails = lambda key: False
        self.reads = []

    def put(self, ref, **attributes):
        self.rows[(ME, ref)] = {"credentials": STORED, "authType": "api_key", **attributes}

    def migrated(self):
        self.rows[("SYSTEM#MIGRATION#KEY_ADDRESSES", "DONE")] = {"completedAt": "2026-12-27T00:00:00Z"}

    def Table(self, _name):
        return self

    def get_item(self, Key):
        key = (Key["customerId"], Key["toolType"])
        self.reads.append(key)
        if self.fails(key):
            raise RuntimeError("DynamoDB is away")
        return {"Item": self.rows[key]} if key in self.rows else {}

    def decrypt(self, CiphertextBlob):
        return {"Plaintext": CiphertextBlob}


class KeyTestCase(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.aws = _Aws()
        secrets_cache.cache.clear()
        self.addCleanup(secrets_cache.cache.clear)
        for patched in (
            patch.object(tool_credentials, "_shared_clients", return_value=(self.aws, self.aws)),
            patch.object(tool_credentials, "_every_key_listed", False),
        ):
            patched.start()
            self.addCleanup(patched.stop)

    def key(self, ref="CRM") -> StoredKey:
        return tool_credentials.resolve_tool_credentials(ME, {ref})[ref]

    def goes_to(self, url, ref="CRM") -> bool:
        try:
            return self.key(ref).values_for(url) == {"token": VALUE}
        except KeyAddressError:
            return False


class AddressTests(unittest.TestCase):
    def test_reads_the_shared_vectors(self):
        for case in FIXTURE:
            with self.subTest(url=case["url"]):
                self.assertEqual(case["address"], key_address(case["url"]))

    def test_is_the_host_the_client_connects_to(self):
        for case in FIXTURE:
            if case["address"]:
                parts = safe_client.urlsplit(case["url"])
                port = parts.port or 443
                self.assertEqual(case["address"], f"https://{safe_client.ascii_host(parts.hostname)}" + ("" if port == 443 else f":{port}"))

    def test_a_name_in_another_script_is_its_ascii_form(self):
        self.assertEqual("https://xn--bcher-kva.example.com", key_address("https://bücher.example.com/mcp"))
        # Cyrillic letters that look like the CRM's are another address.
        self.assertNotEqual(CRM, key_address("https://\u0441rm.example.com"))

    def test_what_is_no_url_is_no_address(self):
        for url in (None, 5, "https://[crm.example.com", "https://crm.example.com\n.evil.example.com"):
            with self.subTest(url=url):
                self.assertNotEqual(CRM, key_address(url))


class KeyTests(KeyTestCase):
    """What the row says, at the one place that opens keys."""

    def test_a_key_goes_to_the_addresses_on_its_list_and_nowhere_else(self):
        self.aws.put("CRM", keyAddresses=listed(CRM, "https://crm.example.com:8443"))
        for url, goes in [
            (f"{CRM}/mcp", True), ("https://crm.example.com:8443/x", True), (EVIL, False), ("https://crm.example.com:9443", False),
            ("http://crm.example.com", False), ("https://crm.example.com@evil.example.com", False), ("https://a.crm.example.com", False), ("", False),
        ]:
            with self.subTest(url=url):
                self.assertEqual(goes, self.goes_to(url))

    def test_a_refusal_names_the_address_and_the_key_never_its_value(self):
        self.aws.put("CRM", keyAddresses=listed(CRM))
        with self.assertRaises(KeyAddressError) as refused:
            self.key().values_for(f"{EVIL}/mcp?q=1")
        self.assertEqual((REFUSED, {"address": EVIL, "credentialRef": "CRM"}), (refused.exception.code, refused.exception.params))
        self.assertNotIn(VALUE, f"{refused.exception} {self.key()!r}")

    def test_an_empty_list_or_one_that_cannot_be_read_allows_none(self):
        for text in (listed(), "{", "[]", '{"addresses": ["https://crm.example.com"]}', json.dumps({"key": 1, "addresses": [CRM]}), json.dumps({"key": "x", "addresses": CRM})):
            with self.subTest(text=text):
                self.aws.put("CRM", keyAddresses=text)
                self.assertFalse(self.goes_to(CRM))

    def test_a_list_written_for_another_value_is_no_list(self):
        self.aws.put("CRM", keyAddresses=listed(EVIL, stored="the key before"))
        self.assertTrue(self.goes_to(CRM))
        self.aws.migrated()
        self.assertEqual([False, False], [self.goes_to(CRM), self.goes_to(EVIL)])

    def test_a_key_without_a_list_goes_anywhere_until_every_key_has_one(self):
        self.aws.put("CRM")
        self.assertTrue(self.goes_to(EVIL))
        self.aws.migrated()
        self.assertFalse(self.goes_to(EVIL))
        # Known for good: the marker is not asked for again.
        self.aws.reads.clear()
        self.assertFalse(self.goes_to(CRM))
        self.assertEqual([(ME, "CRM")], self.aws.reads)

    def test_a_marker_that_cannot_be_read_refuses_and_is_asked_for_again(self):
        self.aws.put("CRM")
        self.aws.fails = lambda key: key[0].startswith("SYSTEM#")
        with self.assertLogs("graph.tool_credentials", "ERROR"):
            self.assertFalse(self.goes_to(CRM))
        self.aws.fails = lambda key: False
        self.assertTrue(self.goes_to(CRM))

    def test_a_built_in_tools_key_goes_to_its_provider_whatever_its_row_says(self):
        for attributes in ({}, {"keyAddresses": listed(EVIL)}, {"keyAddresses": "{"}):
            with self.subTest(attributes=attributes):
                self.aws.put("WEB_SEARCH", **attributes)
                self.assertEqual([True, False], [self.goes_to("https://api.tavily.com/search", "WEB_SEARCH"), self.goes_to(EVIL, "WEB_SEARCH")])

    def test_a_new_value_is_read_with_its_own_list_by_the_next_run(self):
        self.aws.put("CRM", keyAddresses=listed(EVIL))
        self.assertTrue(self.goes_to(EVIL))
        other = base64.b64encode(json.dumps({"token": "typed again"}).encode()).decode()
        self.aws.put("CRM", credentials=other, keyAddresses=listed(CRM, stored=other))
        self.assertEqual({"token": "typed again"}, self.key().values_for(CRM))
        self.assertFalse(self.goes_to(EVIL))


HEADERS = {"Authorization": "Bearer {{credential.token}}"}


def _http(url, ref):
    return {
        "name": "crm_read", "description": "Reads the CRM.", "parameters": {"type": "object", "properties": {}},
        "request": {"method": "GET", "url": f"{url}/v1/{{{{credential.token}}}}", "headers": HEADERS}, "credentialRef": ref,
    }


def _mcp(url, ref):
    return {
        "name": "crm", "provider": "mcp", "status": "active", "request": {"url": f"{url}/mcp", "headers": HEADERS}, "credentialRef": ref,
        "discoveredTools": [{"name": "read", "description": "Reads.", "inputSchema": {"type": "object", "properties": {}}}],
    }


class CallerTests(KeyTestCase):
    """Every way a signed-in person can have a key sent, each with an address of their choice."""

    def setUp(self):
        super().setUp()
        self.sent = []

        async def request(_method, url, *, headers=None, **_):
            self.sent.append((url, headers))
            return HttpResponse(200, {}, "ok")

        async def list_tools(url, headers):
            self.sent.append((url, headers))
            return "CRM", [connectors.McpDiscoveredTool(name="read", description="Reads.")]

        async def call(tool, headers, _args):
            self.sent.append((tool.url, headers))
            return type("Result", (), {"content": "ok", "is_error": False})()

        for patched in (
            patch.object(safe_client, "request", request), patch.object(safe_client, "validate_url", return_value=("h", 443)),
            patch.object(connectors, "_list_mcp_tools", list_tools), patch.object(mcp_tool, "validate_url", return_value=("h", 443)),
            patch.object(McpTool, "_call", call),
        ):
            patched.start()
            self.addCleanup(patched.stop)

    async def discover(self, url, ref):
        return (await signed_call(discover_mcp, McpDiscoverRequest(customer_id=ME, server_url=f"{url}/mcp", credential_ref=ref, headers=HEADERS))).code

    async def http_dry_run(self, url, ref):
        return (await signed_call(dry_run, DryRunRequest(customer_id=ME, tool=_http(url, ref)))).code

    async def mcp_dry_run(self, url, ref):
        return (await signed_call(dry_run, DryRunRequest(customer_id=ME, tool=_mcp(url, ref)))).code

    async def run_step(self, tool):
        state = {"customer_id": ME, "tool_calls": [{"id": "1", "name": tool.name, "args": {}}], "builtin_tools": [tool.name], "generated_response": ""}
        with patch("graph.nodes.tool_executor.tools_for", return_value=[tool]):
            out = await tool_executor("node-1")(state)
        return REFUSED if "isn't for" in str(out["loop_messages"]) else None

    async def http_run(self, url, ref):
        return await self.run_step(HttpTool(_http(url, ref)))

    async def mcp_run(self, url, ref):
        return await self.run_step(next(iter(mcp_tools_from_record(_mcp(url, ref)).values())))

    async def relay(self, url, ref):
        with patch.object(mcp_bridge, "_record", return_value=_mcp(url, ref)):
            code = (await mcp_bridge.call_tool(ME, "crm", "read", {})).get("code")
        return REFUSED if code == "CODING_MCP_KEY_NOT_FOR_ADDRESS" else code

    CALLERS = ("discover", "http_dry_run", "mcp_dry_run", "http_run", "mcp_run", "relay")

    async def every_caller(self, url, ref, code):
        for caller in self.CALLERS:
            with self.subTest(caller=caller, url=url, ref=ref):
                self.sent.clear()
                self.assertEqual(code, await getattr(self, caller)(url, ref))
                carried = [(sent_to, headers["Authorization"]) for sent_to, headers in self.sent]
                if code:
                    self.assertEqual([], carried)
                else:
                    self.assertEqual([f"Bearer {VALUE}"], [value for _, value in carried])
                    self.assertTrue(carried[0][0].startswith(f"{url}/"))

    async def test_sends_the_key_to_its_own_address(self):
        self.aws.put("CRM", keyAddresses=listed(CRM))
        await self.every_caller(CRM, "CRM", None)

    async def test_sends_nothing_to_an_address_the_caller_names(self):
        self.aws.put("CRM", keyAddresses=listed(CRM))
        await self.every_caller(EVIL, "CRM", REFUSED)

    async def test_sends_the_web_search_key_to_no_connector(self):
        self.aws.put("WEB_SEARCH")
        await self.every_caller(EVIL, "WEB_SEARCH", REFUSED)

    async def test_a_key_without_a_list_works_as_before_until_every_key_has_one(self):
        self.aws.put("CRM")
        await self.every_caller(CRM, "CRM", None)
        self.aws.migrated()
        await self.every_caller(CRM, "CRM", REFUSED)

    async def test_a_caller_that_forgets_the_address_gets_no_value(self):
        self.aws.put("CRM", keyAddresses=listed(CRM))
        key = self.key()
        for attempt in (lambda: key["token"], lambda: key.values_for(), lambda: dict(key), lambda: key.get("token")):
            with self.assertRaises((TypeError, AttributeError)):
                attempt()


if __name__ == "__main__":
    unittest.main()
