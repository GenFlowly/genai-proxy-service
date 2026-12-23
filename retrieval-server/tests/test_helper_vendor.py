"""
Helpers (spawn_agent children) on any vendor, and helpers never calling
helpers: a real Agent ⇄ Tools graph spawning a real child loop, with only the
vendor call and the key lookup stubbed.

Run with `python -m unittest tests.test_helper_vendor`.
"""
import json
import unittest
from unittest.mock import patch

from langchain_core.messages import AIMessage

import graph.credentials as credentials_module
import graph.nodes.llm_node as llm_node_module
import graph.subagent as subagent_module
from graph.dynamic_graph import _build_workflow
from graph.subagent import MAX_DEPTH, run_subagent
from graph.spawn_tool import SpawnAgentTool
from graph_tools.base import ToolContext

_AGENT = "NODagent"
_TOOLS = "NODtools"


class _Vendors:
    """The parent (the only call with spawn_agent bound) first spawns the
    helper, then answers; the helper answers at once. Records every build."""

    def __init__(self, keys: dict):
        self.keys = keys
        self.builds = []  # (provider, model, credentials, bound tool names)
        self.max_tokens = []  # (provider, model, max_tokens)
        self.parent_calls = 0
        self.parent_messages = []

    def resolve(self, customer_id, provider):
        key = self.keys.get(provider)
        return {f"{provider}_api_key": key} if key else {}

    def build(self, provider, creds, model, max_tokens, betas, tools_bound, tool_specs, *args, **kwargs):
        names = [s.get("name") or (s.get("function") or {}).get("name") for s in tool_specs or []]
        self.builds.append((provider, model, creds, names))
        self.max_tokens.append((provider, model, max_tokens))
        vendors = self

        class _LLM:
            async def ainvoke(self, messages):
                if "spawn_agent" in names:
                    vendors.parent_calls += 1
                    vendors.parent_messages = messages
                    if vendors.parent_calls == 1:
                        msg = AIMessage(content="Let me ask the checker.", tool_calls=[{
                            "id": "call_1", "name": "spawn_agent",
                            "args": {"purpose": "check", "prompt": "Check: is water wet?", "agent_type": "checker"},
                        }])
                    else:
                        msg = AIMessage(content="Parent answer.")
                else:
                    msg = AIMessage(content=f"Helper report from {provider}.")
                msg.usage_metadata = {"input_tokens": 5, "output_tokens": 2, "total_tokens": 7}
                return msg

        return _LLM(), None


def _parent_graph():
    nodes = [{"nodeId": _AGENT, "nodeType": "RESPONSE_GENERATOR"}, {"nodeId": _TOOLS, "nodeType": "TOOL_EXECUTOR"}]
    record = {
        "graphId": "GRtest", "entryPoint": _AGENT, "maxIterations": 5,
        "edges": json.dumps({"edges": [{"from": _TOOLS, "to": _AGENT}], "conditional_edges": [{
            "from": _AGENT, "condition_type": "tool_route",
            "routes": {"builtin": _TOOLS, "caller": "__end__", "none": "__end__"}}]}),
    }
    workflow, limit = _build_workflow(record, nodes)
    return workflow.compile(), limit


def _parent_state(profile: dict) -> dict:
    return {
        "customer_id": "cust-1", "client": "test", "data_type": "text", "request_source": "conversation",
        "original_query": "is water wet?", "llm_credentials": {"openai_api_key": "sk-parent"},
        "llm_provider": "openai", "llm_model": "gpt-5.4-nano", "conversation_history": [],
        "query_images": [], "query_files": [], "tools": [], "query_tool_results": [],
        "builtin_tools": ["spawn_agent"], "loop_messages": [], "trace": [], "scratch": {}, "usage": {},
        "memory_enabled": False,
        "node_configs": {
            _AGENT: {"output_key": "generated_response", "input_template": "{original_query}",
                     "response_format": "text", "include_conversation_history": False},
            _TOOLS: {"tools": ["spawn_agent"], "subagents": [profile]},
        },
        "request_system_prompt": "You are helpful.",
    }


async def _run_parent(profile: dict, keys: dict, parent_max_tokens: int | None = None):
    vendors = _Vendors(keys)
    graph, limit = _parent_graph()
    state = _parent_state(profile)
    if parent_max_tokens:
        state["llm_max_tokens"] = parent_max_tokens
    with patch.object(llm_node_module, "_build_llm_and_structured", side_effect=vendors.build), \
            patch.object(credentials_module, "resolve_credentials", side_effect=vendors.resolve), \
            patch.object(subagent_module, "resolve_credentials", side_effect=vendors.resolve):
        result = await graph.ainvoke(state, config={"recursion_limit": limit})
    return vendors, result


