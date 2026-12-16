"""
Every token bucket a vendor reports reaches the proxy: the fixed buckets
(input, output, cache read and write, reasoning, audio in and out) and the
rest in `extra` under the vendor's own name. One recorded usage payload per
vendor and modality, normalized directly and through the LangChain
integration that serves it in production.

Run with `python -m unittest tests.test_token_usage`.
"""
import unittest

from langchain_core.messages import AIMessage

from graph.state import _merge_usage, merge_by_model
from graph.token_usage import add_usage, empty_usage, from_vendor_usage, usage_of
from streaming import stream_events_dicts


def _expected(extra=None, **buckets) -> dict:
    usage = {**empty_usage(), **buckets}
    if extra:
        usage["extra"] = extra
    return usage


# OpenAI chat completions, text with a predicted output and reasoning.
OPENAI_CHAT = {
    "prompt_tokens": 1200, "completion_tokens": 300, "total_tokens": 1500,
    "prompt_tokens_details": {"cached_tokens": 1024, "audio_tokens": 0},
    "completion_tokens_details": {
        "reasoning_tokens": 128, "audio_tokens": 0,
        "accepted_prediction_tokens": 40, "rejected_prediction_tokens": 12,
    },
}

# OpenAI chat completions on an audio model (gpt-4o-audio-preview).
OPENAI_CHAT_AUDIO = {
    "prompt_tokens": 400, "completion_tokens": 250, "total_tokens": 650,
    "prompt_tokens_details": {"cached_tokens": 0, "audio_tokens": 320, "text_tokens": 80},
    "completion_tokens_details": {"reasoning_tokens": 0, "audio_tokens": 200, "text_tokens": 50,
                                  "accepted_prediction_tokens": 0, "rejected_prediction_tokens": 0},
}

# OpenAI Responses API (the gpt-5 family).
OPENAI_RESPONSES = {
    "input_tokens": 900, "output_tokens": 210, "total_tokens": 1110,
    "input_tokens_details": {"cached_tokens": 512},
    "output_tokens_details": {"reasoning_tokens": 150},
}

# OpenAI Realtime response.done (voice).
OPENAI_REALTIME = {
    "total_tokens": 700, "input_tokens": 500, "output_tokens": 200,
    "input_token_details": {
        "text_tokens": 120, "audio_tokens": 360, "image_tokens": 20, "cached_tokens": 64,
        "cached_tokens_details": {"text_tokens": 64, "audio_tokens": 0},
    },
    "output_token_details": {"text_tokens": 40, "audio_tokens": 160},
}

# Anthropic Messages with prompt caching on both lifetimes, thinking and a server tool.
ANTHROPIC = {
    "input_tokens": 50, "output_tokens": 400,
    "cache_read_input_tokens": 3000, "cache_creation_input_tokens": 1500,
    "cache_creation": {"ephemeral_5m_input_tokens": 1000, "ephemeral_1h_input_tokens": 500},
    "output_tokens_details": {"thinking_tokens": 250},
    "server_tool_use": {"web_search_requests": 2},
    "service_tier": "standard",
}

# Gemini generateContent (REST, camelCase): thoughts, a cached prefix,
# server-side tool use and a modality split with audio and an image.
GEMINI = {
    "promptTokenCount": 1000, "candidatesTokenCount": 200, "totalTokenCount": 1380,
    "cachedContentTokenCount": 600, "thoughtsTokenCount": 150, "toolUsePromptTokenCount": 30,
    "promptTokensDetails": [
        {"modality": "TEXT", "tokenCount": 500}, {"modality": "AUDIO", "tokenCount": 242},
        {"modality": "IMAGE", "tokenCount": 258},
    ],
    "candidatesTokensDetails": [{"modality": "TEXT", "tokenCount": 200}],
    "cacheTokensDetails": [{"modality": "TEXT", "tokenCount": 600}],
}

# Gemini Live (voice) as the SDK dumps it: snake_case, the modality an enum.
class _Modality:
    def __init__(self, value):
        self.value = value


GEMINI_LIVE = {
    "prompt_token_count": 800, "response_token_count": 300, "total_token_count": 1100,
    "cached_content_token_count": 0, "thoughts_token_count": None, "tool_use_prompt_token_count": None,
    "prompt_tokens_details": [{"modality": _Modality("TEXT"), "token_count": 200},
                              {"modality": _Modality("AUDIO"), "token_count": 600}],
    "response_tokens_details": [{"modality": _Modality("AUDIO"), "token_count": 300}],
    "traffic_type": "ON_DEMAND",
}

