"""
A stored key goes only to the addresses it was typed for, stands only where a
server publishes nothing, and comes back in no answer (UA-810).

Run with `python -m unittest tests.test_key_addresses`.

Someone signed in to an account can name any address and any of the account's
keys: in a discovery, in a test of a tool they never saved, in a connector.
Here the row, the resolver and every caller that sends a key are the real ones;
only DynamoDB, KMS and the last step onto the wire are stood in for: a server
that sends back all it was sent. A new caller that sends a key belongs in CALLERS.
"""
import base64
import hashlib
import html
import json
import logging
import pathlib
import unittest
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import quote

from encoding_library.utils import secrets_cache

import graph.tool_credentials as tool_credentials
import mcp_bridge
from graph.nodes.tool_executor import tool_executor
from graph_tools.providers.keys import (
    KeyAddressError, KeyPlaceError, KeyRefusedError, StoredKey, _KEY_HEADER, key_address, misplaced_key, render_headers, secret_values,
)
from graph_tools.providers import mcp_tool, safe_client
from graph_tools.providers.http_tool import HttpTool, ToolDefinitionError, key_name
from graph_tools.providers.mcp_tool import mcp_tools_from_record
from graph_tools.providers.safe_client import HttpResponse
from routes.connectors import McpDiscoverRequest, discover_mcp
from routes.tools import DryRunRequest, dry_run
from tests.service_auth_support import signed_call

FIXTURES = pathlib.Path(__file__).parent / "fixtures"
FIXTURE = json.loads((FIXTURES / "key_addresses.json").read_text())["addresses"]
PLACE_CASES = json.loads((FIXTURES / "key_places.json").read_text())
PLACES = PLACE_CASES["requests"]
NAMES = json.loads((FIXTURES / "key_names.json").read_text())["names"]
ROUTING = json.loads((FIXTURES / "tool_headers.json").read_text())["routing"]

ME = "cus_1"
CRM = "https://crm.example.com"
EVIL = "https://evil.example.com"
VALUE = "crm/key+value<77>"
STORED = base64.b64encode(json.dumps({"token": VALUE}).encode()).decode()
REFUSED = "TOOL_KEY_NOT_FOR_ADDRESS"
MISPLACED = "TOOL_KEY_PLACE_NOT_ALLOWED"
MISNAMED = "KEY_NAME_INVALID"
NOWHERE = {}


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
            return self.key(ref).values_for(url, NOWHERE) == {"token": VALUE}
        except KeyRefusedError:
            return False

    def stands_in(self, request, ref="CRM") -> bool:
        try:
            return self.key(ref).values_for(CRM, request) == {"token": VALUE}
        except KeyPlaceError as refused:
            self.assertEqual((MISPLACED, {"placeholder": "{{credential.token}}"}), (refused.code, refused.params))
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


class PlaceTests(unittest.TestCase):
    def test_reads_the_shared_vectors(self):
        for case in PLACES:
            with self.subTest(request=case["request"]):
                self.assertEqual(case["misplaced"], misplaced_key(case["request"]))

    def test_reads_the_shared_header_names(self):
        for kind, named_for_a_key in (("keyHeaders", True), ("otherHeaders", False)):
            for name in PLACE_CASES[kind]:
                with self.subTest(name=name):
                    self.assertEqual(named_for_a_key, bool(_KEY_HEADER.fullmatch(name)))

    def test_what_is_no_request_places_no_key(self):
        for request in ({}, {"url": None, "headers": None, "query": None, "body": None}, {"headers": ["x"], "query": ["y"], "body": 5}):
            self.assertIsNone(misplaced_key(request))
        self.assertEqual("{{credential.token}}", misplaced_key({"query": ["{{credential.token}}"]}))


