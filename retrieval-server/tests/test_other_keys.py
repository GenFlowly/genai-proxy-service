"""
A turn on the platform key the proxy named (K) whose helper runs on another
vendor, on a key this process's pool picked (K2): the helper's call goes on
K2's usage here, and the run's usage names it under `other_keys`, so the
proxy leaves it out of K's. Streamed and not streamed alike; a helper on the
turn's own vendor and key reports nothing apart. A real Agent ⇄ Tools graph
spawning a real child loop, with only the vendor call and the key lookup
stubbed.

Run with `python -m unittest tests.test_other_keys`.
"""
import json
import unittest
import uuid
from typing import Any
from unittest.mock import patch

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult, LLMResult

import graph.credentials as credentials_module
import graph.llm_factory as llm_factory
import graph.nodes.llm_node as llm_node_module
import graph.subagent as subagent_module
from graph.credentials import PooledCredentials
from graph.dynamic_graph import _build_workflow
from graph.llm_factory import get_llm
from graph.other_keys import OTHER_KEYS, OtherKeyUsage, mark
from streaming import stream_events_dicts

_AGENT = "NODagent"
_TOOLS = "NODtools"
_CALL = {"input_tokens": 5, "output_tokens": 2, "total_tokens": 7}
_HELPER_PART = {**_CALL, "cache_read_tokens": 0, "cache_creation_tokens": 0, "reasoning_tokens": 0,
                "audio_input_tokens": 0, "audio_output_tokens": 0}


class _Model(BaseChatModel):
    """A vendor's chat model: the parent (openai) first spawns the helper,
    then answers; the helper answers at once. 5 in, 2 out per call."""

    provider: str
    script: Any

    @property
    def _llm_type(self) -> str:
        return "scripted"

    def bind_tools(self, tools, **kwargs):
        return self

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        if self.provider == "openai" and self.script["parent_calls"] == 0:
            message = AIMessage(content="Let me ask the checker.", tool_calls=[{
                "id": "call_1", "name": "spawn_agent",
                "args": {"purpose": "check", "prompt": "Check: is water wet?", "agent_type": "checker"},
            }])
        else:
            message = AIMessage(content=f"Answer from {self.provider}.")
        if self.provider == "openai":
            self.script["parent_calls"] += 1
        message.usage_metadata = dict(_CALL)
        return ChatResult(generations=[ChatGeneration(message=message)])


def _graph():
    nodes = [{"nodeId": _AGENT, "nodeType": "RESPONSE_GENERATOR"}, {"nodeId": _TOOLS, "nodeType": "TOOL_EXECUTOR"}]
    record = {
        "graphId": "GRtest", "entryPoint": _AGENT, "maxIterations": 5,
        "edges": json.dumps({"edges": [{"from": _TOOLS, "to": _AGENT}], "conditional_edges": [{
            "from": _AGENT, "condition_type": "tool_route",
            "routes": {"builtin": _TOOLS, "caller": "__end__", "none": "__end__"}}]}),
    }
    workflow, limit = _build_workflow(record, nodes)
    return workflow.compile(), limit


def _state(helper: dict) -> dict:
    return {
        "customer_id": "cust-1", "client": "test", "data_type": "text", "request_source": "conversation",
        "original_query": "is water wet?", "llm_credentials": {"openai_api_key": "sk-K"}, "platform_key_id": "K",
        "llm_provider": "openai", "llm_model": "gpt-5.4-nano", "conversation_history": [],
        "query_images": [], "query_files": [], "tools": [], "query_tool_results": [],
        "builtin_tools": ["spawn_agent"], "loop_messages": [], "trace": [], "scratch": {}, "usage": {},
        "memory_enabled": False,
        "node_configs": {
            _AGENT: {"output_key": "generated_response", "input_template": "{original_query}",
                     "response_format": "text", "include_conversation_history": False},
            _TOOLS: {"tools": ["spawn_agent"], "subagents": [helper]},
        },
        "request_system_prompt": "You are helpful.",
    }


_ON_XAI = {"name": "checker", "description": "checks facts", "vendor": "xai", "model": "grok-4.3",
           "tools": ["write_todos"]}
_ON_OPENAI = {"name": "checker", "description": "checks facts", "tools": ["write_todos"]}


def _resolve(customer_id, provider):
    """The key the retrieval server resolves itself: xai from its pool (K2)."""
    if provider == "xai":
        return PooledCredentials({"xai_api_key": "pool-xai"}, platform_key_id="K2")
    return {}


class HelperOnAnotherKeyTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        script = {"parent_calls": 0}
        for patcher in (
            patch.object(llm_factory, "_new_llm",
                         side_effect=lambda provider, *args, **kwargs: _Model(provider=provider, script=script)),
            patch.object(credentials_module, "resolve_credentials", side_effect=_resolve),
            patch.object(subagent_module, "resolve_credentials", side_effect=_resolve),
            # The turn names a platform key; its row is not in any store here.
            patch.object(credentials_module, "_platform_key_row", return_value=None),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.recorded = patch.object(llm_node_module, "record_platform_key_llm_usage").start()
        self.addCleanup(patch.stopall)

    async def stream(self, helper: dict) -> dict:
        graph, limit = _graph()
        usage = None
        async for payload in stream_events_dicts(
            _state(helper), graph=graph, recursion_limit=limit,
            node_type_map={_AGENT: "RESPONSE_GENERATOR", _TOOLS: "TOOL_EXECUTOR"},
            streaming_nodes={_AGENT}, builtin_tool_names={"spawn_agent"},
        ):
            if "usage" in payload:
                usage = payload["usage"]
        return usage

    async def test_a_streamed_turn_names_the_helpers_tokens_on_its_key(self):
        usage = await self.stream(_ON_XAI)

        # The parent's two calls and the helper's one, 7 tokens each.
        self.assertEqual(usage["total_tokens"], 21)
        self.assertEqual(usage[OTHER_KEYS], {"xai/grok-4.3": _HELPER_PART})
        # The same tokens went on the helper's key here: once, and only there.
        self.recorded.assert_called_once_with("K2", "xai", "grok-4.3", 5, 2, 0, 0)

    async def test_a_turn_that_is_not_streamed_reports_the_same(self):
        graph, limit = _graph()
        collector = OtherKeyUsage()

        result = await graph.ainvoke(_state(_ON_XAI), config={"recursion_limit": limit, "callbacks": [collector]})

        usage = collector.add_to(result["usage"])
        self.assertEqual(usage["total_tokens"], 21)
        self.assertEqual(usage[OTHER_KEYS], {"xai/grok-4.3": _HELPER_PART})

    async def test_a_helper_on_the_turns_key_reports_nothing_apart(self):
        usage = await self.stream(_ON_OPENAI)

        self.assertEqual(usage["total_tokens"], 21)
        self.assertNotIn(OTHER_KEYS, usage)
        self.recorded.assert_not_called()


class MarkTest(unittest.TestCase):
    def test_only_a_model_on_a_pool_picked_key_is_marked(self):
        pooled = get_llm("openai", PooledCredentials({"openai_api_key": "sk-pool"}, platform_key_id="K2"), "gpt-4o")
        named = get_llm("openai", {"openai_api_key": "sk-K"}, "gpt-4o")

        self.assertEqual(pooled.metadata["pooled_platform_key"], "openai/gpt-4o")
        self.assertNotIn("pooled_platform_key", named.metadata or {})
        self.assertNotIn("sk-pool", json.dumps(pooled.metadata))

    def test_the_collector_sums_marked_calls_and_forgets_failed_ones(self):
        collector = OtherKeyUsage()
        marked = {"pooled_platform_key": "xai/grok-4.3"}

        def finish(run_id, tokens):
            message = AIMessage(content="x", usage_metadata={"input_tokens": tokens, "output_tokens": 1,
                                                            "total_tokens": tokens + 1})
            collector.on_llm_end(LLMResult(generations=[[ChatGeneration(message=message)]]), run_id=run_id)

        first, second, failed, unmarked = (uuid.uuid4() for _ in range(4))
        for run_id in (first, second, failed):
            collector.on_chat_model_start({}, [[]], run_id=run_id, metadata=marked)
        collector.on_chat_model_start({}, [[]], run_id=unmarked, metadata={"ls_provider": "openai"})
        finish(first, 10)
        finish(second, 20)
        finish(unmarked, 99)
        collector.on_llm_error(RuntimeError("429"), run_id=failed)
        finish(failed, 50)

        part = collector.parts()["xai/grok-4.3"]
        self.assertEqual((part["input_tokens"], part["output_tokens"], part["total_tokens"]), (30, 2, 32))
        self.assertEqual(list(collector.parts()), ["xai/grok-4.3"])
        self.assertEqual(OtherKeyUsage().add_to({"total_tokens": 3}), {"total_tokens": 3})

    def test_mark_leaves_other_models_alone(self):
        llm = _Model(provider="openai", script={})
        self.assertIs(mark(llm, {"openai_api_key": "k"}, "openai", "gpt-4o"), llm)
        self.assertNotIn("pooled_platform_key", llm.metadata or {})


if __name__ == "__main__":
    unittest.main()
