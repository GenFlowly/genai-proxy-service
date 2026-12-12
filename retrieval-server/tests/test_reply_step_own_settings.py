"""
The step that writes the answer uses its own System Prompt and model when it
has them, and the chat's instruction and model when it doesn't. Before, a chat
or Try it run ignored both on that step: the editor showed them, the run used
the chat's.

Run with `python -m unittest tests.test_reply_step_own_settings`.
"""
import json
import unittest
from unittest.mock import patch

from langchain_core.messages import AIMessage

import graph.nodes.llm_node as llm_node_module
from graph.dynamic_graph import _build_workflow
from routes.retrieve import _build_node_configs, _prepare_agent_node_configs


def _node(node_id, node_type, config):
    return {"nodeId": node_id, "nodeType": node_type, "config": json.dumps(config)}


def _state(configs):
    return {"customer_id": "cust-1", "client": "test", "data_type": "text", "request_source": "conversation",
            "original_query": "Is the moon made of cheese?", "llm_credentials": {}, "llm_provider": "openai",
            "llm_model": "gpt-run", "conversation_history": [], "query_images": [], "query_files": [],
            "tools": [], "query_tool_results": [], "builtin_tools": [], "loop_messages": [], "trace": [],
            "scratch": {}, "usage": {}, "memory_enabled": False, "node_configs": configs,
            "request_system_prompt": "The chat's persona.", "entitlements": {}}


class _Vendor:
    """Records each call's provider, model and system prompt."""

    def __init__(self):
        self.calls = []

    def build(self, provider, creds, model, *args, **kwargs):
        vendor = self

        class _LLM:
            async def ainvoke(self, messages):
                vendor.calls.append((provider, model, str(messages[0].content)))
                msg = AIMessage(content="No.")
                msg.usage_metadata = {"input_tokens": 2, "output_tokens": 1, "total_tokens": 3}
                return msg

        return _LLM(), None


async def _run(config):
    nodes = [_node("Revise", "RESPONSE_GENERATOR", {"output_key": "generated_response",
                                                    "include_conversation_history": False, **config})]
    record = {"graphId": "GR", "entryPoint": "Revise", "maxIterations": 4,
              "edges": json.dumps({"edges": [{"from": "Revise", "to": "__end__"}]})}
    workflow, limit = _build_workflow(record, nodes)
    _, configs, _ = _build_node_configs(nodes)
    vendor = _Vendor()
    with patch.object(llm_node_module, "_build_llm_and_structured", side_effect=vendor.build), \
            patch.object(llm_node_module, "credentials_for", return_value={}):
        result = await workflow.compile().ainvoke(_state(configs), config={"recursion_limit": limit})
    return vendor.calls, result


class ReplyStepOwnSettingsTest(unittest.IsolatedAsyncioTestCase):
    async def test_its_own_system_prompt_replaces_the_chats_persona(self):
        calls, result = await _run({"system_prompt": "You revise answers against the reviewer's issues."})
        (_, _, system), = calls
        self.assertTrue(system.startswith("You revise answers against the reviewer's issues."), system)
        self.assertNotIn("The chat's persona.", system)
        self.assertEqual(result["generated_response"], "No.")

    async def test_without_one_it_speaks_with_the_chats_persona_on_the_chats_model(self):
        calls, _ = await _run({})
        (provider, model, system), = calls
        self.assertTrue(system.startswith("The chat's persona."), system)
        self.assertEqual((provider, model), ("openai", "gpt-run"))

    async def test_its_own_model_preference_runs_it_on_that_vendor_and_model(self):
        calls, result = await _run({"model_preference": {"vendor": "xai", "model": "grok-4.3"},
                                    "model_override": "grok-4.3"})
        (provider, model, _), = calls
        self.assertEqual((provider, model), ("xai", "grok-4.3"))
        self.assertIn("xai/grok-4.3", result["usage"]["by_model"])  # priced at its own model


class ModelPreferenceTest(unittest.TestCase):
    def test_a_steps_model_preference_names_its_vendor_and_model(self):
        _, configs, _ = _build_node_configs([
            _node("A", "GENERATION", {"output_key": "draft", "model_preference": {"vendor": "CLAUDE", "model": "claude-x"},
                                      "model_override": "claude-x"}),
            _node("B", "GENERATION", {"output_key": "notes", "model_override": "gpt-legacy"}),
        ])
        self.assertEqual((configs["A"]["vendor"], configs["A"]["model_override"]), ("CLAUDE", "claude-x"))
        self.assertNotIn("vendor", configs["B"])
        self.assertEqual(configs["B"]["model_override"], "gpt-legacy")

    def test_a_request_agents_answering_step_keeps_the_model_the_proxy_chose(self):
        configs, prompt = _prepare_agent_node_configs([
            _node("T", "GENERATION", {"system_prompt": "Write a title.",
                                      "model_preference": {"vendor": "xai", "model": "grok-4.3"}}),
        ], {})
        self.assertNotIn("vendor", configs["T"])
        self.assertNotIn("model_override", configs["T"])
        self.assertEqual(prompt, "Write a title.")


if __name__ == "__main__":
    unittest.main()
