"""
Output contracts ("What it gives back"): a step's `output` fields compile to a
JSON schema, the reply is validated, broken output is retried once with what
was wrong, and a second failure fails the turn with an activity event naming
the field. Only the vendor call is stubbed.

Run with `python -m unittest tests.test_output_contract`.
"""
import json
import unittest
from unittest.mock import patch

from langchain_core.messages import AIMessage

import graph.nodes.llm_node as llm_node_module
from graph.dynamic_graph import _build_workflow
from graph.nodes.llm_node import make_llm_node
from graph.output_contract import StepOutputError, compile_schema, problems
from streaming import stream_events_dicts

_CLAIMS_CONTRACT = [
    {"key": "answer", "label": "Answer", "type": "text"},
    {"key": "claims", "label": "Claims", "type": "list", "fields": [
        {"key": "text", "label": "Claim", "type": "text"},
        {"key": "stance", "label": "Stance", "type": "choice", "choices": ["agree", "disagree"]},
        {"key": "confidence", "label": "Confidence", "type": "number", "description": "0 to 1"},
    ]},
]

_GOOD = {"answer": "330 m.", "claims": [{"text": "It is 330 m tall", "stance": "agree", "confidence": 0.9}]}
_BAD = {"answer": "330 m.", "claims": [{"text": "It is 330 m tall", "stance": "maybe", "confidence": 0.9}]}


class _Scripted:
    """Gives back the scripted structured replies in order; records the
    messages and whether a schema was asked for."""

    def __init__(self, replies, as_text=False):
        self.replies = list(replies)
        self.as_text = as_text
        self.calls = []

    def build(self, provider, creds, model, max_tokens, betas, tools_bound, tool_specs, tool_choice, response_schema, **kwargs):
        scripted = self

        class _Model:
            async def ainvoke(self, messages):
                scripted.calls.append((messages, response_schema))
                reply = scripted.replies.pop(0)
                raw = AIMessage(content=json.dumps(reply) if scripted.as_text else "")
                raw.usage_metadata = {
                    "input_tokens": 10, "output_tokens": 5, "total_tokens": 15,
                    "input_token_details": {"cache_read": 4, "cache_creation": 2},
                    "output_token_details": {"reasoning": 3},
                }
                if response_schema is not None:
                    return {"raw": raw, "parsed": reply, "parsing_error": None}
                return raw

        model = _Model()
        return model, (model if response_schema is not None else None)


def _state(config: dict) -> dict:
    return {
        "customer_id": "cust-1", "llm_provider": "openai", "llm_model": "gpt-test", "llm_credentials": {},
        "original_query": "How tall is the Eiffel Tower?", "conversation_history": [],
        "node_configs": {"NODx": config}, "scratch": {}, "usage": {},
    }


async def _run(config: dict, llm: _Scripted, structured=True):
    with patch.object(llm_node_module, "_build_llm_and_structured", side_effect=llm.build), \
            patch.object(llm_node_module, "credentials_for", return_value={}), \
            patch.object(llm_node_module, "supports_structured_output", return_value=structured):
        return await make_llm_node("GENERATION", "NODx")(_state(config))


class CompileTest(unittest.TestCase):
    def test_a_nested_contract_compiles_to_the_expected_schema(self):
        self.assertEqual(compile_schema(_CLAIMS_CONTRACT), {
            "type": "object",
            "properties": {
                "answer": {"type": "string"},
                "claims": {"type": "array", "items": {
                    "type": "object",
                    "properties": {
                        "text": {"type": "string"},
                        "stance": {"type": "string", "enum": ["agree", "disagree"]},
                        "confidence": {"type": "number", "description": "0 to 1"},
                    },
                    "required": ["text", "stance", "confidence"],
                    "additionalProperties": False,
                }},
            },
            "required": ["answer", "claims"],
            "additionalProperties": False,
        })

    def test_problems_name_the_field_path(self):
        schema = compile_schema(_CLAIMS_CONTRACT)
        self.assertEqual(problems(schema, _GOOD), [])
        self.assertEqual(problems(schema, _BAD), [("claims[0].stance", "'maybe' is not one of ['agree', 'disagree']")])
        self.assertEqual(problems(schema, {"answer": "x"}), [("(the reply)", "'claims' is a required property")])
        self.assertEqual(problems(schema, None), [("(the reply)", "no JSON object was given back")])


