"""Thinking per vendor: Anthropic's adaptive-thinking gates (model support in
llm_factory, forced tool_choice and tool-result continuations in
_build_llm_and_structured), each vendor's mapping of a step's thinking_level,
and the level a step that can ask the person runs at."""

import unittest

from graph.llm_factory import get_llm, supports_adaptive_thinking, thinking_level_for_asking
from graph.nodes.llm_node import _build_llm_and_structured

_CREDS = {"anthropic_api_key": "sk-ant-test"}
_OPENAI_CREDS = {"openai_api_key": "sk-test"}
_GEMINI_CREDS = {"gemini_api_key": "g-test"}


class AdaptiveThinkingTest(unittest.TestCase):
    def test_supported_models(self):
        self.assertTrue(supports_adaptive_thinking("claude-sonnet-4-6"))
        self.assertTrue(supports_adaptive_thinking("claude-opus-4-8"))
        self.assertTrue(supports_adaptive_thinking("claude-fable-5"))
        self.assertFalse(supports_adaptive_thinking("claude-haiku-4-5"))
        self.assertFalse(supports_adaptive_thinking("claude-sonnet-4-5"))
        self.assertFalse(supports_adaptive_thinking(None))

    def test_on_for_a_supported_model(self):
        llm = get_llm("anthropic", _CREDS, "claude-sonnet-4-6", thinking=True)
        self.assertEqual(llm.thinking, {"type": "adaptive"})

    def test_off_unless_asked_for(self):
        self.assertIsNone(get_llm("anthropic", _CREDS, "claude-sonnet-4-6").thinking)

    def test_off_on_a_model_that_only_takes_budget_tokens(self):
        llm = get_llm("anthropic", _CREDS, "claude-haiku-4-5", thinking=True)
        self.assertIsNone(llm.thinking)

    def test_on_with_auto_tool_choice(self):
        for tool_choice in (None, "auto"):
            llm, _ = _build_llm_and_structured(
                "anthropic", _CREDS, "claude-sonnet-4-6", 4096, [],
                False, [], tool_choice, None, allow_thinking=True,
            )
            self.assertEqual(llm.thinking, {"type": "adaptive"}, tool_choice)

    def test_off_with_forced_tool_use(self):
        # Anthropic rejects forced tool use when thinking is on.
        specs = [{
            "name": "get_weather",
            "description": "d",
            "parameters": {"type": "object", "properties": {}},
        }]
        for tool_choice in ("any", "get_weather"):
            llm, _ = _build_llm_and_structured(
                "anthropic", _CREDS, "claude-sonnet-4-6", 4096, [],
                True, specs, tool_choice, None, allow_thinking=True,
            )
            self.assertIsNone(llm.bound.thinking, tool_choice)

    def test_off_on_a_tool_result_continuation(self):
        # The persisted assistant tool-call turn has no thinking blocks to replay.
        llm, _ = _build_llm_and_structured(
            "anthropic", _CREDS, "claude-sonnet-4-6", 4096, [],
            False, [], None, None, allow_thinking=False,
        )
        self.assertIsNone(llm.thinking)


class AnthropicThinkingLevelTest(unittest.TestCase):
    def test_a_level_sets_adaptive_thinking_and_its_effort(self):
        llm = get_llm("anthropic", _CREDS, "claude-sonnet-4-6", thinking=True, thinking_level="medium")
        self.assertEqual(llm.thinking, {"type": "adaptive"})
        self.assertEqual(llm.effort, "medium")

    def test_none_turns_thinking_off(self):
        llm = get_llm("anthropic", _CREDS, "claude-sonnet-4-6", thinking=True, thinking_level="none")
        self.assertIsNone(llm.thinking)
        self.assertIsNone(llm.effort)

    def test_a_level_never_overrides_the_gate(self):
        llm = get_llm("anthropic", _CREDS, "claude-sonnet-4-6", thinking=False, thinking_level="high")
        self.assertIsNone(llm.thinking)


class OpenAIThinkingLevelTest(unittest.TestCase):
    def test_gpt_5_1_and_later_turn_reasoning_off_with_none(self):
        for model in ("gpt-5.1", "gpt-5.2", "gpt-5.4-nano"):
            self.assertEqual(get_llm("openai", _OPENAI_CREDS, model, thinking_level="none").reasoning_effort, "none")

    def test_gpt_5_turns_it_off_with_minimal(self):
        for model in ("gpt-5", "gpt-5-mini", "gpt-5-nano"):
            self.assertEqual(get_llm("openai", _OPENAI_CREDS, model, thinking_level="none").reasoning_effort, "minimal")

    def test_other_levels_pass_through(self):
        for model in ("gpt-5-mini", "gpt-5.4-nano"):
            self.assertEqual(get_llm("openai", _OPENAI_CREDS, model, thinking_level="low").reasoning_effort, "low")

    def test_ignored_on_a_model_without_reasoning(self):
        self.assertIsNone(get_llm("openai", _OPENAI_CREDS, "gpt-4o", thinking_level="high").reasoning_effort)


class GeminiThinkingLevelTest(unittest.TestCase):
    def test_gemini_2_5_takes_a_budget(self):
        self.assertEqual(get_llm("gemini", _GEMINI_CREDS, "gemini-2.5-flash", thinking_level="none").thinking_budget, 0)
        self.assertEqual(get_llm("gemini", _GEMINI_CREDS, "gemini-2.5-flash", thinking_level="medium").thinking_budget, 8192)
        # 2.5 Pro can't turn thinking off; 128 tokens is its floor.
        self.assertEqual(get_llm("gemini", _GEMINI_CREDS, "gemini-2.5-pro", thinking_level="none").thinking_budget, 128)

    def test_gemini_3_takes_a_level(self):
        self.assertEqual(get_llm("gemini", _GEMINI_CREDS, "gemini-3-pro-preview", thinking_level="high").thinking_level, "high")
        self.assertEqual(get_llm("gemini", _GEMINI_CREDS, "gemini-3-pro-preview", thinking_level="none").thinking_level, "minimal")


class UnsetThinkingLevelTest(unittest.TestCase):
    def test_each_vendor_keeps_its_default(self):
        self.assertIsNone(get_llm("openai", _OPENAI_CREDS, "gpt-5-mini").reasoning_effort)
        self.assertIsNone(get_llm("gemini", _GEMINI_CREDS, "gemini-2.5-flash").thinking_budget)
        self.assertIsNone(get_llm("anthropic", _CREDS, "claude-sonnet-4-6").effort)


class ThinkingForAskingTest(unittest.TestCase):
    def test_openai_models_that_reason_only_when_asked_get_low(self):
        for model in ("gpt-5.1", "gpt-5.4-nano", "gpt-5.5"):
            self.assertEqual(thinking_level_for_asking("openai", model), "low")

    def test_models_that_reason_by_default_or_not_at_all_keep_their_default(self):
        for provider, model in (("openai", "gpt-5-mini"), ("openai", "o3"), ("openai", "gpt-4o"),
                                ("anthropic", "claude-sonnet-4-6"), ("xai", "grok-4.3"),
                                ("gemini", "gemini-3-flash-preview"), ("openai", None)):
            self.assertIsNone(thinking_level_for_asking(provider, model))


if __name__ == "__main__":
    unittest.main()
