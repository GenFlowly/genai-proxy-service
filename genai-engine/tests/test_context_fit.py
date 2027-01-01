"""A conversation that the vendor refuses as too long is sent again without its older turns (UA-880).

Run with `python -m unittest tests.test_context_fit`.
"""
import unittest
from unittest.mock import patch

import httpx
import openai
from langchain_core.messages import AIMessage, HumanMessage

import graph.nodes.llm_node as llm_node_module
from graph.context_fit import is_too_long, latest_turns
from graph.nodes.llm_node import _is_transient_llm_error, make_llm_node
from streaming import user_facing_llm_error

REFUSALS = {
    "openai": "Error code: 400 - {'error': {'message': 'Your input exceeds the context window of this model. Please adjust "
              "your input and try again.', 'type': 'invalid_request_error', 'code': 'context_length_exceeded'}}",
    "openai stream": "Your input exceeds the context window of this model. Please adjust your input and try again.",
    # The counts contain 429 and 401, which are no status codes here.
    "anthropic": "Error code: 400 - {'type': 'error', 'error': {'type': 'invalid_request_error', "
                 "'message': 'prompt is too long: 214290 tokens > 200000 maximum'}}",
    "anthropic answer": "input length and `max_tokens` exceed context limit: 181401 + 64000 > 200000, decrease input length or "
                        "`max_tokens` and try again",
    "gemini": "400 INVALID_ARGUMENT. The input token count (1204291) exceeds the maximum number of tokens allowed (1048576).",
    "xai": "This model's maximum prompt length is 131072 but the request contains 537812 tokens.",
    "deepseek": "This model's maximum context length is 65536 tokens. However, you requested 76401 tokens.",
}


def _refusal(text: str) -> openai.APIError:
    return openai.APIError(text, httpx.Request("POST", "https://api.example.com/v1"), body=None)


def _turns(exchanges: int, chars: int = 1000) -> list[dict]:
    return [t for n in range(1, exchanges + 1) for t in (
        {"role": "user", "content": f"Q{n} " + "x" * chars}, {"role": "assistant", "content": f"A{n} " + "y" * chars})]


class _Vendor:
    """Refuses a prompt over [most] characters, as a vendor whose tokens the estimate got wrong."""

    def __init__(self, most: int, error: Exception | None = None):
        self.most, self.sent = most, []
        self.error = error or _refusal(REFUSALS["openai"])

    async def ainvoke(self, messages):
        self.sent.append(messages)
        if sum(len(str(m.content)) for m in messages) > self.most:
            raise self.error
        return AIMessage(content="ok", usage_metadata={"input_tokens": 10, "output_tokens": 1, "total_tokens": 11})


def _state(turns: list[dict], **overrides) -> dict:
    return {
        "customer_id": "cust-1", "client": "test", "request_source": "conversation", "original_query": "And now?",
        "llm_credentials": {}, "llm_provider": "openai", "llm_model": "gpt-test",
        "conversation_history": [*turns, {"role": "user", "content": "And now?"}],
        "query_images": [], "tools": [], "query_tool_results": [], "builtin_tools": [],
        "node_configs": {"RESPONSE_GENERATOR": {"output_key": "generated_response", "input_template": "{query}"},
                         "QUERY_ANALYZER": {"output_key": "query_intent", "input_template": "{query}"}},
        "request_system_prompt": "Be brief.", **overrides,
    }


async def _run(vendor: _Vendor, state: dict, node: str = "RESPONSE_GENERATOR") -> dict:
    with patch.object(llm_node_module, "_build_llm_and_structured", return_value=(vendor, None)), \
            patch.object(llm_node_module, "credentials_for", return_value={}):
        return await make_llm_node(node)(state)


class RefusalTextTests(unittest.TestCase):
    def test_every_vendor_refusal_is_known_told_as_too_long_and_not_repeated_as_it_was(self):
        for vendor, text in REFUSALS.items():
            with self.subTest(vendor):
                self.assertTrue(is_too_long(_refusal(text)))
                self.assertFalse(_is_transient_llm_error(_refusal(text)))
                kind, error = user_facing_llm_error(_refusal(text), vendor)
                self.assertEqual((kind, error["code"]), ("context_length", "TURN_CONTEXT_TOO_LONG"))

    def test_a_rate_limit_on_tokens_is_not_too_long(self):
        text = "Rate limit reached for gpt-test on tokens per min (TPM): Limit 50000, Used 36465, Requested 18522."
        self.assertFalse(is_too_long(_refusal(text)))


