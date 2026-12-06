"""
Temperature per LLM step: a step's config temperature reaches the vendor
when the model takes one, is left out (logged once) when it doesn't, and is
absent from the request when the step sets none.

Run with `python -m unittest tests.test_temperature`.
"""
import unittest
from unittest.mock import patch

from langchain_core.messages import AIMessage, HumanMessage

import graph.llm_factory as llm_factory
import graph.nodes.llm_node as llm_node_module
from graph.llm_factory import get_llm
from graph.model_capabilities import supports_temperature
from graph.nodes.llm_node import make_llm_node

_CREDS = {"openai_api_key": "sk-test", "anthropic_api_key": "sk-ant-test", "gemini_api_key": "g-test"}
_MESSAGES = [HumanMessage(content="hi")]


def _payload(llm) -> dict:
    """The request body as sent: newer SDKs pass some params in extra_body, which they merge into it."""
    payload = dict(llm._get_request_payload(_MESSAGES))
    return {**payload, **(payload.pop("extra_body", None) or {})}


class CapabilityTest(unittest.TestCase):
    def test_reasoning_openai_models_take_only_their_default(self):
        for model in ("gpt-5.4-nano", "gpt-5", "o3-mini", "o4-mini", "o1"):
            self.assertFalse(supports_temperature("openai", model), model)
        for model in ("gpt-4o", "gpt-4.1-mini"):
            self.assertTrue(supports_temperature("openai", model), model)
        self.assertTrue(supports_temperature("anthropic", "claude-sonnet-4-6"))
        self.assertTrue(supports_temperature("gemini", "gemini-2.5-flash"))

    def test_newer_claude_models_take_only_their_default(self):
        for model in ("claude-opus-4-7", "claude-opus-4-8", "claude-opus-5", "claude-opus-5-5",
                      "claude-sonnet-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-1"):
            self.assertFalse(supports_temperature("anthropic", model), model)
        for model in ("claude-opus-4-6", "claude-sonnet-4-6", "claude-sonnet-4-5", "claude-haiku-4-5"):
            self.assertTrue(supports_temperature("anthropic", model), model)


class FactoryTest(unittest.TestCase):
    def setUp(self):
        llm_factory._temperature_dropped.clear()

    def test_openai_passes_the_value_for_a_model_that_takes_it(self):
        self.assertEqual(_payload(get_llm("openai", _CREDS, "gpt-4o", temperature=0.2))["temperature"], 0.2)
        self.assertEqual(_payload(get_llm("openai", _CREDS, "gpt-4o", temperature=0))["temperature"], 0)

    def test_openai_reasoning_model_leaves_it_out_and_logs_once(self):
        with self.assertLogs("graph.llm_factory", level="INFO") as logs:
            first = get_llm("openai", _CREDS, "gpt-5.4-nano", temperature=1.0)
            get_llm("openai", _CREDS, "gpt-5.4-nano", temperature=0.2)
        self.assertNotIn("temperature", _payload(first))
        dropped = [r for r in logs.output if "temperature" in r and "left out" in r]
        self.assertEqual(len(dropped), 1, dropped)

    def test_no_value_sends_no_temperature(self):
        self.assertNotIn("temperature", _payload(get_llm("openai", _CREDS, "gpt-4o")))
        self.assertNotIn("temperature", _payload(get_llm("anthropic", _CREDS, "claude-sonnet-4-5")))

    def test_anthropic_takes_it_unless_thinking(self):
        plain = get_llm("anthropic", _CREDS, "claude-sonnet-4-5", temperature=0.7)
        self.assertEqual(_payload(plain)["temperature"], 0.7)
        thinking = get_llm("anthropic", _CREDS, "claude-sonnet-4-6", thinking=True, temperature=0.7)
        self.assertNotIn("temperature", _payload(thinking))
        self.assertIn("thinking", _payload(thinking))

    def test_newer_claude_models_get_no_temperature_even_without_thinking(self):
        for model in ("claude-opus-4-7", "claude-sonnet-5", "claude-fable-5-1", "claude-haiku-5-5"):
            self.assertNotIn("temperature", _payload(get_llm("anthropic", _CREDS, model, temperature=0.2)), model)

    def test_anthropic_clamps_above_one(self):
        self.assertEqual(_payload(get_llm("anthropic", _CREDS, "claude-sonnet-4-5", temperature=2.0))["temperature"], 1.0)
        self.assertEqual(_payload(get_llm("anthropic", _CREDS, "claude-haiku-4-5", temperature=1.0))["temperature"], 1.0)
        self.assertEqual(_payload(get_llm("openai", _CREDS, "gpt-4o", temperature=2.0))["temperature"], 2.0)

    def test_gemini_takes_it(self):
        self.assertEqual(get_llm("gemini", _CREDS, "gemini-2.5-flash", temperature=1.0).temperature, 1.0)
        self.assertEqual(get_llm("gemini", _CREDS, "gemini-2.5-flash", temperature=0).temperature, 0)


class _Recorder:
    async def ainvoke(self, messages):
        message = AIMessage(content="ok")
        message.usage_metadata = {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2}
        return message


class NodeTest(unittest.IsolatedAsyncioTestCase):
    async def _run(self, config: dict) -> dict:
        state = {
            "customer_id": "cust-1", "llm_provider": "openai", "llm_model": "gpt-4o", "llm_credentials": {},
            "original_query": "q", "conversation_history": [], "node_configs": {"NODx": config},
        }
        with patch.object(llm_node_module, "_build_llm_and_structured", return_value=(_Recorder(), None)) as build, \
                patch.object(llm_node_module, "credentials_for", return_value={}):
            await make_llm_node("GENERATION", "NODx")(state)
        return build.call_args.kwargs

    async def test_the_step_config_value_reaches_the_factory(self):
        kwargs = await self._run({"output_key": "summary", "temperature": 0.2})
        self.assertEqual(kwargs["temperature"], 0.2)

    async def test_no_config_value_reaches_the_factory_as_none(self):
        kwargs = await self._run({"output_key": "summary"})
        self.assertIsNone(kwargs["temperature"])


if __name__ == "__main__":
    unittest.main()
