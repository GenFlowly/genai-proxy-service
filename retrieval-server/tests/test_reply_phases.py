"""
A reply in phases (UA-199). OpenAI's Responses API can send one reply as a
"commentary" message and a "final_answer" message. Only the final answer is
the reply's text, both stored and streamed. Commentary that comes with a
tool call is still that round's "what I'm about to do" line. Content
without phases (other vendors, older models) reads as before.

Run with `python -m unittest tests.test_reply_phases`.

The streamed chunks below are the ones langchain-openai builds from a
Responses API stream: a message's first chunk names its phase on an empty
text block, and the deltas after it carry only the block's index.
ConverterShapeTest runs langchain-openai's own converter to keep them honest.
"""
import json
import unittest
from types import SimpleNamespace as NS
from unittest.mock import patch

from langchain_core.language_models.chat_models import BaseChatModel, generate_from_stream
from langchain_core.messages import AIMessageChunk
from langchain_core.outputs import ChatGenerationChunk

import graph.nodes.llm_node as llm_node_module
from activity.recorder import ActivityRecorder, chunk_text
from graph.dynamic_graph import _build_workflow
from graph.reply_text import StreamedReplies, reply_text
from streaming import stream_events_dicts

QUESTION = "Sure, what genre (or a couple of options) do you want for this recommendation?"
PLAN = "Let me draft a multi-section essay on the history of maps."
ESSAY = "## Introduction: Why Maps Matter\n\nMaps are older than writing."
PREAMBLE = "Let me note the steps down first."
TODOS = {"todos": [{"content": "Pick a genre", "status": "pending"}]}


def _opens(phase: str, index: int) -> AIMessageChunk:
    return AIMessageChunk(content=[{"type": "text", "text": "", "phase": phase, "index": index}])


def _delta(text: str, index: int) -> AIMessageChunk:
    return AIMessageChunk(content=[{"type": "text", "text": text, "index": index}])


def _done(index: int) -> AIMessageChunk:
    return AIMessageChunk(content=[{"type": "text", "text": "", "id": f"msg_{index}", "index": index}])


def _message(phase: str, text: str, index: int) -> list:
    half = len(text) // 2
    return [_opens(phase, index), _delta(text[:half], index), _delta(text[half:], index), _done(index)]


def _reasoning(index: int = 0) -> list:
    return [AIMessageChunk(content=[{"type": "reasoning", "id": "rs_1", "summary": [], "index": index}])]


def _call(name: str, args: dict, index: int) -> list:
    arguments = json.dumps(args)
    return [AIMessageChunk(
        content=[{"type": "function_call", "name": name, "arguments": arguments,
                  "call_id": "call_1", "id": "fc_1", "index": index}],
        tool_call_chunks=[{"type": "tool_call_chunk", "name": name, "args": arguments,
                           "id": "call_1", "index": index}],
    )]


SAME = _reasoning() + _message("commentary", QUESTION, 1) + _message("final_answer", QUESTION, 2)
DIFFERENT = _reasoning() + _message("commentary", PLAN, 1) + _message("final_answer", ESSAY, 2)
TOOL_ROUND = _reasoning() + _message("commentary", PREAMBLE, 1) + _call("write_todos", TODOS, 2)
COMMENTARY_ONLY = _reasoning() + _message("commentary", QUESTION, 1)


def _merged(chunks: list) -> AIMessageChunk:
    merged = chunks[0]
    for chunk in chunks[1:]:
        merged = merged + chunk
    return merged


