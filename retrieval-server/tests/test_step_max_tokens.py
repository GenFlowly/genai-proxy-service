"""
A step's "Max output tokens" (its config max_tokens) is the output limit of
its own calls, never more than its model can write; without one the step
keeps the request's limit. It is never fewer than 16: OpenAI refuses fewer for
its gpt-5 family. The compaction summary and a helper's calls keep their own
limits. Before, every call took the request's limit and the step's
setting did nothing (UA-427).

Run with `python -m unittest tests.test_step_max_tokens`.
"""
import json
import unittest
from unittest.mock import AsyncMock, patch

from langchain_core.messages import AIMessage

import graph.nodes.llm_node as llm_node_module
from graph.dynamic_graph import _build_workflow
from graph.nodes.llm_node import _COMPACTION_MAX_TOKENS, _summarize_for_compaction, step_max_tokens
from graph.subagent import GENERAL_PROFILE, run_subagent
from routes.retrieve import _build_node_configs


def _node(node_id, node_type, config):
    return {"nodeId": node_id, "nodeType": node_type, "config": json.dumps(config)}


def _state(configs, llm_max_tokens=4000):
    return {"customer_id": "cust-1", "client": "test", "data_type": "text", "request_source": "conversation",
            "original_query": "Summarise the moon landing.", "llm_credentials": {}, "llm_provider": "openai",
            "llm_model": "gpt-run", "llm_max_tokens": llm_max_tokens, "conversation_history": [],
            "query_images": [], "query_files": [], "tools": [], "query_tool_results": [], "builtin_tools": [],
            "loop_messages": [], "trace": [], "scratch": {}, "usage": {}, "memory_enabled": False,
            "node_configs": configs, "request_system_prompt": "You are helpful.", "entitlements": {}}


class _Vendor:
    """Records the model and output limit of each call."""

    def __init__(self):
        self.calls = []

    def build(self, provider, creds, model, max_tokens, *args, **kwargs):
        vendor = self

        class _LLM:
            async def ainvoke(self, messages):
                vendor.calls.append((provider, model, max_tokens))
                msg = AIMessage(content="It landed.")
                msg.usage_metadata = {"input_tokens": 2, "output_tokens": 1, "total_tokens": 3}
                return msg

        return _LLM(), None


async def _run(steps, llm_max_tokens=4000, model_cap=None):
    """Runs `steps` ([(id, type, config)]) one after another."""
    nodes = [_node(i, t, {"include_conversation_history": False, **c}) for i, t, c in steps]
    edges = [{"from": a["nodeId"], "to": b["nodeId"]} for a, b in zip(nodes, nodes[1:])]
    edges.append({"from": nodes[-1]["nodeId"], "to": "__end__"})
    record = {"graphId": "GR", "entryPoint": nodes[0]["nodeId"], "maxIterations": 4,
              "edges": json.dumps({"edges": edges})}
    workflow, limit = _build_workflow(record, nodes)
    _, configs, _ = _build_node_configs(nodes)
    vendor = _Vendor()
    with patch.object(llm_node_module, "_build_llm_and_structured", side_effect=vendor.build), \
            patch.object(llm_node_module, "credentials_for", return_value={}), \
            patch.object(llm_node_module, "max_output_tokens", return_value=model_cap):
        await workflow.compile().ainvoke(_state(configs, llm_max_tokens), config={"recursion_limit": limit})
    return vendor.calls


class StepMaxTokensTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_steps_own_max_tokens_limits_its_call(self):
        calls = await _run([("Answer", "RESPONSE_GENERATOR", {"output_key": "generated_response", "max_tokens": 20})])
        self.assertEqual(calls, [("openai", "gpt-run", 20)])

    async def test_without_one_the_step_keeps_the_requests_limit(self):
        calls = await _run([("Answer", "RESPONSE_GENERATOR", {"output_key": "generated_response"})])
        self.assertEqual(calls, [("openai", "gpt-run", 4000)])

    async def test_fewer_than_16_is_raised_to_16(self):
        for asked in (1, 8, 15):
            calls = await _run([("Answer", "RESPONSE_GENERATOR", {"output_key": "generated_response", "max_tokens": asked})])
            self.assertEqual(calls, [("openai", "gpt-run", 16)], asked)
        calls = await _run([("Answer", "RESPONSE_GENERATOR", {"output_key": "generated_response", "max_tokens": 16})])
        self.assertEqual(calls, [("openai", "gpt-run", 16)])

    async def test_it_is_capped_to_what_the_model_can_write(self):
        calls = await _run([("Answer", "RESPONSE_GENERATOR", {"output_key": "generated_response",
                                                               "max_tokens": 200_000})], model_cap=32_000)
        self.assertEqual(calls, [("openai", "gpt-run", 32_000)])

    async def test_each_step_has_its_own_and_one_without_keeps_the_requests(self):
        calls = await _run([
            ("Notes", "GENERATION", {"output_key": "notes", "max_tokens": 300}),
            ("Answer", "RESPONSE_GENERATOR", {"output_key": "generated_response",
                                              "input_template": "{original_query}\n{notes}"}),
        ])
        self.assertEqual([c[2] for c in calls], [300, 4000])

    async def test_on_its_own_model_the_cap_is_that_models(self):
        seen = []

        def cap(provider, model):
            seen.append((provider, model))
            return 8_000

        nodes = [_node("Answer", "RESPONSE_GENERATOR", {
            "output_key": "generated_response", "include_conversation_history": False, "max_tokens": 50_000,
            "model_preference": {"vendor": "xai", "model": "grok-4.3"}, "model_override": "grok-4.3"})]
        record = {"graphId": "GR", "entryPoint": "Answer", "maxIterations": 4,
                  "edges": json.dumps({"edges": [{"from": "Answer", "to": "__end__"}]})}
        workflow, limit = _build_workflow(record, nodes)
        _, configs, _ = _build_node_configs(nodes)
        vendor = _Vendor()
        with patch.object(llm_node_module, "_build_llm_and_structured", side_effect=vendor.build), \
                patch.object(llm_node_module, "credentials_for", return_value={}), \
                patch.object(llm_node_module, "max_output_tokens", side_effect=cap):
            await workflow.compile().ainvoke(_state(configs), config={"recursion_limit": limit})
        self.assertEqual(seen, [("xai", "grok-4.3")])
        self.assertEqual(vendor.calls, [("xai", "grok-4.3", 8_000)])


class StepMaxTokensValueTest(unittest.TestCase):
    def test_a_value_that_is_not_a_number_keeps_the_requests_limit(self):
        self.assertEqual(step_max_tokens({"max_tokens": "lots"}, {"llm_max_tokens": 4000}, "openai", "gpt-run"), 4000)
        self.assertEqual(step_max_tokens({"max_tokens": True}, {"llm_max_tokens": 4000}, "openai", "gpt-run"), 4000)

    def test_a_model_the_price_map_doesnt_know_takes_the_steps_value(self):
        with patch.object(llm_node_module, "max_output_tokens", return_value=None):
            self.assertEqual(step_max_tokens({"max_tokens": 1234}, {"llm_max_tokens": 4000}, "openai", "x"), 1234)


class DurableCallTest(unittest.IsolatedAsyncioTestCase):
    async def test_the_durable_step_gets_the_steps_limit(self):
        durable = AsyncMock(return_value={"response": AIMessage(content="ok"), "parsed": None, "parsing_error": None})
        nodes = [_node("Answer", "RESPONSE_GENERATOR", {"output_key": "generated_response",
                                                        "include_conversation_history": False, "max_tokens": 64})]
        record = {"graphId": "GR", "entryPoint": "Answer", "maxIterations": 4,
                  "edges": json.dumps({"edges": [{"from": "Answer", "to": "__end__"}]})}
        workflow, limit = _build_workflow(record, nodes)
        _, configs, _ = _build_node_configs(nodes)
        with patch.object(llm_node_module, "_dbos_active", return_value=True), \
                patch.object(llm_node_module, "_durable_llm_invoke", durable), \
                patch.object(llm_node_module, "max_output_tokens", return_value=None):
            await workflow.compile().ainvoke(_state(configs), config={"recursion_limit": limit})
        self.assertEqual(durable.call_args.args[3], 64)


class OtherCallsTest(unittest.IsolatedAsyncioTestCase):
    async def test_the_compaction_summary_keeps_its_own_limit(self):
        response = AIMessage(content="summary")
        response.usage_metadata = {"input_tokens": 5, "output_tokens": 2, "total_tokens": 7}
        llm = AsyncMock()
        llm.ainvoke = AsyncMock(return_value=response)
        with patch.object(llm_node_module, "get_llm", return_value=llm) as get_llm, \
                patch.object(llm_node_module, "credentials_for", return_value={}):
            await _summarize_for_compaction(_state({}), {"max_tokens": 20}, "rounds", False)
        self.assertEqual(get_llm.call_args.args[3], _COMPACTION_MAX_TOKENS)

    async def test_a_helper_keeps_the_requests_limit_not_its_callers(self):
        vendor = _Vendor()
        parent = {**_state({"Answer": {"output_key": "generated_response", "max_tokens": 20}}),
                  "llm_credentials": {"openai_api_key": "k"}, "scratch": {"fs_namespace": "ns"}}
        with patch.object(llm_node_module, "_build_llm_and_structured", side_effect=vendor.build), \
                patch.object(llm_node_module, "credentials_for", return_value={}):
            await run_subagent(parent, GENERAL_PROFILE, "Look this up", 1)
        self.assertEqual(vendor.calls, [("openai", "gpt-run", 4000)])


if __name__ == "__main__":
    unittest.main()
