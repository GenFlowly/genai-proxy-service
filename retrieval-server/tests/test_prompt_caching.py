"""
Unit tests for what keeps the answering step's prompt cacheable.

Run with `python -m unittest tests.test_prompt_caching`.

Pinned here:

  * the CORE memories ride on the system prompt; the recalled ones, chosen per
    message, ride in front of the current message, so the cached prefix
    (tools, system prompt, history) stays the same from turn to turn
  * a checkpoint from before the split (memories_block only) keeps the whole
    block on the system prompt
  * on Anthropic the newest message carries a cache marker (the current
    message, or the last tool result in a tool loop), on top of the system
    prompt's and the last history turn's, and the request never holds more
    than four; other vendors' messages carry none
  * the answering call counts its input and cache-read tokens for the
    prompt-cache read share panel
  * the activity log shows the person's own words as the step's prompt and
    still lists memory among the step's inputs
"""
import unittest
from unittest.mock import patch

from langchain_anthropic import ChatAnthropic
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage

import graph.nodes.llm_node as llm_node_module
from activity.recorder import model_call
from graph.nodes.llm_node import make_llm_node, strip_recalled_memories, with_recalled_memories

_CORE = "## What you know about this user\nLearned from earlier conversations:\n- Is named Alex."
_RECALLED = "## Possibly relevant background for this message\nRecalled:\n- Is building an agent platform."


class _RecorderLLM:
    def __init__(self, reply=None):
        self.messages = None
        self._reply = reply or AIMessage(content="ok")

    async def ainvoke(self, messages):
        self.messages = messages
        return self._reply


def _state(**overrides) -> dict:
    state = {
        "customer_id": "cust-1",
        "client": "test",
        "data_type": "note",
        "request_source": "conversation",
        "original_query": "what should I build next?",
        "top_n": 5,
        "search_params": {},
        "similarity_threshold": 0.5,
        "llm_credentials": {},
        "llm_provider": "openai",
        "llm_model": "gpt-test",
        "conversation_history": [],
        "query_images": [],
        "tools": [],
        "query_tool_results": [],
        "builtin_tools": [],
        "node_configs": {
            "RESPONSE_GENERATOR": {"output_key": "generated_response", "input_template": "{query}"},
            "QUERY_ANALYZER": {
                "output_key": "query_intent",
                "input_template": "{query}",
                "system_prompt": "You are a query analyzer.",
            },
        },
        "request_system_prompt": "You are a helpful assistant.",
    }
    state.update(overrides)
    return state


def _split_memories(**overrides) -> dict:
    return _state(
        memories_block=f"{_CORE}\n\n{_RECALLED}",
        core_memories_block=_CORE,
        recalled_memories_block=_RECALLED,
        **overrides,
    )


async def _messages(node_type: str, state: dict, reply=None) -> list:
    recorder = _RecorderLLM(reply)
    with patch.object(
        llm_node_module, "_build_llm_and_structured", return_value=(recorder, None)
    ), patch.object(llm_node_module, "credentials_for", return_value={}):
        await make_llm_node(node_type)(state)
    return recorder.messages


def _text(message) -> str:
    content = message.content
    if isinstance(content, list):
        return "".join(b.get("text", "") for b in content if isinstance(b, dict))
    return content


def _markers(message) -> int:
    content = message.content
    if not isinstance(content, list):
        return 0
    return sum(1 for b in content if isinstance(b, dict) and "cache_control" in b)


def _anthropic_payload(messages) -> dict:
    """The request the pinned langchain-anthropic would send."""
    llm = ChatAnthropic(model="claude-haiku-4-5", api_key="sk-test")
    return llm._get_request_payload(messages)


def _payload_markers(payload) -> list:
    """Paths of every cache_control in an Anthropic request payload."""
    found = []

    def walk(node, path):
        if isinstance(node, dict):
            if "cache_control" in node:
                found.append(path)
            for key, value in node.items():
                walk(value, f"{path}.{key}")
        elif isinstance(node, list):
            for i, value in enumerate(node):
                walk(value, f"{path}[{i}]")

    walk(payload.get("system"), "system")
    walk(payload.get("messages"), "messages")
    return found