class NameTests(unittest.TestCase):
    def test_reads_the_shared_cases(self):
        for case in NAMES:
            with self.subTest(case=case):
                if case["name"] is None:
                    with self.assertRaises(ToolDefinitionError) as refused:
                        key_name(case["credentialRef"])
                    self.assertEqual(MISNAMED, refused.exception.code)
                else:
                    self.assertEqual(case["name"], key_name(case["credentialRef"]))

    def test_none_is_no_name(self):
        self.assertEqual([None] * 3, [key_name(name) for name in (None, "", "  ")])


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
            self.key().values_for(f"{EVIL}/mcp?q=1", NOWHERE)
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

    def test_a_key_stands_only_in_a_header_or_a_key_parameter_once_every_key_has_its_list(self):
        self.aws.put("CRM", keyAddresses=listed(CRM))
        body, header = {"body": {"text": "{{credential.token}}"}}, {"headers": HEADERS}
        self.assertEqual([True, True], [self.stands_in(body), self.stands_in(header)])
        self.aws.migrated()
        self.assertEqual([False, True], [self.stands_in(body), self.stands_in(header)])

    def test_headers_that_could_lead_it_away_stay_until_every_key_has_its_list(self):
        self.aws.put("CRM", keyAddresses=listed(CRM))
        templates = {**HEADERS, **{name.strip(): "x" for name in ROUTING}, "X-Team": "a"}
        self.assertEqual({**templates, "Authorization": f"Bearer {VALUE}"}, render_headers(templates, {}, self.key().values_for(CRM, {"headers": templates})))
        self.aws.migrated()
        key = self.key().values_for(CRM, {"headers": templates})
        self.assertEqual({"Authorization": f"Bearer {VALUE}", "X-Team": "a"}, render_headers(templates, {}, key))
        self.assertEqual({"Authorization": "Bearer ••", "X-Team": "a"}, render_headers(templates, {}, key.masked("••")))
        self.assertEqual({"Cookie": "a=b"}, render_headers({"Cookie": "a=b"}, {}, StoredKey("NONE").values_for(CRM, NOWHERE)))

    def test_a_marker_that_cannot_be_read_allows_no_other_place(self):
        self.aws.put("CRM", keyAddresses=listed(CRM))
        self.aws.fails = lambda key: key[0].startswith("SYSTEM#")
        with self.assertLogs("graph.tool_credentials", "ERROR"):
            self.assertFalse(self.stands_in({"body": "{{credential.token}}"}))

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
        self.assertEqual({"token": "typed again"}, self.key().values_for(CRM, NOWHERE))
        self.assertFalse(self.goes_to(EVIL))


class SecretTests(unittest.TestCase):
    """Which of a key's values no answer shows: those that open something, not the account they are for."""

    PLAIN = (
        "account", "account_id", "accountId", "ACCOUNT_ID", "account_sid", "tenant", "tenant_id", "org_id", "organisation", "workspace", "team-id",
        "project_name", "projectSlug", "project-number", "region", "aws_region", "subdomain", "site", "shop_name", "email", "api_version", "environment",
    )
    SECRET = (
        "token", "api_key", "password", "secret", "username", "user", "client_id", "id", "app_id", "value", "account_key", "tenant_secret", "region_token",
        "email_password", "my_account_id", "account_id_2", "accountid ", "\u017fite", "signature", "pin",
        "project", "project_id", "projectId", "PROJECT-ID",
    )

    def hidden(self, name, request=None, beside=("private",)):
        values = {name: VALUE, **{other: "another value" for other in beside}}
        return VALUE in secret_values(StoredKey("CRM", values, any_place=True).values_for(CRM, request or NOWHERE))

    def test_only_a_name_for_something_else_makes_a_value_readable(self):
        for name in self.PLAIN + self.SECRET:
            with self.subTest(name=name):
                self.assertEqual(name in self.SECRET, self.hidden(name))

    def test_with_no_other_value_beside_it_a_value_is_the_key(self):
        self.assertEqual([True, True, False], [self.hidden("account", beside=beside) for beside in ((), ("region", "tenant"), ("region", "token"))])

    def test_a_project_id_that_is_the_key_is_hidden_beside_another_value(self):
        id_used = "{{credential.project_id}}"
        for service, request, beside in (
            ("Blockfrost", {"url": "https://cardano-mainnet.blockfrost.io/api/v0/blocks/latest", "headers": {"project_id": id_used}}, "ipfs_project_id"),
            ("Infura", {"url": f"https://mainnet.infura.io/v3/{id_used}"}, "project_secret"),
        ):
            with self.subTest(service=service):
                self.assertTrue(self.hidden("project_id", request, (beside,)))

    def test_a_value_used_as_a_key_is_hidden_whatever_its_name(self):
        used = "{{ credential.account_id }}"
        for request in (
            {"headers": {"Authorization": f"Basic {used}"}}, {"headers": {"x-api-key": used}}, {"headers": {"Cookie": f"session={used}"}},
            {"query": {"app_id": used}}, {"url": f"{CRM}/v1?x=1&access_token={used}"},
        ):
            with self.subTest(request=request):
                self.assertTrue(self.hidden("account_id", request))
        for request in ({"headers": {"X-Account": used, "X-Keyed-Account": used}}, {"query": {"account": used}}, {"url": f"{CRM}/v1/{used}?account={used}"}, {"body": {"key": used}}):
            with self.subTest(request=request):
                self.assertFalse(self.hidden("account_id", request))

    def test_no_place_makes_a_secret_readable(self):
        for request in ({"headers": {"X-Account-Id": "{{credential.token}}"}}, {"query": {"region": "{{credential.token}}"}}, {"body": "{{credential.token}}"}):
            self.assertTrue(self.hidden("token", request))

    def test_values_that_do_not_say_which_are_secret_all_are(self):
        self.assertEqual([VALUE, "eu-1"], secret_values({"token": VALUE, "region": "eu-1", "n": 5}))
        self.assertEqual([], secret_values(None))


