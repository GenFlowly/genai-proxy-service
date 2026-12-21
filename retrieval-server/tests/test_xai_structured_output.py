"""
A step with an output contract on xAI (a For each branch on grok-4.3, say)
gives back its fields through xAI's structured outputs: the reply's content is
held to the schema. Asked for a forced tool call instead, grok-4.3 now and
then writes the call out as text and makes none, which leaves nothing to
parse. The vendor is a real ChatXAI over a mock transport that answers the
way grok-4.3 does.

Run with `python -m unittest tests.test_xai_structured_output`.
"""
import json
import unittest
from unittest.mock import patch

import httpx
from langchain_xai import ChatXAI

import graph.nodes.llm_node as llm_node_module
from graph.nodes.llm_node import _build_llm_and_structured, make_llm_node
from graph.output_contract import StepOutputError, compile_schema

_CONTRACT = [
    {"key": "answer", "label": "Answer", "type": "text"},
    {"key": "claims", "label": "Claims", "type": "list"},
]
_FIELDS = {"answer": "Moderate coffee is fine for most hearts.", "claims": ["3-5 cups a day is linked to lower risk"]}

# What grok-4.3 writes in place of a forced structured_response call.
_CALL_AS_TEXT = (
    '<function_call>\n<tool_call>structured_response</tool_call>\n'
    f'<parameter name="answer">{_FIELDS["answer"]}</parameter>\n'
    f'<parameter name="claims">{json.dumps(_FIELDS["claims"])}</parameter>\n</function_call>'
)


def _completion(content: str) -> dict:
    return {
        "id": "chatcmpl-test", "object": "chat.completion", "created": 0, "model": "grok-4.3",
        "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": content}}],
        "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
    }


class _Grok:
    """xAI's chat completions as grok-4.3 answers them; records each request."""

    def __init__(self):
        self.requests: list[dict] = []

    def handle(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        self.requests.append(body)
        if (body.get("response_format") or {}).get("type") == "json_schema":
            return httpx.Response(200, json=_completion(json.dumps(_FIELDS)))
        return httpx.Response(200, json=_completion(_CALL_AS_TEXT))

    def get_llm(self, provider, credentials, model=None, max_tokens=4096, **kwargs):
        """The factory's ChatXAI, talking to this mock instead of api.x.ai."""
        assert provider == "xai", provider
        return ChatXAI(model=model, api_key=credentials["xai_api_key"], max_tokens=max_tokens, max_retries=0,
                       http_async_client=httpx.AsyncClient(transport=httpx.MockTransport(self.handle)))


def _key() -> dict:
    return {"xai_api_key": "-".join(["test", "xai", "key"])}


class XaiStructuredOutputTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.grok = _Grok()
        self.patches = [patch.object(llm_node_module, "get_llm", side_effect=self.grok.get_llm)]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()

    async def test_the_contract_asks_xai_for_its_structured_outputs_not_a_forced_tool_call(self):
        _, structured = _build_llm_and_structured(
            "xai", _key(), "grok-4.3", 4096, [], False, [], None, compile_schema(_CONTRACT))
        wrapped = await structured.ainvoke("Is coffee bad for your heart?")

        self.assertEqual(wrapped["parsed"], _FIELDS)
        request = self.grok.requests[-1]
        self.assertNotIn("tools", request)
        self.assertNotIn("tool_choice", request)
        self.assertEqual(request["response_format"]["type"], "json_schema")
        self.assertEqual(request["response_format"]["json_schema"]["schema"], compile_schema(_CONTRACT))

    async def test_a_for_each_branch_on_grok_gives_back_its_fields(self):
        # The step as a For each branch on grok-4.3 runs it: its own vendor and
        # model, while the run's model is OpenAI's.
        config = {"output": _CONTRACT, "vendor": "xai", "model_override": "grok-4.3",
                  "input_template": "Answer, then list the facts. Question: {original_query}"}
        state = {"customer_id": "cust-1", "llm_provider": "openai", "llm_model": "gpt-5.4-nano",
                 "llm_credentials": {}, "original_query": "Is coffee bad for your heart?",
                 "conversation_history": [], "node_configs": {"NODx": config}, "scratch": {}, "usage": {}}
        with patch.object(llm_node_module, "credentials_for", return_value=_key()):
            try:
                out = await make_llm_node("GENERATION", "NODx")(state)
            except StepOutputError as e:
                self.fail(f"the grok step gave back no fields: {e}")

        self.assertEqual(out["scratch"], _FIELDS)
        self.assertEqual(len(self.grok.requests), 1)

    async def test_other_vendors_keep_their_structured_output(self):
        for provider in ("openai", "gemini"):
            with self.subTest(provider=provider), patch.object(
                    llm_node_module, "get_llm", return_value=_Recorder()) as built:
                _build_llm_and_structured(provider, {}, "m", 4096, [], False, [], None, compile_schema(_CONTRACT))
                self.assertNotEqual(built.return_value.method, "json_schema")


class _Recorder:
    """A chat model that records how structured output was asked of it."""

    method = None

    def with_structured_output(self, schema, method="function_calling", include_raw=False, **kwargs):
        self.method = method
        return self


if __name__ == "__main__":
    unittest.main()
