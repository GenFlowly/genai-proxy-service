"""
Unit tests for graph_tools.providers.mcp_tool.

Run with `python -m unittest tests.test_mcp_tool`.

No MCP server is contacted: the one network call is patched. What is tested is
everything around it, which is where the decisions live — expanding a record
into namespaced tools from a PINNED manifest, refusing to guess when no manifest
has been approved, and rendering results without letting the server dictate
anything.
"""
import unittest
from unittest.mock import AsyncMock, patch

from graph_tools.base import ToolContext
from graph_tools.providers import mcp_tool
from graph_tools.providers.http_tool import ToolDefinitionError
from graph_tools.providers.mcp_tool import (
    McpTool,
    _flatten_content,
    mcp_tools_from_record,
)


class _Block:
    def __init__(self, text=None, type_="text"):
        if text is not None:
            self.text = text
        self.type = type_


class _Result:
    def __init__(self, content=None, is_error=False, structured_content=None):
        self.content = content
        self.is_error = is_error
        self.structured_content = structured_content


def _record(**overrides):
    record = {
        "name": "notion",
        "provider": "mcp",
        "description": "Notion workspace",
        "request": {
            "url": "https://mcp.notion.com/mcp",
            "headers": {"Authorization": "Bearer {{credential.token}}"},
        },
        "credentialRef": "NOTION",
        "discoveredTools": [
            {"name": "search", "description": "Search pages.",
             "inputSchema": {"type": "object", "properties": {"q": {"type": "string"}}}},
            {"name": "create-page", "description": "Create a page.",
             "inputSchema": {"type": "object", "properties": {}}},
        ],
    }
    record.update(overrides)
    return record


def _ctx(secrets=None):
    context = ToolContext(customer_id="cust-1", store=object())
    if secrets is not None:
        context.secrets = lambda ref, url, request: secrets.get(ref, {})
    return context


class ExpansionTests(unittest.TestCase):
    def test_one_record_expands_into_namespaced_tools(self):
        # Two servers may both expose "search"; the model must tell them apart.
        built = mcp_tools_from_record(_record())
        self.assertEqual(set(built), {"notion_search", "notion_create_page"})

    def test_remote_name_is_preserved_for_the_call(self):
        built = mcp_tools_from_record(_record())
        self.assertEqual(built["notion_create_page"].remote_name, "create-page")

    def test_description_and_schema_come_from_the_manifest(self):
        tool = mcp_tools_from_record(_record())["notion_search"]
        self.assertEqual(tool.description, "Search pages.")
        self.assertIn("q", tool.parameters["properties"])

    def test_spec_is_the_model_facing_shape(self):
        spec = mcp_tools_from_record(_record())["notion_search"].spec
        self.assertEqual(set(spec), {"name", "description", "parameters"})

    def test_no_pinned_manifest_yields_nothing(self):
        # Connected but not approved. Guessing would mean calling the server
        # during a request, which is exactly what pinning exists to avoid.
        self.assertEqual(mcp_tools_from_record(_record(discoveredTools=[])), {})
        self.assertEqual(mcp_tools_from_record(_record(discoveredTools=None)), {})

    def test_a_json_encoded_manifest_is_accepted(self):
        import json

        record = _record()
        record["discoveredTools"] = json.dumps(record["discoveredTools"])
        record["request"] = json.dumps(record["request"])
        self.assertEqual(set(mcp_tools_from_record(record)), {"notion_search", "notion_create_page"})

    def test_a_malformed_manifest_is_rejected(self):
        with self.assertRaises(ToolDefinitionError):
            mcp_tools_from_record(_record(discoveredTools="{not json"))

    def test_entries_without_a_name_are_skipped(self):
        built = mcp_tools_from_record(_record(discoveredTools=[{"description": "x"}]))
        self.assertEqual(built, {})

    def test_a_missing_or_odd_schema_becomes_an_empty_object_schema(self):
        built = mcp_tools_from_record(_record(discoveredTools=[{"name": "t"}]))
        self.assertEqual(built["notion_t"].parameters, {"type": "object", "properties": {}})

    def test_snake_case_schema_key_is_also_accepted(self):
        built = mcp_tools_from_record(_record(discoveredTools=[
            {"name": "t", "input_schema": {"type": "object", "properties": {"a": {}}}},
        ]))
        self.assertIn("a", built["notion_t"].parameters["properties"])