class RecalledMemoryPlacementTests(unittest.IsolatedAsyncioTestCase):
    async def test_core_rides_on_the_system_prompt_and_recalled_on_the_message(self):
        messages = await _messages("RESPONSE_GENERATOR", _split_memories())
        system, current = _text(messages[0]), _text(messages[-1])
        self.assertIn(_CORE, system)
        self.assertNotIn("Possibly relevant", system)
        self.assertTrue(current.startswith("<recalled_memories>\n"))
        self.assertIn(_RECALLED, current)
        self.assertTrue(current.endswith("\n\nwhat should I build next?"))

    async def test_history_turns_never_carry_the_recalled_block(self):
        history = [
            {"role": "user", "content": "hello"},
            {"role": "assistant", "content": "hi"},
            {"role": "user", "content": "what should I build next?"},
        ]
        messages = await _messages("RESPONSE_GENERATOR", _split_memories(conversation_history=history))
        tagged = [m for m in messages if "<recalled_memories>" in _text(m)]
        self.assertEqual(tagged, [messages[-1]])

    async def test_the_system_prompt_is_the_same_whatever_was_recalled(self):
        first = await _messages("RESPONSE_GENERATOR", _split_memories())
        other = _state(
            core_memories_block=_CORE,
            recalled_memories_block="## Possibly relevant background for this message\n- Has a dog.",
        )
        second = await _messages("RESPONSE_GENERATOR", other)
        none = await _messages("RESPONSE_GENERATOR", _state(core_memories_block=_CORE, recalled_memories_block=""))
        self.assertEqual(_text(first[0]), _text(second[0]))
        self.assertEqual(_text(first[0]), _text(none[0]))
        self.assertNotIn("<recalled_memories>", _text(none[-1]))

    async def test_a_checkpoint_from_before_the_split_keeps_the_block_on_the_persona(self):
        messages = await _messages("RESPONSE_GENERATOR", _state(memories_block=f"{_CORE}\n\n{_RECALLED}"))
        self.assertIn(_RECALLED, _text(messages[0]))
        self.assertNotIn("<recalled_memories>", _text(messages[-1]))

    async def test_pipeline_steps_never_get_the_block(self):
        messages = await _messages("QUERY_ANALYZER", _split_memories())
        self.assertNotIn("<recalled_memories>", "".join(_text(m) for m in messages))

    async def test_a_tool_continuation_without_text_gets_no_block(self):
        history = [
            {"role": "user", "content": "check the weather"},
            {"role": "assistant", "content": "", "tool_calls": [{"id": "c1", "name": "weather", "args": {}}]},
            {"role": "user", "content": ""},
        ]
        state = _split_memories(
            conversation_history=history,
            original_query="",
            query_tool_results=[{"tool_call_id": "c1", "content": "sunny"}],
        )
        messages = await _messages("RESPONSE_GENERATOR", state)
        self.assertNotIn("<recalled_memories>", "".join(_text(m) for m in messages))


class NewestMessageMarkerTests(unittest.IsolatedAsyncioTestCase):
    _HISTORY = [
        {"role": "user", "content": "find hotels in Lisbon"},
        {"role": "assistant", "content": "Here are three."},
        {"role": "user", "content": "what should I build next?"},
    ]

    def _loop(self, rounds: int) -> list:
        out = []
        for n in range(1, rounds + 1):
            out.append({"role": "assistant", "content": f"Looking up {n}.",
                        "tool_calls": [{"id": f"t{n}", "name": "web_search", "args": {"query": str(n)}}]})
            out.append({"role": "tool", "tool_call_id": f"t{n}", "content": f"result {n}"})
        return out

    async def test_round_one_marks_the_current_message(self):
        messages = await _messages(
            "RESPONSE_GENERATOR", _state(llm_provider="anthropic", conversation_history=self._HISTORY),
        )
        self.assertIsInstance(messages[-1], HumanMessage)
        self.assertEqual(_markers(messages[-1]), 1)
        payload = _anthropic_payload(messages)
        paths = _payload_markers(payload)
        self.assertEqual(len(paths), 3, paths)
        self.assertIn("cache_control", payload["messages"][-1]["content"][-1])

    async def test_a_tool_loop_marks_the_last_tool_result(self):
        state = _state(llm_provider="anthropic", conversation_history=self._HISTORY, loop_messages=self._loop(3))
        messages = await _messages("RESPONSE_GENERATOR", state)
        self.assertIsInstance(messages[-1], ToolMessage)
        self.assertEqual(_markers(messages[-1]), 1)
        payload = _anthropic_payload(messages)
        paths = _payload_markers(payload)
        self.assertLessEqual(len(paths), 4, paths)
        self.assertEqual(len(paths), 3, paths)
        last = payload["messages"][-1]["content"][-1]
        self.assertEqual(last["type"], "tool_result")
        self.assertIn("cache_control", last)

    async def test_the_last_history_turn_that_called_tools_is_marked_when_it_has_text(self):
        history = [
            {"role": "user", "content": "check the weather"},
            {"role": "assistant", "content": "Checking.", "tool_calls": [{"id": "c1", "name": "weather", "args": {}}]},
            {"role": "user", "content": ""},
        ]
        state = _state(llm_provider="anthropic", conversation_history=history, original_query="",
                       query_tool_results=[{"tool_call_id": "c1", "content": "sunny"}])
        messages = await _messages("RESPONSE_GENERATOR", state)
        assistant = next(m for m in messages if isinstance(m, AIMessage))
        self.assertEqual(_markers(assistant), 1)
        self.assertEqual(assistant.tool_calls[0]["id"], "c1")
        payload = _anthropic_payload(messages)
        self.assertEqual(len(_payload_markers(payload)), 3)

    async def test_other_vendors_get_no_markers(self):
        state = _state(conversation_history=self._HISTORY, loop_messages=self._loop(2))
        messages = await _messages("RESPONSE_GENERATOR", state)
        self.assertEqual(sum(_markers(m) for m in messages), 0)
        self.assertTrue(all(isinstance(m.content, str) for m in messages if not isinstance(m, AIMessage)))