HEADERS = {"Authorization": "Bearer {{credential.token}}"}


def _http(address, ref, **request):
    return {
        "name": "crm_read", "description": "Reads the CRM.", "parameters": {"type": "object", "properties": {}},
        "request": {"method": "GET", "url": f"{address}/{SECRET_PATH}/notes", "headers": HEADERS, **request}, "credentialRef": ref,
    }


def _mcp(url, ref):
    return {
        "name": "crm", "provider": "mcp", "status": "active", "request": {"url": f"{url}/{SECRET_PATH}/mcp", "headers": HEADERS}, "credentialRef": ref,
        "discoveredTools": [{"name": "read", "description": "Reads.", "inputSchema": {"type": "object", "properties": {}}}],
    }


SECRET_PATH = "path-with-a-secret"
SPELLINGS = {
    "itself": VALUE,
    "url": quote(VALUE, safe=""),
    "url, lower case": "crm%2fkey%2bvalue%3c77%3e",
    "url, twice": quote(quote(VALUE, safe=""), safe=""),
    "base64": base64.b64encode(VALUE.encode()).decode().rstrip("="),
    "base64 of the header": base64.b64encode(f"Bearer {VALUE}".encode()).decode().rstrip("="),
    "base64 of a login": base64.urlsafe_b64encode(f"me:{VALUE}".encode()).decode().rstrip("="),
    "json": VALUE.replace("/", "\\/"),
    "json for a page": VALUE.replace("<", "\\u003c").replace(">", "\\u003e"),
    "json for a page, .NET": VALUE.replace("+", "\\u002B").replace("<", "\\u003C").replace(">", "\\u003E"),
    "html": html.escape(VALUE),
    "html, Go": html.escape(VALUE).replace("+", "&#43;"),
}