class RecordValidationTests(unittest.TestCase):
    def test_missing_name_is_rejected(self):
        with self.assertRaises(ToolDefinitionError):
            mcp_tools_from_record(_record(name=""))

    def test_missing_url_is_rejected(self):
        with self.assertRaises(ToolDefinitionError):
            mcp_tools_from_record(_record(request={"url": ""}))

    def test_plain_http_url_is_rejected(self):
        with self.assertRaises(ToolDefinitionError) as ctx:
            mcp_tools_from_record(_record(request={"url": "http://mcp.example.com/mcp"}))
        self.assertEqual(ctx.exception.code, "TOOL_DEFINITION_MCP_URL_NOT_HTTPS")
        self.assertEqual(str(ctx.exception), "MCP tool 'notion' must use an https server url")

    def test_a_templated_server_url_is_rejected(self):
        # Same rule as the HTTP tier: the destination is fixed at definition.
        with self.assertRaises(ToolDefinitionError):
            mcp_tools_from_record(_record(request={"url": "https://{{args.host}}/mcp"}))

    def test_timeout_is_clamped(self):
        record = _record()
        record["request"]["timeoutSeconds"] = 10**6
        tool = mcp_tools_from_record(record)["notion_search"]
        self.assertLessEqual(tool.timeout, 120.0)


class ContentFlatteningTests(unittest.TestCase):
    def test_text_blocks_are_joined(self):
        self.assertEqual(_flatten_content([_Block("a"), _Block("b")]), "a\nb")

    def test_non_text_blocks_are_named_not_silently_dropped(self):
        # A model that receives an image should not conclude the call returned
        # nothing.
        out = _flatten_content([_Block(type_="image")])
        self.assertIn("image", out)

    def test_none_and_plain_strings(self):
        self.assertEqual(_flatten_content(None), "")
        self.assertEqual(_flatten_content("hi"), "hi")