class StepTest(unittest.IsolatedAsyncioTestCase):
    async def test_valid_output_writes_each_key_to_state(self):
        llm = _Scripted([_GOOD])
        result = await _run({"output": _CLAIMS_CONTRACT}, llm)

        self.assertEqual(result["scratch"], {"answer": "330 m.", "claims": _GOOD["claims"]})
        self.assertEqual(len(llm.calls), 1)
        self.assertEqual(llm.calls[0][1], compile_schema(_CLAIMS_CONTRACT))
        self.assertEqual(result["usage"]["total_tokens"], 15)

    async def test_invalid_then_valid_retries_exactly_once(self):
        llm = _Scripted([_BAD, _GOOD])
        result = await _run({"output": _CLAIMS_CONTRACT}, llm)

        self.assertEqual(len(llm.calls), 2)
        retry_prompt = str(llm.calls[1][0][-1].content)
        self.assertIn("claims[0].stance: 'maybe' is not one of ['agree', 'disagree']", retry_prompt)
        self.assertIn('"stance": "maybe"', retry_prompt)
        self.assertEqual(result["scratch"]["claims"][0]["stance"], "agree")
        self.assertEqual(result["usage"]["total_tokens"], 30)

    async def test_a_retry_on_another_model_is_filed_under_that_model(self):
        llm = _Scripted([_BAD, _GOOD])
        result = await _run({"output": _CLAIMS_CONTRACT, "model_override": "gpt-other"}, llm)

        usage = result["usage"]
        self.assertEqual(usage["total_tokens"], 30)
        self.assertEqual(usage["by_model"]["openai/gpt-other"]["total_tokens"], 30)
        self.assertEqual(usage["by_model"]["openai/gpt-other"]["input_tokens"], 20)

    async def test_a_retry_counts_its_cache_and_reasoning_tokens(self):
        llm = _Scripted([_BAD, _GOOD])
        result = await _run({"output": _CLAIMS_CONTRACT, "model_override": "gpt-other"}, llm)

        for part in (result["usage"], result["usage"]["by_model"]["openai/gpt-other"]):
            self.assertEqual(part["cache_read_tokens"], 8)
            self.assertEqual(part["cache_creation_tokens"], 4)
            self.assertEqual(part["reasoning_tokens"], 6)

    async def test_invalid_twice_fails_naming_the_field(self):
        llm = _Scripted([_BAD, _BAD])
        with self.assertRaises(StepOutputError) as caught:
            await _run({"output": _CLAIMS_CONTRACT}, llm)
        self.assertEqual(caught.exception.path, "claims[0].stance")
        self.assertEqual(len(llm.calls), 2)

    async def test_json_mode_for_a_model_without_structured_output(self):
        llm = _Scripted([_GOOD], as_text=True)
        result = await _run({"output": _CLAIMS_CONTRACT}, llm, structured=False)

        messages, schema = llm.calls[0]
        self.assertIsNone(schema)
        self.assertIn("Reply with only one JSON object", str(messages[0].content))
        self.assertEqual(result["scratch"]["answer"], "330 m.")

    async def test_a_step_without_output_is_unchanged(self):
        llm = _Scripted([{"ignored": True}], as_text=True)
        result = await _run({"output_key": "summary"}, llm)
        self.assertEqual(len(llm.calls), 1)
        self.assertIsNone(llm.calls[0][1])
        self.assertEqual(result["scratch"], {"summary": json.dumps({"ignored": True})})


class StreamTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_broken_contract_fails_the_turn_with_an_event_naming_the_field(self):
        nodes = [{"nodeId": "NODx", "nodeType": "GENERATION"}]
        record = {"graphId": "GR", "entryPoint": "NODx", "maxIterations": 5,
                  "edges": json.dumps({"edges": [{"from": "NODx", "to": "__end__"}]})}
        workflow, limit = _build_workflow(record, nodes)
        llm = _Scripted([_BAD, _BAD])
        payloads = []
        with patch.object(llm_node_module, "_build_llm_and_structured", side_effect=llm.build), \
                patch.object(llm_node_module, "credentials_for", return_value={}), \
                patch.object(llm_node_module, "supports_structured_output", return_value=True):
            async for payload in stream_events_dicts(
                {**_state({"output": _CLAIMS_CONTRACT}), "trace": []}, graph=workflow.compile(),
                node_type_map={"NODx": "GENERATION"}, node_name_map={"NODx": "Extract"},
                streaming_nodes=set(), recursion_limit=limit,
            ):
                payloads.append(payload)

        ends = [p["activity"] for p in payloads if "activity" in p and p["activity"]["type"] == "step.end"]
        self.assertEqual(len(ends), 1)
        self.assertEqual(ends[0]["name"], "Extract")
        self.assertIn("claims[0].stance", ends[0]["error"])
        error = payloads[-1]
        self.assertEqual(error["error_type"], "invalid_output")
        self.assertIn("claims[0].stance", error["error"])


if __name__ == "__main__":
    unittest.main()