def _spawn_call(result: dict) -> dict:
    for entry in result.get("trace") or []:
        for call in entry.get("calls") or []:
            if call.get("name") == "spawn_agent":
                return call
    raise AssertionError("no spawn_agent call in the trace")


class HelperVendorTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_helper_on_another_model_files_its_tokens_under_that_model(self):
        profile = {"name": "checker", "description": "checks facts", "vendor": "xai", "model": "grok-4.3",
                   "tools": ["write_todos"]}
        _, result = await _run_parent(profile, {"openai": "sk-parent", "xai": "xai-key"})

        usage = result["usage"]
        # Parent's two calls and the helper's one, 7 tokens each; the helper's on its own model.
        self.assertEqual(usage["total_tokens"], 21)
        self.assertEqual(usage["by_model"], {"xai/grok-4.3": {
            "input_tokens": 5, "output_tokens": 2, "total_tokens": 7,
            "cache_read_tokens": 0, "cache_creation_tokens": 0, "reasoning_tokens": 0,
            "audio_input_tokens": 0, "audio_output_tokens": 0}})

    async def test_a_helper_on_the_turns_model_files_nothing_apart(self):
        profile = {"name": "checker", "description": "checks facts", "tools": ["write_todos"]}
        _, result = await _run_parent(profile, {"openai": "sk-parent"})

        self.assertEqual(result["usage"]["total_tokens"], 21)
        self.assertNotIn("by_model", result["usage"])

    async def test_a_helper_on_another_vendor_uses_that_vendor_and_its_key(self):
        profile = {"name": "checker", "description": "checks facts", "vendor": "xai", "model": "grok-4.3",
                   "tools": ["write_todos"]}
        vendors, result = await _run_parent(profile, {"openai": "sk-parent", "xai": "xai-key"})

        helper = [b for b in vendors.builds if b[0] == "xai"]
        self.assertEqual(len(helper), 1)
        self.assertEqual(helper[0][1], "grok-4.3")
        self.assertEqual(helper[0][2], {"xai_api_key": "xai-key"})
        self.assertTrue(all(b[2] == {"openai_api_key": "sk-parent"} for b in vendors.builds if b[0] == "openai"))
        self.assertTrue(all("spawn_agent" in b[3] for b in vendors.builds if b[0] == "openai"))
        self.assertEqual(result["generated_response"], "Parent answer.")
        call = _spawn_call(result)
        self.assertEqual(call["details"]["subagent_vendor"], "xai")
        self.assertEqual(call["details"]["subagent_model"], "grok-4.3")
        self.assertIn("Helper report from xai.", call["result_excerpt"])

    async def test_a_helper_on_another_model_gets_that_models_output_limit(self):
        keys = {"openai": "sk-parent", "xai": "xai-key"}
        # gpt-4o writes at most 16,384 tokens; the parent's limit was resolved for its own model.
        vendors, _ = await _run_parent({"name": "checker", "description": "checks", "model": "gpt-4o",
                                        "tools": ["write_todos"]}, keys, parent_max_tokens=64000)
        self.assertIn(("openai", "gpt-4o", 16384), vendors.max_tokens)
        self.assertTrue(all(t == 64000 for p, m, t in vendors.max_tokens if m == "gpt-5.4-nano"))

        # A model the price map doesn't know gets a safe limit, never more than the parent's.
        vendors, _ = await _run_parent({"name": "checker", "description": "checks", "vendor": "xai",
                                        "model": "grok-unknown", "tools": ["write_todos"]}, keys, parent_max_tokens=64000)
        self.assertIn(("xai", "grok-unknown", 4096), vendors.max_tokens)
        vendors, _ = await _run_parent({"name": "checker", "description": "checks", "model": "gpt-4.1",
                                        "tools": ["write_todos"]}, keys, parent_max_tokens=8000)
        self.assertIn(("openai", "gpt-4.1", 8000), vendors.max_tokens)

    async def test_vendor_names_from_the_proxy_are_accepted(self):
        profile = {"name": "checker", "vendor": "OPENAI", "tools": ["write_todos"]}
        vendors, result = await _run_parent(profile, {"openai": "sk-parent"})
        self.assertEqual({b[0] for b in vendors.builds}, {"openai"})
        self.assertIn("Helper report from openai.", _spawn_call(result)["result_excerpt"])

    async def test_a_missing_key_is_a_tool_error_and_the_parent_still_answers(self):
        profile = {"name": "checker", "vendor": "xai", "model": "grok-4.3"}
        vendors, result = await _run_parent(profile, {"openai": "sk-parent"})

        self.assertFalse([b for b in vendors.builds if b[0] == "xai"])
        call = _spawn_call(result)
        self.assertTrue(call["result_excerpt"].startswith("No xAI key on this account, so the 'checker' helper can't run."))
        replayed = " ".join(str(m.content) for m in vendors.parent_messages)
        self.assertIn("No xAI key on this account", replayed)
        self.assertEqual(result["generated_response"], "Parent answer.")

    async def test_a_helper_on_another_vendor_needs_a_model(self):
        out = await run_subagent(
            {"customer_id": "cust-1", "llm_provider": "openai", "llm_model": "gpt-5.4-nano"},
            {"name": "checker", "vendor": "xai"}, "task", depth=1,
        )
        self.assertEqual(out["refusal"], "The 'checker' helper runs on xAI but names no model. Do this task yourself.")


class NoNestingTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_helper_never_gets_spawn_agent_or_memory_tools(self):
        profile = {"name": "checker", "tools": ["spawn_agent", "search_memories", "write_todos"],
                   "subagents": [{"name": "deeper", "description": "nested"}]}
        vendors, result = await _run_parent(profile, {"openai": "sk-parent"})

        helper_builds = vendors.builds[1:-1]
        self.assertEqual(len(helper_builds), 1)
        self.assertEqual(helper_builds[0][3], ["write_todos"])
        self.assertEqual(result["generated_response"], "Parent answer.")

    async def test_a_stored_profile_with_subagents_still_runs(self):
        profile = {"name": "checker", "tools": ["write_todos"], "subagents": [{"name": "deeper"}]}
        _, result = await _run_parent(profile, {"openai": "sk-parent"})
        self.assertIn("Helper report from openai.", _spawn_call(result)["result_excerpt"])

    async def test_spawn_agent_refuses_below_the_root(self):
        self.assertEqual(MAX_DEPTH, 1)
        context = ToolContext(customer_id="cust-1", store=None, runtime={"depth": 1, "spawn": None, "subagents": []})
        result = await SpawnAgentTool().run({"purpose": "x", "prompt": "do it"}, context)
        self.assertIn("nesting limit", result.content)


class CredentialsForTest(unittest.TestCase):
    def test_every_vendor_resolves_by_id_and_a_request_key_covers_only_its_own(self):
        stored = {"xai": {"xai_api_key": "k"}, "openai": {}}
        with patch.object(credentials_module, "resolve_credentials", side_effect=lambda c, p: stored[p]) as resolve, \
                patch.object(credentials_module, "count"):
            same = credentials_module.credentials_for(
                {"customer_id": "c", "llm_provider": "openai", "llm_credentials": {"openai_api_key": "sk"}})
            other = credentials_module.credentials_for(
                {"customer_id": "c", "llm_provider": "xai", "llm_credentials": {"openai_api_key": "sk"}})
        self.assertEqual(same, {"openai_api_key": "sk"})
        self.assertEqual(other, {"xai_api_key": "k"})
        self.assertEqual([c.args for c in resolve.call_args_list], [("c", "openai"), ("c", "xai")])

    def test_vendor_names_map_to_providers(self):
        self.assertEqual(credentials_module.provider_for_vendor("CLAUDE"), "anthropic")
        self.assertEqual(credentials_module.provider_for_vendor("OPENAI"), "openai")
        self.assertEqual(credentials_module.provider_for_vendor("xai"), "xai")
        self.assertEqual(credentials_module.provider_for_vendor("anthropic"), "anthropic")


class UsageByModelTest(unittest.TestCase):
    def test_the_reducer_sums_totals_and_each_models_part(self):
        from graph.state import _merge_usage

        a = {"input_tokens": 5, "output_tokens": 2, "total_tokens": 7,
             "by_model": {"xai/grok-4.3": {"input_tokens": 5, "output_tokens": 2, "total_tokens": 7}}}
        b = {"input_tokens": 3, "output_tokens": 1, "total_tokens": 4,
             "by_model": {"xai/grok-4.3": {"input_tokens": 3, "output_tokens": 1, "total_tokens": 4}}}
        merged = _merge_usage(_merge_usage({}, a), b)
        self.assertEqual(merged["total_tokens"], 11)
        self.assertEqual(merged["by_model"]["xai/grok-4.3"], {"input_tokens": 8, "output_tokens": 3, "total_tokens": 11})
        self.assertNotIn("by_model", _merge_usage({}, {"input_tokens": 1}))


if __name__ == "__main__":
    unittest.main()