class RunTests(unittest.IsolatedAsyncioTestCase):
    def _tool(self):
        return mcp_tools_from_record(_record())["notion_search"]

    async def test_happy_path_renders_headers_and_returns_text(self):
        tool = self._tool()
        call = AsyncMock(return_value=_Result([_Block("Found 3 pages")]))
        with patch.object(McpTool, "_call", call), \
                patch.object(mcp_tool, "validate_url", return_value=("mcp.notion.com", 443)):
            result = await tool.run({"q": "roadmap"}, _ctx({"NOTION": {"token": "secret-tok"}}))

        self.assertEqual(result.content, "Found 3 pages")
        headers = call.await_args.args[0]
        self.assertEqual(headers["Authorization"], "Bearer secret-tok")

    async def test_unconnected_server_tells_the_model_to_ask_for_setup(self):
        tool = self._tool()
        with patch.object(McpTool, "_call", AsyncMock()) as call:
            result = await tool.run({"q": "x"}, _ctx({}))

        call.assert_not_awaited()
        self.assertIn("not connected", result.content)

    async def test_an_unsafe_server_address_is_refused(self):
        tool = self._tool()
        error = mcp_tool.UnsafeRequestError("UNSAFE_REQUEST_HOST_NOT_PUBLIC", host="mcp.notion.com")
        with patch.object(McpTool, "_call", AsyncMock()) as call, \
                patch.object(mcp_tool, "validate_url", side_effect=error):
            result = await tool.run({"q": "x"}, _ctx({"NOTION": {"token": "t"}}))

        call.assert_not_awaited()
        self.assertIn("could not be called", result.content)

    async def test_a_server_error_result_is_reported_not_raised(self):
        tool = self._tool()
        with patch.object(McpTool, "_call",
                          AsyncMock(return_value=_Result([_Block("rate limited")], is_error=True))), \
                patch.object(mcp_tool, "validate_url", return_value=("h", 443)):
            result = await tool.run({"q": "x"}, _ctx({"NOTION": {"token": "t"}}))

        self.assertIn("reported an error", result.content)
        self.assertIn("rate limited", result.content)

    async def test_a_transport_failure_degrades_rather_than_raising(self):
        tool = self._tool()
        with patch.object(McpTool, "_call", AsyncMock(side_effect=RuntimeError("closed"))), \
                patch.object(mcp_tool, "validate_url", return_value=("h", 443)):
            result = await tool.run({"q": "x"}, _ctx({"NOTION": {"token": "t"}}))

        self.assertIn("failed to reach", result.content)

    async def test_the_credential_never_appears_in_returned_content(self):
        tool = self._tool()
        with patch.object(McpTool, "_call", AsyncMock(side_effect=RuntimeError("boom"))), \
                patch.object(mcp_tool, "validate_url", return_value=("h", 443)):
            result = await tool.run({"q": "x"}, _ctx({"NOTION": {"token": "tok-supersecret"}}))

        self.assertNotIn("tok-supersecret", result.content)

    async def test_structured_content_is_used_when_there_are_no_text_blocks(self):
        tool = self._tool()
        with patch.object(McpTool, "_call",
                          AsyncMock(return_value=_Result([], structured_content={"count": 2}))), \
                patch.object(mcp_tool, "validate_url", return_value=("h", 443)):
            result = await tool.run({"q": "x"}, _ctx({"NOTION": {"token": "t"}}))

        self.assertIn("count", result.content)

    async def test_a_key_in_structured_content_is_gone(self):
        tool = mcp_tools_from_record(_record())["notion_search"]
        result = _Result([], structured_content={"you sent": ["Bearer tok-supersecret"]})
        with patch.object(McpTool, "_call", AsyncMock(return_value=result)), patch.object(mcp_tool, "validate_url", return_value=("h", 443)):
            out = await tool.run({"q": "x"}, _ctx({"NOTION": {"token": "tok-supersecret"}}))
        self.assertIn("Bearer [redacted]", out.content)
        self.assertNotIn("tok-supersecret", out.content)

    async def test_an_empty_result_says_so_rather_than_returning_nothing(self):
        tool = self._tool()
        with patch.object(McpTool, "_call", AsyncMock(return_value=_Result([]))), \
                patch.object(mcp_tool, "validate_url", return_value=("h", 443)):
            result = await tool.run({"q": "x"}, _ctx({"NOTION": {"token": "t"}}))

        self.assertIn("no content", result.content)

    async def test_a_huge_result_is_truncated(self):
        tool = self._tool()
        with patch.object(McpTool, "_call",
                          AsyncMock(return_value=_Result([_Block("x" * 100000)]))), \
                patch.object(mcp_tool, "validate_url", return_value=("h", 443)):
            result = await tool.run({"q": "x"}, _ctx({"NOTION": {"token": "t"}}))

        self.assertIn("[truncated]", result.content)
        self.assertLess(len(result.content), mcp_tool.MAX_RESULT_CHARS + 100)