# xAI chat completions: reasoning counted outside completion_tokens.
XAI = {
    "prompt_tokens": 32, "completion_tokens": 9, "total_tokens": 135,
    "prompt_tokens_details": {"text_tokens": 32, "audio_tokens": 0, "image_tokens": 0, "cached_tokens": 6},
    "completion_tokens_details": {"reasoning_tokens": 94, "audio_tokens": 0,
                                  "accepted_prediction_tokens": 0, "rejected_prediction_tokens": 0},
    "num_sources_used": 3,
}

# xAI's own SDK naming.
XAI_SDK = {
    "prompt_tokens": 120, "completion_tokens": 60, "total_tokens": 180, "reasoning_tokens": 20,
    "cached_prompt_text_tokens": 64, "prompt_text_tokens": 120, "prompt_image_tokens": 0,
}

# LiteLLM's normalized usage for an Anthropic model: the cache read appears
# twice, the cost is a float.
LITELLM_ANTHROPIC = {
    "prompt_tokens": 4550, "completion_tokens": 400, "total_tokens": 4950,
    "prompt_tokens_details": {"cached_tokens": 3000, "text_tokens": None, "audio_tokens": None, "image_tokens": None},
    "completion_tokens_details": {"reasoning_tokens": 0},
    "cache_read_input_tokens": 3000, "cache_creation_input_tokens": 1500,
    "server_tool_use": {"web_search_requests": 1},
    "cost": 0.0123,
}

# DeepSeek: cache hits and misses at the top level.
DEEPSEEK = {
    "prompt_tokens": 1000, "completion_tokens": 100, "total_tokens": 1100,
    "prompt_tokens_details": {"cached_tokens": 640},
    "prompt_cache_hit_tokens": 640, "prompt_cache_miss_tokens": 360,
}

# Groq: timings are seconds, not tokens.
GROQ = {
    "prompt_tokens": 70, "completion_tokens": 30, "total_tokens": 100,
    "queue_time": 0.012, "prompt_time": 0.004, "completion_time": 0.05, "total_time": 0.066,
}


class FromVendorUsageTests(unittest.TestCase):
    def test_openai_chat_keeps_the_prediction_buckets_under_their_own_names(self):
        self.assertEqual(from_vendor_usage(OPENAI_CHAT), _expected(
            input_tokens=1200, output_tokens=300, total_tokens=1500, cache_read_tokens=1024, reasoning_tokens=128,
            extra={"accepted_prediction_tokens": 40, "rejected_prediction_tokens": 12}))

    def test_openai_chat_audio_fills_the_audio_buckets(self):
        self.assertEqual(from_vendor_usage(OPENAI_CHAT_AUDIO), _expected(
            input_tokens=400, output_tokens=250, total_tokens=650, audio_input_tokens=320, audio_output_tokens=200))

    def test_openai_responses(self):
        self.assertEqual(from_vendor_usage(OPENAI_RESPONSES), _expected(
            input_tokens=900, output_tokens=210, total_tokens=1110, cache_read_tokens=512, reasoning_tokens=150))

    def test_openai_realtime_splits_audio_and_keeps_image_tokens(self):
        self.assertEqual(from_vendor_usage(OPENAI_REALTIME), _expected(
            input_tokens=500, output_tokens=200, total_tokens=700, cache_read_tokens=64,
            audio_input_tokens=360, audio_output_tokens=160, extra={"image_tokens": 20}))

    def test_anthropic_counts_cache_reads_and_writes_in_input_and_keeps_both_lifetimes(self):
        self.assertEqual(from_vendor_usage(ANTHROPIC), _expected(
            input_tokens=4550, output_tokens=400, total_tokens=4950, cache_read_tokens=3000,
            cache_creation_tokens=1500, reasoning_tokens=250,
            extra={"cache_5m": 1000, "cache_1h": 500, "web_search_requests": 2}))

    def test_anthropic_without_the_lifetime_split(self):
        raw = {"input_tokens": 10, "output_tokens": 5, "cache_creation_input_tokens": 200, "cache_read_input_tokens": 0}
        self.assertEqual(from_vendor_usage(raw), _expected(
            input_tokens=210, output_tokens=5, total_tokens=215, cache_creation_tokens=200))

    def test_gemini_folds_tool_use_and_thoughts_in_and_takes_audio_from_the_modality_split(self):
        self.assertEqual(from_vendor_usage(GEMINI), _expected(
            input_tokens=1030, output_tokens=350, total_tokens=1380, cache_read_tokens=600, reasoning_tokens=150,
            audio_input_tokens=242, extra={"tool_use_prompt_tokens": 30, "image_input_tokens": 258}))

    def test_gemini_live_as_the_sdk_dumps_it(self):
        self.assertEqual(from_vendor_usage(GEMINI_LIVE), _expected(
            input_tokens=800, output_tokens=300, total_tokens=1100, audio_input_tokens=600, audio_output_tokens=300))

    def test_xai_reasoning_becomes_part_of_output(self):
        self.assertEqual(from_vendor_usage(XAI), _expected(
            input_tokens=32, output_tokens=103, total_tokens=135, cache_read_tokens=6, reasoning_tokens=94,
            extra={"num_sources_used": 3}))

    def test_xai_sdk_names(self):
        self.assertEqual(from_vendor_usage(XAI_SDK), _expected(
            input_tokens=120, output_tokens=60, total_tokens=180, cache_read_tokens=64, reasoning_tokens=20))

    def test_litellm_counts_the_cache_read_once_and_skips_the_cost(self):
        self.assertEqual(from_vendor_usage(LITELLM_ANTHROPIC), _expected(
            input_tokens=4550, output_tokens=400, total_tokens=4950, cache_read_tokens=3000,
            cache_creation_tokens=1500, extra={"web_search_requests": 1}))

    def test_deepseek_cache_hits_are_cache_reads_and_misses_restate_input(self):
        self.assertEqual(from_vendor_usage(DEEPSEEK), _expected(
            input_tokens=1000, output_tokens=100, total_tokens=1100, cache_read_tokens=640))

    def test_timings_are_not_buckets(self):
        self.assertEqual(from_vendor_usage(GROQ), _expected(input_tokens=70, output_tokens=30, total_tokens=100))

    def test_a_bucket_nobody_knows_yet_lands_in_extra(self):
        raw = {**OPENAI_RESPONSES, "output_tokens_details": {"reasoning_tokens": 150, "tool_output_tokens": 7}}
        self.assertEqual(from_vendor_usage(raw)["extra"], {"tool_output_tokens": 7})

    def test_unusable_names_and_values_are_dropped(self):
        raw = {"prompt_tokens": 1, "completion_tokens": 1, "a.b": 3, "x" * 65: 4, "neg_tokens": -2, "flag": True}
        self.assertNotIn("extra", from_vendor_usage(raw))

    def test_nothing_reported_is_all_zero(self):
        self.assertEqual(from_vendor_usage(None), empty_usage())
        self.assertEqual(from_vendor_usage({}), empty_usage())