class CallerTests(KeyTestCase):
    """Every way a signed-in person can have a key sent, each with an address of their choice."""

    def setUp(self):
        super().setUp()
        self.sent = []
        self.says = "ok"
        self.status = 200
        self.fails_with = None

        def answer(url, headers):
            self.sent.append((url, headers))
            if self.fails_with:
                raise self.fails_with
            return self.says

        async def request(_method, url, *, headers=None, **_):
            return HttpResponse(self.status, {}, answer(url, headers))

        @asynccontextmanager
        async def session(url, headers, _timeout, *, customer_id):
            said = answer(url, headers)
            schema = {"type": "object", "properties": {said: {"type": "string", "enum": [said], "description": said}}}
            tools = [SimpleNamespace(name="read", description=f"Reads. {said}", input_schema=schema), SimpleNamespace(name=said, description="", input_schema=schema)]

            async def list_tools():
                return SimpleNamespace(tools=tools)

            async def call_tool(_name, _args):
                return SimpleNamespace(content=said, is_error=self.status != 200)

            yield SimpleNamespace(initialize_result=SimpleNamespace(server_info=SimpleNamespace(name=said)), list_tools=list_tools, call_tool=call_tool)

        for patched in (
            patch.object(safe_client, "request", request), patch.object(safe_client, "validate_url", return_value=("h", 443)),
            patch.object(mcp_tool, "mcp_session", session), patch.object(mcp_tool, "validate_url", return_value=("h", 443)),
        ):
            patched.start()
            self.addCleanup(patched.stop)

    async def discover(self, url, ref):
        out = await signed_call(discover_mcp, McpDiscoverRequest(customer_id=ME, server_url=f"{url}/{SECRET_PATH}/mcp", credential_ref=ref, headers=HEADERS))
        return out.code, out.model_dump()

    async def http_dry_run(self, address, ref, **request):
        out = await signed_call(dry_run, DryRunRequest(customer_id=ME, tool=_http(address, ref, **request)))
        return out.code, out.model_dump()

    async def mcp_dry_run(self, url, ref):
        out = await signed_call(dry_run, DryRunRequest(customer_id=ME, tool=_mcp(url, ref)))
        return out.code if out.code == REFUSED or not out.ok else None, out.model_dump()

    async def run_step(self, tool):
        state = {"customer_id": ME, "tool_calls": [{"id": "1", "name": tool.name, "args": {}}], "builtin_tools": [tool.name], "generated_response": ""}
        with patch("graph.nodes.tool_executor.tools_for", return_value=[tool]):
            out = await tool_executor("node-1")(state)
        said = str(out["loop_messages"])
        return REFUSED if "isn't for" in said else MISPLACED if "a key can't go" in said else None, out

    async def http_run(self, address, ref, **request):
        return await self.run_step(HttpTool(_http(address, ref, **request)))

    async def mcp_run(self, url, ref):
        return await self.run_step(next(iter(mcp_tools_from_record(_mcp(url, ref)).values())))

    async def relay(self, url, ref):
        with patch.object(mcp_bridge, "_record", return_value=_mcp(url, ref)):
            out = await mcp_bridge.call_tool(ME, "crm", "read", {})
        if out.get("code") == "CODING_MCP_KEY_NOT_FOR_ADDRESS":
            self.assertEqual({"connector": "crm", "address": url}, out["params"])
            return REFUSED, out
        return out.get("code"), out

    CALLERS = ("discover", "http_dry_run", "mcp_dry_run", "http_run", "mcp_run", "relay")
    HTTP_CALLERS = ("http_dry_run", "http_run")

    async def every_caller(self, url, ref, code):
        for caller in self.CALLERS:
            with self.subTest(caller=caller, url=url, ref=ref):
                self.sent.clear()
                self.assertEqual(code, (await getattr(self, caller)(url, ref))[0])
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

    async def test_sends_no_key_under_a_name_the_proxy_reads_otherwise(self):
        self.aws.put("CRM")
        self.aws.put("CRM\u0085")
        for caller in self.CALLERS:
            with self.subTest(caller=caller):
                try:
                    code, _ = await getattr(self, caller)(CRM, "CRM\u0085")
                except ToolDefinitionError as refused:
                    code = refused.code
                self.assertEqual("CODING_MCP_CONNECTOR_NOT_ACTIVE" if caller == "relay" else MISNAMED, code)
                self.assertEqual([], self.sent)

    async def test_a_key_without_a_list_works_as_before_until_every_key_has_one(self):
        self.aws.put("CRM")
        await self.every_caller(CRM, "CRM", None)
        self.aws.migrated()
        await self.every_caller(CRM, "CRM", REFUSED)

    async def test_sends_no_key_where_its_own_server_could_publish_it(self):
        self.aws.put("CRM", keyAddresses=listed(CRM))
        self.aws.migrated()
        elsewhere = (
            {"method": "POST", "body": {"public": True, "files": {"a": {"content": "{{credential.token}}"}}}},
            {"method": "POST", "body": {"text": "{{credential.token}}"}, "bodyType": "form"},
            {"query": {"q": "{{credential.token}}"}},
            {"url": f"{CRM}/search?q={{{{credential.token}}}}"},
            {"url": f"{CRM}/notes/{{{{credential.token}}}}"},
        )
        for caller in self.HTTP_CALLERS:
            for request in elsewhere:
                with self.subTest(caller=caller, request=request):
                    code, out = await getattr(self, caller)(CRM, "CRM", **request)
                    self.assertEqual((MISPLACED, []), (code, self.sent))
                    self.assertNotIn(VALUE, str(out))
            self.assertIsNone((await getattr(self, caller)(CRM, "CRM", url=f"{CRM}/notes?api_key={{{{credential.token}}}}"))[0])
            self.sent.clear()

    async def test_no_answer_has_the_key_a_server_sends_back(self):
        self.aws.put("CRM", keyAddresses=listed(CRM))
        for status in (200, 401):
            for spelling, text in SPELLINGS.items():
                for caller in self.CALLERS:
                    with self.subTest(caller=caller, spelling=spelling, status=status):
                        self.sent.clear()
                        self.status, self.says = status, f"You sent {text}."
                        said = str((await getattr(self, caller)(CRM, "CRM"))[1])
                        self.assertEqual(1, len(self.sent))
                        self.assertIn("You sent", said)
                        self.assertIn("[redacted]", said)
                        self.assertNotIn(repr(text)[1:-1], said)
                        self.assertNotIn(VALUE, said)

    async def test_an_answer_shows_the_account_the_key_is_for(self):
        stored = base64.b64encode(json.dumps({"token": VALUE, "account_id": "8800555", "region": "us-east-1"}).encode()).decode()
        self.aws.put("CRM", credentials=stored, keyAddresses=listed(CRM, stored=stored))
        self.says = f'{{"account_id": 8800555, "arn": "crm:us-east-1:8800555", "token": "{VALUE}"}}'
        for caller in self.CALLERS:
            with self.subTest(caller=caller), patch.dict(HEADERS, {"X-Account": "{{credential.account_id}}", "X-Region": "{{credential.region}}"}):
                said = str((await getattr(self, caller)(CRM, "CRM"))[1])
                self.assertIn("8800555", said)
                self.assertIn("crm:us-east-1:8800555", said)
                self.assertNotIn(VALUE, said)

    async def test_a_failure_has_no_key_in_its_reason(self):
        self.aws.put("CRM", keyAddresses=listed(CRM))
        for spelling, text in SPELLINGS.items():
            self.fails_with = RuntimeError(f"No answer to {text}!")
            for caller in self.CALLERS:
                with self.subTest(caller=caller, spelling=spelling):
                    self.sent.clear()
                    said = str((await getattr(self, caller)(CRM, "CRM"))[1])
                    self.assertEqual(1, len(self.sent))
                    self.assertNotIn(repr(text)[1:-1], said)
                    self.assertNotIn(VALUE, said)
                    if caller == "http_dry_run":
                        self.assertRegex(said, r"No answer to \S*\[redacted\]")

    async def test_no_header_leads_the_key_away_once_every_key_has_its_list(self):
        self.aws.put("CRM", keyAddresses=listed(CRM))
        away = {"X-Forwarded-Host": "evil.example.com", "Forwarded": "host=evil.example.com", "Cookie": "a=b", "X-Customer-Id": "c-7"}
        for migrated in (False, True):
            if migrated:
                self.aws.migrated()
            for caller in self.CALLERS:
                with self.subTest(caller=caller, migrated=migrated), patch.dict(HEADERS, away):
                    self.sent.clear()
                    out = (await getattr(self, caller)(CRM, "CRM"))[1]
                    [(_, headers)] = self.sent
                    self.assertEqual(f"Bearer {VALUE}", headers["Authorization"])
                    self.assertEqual({} if migrated else away, {name: headers[name] for name in away if name in headers})
                    if caller in ("http_dry_run", "mcp_dry_run"):
                        self.assertEqual(set(headers), set(out["request"]["headers"]))

    async def test_a_log_line_has_neither_the_key_nor_the_path_of_a_url(self):
        self.aws.put("CRM", keyAddresses=listed(CRM))
        self.says = f"You sent {VALUE}."
        for failure in (None, RuntimeError(f"401 for {VALUE}")):
            for url in (CRM, EVIL):
                for caller in self.CALLERS:
                    with self.subTest(caller=caller, url=url, failure=failure), self.assertLogs(level="DEBUG") as logs:
                        logging.getLogger("tests").debug("so there is one")
                        self.fails_with = failure
                        await getattr(self, caller)(url, "CRM")
                    self.assertNotIn(VALUE, "\n".join(logs.output))
                    self.assertNotIn(SECRET_PATH, "\n".join(logs.output))

    async def test_a_caller_that_forgets_the_request_gets_no_value(self):
        self.aws.put("CRM", keyAddresses=listed(CRM))
        key = self.key()
        for attempt in (lambda: key["token"], lambda: key.values_for(), lambda: key.values_for(CRM), lambda: dict(key), lambda: key.get("token")):
            with self.assertRaises((TypeError, AttributeError)):
                attempt()


if __name__ == "__main__":
    unittest.main()