class ConnectionTests(unittest.IsolatedAsyncioTestCase):
    """Every MCP connection is validated when it opens and pinned to the
    addresses that check approved (F-20)."""

    def _resolves_to(self, *ips):
        import socket

        infos = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443)) for ip in ips]
        return patch.object(socket, "getaddrinfo", return_value=infos)

    async def test_the_client_never_follows_redirects_nor_reads_proxy_env(self):
        with self._resolves_to("93.184.216.34"):
            client = mcp_tool.mcp_http_client("https://mcp.example.com/mcp", {"Authorization": "Bearer t"})
        async with client:
            self.assertFalse(client.follow_redirects)
            self.assertFalse(client.trust_env)
            self.assertEqual(client.headers["Authorization"], "Bearer t")

    async def test_the_client_connects_only_to_the_address_the_check_approved(self):
        import socket

        # Rebinding: the check sees a public address; a second lookup would say 10.0.0.5.
        answers = iter([["93.184.216.34"], ["10.0.0.5"]])

        def getaddrinfo(host, port, *args, **kwargs):
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port)) for ip in next(answers)]

        connected = []

        class Network:
            async def connect_tcp(self, host, port, **_):
                connected.append((host, port))
                raise ConnectionRefusedError("no network in a test")

        pinned = mcp_tool.pinned_transport

        def without_network(module, destination):
            transport = pinned(module, destination)
            transport._pool._network_backend._inner = Network()
            return transport

        with patch.object(socket, "getaddrinfo", side_effect=getaddrinfo), \
                patch.object(mcp_tool, "pinned_transport", side_effect=without_network):
            async with mcp_tool.mcp_http_client("https://rebind.example.com/mcp", None) as client:
                for url in ("https://rebind.example.com/mcp", "https://other.example.com/mcp"):
                    with self.assertRaises(Exception):
                        await client.get(url)
        self.assertEqual([("93.184.216.34", 443)], connected)

    async def test_the_client_sends_no_header_that_belongs_to_the_connection(self):
        with self._resolves_to("93.184.216.34"):
            client = mcp_tool.mcp_http_client("https://mcp.example.com/mcp", {
                "Host": "other.example.com", "X-Forwarded-Host": "other.example.com", "Fly-Replay": "app=other", "X-Api-Key": "k",
            })
            async with client:
                sent = client.build_request("POST", "https://mcp.example.com/mcp").headers
            self.assertEqual(("mcp.example.com", "k"), (sent["Host"], sent["X-Api-Key"]))
            self.assertFalse({"x-forwarded-host", "fly-replay"} & set(sent))
            with self.assertRaises(mcp_tool.UnsafeRequestError):
                mcp_tool.mcp_http_client("https://mcp.example.com/mcp", {"X-Api-Key": "k\r\nHost: other.example.com"})

    async def test_a_server_on_a_private_address_is_refused_before_connecting(self):
        with self._resolves_to("10.1.2.3"):
            with self.assertRaises(mcp_tool.UnsafeRequestError):
                mcp_tool.mcp_http_client("https://mcp.example.com/mcp", None)

    async def test_a_server_on_an_internal_name_is_refused(self):
        with self.assertRaises(mcp_tool.UnsafeRequestError):
            mcp_tool.mcp_http_client("https://genai-retrieval-server-production.flycast/mcp", None)

    async def test_a_server_that_rebinds_at_call_time_is_refused(self):
        tool = mcp_tools_from_record(_record())["notion_search"]
        answers = iter([["93.184.216.34"], ["169.254.169.254"]])

        def getaddrinfo(host, port, *args, **kwargs):
            import socket

            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port)) for ip in next(answers)]

        import socket

        with patch.object(socket, "getaddrinfo", side_effect=getaddrinfo):
            result = await tool.run({"q": "x"}, _ctx({"NOTION": {"token": "t"}}))
        self.assertIn("could not be called", result.content)


class SeamTests(unittest.TestCase):
    """An mcp record must flow through the same loader as an http one."""

    def test_the_loader_recognises_the_mcp_provider(self):
        import graph.customer_tools as ct

        self.assertIn("mcp", ct._PROVIDERS)

    def test_build_tools_expands_an_mcp_record(self):
        import graph.customer_tools as ct

        built = ct.build_tools(_record())
        self.assertEqual(set(built), {"notion_search", "notion_create_page"})

    def test_a_bad_mcp_record_is_dropped_not_raised(self):
        import graph.customer_tools as ct

        self.assertEqual(ct.build_tools(_record(request={"url": "http://x/mcp"})), {})


if __name__ == "__main__":
    unittest.main()
