"""
Unit tests for mcp_bridge: a running coding job's calls to the account's connectors.

Run with `python -m unittest tests.test_mcp_bridge`.

No MCP server is contacted: the connector's row, the stored key and the one network call
(McpTool._call, the client LLM Loop steps use) are patched. What is tested is that the call
goes through that client with the stored key, what comes back (never the key or the URL),
the timeout, and the event the call adds to the run.
"""
import asyncio
import json
import unittest
from unittest.mock import AsyncMock, patch

import coding_jobs
import mcp_bridge
from graph_tools.providers import mcp_tool
from graph_tools.providers.mcp_tool import McpTool
from tests.stored_keys_support import stored

URL = "https://api.githubcopilot.com/mcp/"
KEY = "ghp_STORED_KEY_1234567890"


class _Block:
    def __init__(self, text):
        self.text = text
        self.type = "text"


class _Result:
    def __init__(self, text, is_error=False):
        self.content = [_Block(text)]
        self.is_error = is_error
        self.structured_content = None


def _row(**overrides):
    row = {
        "customerId": "CU-A",
        "name": "mcp-github",
        "provider": "mcp",
        "status": "active",
        "request": json.dumps({"url": URL, "headers": {"Authorization": "Bearer {{credential.token}}"}, "timeoutSeconds": 1}),
        "credentialRef": "GITHUB",
        "discoveredTools": json.dumps([
            {"name": "search_code", "description": "Search code.",
             "inputSchema": {"type": "object", "properties": {"q": {"type": "string"}}}},
            {"name": "get_issue", "description": "Read an issue.", "inputSchema": {"type": "object", "properties": {}}},
        ]),
    }
    row.update(overrides)
    return row