def _old_text(content) -> str:
    """How a reply was read before phases counted (llm_node._get_text)."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(b.get("text", "") if isinstance(b, dict) else str(b) for b in content)
    return str(content)


class ReplyTextTest(unittest.TestCase):
    def test_the_same_text_in_both_phases_is_the_answer_once(self):
        self.assertEqual(reply_text(_merged(SAME).content), QUESTION)

    def test_the_answer_is_the_final_answer_alone(self):
        self.assertEqual(reply_text(_merged(DIFFERENT).content), ESSAY)

    def test_commentary_with_a_function_call_is_the_rounds_text(self):
        message = _merged(TOOL_ROUND)
        self.assertEqual(reply_text(message.content), PREAMBLE)
        self.assertEqual(message.tool_call_chunks[0]["name"], "write_todos")

    def test_a_whole_reply_reads_the_same(self):
        # Not streamed, every text block of a message carries its phase.
        content = [
            {"type": "reasoning", "id": "rs_1", "summary": []},
            {"type": "text", "text": QUESTION, "phase": "commentary", "annotations": []},
            {"type": "text", "text": QUESTION, "phase": "final_answer", "annotations": []},
        ]
        self.assertEqual(reply_text(content), QUESTION)

    def test_a_later_part_of_a_message_keeps_its_phase(self):
        # Streamed, only a message's first part names the phase.
        content = [
            {"type": "text", "text": "Thinking out loud.", "phase": "commentary", "index": 0},
            {"type": "text", "text": " More of it.", "index": 1},
            {"type": "text", "text": "The answer", "phase": "final_answer", "index": 2},
            {"type": "text", "text": " is 9.", "index": 3},
        ]
        self.assertEqual(reply_text(content), "The answer is 9.")

    def test_content_without_phases_reads_as_before(self):
        contents = [
            "The answer is 9.",
            "",
            [],
            [{"type": "text", "text": "The answer "}, {"type": "text", "text": "is 9."}],
            ["raw", {"type": "text", "text": " and a block"}],
            [{"type": "thinking", "thinking": "hmm"}, {"type": "text", "text": "Claude's answer"},
             {"type": "tool_use", "id": "t1", "name": "web_search", "input": {}}],
            [{"type": "text", "text": "Grok's answer", "index": 0}],
            None,
        ]
        for content in contents:
            with self.subTest(content=content):
                self.assertEqual(reply_text(content), _old_text(content))


class StreamedRepliesTest(unittest.TestCase):
    def _stream(self, chunks, run_id="run-1"):
        replies = StreamedReplies()
        streamed = "".join(replies.feed(run_id, chunk) for chunk in chunks)
        return streamed, replies.end(run_id)

    def test_the_same_text_in_both_phases_streams_once(self):
        self.assertEqual(self._stream(SAME), (QUESTION, ""))

    def test_only_the_final_answer_streams(self):
        self.assertEqual(self._stream(DIFFERENT), (ESSAY, ""))

    def test_commentary_with_a_function_call_is_held_and_given_back_at_the_end(self):
        self.assertEqual(self._stream(TOOL_ROUND), ("", PREAMBLE))

    def test_commentary_without_a_final_answer_is_given_back_at_the_end(self):
        self.assertEqual(self._stream(COMMENTARY_ONLY), ("", QUESTION))

    def test_chunks_without_phases_stream_as_before(self):
        chunks = [
            AIMessageChunk(content="The answer "),
            AIMessageChunk(content=[{"type": "text", "text": "is ", "index": 0}]),
            AIMessageChunk(content=[{"type": "tool_use", "id": "t1", "name": "x", "input": "", "index": 1}]),
            AIMessageChunk(content=[{"type": "text", "text": "9.", "index": 2}]),
            AIMessageChunk(content=""),
        ]
        streamed, held = self._stream(chunks)
        self.assertEqual(streamed, "".join(chunk_text(c) for c in chunks))
        self.assertEqual(held, "")

    def test_two_calls_streaming_at_once_keep_their_own_phases(self):
        replies = StreamedReplies()
        streamed = {"a": "", "b": ""}
        plain = [_delta("Plain ", 0), _delta("text.", 0)]
        for phased, other in zip(SAME, plain + [AIMessageChunk(content="")] * len(SAME)):
            streamed["a"] += replies.feed("a", phased)
            streamed["b"] += replies.feed("b", other)
        self.assertEqual(streamed, {"a": QUESTION, "b": "Plain text."})
        self.assertEqual((replies.end("a"), replies.end("b")), ("", ""))


class ConverterShapeTest(unittest.TestCase):
    """langchain-openai's own Responses API stream converter (a private
    function: an upgrade that changes it should fail here, on purpose)."""

    def test_its_chunks_stream_and_merge_to_the_final_answer_once(self):
        from langchain_openai.chat_models.base import _convert_responses_chunk_to_generation_chunk as convert

        def message(phase, item_id, output_index, text):
            half = len(text) // 2
            return [
                NS(type="response.output_item.added", output_index=output_index,
                   item=NS(type="message", id=item_id, phase=phase)),
                NS(type="response.output_text.delta", output_index=output_index, content_index=0,
                   item_id=item_id, delta=text[:half]),
                NS(type="response.output_text.delta", output_index=output_index, content_index=0,
                   item_id=item_id, delta=text[half:]),
                NS(type="response.output_text.done", output_index=output_index, content_index=0, item_id=item_id),
            ]

        events = message("commentary", "msg_c", 0, QUESTION) + message("final_answer", "msg_f", 1, QUESTION)
        state, chunks = (0, -1, -1), []
        for event in events:
            *state, generation = convert(event, *state, output_version="responses/v1", item_output_indices={})
            if generation is not None:
                chunks.append(generation.message)
        self.assertEqual([c.content for c in chunks[:2]], [
            [{"type": "text", "text": "", "phase": "commentary", "index": 1}],
            [{"type": "text", "text": QUESTION[:len(QUESTION) // 2], "index": 1}],
        ])
        replies = StreamedReplies()
        self.assertEqual("".join(replies.feed("r", c) for c in chunks), QUESTION)
        self.assertEqual(replies.end("r"), "")
        self.assertEqual(reply_text(_merged(chunks).content), QUESTION)


# ── the stream the proxy stores ───────────────────────────────────────────────

_GEN = "GEN_NODE"


class _FakeGraph:
    def __init__(self, events):
        self._events = events

    async def astream_events(self, state, config=None, version=None):
        for event in self._events:
            yield event


def _call_events(chunks: list, run_id: str, stop_reason: str = "stop") -> list:
    """One model call of the streaming step: its chunks, then its end."""
    merged = _merged(chunks)
    output = AIMessageChunk(content=merged.content, tool_call_chunks=merged.tool_call_chunks,
                            response_metadata={"finish_reason": stop_reason})
    meta = {"langgraph_node": _GEN}
    return [{"event": "on_chat_model_stream", "run_id": run_id, "metadata": meta, "data": {"chunk": c}}
            for c in chunks] + [{"event": "on_chat_model_end", "run_id": run_id, "metadata": meta,
                                 "data": {"output": output}}]


async def _payloads(events, builtin=frozenset({"web_search", "write_todos"})):
    out = []
    async for payload in stream_events_dicts(
        {"llm_provider": "openai", "customer_id": "cust-1"},
        graph=_FakeGraph(events), streaming_nodes={_GEN}, builtin_tool_names=set(builtin),
    ):
        out.append(payload)
    return out


def _stored(payloads) -> str:
    """The text the proxy keeps: content frames, emptied on content_reset."""
    text = ""
    for payload in payloads:
        if payload.get("content_reset"):
            text = ""
        text += payload.get("content", "")
    return text


class StreamingTest(unittest.IsolatedAsyncioTestCase):
    async def test_the_same_text_in_both_phases_streams_once(self):
        payloads = await _payloads(_call_events(SAME, "r1"))
        self.assertEqual(_stored(payloads), QUESTION)
        self.assertEqual("".join(p.get("content", "") for p in payloads), QUESTION)

    async def test_only_the_final_answer_streams(self):
        payloads = await _payloads(_call_events(DIFFERENT, "r1"))
        self.assertEqual("".join(p.get("content", "") for p in payloads), ESSAY)

    async def test_a_builtin_tool_round_streams_no_commentary_and_still_resets(self):
        payloads = await _payloads(_call_events(TOOL_ROUND, "r1") + _call_events(SAME, "r2"))
        self.assertEqual(payloads.count({"content_reset": True}), 1)
        reset = payloads.index({"content_reset": True})
        self.assertFalse(any("content" in p for p in payloads[:reset]))
        self.assertEqual(_stored(payloads), QUESTION)

    async def test_commentary_with_a_caller_tool_call_is_the_text_that_goes_with_it(self):
        payloads = await _payloads(_call_events(
            _reasoning() + _message("commentary", PREAMBLE, 1) + _call("create_issue", {}, 2), "r1"))
        calls = next(i for i, p in enumerate(payloads) if "tool_calls" in p)
        self.assertEqual(payloads[calls - 1], {"content": PREAMBLE})
        self.assertNotIn({"content_reset": True}, payloads)

    async def test_commentary_without_a_final_answer_is_the_answer(self):
        payloads = await _payloads(_call_events(COMMENTARY_ONLY, "r1"))
        self.assertEqual(_stored(payloads), QUESTION)
        self.assertLess(payloads.index({"content": QUESTION}), payloads.index({"stop_reason": "stop"}))

    async def test_a_reply_without_phases_streams_as_before(self):
        chunks = [AIMessageChunk(content="The answer "), AIMessageChunk(content="is 9.")]
        payloads = await _payloads(_call_events(chunks, "r1"))
        self.assertEqual([p["content"] for p in payloads if "content" in p], ["The answer ", "is 9."])


# ── a whole agent loop: Agent ⇄ Tools, only the vendor faked ──────────────────

_AGENT = "NODagent"
_TOOLS = "NODtools"


class _ScriptedModel(BaseChatModel):
    """Streams one scripted list of chunks per call, as ChatOpenAI does."""

    script: list
    calls: int = 0

    @property
    def _llm_type(self) -> str:
        return "scripted"

    def _next(self) -> list:
        chunks = self.script[self.calls]
        self.calls += 1
        return [ChatGenerationChunk(message=c.model_copy(deep=True)) for c in chunks]

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        return generate_from_stream(iter(self._next()))

    async def _astream(self, messages, stop=None, run_manager=None, **kwargs):
        for chunk in self._next():
            yield chunk


def _agent_graph():
    nodes = [{"nodeId": _AGENT, "nodeType": "RESPONSE_GENERATOR"},
             {"nodeId": _TOOLS, "nodeType": "TOOL_EXECUTOR"}]
    record = {"graphId": "GRphases", "entryPoint": _AGENT, "maxIterations": 8, "edges": json.dumps({
        "edges": [{"from": _TOOLS, "to": _AGENT}],
        "conditional_edges": [{"from": _AGENT, "condition_type": "tool_route",
                               "routes": {"builtin": _TOOLS, "caller": "__end__", "none": "__end__"}}]})}
    workflow, limit = _build_workflow(record, nodes)
    return workflow.compile(), limit, {n["nodeId"]: n["nodeType"] for n in nodes}


def _agent_state() -> dict:
    return {
        "customer_id": "cust-1", "client": "test", "data_type": "text", "request_source": "conversation",
        "original_query": "Recommend one movie for me.", "llm_credentials": {}, "llm_provider": "openai",
        "llm_model": "gpt-5.4-nano", "conversation_history": [], "query_images": [], "query_files": [],
        "tools": [], "query_tool_results": [], "builtin_tools": ["write_todos"], "loop_messages": [],
        "trace": [], "scratch": {}, "usage": {}, "memory_enabled": False,
        "node_configs": {
            _AGENT: {"output_key": "generated_response", "input_template": "{original_query}",
                     "response_format": "text", "include_conversation_history": False},
            _TOOLS: {"tools": ["write_todos"]},
        },
        "request_system_prompt": "You are a helpful assistant.",
    }


class AgentLoopTest(unittest.IsolatedAsyncioTestCase):
    def _patches(self, model):
        return (patch.object(llm_node_module, "_build_llm_and_structured", return_value=(model, None)),
                patch.object(llm_node_module, "credentials_for", return_value={}))

    async def test_the_stored_answer_is_the_final_answer_once(self):
        model = _ScriptedModel(script=[TOOL_ROUND, SAME])
        graph, limit, _ = _agent_graph()
        a, b = self._patches(model)
        with a, b:
            result = await graph.ainvoke(_agent_state(), config={"recursion_limit": limit})
        self.assertEqual(result["generated_response"], QUESTION)
        self.assertEqual(result["loop_messages"][0]["content"], PREAMBLE)
        self.assertEqual(result["loop_messages"][0]["tool_calls"][0]["name"], "write_todos")

    async def test_live_text_matches_and_the_round_line_stays_in_the_panel(self):
        model = _ScriptedModel(script=[TOOL_ROUND, SAME])
        graph, limit, types = _agent_graph()
        a, b = self._patches(model)
        payloads = []
        with a, b:
            async for payload in stream_events_dicts(
                _agent_state(), graph=graph, node_type_map=types, streaming_nodes={_AGENT},
                builtin_tool_names={"write_todos"}, recursion_limit=limit,
            ):
                payloads.append(payload)
        self.assertEqual(model.calls, 2)
        self.assertEqual(_stored(payloads), QUESTION)
        self.assertEqual("".join(p.get("content", "") for p in payloads), QUESTION)
        activity = [p["activity"] for p in payloads if "activity" in p]
        rounds = [e for e in activity if e["type"] == "step.end" and e["kind"] == "llm"]
        self.assertEqual([e["outcome"] for e in rounds], ["tool_calls", "answer"])
        self.assertEqual(rounds[0]["reasoning"], PREAMBLE)
        self.assertNotIn("reasoning", rounds[1])
        # The commentary is a preamble, not the answer being written.
        self.assertNotIn("step.writing", [e["type"] for e in activity])

    async def _activity(self, script) -> list:
        graph, limit, types = _agent_graph()
        a, b = self._patches(_ScriptedModel(script=script))
        recorder = ActivityRecorder(node_type_map=types, node_name_map={}, streaming_nodes={_AGENT})
        activity = []
        with a, b:
            async for event in graph.astream_events(_agent_state(), config={"recursion_limit": limit}, version="v2"):
                activity.extend(recorder.observe(event))
        return activity

    async def test_long_commentary_before_a_tool_call_is_not_writing(self):
        commentary = "Let me check what I know about your taste first. " * 8
        activity = await self._activity([
            _reasoning() + _message("commentary", commentary, 1) + _call("write_todos", TODOS, 2), SAME])
        self.assertGreater(len(commentary), 240)
        self.assertNotIn("step.writing", [e["type"] for e in activity])

    async def test_a_long_final_answer_is_still_reported_as_writing(self):
        activity = await self._activity([
            _message("commentary", PLAN, 0) + _message("final_answer", "Inception. " * 40, 1)])
        self.assertIn("step.writing", [e["type"] for e in activity])


if __name__ == "__main__":
    unittest.main()