class LatestTurnsTests(unittest.TestCase):
    def test_exchanges_stay_whole(self):
        latest, lead = latest_turns(_turns(8), 1, True)
        self.assertEqual([t["content"][:2] for t in latest], ["Q5", "A5", "Q6", "A6", "Q7", "A7", "Q8", "A8"][-len(latest):])
        self.assertEqual(latest[0]["role"], "user")
        self.assertIn("<earlier_turns_missing>", lead)

    def test_no_cut_changes_nothing(self):
        turns = _turns(3)
        self.assertEqual(latest_turns(turns, 0, True), (turns, ""))

    def test_tool_results_never_come_without_their_call(self):
        turns = [*_turns(3), {"role": "user", "content": "Look"}, {"role": "assistant", "content": "", "tool_calls": [{"id": "1"}]},
                 {"role": "user", "content": "", "tool_results": [{"tool_call_id": "1", "content": "z" * 9000}]},
                 {"role": "assistant", "content": "Done"}]
        self.assertEqual(latest_turns(turns, 1, True)[0], [])
        self.assertEqual(latest_turns(turns, 1, False)[0], turns[6:])

    def test_a_snapshot_and_a_note_that_were_there_stay(self):
        snapshot = '<conversation_snapshot turns="1–9">\nGoal: a trip\n</conversation_snapshot>'
        note = "<earlier_turns_missing>\nSearch them.\n</earlier_turns_missing>"
        turns = _turns(6)
        turns[0] = {**turns[0], "content": f"{snapshot}\n\n{turns[0]['content']}"}
        self.assertTrue(latest_turns(turns, 1, True)[1].startswith(f"{snapshot}\n\n<earlier_turns_missing>"))
        turns[0] = {**turns[0], "content": f"{note}\n\nQ1"}
        self.assertEqual(latest_turns(turns, 1, True)[1], note)


class RetryTests(unittest.IsolatedAsyncioTestCase):
    async def test_the_latest_turns_are_sent_again_with_a_note(self):
        vendor = _Vendor(most=12_000)
        result = await _run(vendor, _state(_turns(8)))

        self.assertEqual(result["generated_response"], "ok")
        self.assertEqual(len(vendor.sent), 2)
        again = vendor.sent[1]
        self.assertIsInstance(again[1], HumanMessage)
        self.assertTrue(again[1].content.startswith("<earlier_turns_missing>"))
        self.assertEqual(again[-2].content, vendor.sent[0][-2].content)
        self.assertEqual(again[-1].content, "And now?")
        self.assertEqual(result["usage"]["total_tokens"], 11, "only the call that was answered counts")

    async def test_it_is_cut_again_while_it_is_refused_and_later_rounds_start_there(self):
        vendor = _Vendor(most=7_000)
        result = await _run(vendor, _state(_turns(8)))
        self.assertEqual(len(vendor.sent), 3)

        later = _Vendor(most=7_000)
        await _run(later, _state(_turns(8), scratch=result["scratch"]))
        self.assertEqual(len(later.sent), 1)

    async def test_one_huge_exchange_is_left_out_whole(self):
        vendor = _Vendor(most=5_000)
        await _run(vendor, _state(_turns(1, chars=50_000)))
        self.assertEqual(len(vendor.sent[-1]), 2)
        self.assertTrue(vendor.sent[-1][1].content.startswith("<earlier_turns_missing>"))
        self.assertTrue(vendor.sent[-1][1].content.endswith("And now?"))

    async def test_a_message_that_alone_is_too_long_fails_as_before(self):
        vendor = _Vendor(most=100)
        with self.assertRaises(openai.APIError):
            await _run(vendor, _state([]))
        self.assertEqual(len(vendor.sent), 1)
        vendor = _Vendor(most=100)
        with self.assertRaises(openai.APIError):
            await _run(vendor, _state(_turns(40)))
        self.assertLessEqual(len(vendor.sent), 4)

    async def test_another_error_is_not_sent_again(self):
        vendor = _Vendor(most=100, error=_refusal("Error code: 401 - invalid api key"))
        with self.assertRaises(openai.APIError):
            await _run(vendor, _state(_turns(8)))
        self.assertEqual(len(vendor.sent), 1)

    async def test_a_step_that_reads_the_conversation_as_text_does_the_same(self):
        vendor = _Vendor(most=12_000)
        await _run(vendor, _state(_turns(8)), node="QUERY_ANALYZER")
        self.assertEqual(len(vendor.sent), 2)
        self.assertIn("<conversation_context>\n<earlier_turns_missing>", vendor.sent[1][1].content)


if __name__ == "__main__":
    unittest.main()