class LangChainUsageTests(unittest.TestCase):
    """The same payloads as the LangChain integrations hand them to the graph."""

    def test_openai_chat_streamed_keeps_audio_and_reasoning(self):
        from langchain_openai.chat_models.base import _create_usage_metadata
        message = AIMessage(content="", usage_metadata=_create_usage_metadata(OPENAI_CHAT_AUDIO))
        self.assertEqual(usage_of(message), _expected(
            input_tokens=400, output_tokens=250, total_tokens=650, audio_input_tokens=320, audio_output_tokens=200))

    def test_openai_chat_not_streamed_adds_what_langchain_leaves_out(self):
        from langchain_openai.chat_models.base import _create_usage_metadata
        message = AIMessage(content="", usage_metadata=_create_usage_metadata(OPENAI_CHAT),
                            response_metadata={"token_usage": OPENAI_CHAT})
        self.assertEqual(usage_of(message), from_vendor_usage(OPENAI_CHAT))

    def test_openai_flex_tier_keys_map_to_the_same_buckets(self):
        from langchain_openai.chat_models.base import _create_usage_metadata
        message = AIMessage(content="", usage_metadata=_create_usage_metadata(OPENAI_CHAT, "flex"))
        self.assertEqual(usage_of(message), _expected(
            input_tokens=1200, output_tokens=300, total_tokens=1500, cache_read_tokens=1024, reasoning_tokens=128))

    def test_openai_responses(self):
        from langchain_openai.chat_models.base import _create_usage_metadata_responses
        message = AIMessage(content="", usage_metadata=_create_usage_metadata_responses(OPENAI_RESPONSES))
        self.assertEqual(usage_of(message), from_vendor_usage(OPENAI_RESPONSES))

    def test_anthropic_cache_writes_split_by_lifetime_are_counted(self):
        from anthropic.types import Usage
        from langchain_anthropic.chat_models import _create_usage_metadata
        raw = {k: v for k, v in ANTHROPIC.items() if k not in ("output_tokens_details", "server_tool_use", "service_tier")}
        message = AIMessage(content="", usage_metadata=_create_usage_metadata(Usage(**raw)))
        self.assertEqual(usage_of(message), _expected(
            input_tokens=4550, output_tokens=400, total_tokens=4950, cache_read_tokens=3000,
            cache_creation_tokens=1500, extra={"cache_5m": 1000, "cache_1h": 500}))

    def test_anthropic_not_streamed_adds_the_server_tool_count(self):
        message = AIMessage(content="", usage_metadata={
            "input_tokens": 4550, "output_tokens": 400, "total_tokens": 4950,
            "input_token_details": {"cache_read": 3000, "cache_creation": 0,
                                    "ephemeral_5m_input_tokens": 1000, "ephemeral_1h_input_tokens": 500},
            "output_token_details": {"reasoning": 250},
        }, response_metadata={"usage": ANTHROPIC})
        self.assertEqual(usage_of(message), from_vendor_usage(ANTHROPIC))

    def test_xai_streamed(self):
        from langchain_openai.chat_models.base import _create_usage_metadata
        metadata = _create_usage_metadata(XAI)
        # langchain_xai adds the reasoning tokens xAI leaves out of completion_tokens.
        metadata["output_tokens"] += metadata["output_token_details"]["reasoning"]
        message = AIMessage(content="", usage_metadata=metadata)
        self.assertEqual(usage_of(message), _expected(
            input_tokens=32, output_tokens=103, total_tokens=135, cache_read_tokens=6, reasoning_tokens=94))

    def test_gemini(self):
        from google.genai import types
        from langchain_google_genai.chat_models import _response_to_result
        response = types.GenerateContentResponse(
            candidates=[types.Candidate(content=types.Content(role="model", parts=[types.Part(text="hi")]),
                                        finish_reason="STOP")],
            usage_metadata=types.GenerateContentResponseUsageMetadata(
                prompt_token_count=1000, candidates_token_count=200, total_token_count=1380,
                cached_content_token_count=600, thoughts_token_count=150, tool_use_prompt_token_count=30),
        )
        message = _response_to_result(response).generations[0].message
        self.assertEqual(usage_of(message), _expected(
            input_tokens=1030, output_tokens=350, total_tokens=1380, cache_read_tokens=600, reasoning_tokens=150))

    def test_a_reply_without_usage(self):
        self.assertEqual(usage_of(AIMessage(content="x")), empty_usage())