class AnswerCacheMetricTests(unittest.IsolatedAsyncioTestCase):
    async def _counts(self, state):
        reply = AIMessage(content="ok", usage_metadata={
            "input_tokens": 1200, "output_tokens": 5, "total_tokens": 1205,
            "input_token_details": {"cache_read": 1024},
        })
        with patch.object(llm_node_module, "count") as count:
            await _messages("RESPONSE_GENERATOR", state, reply)
        return [c for c in count.call_args_list if c.args[0] == "llm_answer_cache_tokens_total"]

    async def test_input_and_cache_read_are_counted_with_the_recalled_label(self):
        calls = await self._counts(_split_memories())
        got = {(c.kwargs["direction"], c.args[1], c.kwargs["recalled"], c.kwargs["vendor"]) for c in calls}
        self.assertEqual(got, {("input", 1200, "yes", "openai"), ("cache_read", 1024, "yes", "openai")})

    async def test_no_recall_is_labelled_no(self):
        calls = await self._counts(_state(core_memories_block=_CORE, recalled_memories_block=""))
        self.assertTrue(calls)
        self.assertTrue(all(c.kwargs["recalled"] == "no" for c in calls))

    async def test_pipeline_steps_are_not_counted(self):
        reply = AIMessage(content='{"x": 1}', usage_metadata={"input_tokens": 10, "output_tokens": 1, "total_tokens": 11})
        with patch.object(llm_node_module, "count") as count:
            await _messages("QUERY_ANALYZER", _state(), reply)
        self.assertFalse([c for c in count.call_args_list if c.args[0] == "llm_answer_cache_tokens_total"])


class ActivityPromptTests(unittest.TestCase):
    def test_round_trip(self):
        tagged = with_recalled_memories("plan my week", _RECALLED)
        self.assertEqual(strip_recalled_memories(tagged), ("plan my week", True))
        self.assertEqual(strip_recalled_memories("plan my week"), ("plan my week", False))
        self.assertEqual(with_recalled_memories("plan my week", ""), "plan my week")

    def test_the_step_prompt_is_the_persons_words(self):
        call = model_call([
            SystemMessage(content=f"Be brief.\n\n{_CORE}"),
            HumanMessage(content=with_recalled_memories("plan my week", _RECALLED)),
        ])
        self.assertEqual(call["prompt"], "plan my week")
        self.assertTrue(call["recalled"])

    def test_a_block_quoted_by_the_person_mid_message_is_kept(self):
        text = "why does it say <recalled_memories>\nx\n</recalled_memories>\n\nhere?"
        call = model_call([SystemMessage(content="Be brief."), HumanMessage(content=text)])
        self.assertEqual(call["prompt"], text)
        self.assertFalse(call["recalled"])


class ActivityMemoryInputTests(unittest.TestCase):
    """The llm step still lists memory among its inputs when only the CORE
    part is in its system prompt, or only recalled memories rode along."""

    def _recorder(self):
        from activity.recorder import ActivityRecorder
        return ActivityRecorder.__new__(ActivityRecorder)

    def _inputs(self, core, memories_block, system, recalled):
        from activity.recorder import ActivityRecorder
        recorder = self._recorder()
        recorder._configs = {}
        recorder._memories_block = memories_block
        recorder._core_memories_block = core

        class _Step:
            node = "NODE"
            writers = {}
        with patch.object(ActivityRecorder, "_source", return_value=None):
            return ActivityRecorder._inputs(recorder, _Step(), system, recalled)

    def test_core_in_the_system_prompt(self):
        found = self._inputs(_CORE, f"{_CORE}\n\n{_RECALLED}", f"Be brief.\n\n{_CORE}", False)
        self.assertIn({"key": "memories", "from": "memory"}, found)

    def test_recalled_only(self):
        found = self._inputs("", _RECALLED, "Be brief.", True)
        self.assertIn({"key": "memories", "from": "memory"}, found)

    def test_no_memory(self):
        self.assertEqual(self._inputs("", "", "Be brief.", False), [])

    def test_older_state_without_the_split(self):
        found = self._inputs(None, _CORE, f"Be brief.\n\n{_CORE}", False)
        self.assertIn({"key": "memories", "from": "memory"}, found)


if __name__ == "__main__":
    unittest.main()