class BridgeTestCase(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.row = _row()
        patches = [
            patch.object(mcp_bridge, "_record", side_effect=lambda customer, name: self.row if (customer, name) == ("CU-A", "mcp-github") else None),
            patch("graph.tool_credentials.resolve_tool_credentials", side_effect=lambda customer, refs: stored({"GITHUB": {"token": KEY}}) if customer == "CU-A" else {}),
            patch.object(mcp_tool, "validate_url", return_value=("api.githubcopilot.com", 443)),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)


class CallToolTest(BridgeTestCase):
    async def test_the_call_goes_through_the_mcp_client_with_the_stored_key(self):
        call = AsyncMock(return_value=_Result("3 results in src/agentPath.ts"))
        with patch.object(McpTool, "_call", call):
            reply = await mcp_bridge.call_tool("CU-A", "mcp-github", "search_code", {"q": "agentPath"})
        headers, args, customer_id = call.await_args.args
        self.assertEqual(customer_id, "CU-A")
        self.assertEqual(headers["Authorization"], f"Bearer {KEY}")
        self.assertEqual(args, {"q": "agentPath"})
        self.assertEqual(reply, {"content": "3 results in src/agentPath.ts", "isError": False, "chars": 29})

    async def test_the_reply_never_carries_the_key_or_the_url(self):
        replies = []
        for side_effect in (None, RuntimeError(f"401 from {URL} for token {KEY}")):
            call = AsyncMock(return_value=_Result("ok"), side_effect=side_effect)
            with patch.object(McpTool, "_call", call):
                replies.append(await mcp_bridge.call_tool("CU-A", "mcp-github", "search_code", {}))
        for reply in replies:
            text = json.dumps(reply)
            self.assertNotIn(KEY, text)
            self.assertNotIn("githubcopilot", text)
        self.assertEqual(replies[1]["code"], "CODING_MCP_UNREACHABLE")

    async def test_a_timeout_returns_the_timeout_code(self):
        async def slow(*_):
            await asyncio.sleep(5)

        with patch.object(McpTool, "_call", side_effect=slow):
            reply = await mcp_bridge.call_tool("CU-A", "mcp-github", "search_code", {})
        self.assertEqual(reply["code"], "CODING_MCP_TIMEOUT")
        self.assertEqual(reply["params"]["seconds"], "1")

    async def test_a_server_error_result_comes_back_as_an_error_answer(self):
        with patch.object(McpTool, "_call", AsyncMock(return_value=_Result("rate limited", is_error=True))):
            reply = await mcp_bridge.call_tool("CU-A", "mcp-github", "search_code", {})
        self.assertEqual((reply["content"], reply["isError"]), ("rate limited", True))

    async def test_a_connector_that_cant_be_used_is_a_code_and_nothing_is_called(self):
        cases = [
            (dict(status="draft"), "search_code", "CODING_MCP_CONNECTOR_NOT_ACTIVE"),
            ({}, "delete_repo", "CODING_MCP_TOOL_NOT_FOUND"),
            (dict(credentialRef="NOT_STORED"), "search_code", "CODING_MCP_NOT_CONNECTED"),
        ]
        for overrides, tool, code in cases:
            self.row = _row(**overrides)
            with patch.object(McpTool, "_call", AsyncMock()) as call:
                reply = await mcp_bridge.call_tool("CU-A", "mcp-github", tool, {})
            call.assert_not_awaited()
            self.assertEqual(reply["code"], code, overrides)
        with patch.object(McpTool, "_call", AsyncMock()) as call:
            reply = await mcp_bridge.call_tool("CU-B", "mcp-github", "search_code", {})
        call.assert_not_awaited()
        self.assertEqual(reply["code"], "CODING_MCP_CONNECTOR_NOT_FOUND")


class ListToolsTest(BridgeTestCase):
    async def test_the_tools_come_from_the_approved_manifest_without_the_url_or_key(self):
        with patch.object(McpTool, "_call", AsyncMock()) as call:
            listed = await mcp_bridge.list_tools("CU-A", ["mcp-github", "mcp-slack"])
        call.assert_not_awaited()
        self.assertEqual([t["name"] for t in listed["tools"]], ["search_code", "get_issue"])
        self.assertEqual(listed["tools"][0]["inputSchema"]["properties"], {"q": {"type": "string"}})
        self.assertEqual(listed["unavailable"], [{"connector": "mcp-slack", "code": "CODING_MCP_CONNECTOR_NOT_FOUND"}])
        self.assertNotIn("githubcopilot", json.dumps(listed))
        self.assertNotIn("credential", json.dumps(listed))


class ContractTest(BridgeTestCase):
    async def test_a_listed_tool_has_the_contracts_keys_but_the_name_the_proxy_adds(self):
        import os

        path = os.path.join(os.path.dirname(__file__), "..", "..", "genai-proxy-server", "src", "test",
                            "resources", "runner-api", "mcp-tools.response.json")
        with open(path) as f:
            contract = json.load(f)
        listed = await mcp_bridge.list_tools("CU-A", ["mcp-github", "mcp-linear"])
        self.assertEqual(set(listed["tools"][0]) | {"server"}, set(contract["tools"][0]))
        self.assertEqual(set(listed["unavailable"][0]) | {"server"}, set(contract["unavailable"][0]))


class BridgeCallTest(BridgeTestCase):
    def setUp(self):
        super().setUp()
        self.job = {"job_id": "job_1", "run_id": "run_1", "node_id": "code", "status": "running",
                    "settings": {"activityStepId": "code:1"}, "preferences": {}, "last_seq": 4}
        self.published = []

        async def publish(job, events):
            self.published.append((job["jobId"], events))

        for p in (patch.object(coding_jobs, "get_job", AsyncMock(side_effect=lambda customer, job_id, runner: self.job if customer == "CU-A" else None)),
                  patch.object(coding_jobs, "publish_events", side_effect=publish)):
            p.start()
            self.addCleanup(p.stop)

    async def _call(self, **kwargs):
        args = dict(connector="mcp-github", server="GitHub", tool="search_code", arguments={"q": "x"}, seq=4.001)
        args.update(kwargs)
        return await mcp_bridge.bridge_call("CU-A", "R1", "job_1", **args)

    async def test_a_call_adds_one_tool_event_to_the_run(self):
        with patch.object(McpTool, "_call", AsyncMock(return_value=_Result("found it"))):
            reply = await self._call()
        self.assertEqual(reply["content"], "found it")
        [(job_id, [event])] = self.published
        self.assertEqual(job_id, "job_1")
        self.assertEqual({k: event[k] for k in ("seq", "type", "tool", "status", "text")},
                         {"seq": 4.001, "type": "tool", "tool": "mcp__GitHub__search_code", "status": "used", "text": "found it"})
        self.assertEqual(reply["event"], event)

    async def test_a_failed_call_and_a_refused_call_are_events_too(self):
        with patch.object(McpTool, "_call", AsyncMock(side_effect=RuntimeError("down"))):
            failed = await self._call()
        with patch.object(McpTool, "_call", AsyncMock()) as call:
            refused = await self._call(refused_code="CODING_MCP_CONNECTOR_NOT_ALLOWED", seq=4.002)
        call.assert_not_awaited()
        self.assertEqual((failed["event"]["status"], failed["event"]["text"]), ("failed", "Couldn't reach the connector."))
        self.assertEqual(failed["code"], "CODING_MCP_UNREACHABLE")
        self.assertEqual((refused["event"]["status"], refused["code"]), ("refused", "CODING_MCP_CONNECTOR_NOT_ALLOWED"))
        self.assertEqual(len(self.published), 2)

    async def test_a_timed_out_call_says_so_in_words(self):
        async def slow(*_):
            await asyncio.sleep(5)

        with patch.object(McpTool, "_call", side_effect=slow):
            reply = await self._call()
        self.assertEqual(reply["event"]["text"], "The connector didn't answer within 1 seconds.")

    async def test_a_long_result_comes_back_whole_and_its_event_keeps_an_excerpt(self):
        with patch.object(McpTool, "_call", AsyncMock(return_value=_Result("x" * 50_000))):
            reply = await self._call()
        self.assertEqual(len(reply["content"]), 50_000)
        self.assertEqual(len(reply["event"]["text"]), mcp_bridge.EXCERPT_CHARS)

    async def test_an_ended_job_or_another_accounts_job_is_refused_and_nothing_is_called(self):
        self.job["status"] = "finished"
        with patch.object(McpTool, "_call", AsyncMock()) as call:
            with self.assertRaises(coding_jobs.JobNotRunning):
                await self._call()
            with self.assertRaises(coding_jobs.JobNotFound):
                await mcp_bridge.bridge_call("CU-B", "R1", "job_1", connector="mcp-github", server="GitHub",
                                             tool="search_code", arguments={}, seq=1.001)
        call.assert_not_awaited()
        self.assertEqual(self.published, [])


class McpToolRunTimeoutTest(unittest.IsolatedAsyncioTestCase):
    async def test_an_agent_step_call_that_times_out_says_it_did_not_go_through(self):
        record = {**_row(), "request": json.loads(_row()["request"]), "discoveredTools": json.loads(_row()["discoveredTools"])}
        tool = mcp_tool.mcp_tools_from_record(record)["mcp-github_search_code"]

        async def slow(*_):
            await asyncio.sleep(5)

        from graph_tools.base import ToolContext

        context = ToolContext(customer_id="CU-A", store=object())
        context.secrets = lambda ref, url, request: {"token": KEY}
        with patch.object(McpTool, "_call", side_effect=slow), \
                patch.object(mcp_tool, "validate_url", return_value=("h", 443)):
            result = await tool.run({}, context)
        self.assertIn("failed to reach", result.content)


if __name__ == "__main__":
    unittest.main()