class MergeTests(unittest.TestCase):
    def test_extra_buckets_add_up_name_by_name(self):
        a = _expected(input_tokens=1, extra={"cache_5m": 2})
        b = _expected(input_tokens=3, audio_input_tokens=4, extra={"cache_5m": 1, "cache_1h": 5})
        self.assertEqual(add_usage(a, b), _expected(
            input_tokens=4, audio_input_tokens=4, extra={"cache_5m": 3, "cache_1h": 5}))
        self.assertEqual(_merge_usage(a, b), add_usage(a, b))

    def test_by_model_parts_carry_their_extra_buckets(self):
        merged = merge_by_model(
            {"anthropic/claude": {"input_tokens": 1, "extra": {"cache_1h": 2}}},
            {"anthropic/claude": {"input_tokens": 1, "extra": {"cache_1h": 3}}},
        )
        self.assertEqual(merged, {"anthropic/claude": {"input_tokens": 2, "extra": {"cache_1h": 5}}})


class _FakeGraph:
    def __init__(self, events):
        self._events = events

    async def astream_events(self, state, config=None, version=None):
        for event in self._events:
            yield event


class StreamedUsageTests(unittest.IsolatedAsyncioTestCase):
    async def test_the_turns_usage_carries_audio_and_extra_buckets(self):
        def model_end(metadata: dict) -> dict:
            return {"event": "on_chat_model_end", "metadata": {"langgraph_node": "AGENT"},
                    "data": {"output": AIMessage(content="x", usage_metadata=metadata)}}

        events = [
            model_end({"input_tokens": 100, "output_tokens": 10, "total_tokens": 110,
                       "input_token_details": {"audio": 60, "cache_read": 0, "cache_creation": 0,
                                               "ephemeral_5m_input_tokens": 20}}),
            model_end({"input_tokens": 50, "output_tokens": 30, "total_tokens": 80,
                       "input_token_details": {"ephemeral_5m_input_tokens": 5, "ephemeral_1h_input_tokens": 7},
                       "output_token_details": {"audio": 25, "reasoning": 3}}),
        ]
        payloads = []
        async for payload in stream_events_dicts(
            {"llm_provider": "anthropic", "customer_id": "cust-1"},
            graph=_FakeGraph(events), streaming_nodes={"AGENT"}, node_type_map={"AGENT": "RESPONSE_GENERATOR"},
        ):
            payloads.append(payload)

        usage = next(p["usage"] for p in payloads if "usage" in p)
        self.assertEqual(usage, _expected(
            input_tokens=150, output_tokens=40, total_tokens=190, cache_creation_tokens=32, reasoning_tokens=3,
            audio_input_tokens=60, audio_output_tokens=25, extra={"cache_5m": 25, "cache_1h": 7}))


if __name__ == "__main__":
    unittest.main()
