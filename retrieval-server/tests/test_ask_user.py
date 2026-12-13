"""
ask_user: the model asks the person a question mid-loop. The run pauses with
the Human check's interrupt, the reply comes back as the call's result, the
model's next round sees it, an unanswered question goes on with "no reply",
and helpers never get the tool.

Run with `python -m unittest tests.test_ask_user`.
"""
import json
import unittest
from unittest.mock import patch

from langchain_core.messages import AIMessage, ToolMessage
from langgraph.checkpoint.memory import MemorySaver
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command

import graph.nodes.llm_node as llm_node_module
import graph.nodes.tool_executor as tool_executor_module
import graph.subagent as subagent_module
import runs
from graph.ask_user_tool import ASK_USER_INSTRUCTION, NO_REPLY, NO_REPLY_TEXT, UNAVAILABLE_TEXT, AskUserTool
from graph.dynamic_graph import _build_workflow
from graph.nodes.tool_executor import tool_executor
from graph.state import RetrievalState
from graph.subagent import run_subagent
from graph_tools.base import GraphTool, ToolContext, ToolResult


class _Search(GraphTool):
    name = "web_search"
    description = "stub search"
    parameters = {"type": "object", "properties": {}}

    def __init__(self):
        self.runs = 0

    async def run(self, args: dict, context: ToolContext) -> ToolResult:
        self.runs += 1
        return ToolResult(content="results")


_CALLS = [
    {"id": "ask-1", "name": "ask_user", "args": {"question": "Which  city do you mean?"}},
    {"id": "search-1", "name": "web_search", "args": {"query": "weather"}},
]


def _round_graph():
    graph = StateGraph(RetrievalState)
    graph.add_node("tools", tool_executor("tools"))
    graph.add_edge(START, "tools")
    graph.add_edge("tools", END)
    return graph.compile(checkpointer=MemorySaver())


def _tool_result(out: dict, call_id: str) -> str:
    return next(m["content"] for m in out["loop_messages"] if m.get("tool_call_id") == call_id)


class AskUserRoundTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.search = _Search()
        self.patches = [
            patch.object(tool_executor_module, "tools_for", return_value=[AskUserTool(), self.search]),
        ]
        for p in self.patches:
            p.start()
        self.app = _round_graph()
        self.cfg = {"configurable": {"thread_id": "run-1"}}
        self.state = {"customer_id": "cust-1", "tool_calls": _CALLS, "builtin_tools": ["ask_user", "web_search"],
                      "generated_response": "", "scratch": {}}

    async def asyncTearDown(self):
        for p in self.patches:
            p.stop()

    async def test_a_call_pauses_the_run_with_the_question_before_any_other_tool_runs(self):
        await self.app.ainvoke(self.state, self.cfg)

        snap = await self.app.aget_state(self.cfg)
        requests = [i.value for task in snap.tasks for i in task.interrupts]
        self.assertEqual(requests, [{"type": "ask_user", "node": "tools", "prompt": "Which city do you mean?",
                                     "call_id": "ask-1", "request_id": "ask-1"}])
        self.assertEqual(runs._unanswered(requests[0]), NO_REPLY)
        self.assertEqual(self.search.runs, 0)

    async def test_the_reply_is_the_call_s_result_and_the_round_runs_once(self):
        await self.app.ainvoke(self.state, self.cfg)
        out = await self.app.ainvoke(Command(resume={"reply": "Kyoto"}), self.cfg)

        self.assertEqual(_tool_result(out, "ask-1"), "The person replied: Kyoto")
        self.assertEqual(_tool_result(out, "search-1"), "results")
        self.assertEqual(self.search.runs, 1)

    async def test_the_question_s_call_has_no_result_count_and_a_search_keeps_its_own(self):
        await self.app.ainvoke(self.state, self.cfg)
        out = await self.app.ainvoke(Command(resume={"reply": "Kyoto"}), self.cfg)

        calls = {c["name"]: c for entry in out["trace"] for c in entry.get("calls", [])}
        self.assertIsNone(calls["ask_user"]["result_count"])
        self.assertEqual(calls["ask_user"]["result_excerpt"], "The person replied: Kyoto")
        self.assertEqual(calls["web_search"]["result_count"], 0)

    async def test_no_reply_in_time_says_so(self):
        await self.app.ainvoke(self.state, self.cfg)
        out = await self.app.ainvoke(Command(resume=NO_REPLY), self.cfg)

        self.assertEqual(_tool_result(out, "ask-1"), NO_REPLY_TEXT)

    async def test_a_run_that_can_t_be_resumed_has_no_one_to_ask(self):
        graph = StateGraph(RetrievalState)
        graph.add_node("tools", tool_executor("tools"))
        graph.add_edge(START, "tools")
        graph.add_edge("tools", END)
        out = await graph.compile().ainvoke(self.state)

        self.assertEqual(_tool_result(out, "ask-1"), UNAVAILABLE_TEXT)
        self.assertEqual(self.search.runs, 1)


class AskUserLoopTest(unittest.IsolatedAsyncioTestCase):
    """The agent asks, the person replies, and the next round sees the reply."""

    async def test_the_model_s_next_round_sees_the_reply(self):
        seen: list = []

        class _Model:
            async def ainvoke(self, messages):
                seen.append(messages)
                if not any(isinstance(m, ToolMessage) for m in messages):
                    reply = AIMessage(content="", tool_calls=[
                        {"id": "ask-1", "name": "ask_user", "args": {"question": "Which city?"}}])
                else:
                    reply = AIMessage(content="Kyoto: mild, 18°C.")
                reply.usage_metadata = {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2}
                return reply

        def build(provider, creds, model, max_tokens, betas, tools_bound, tool_specs, *args, **kwargs):
            return _Model(), None

        nodes = [{"nodeId": "agent", "nodeType": "RESPONSE_GENERATOR", "config": json.dumps({})},
                 {"nodeId": "tools", "nodeType": "TOOL_EXECUTOR", "config": json.dumps({"tools": ["ask_user"]})}]
        record = {"graphId": "GR", "entryPoint": "agent", "maxIterations": 4, "edges": json.dumps({
            "edges": [{"from": "tools", "to": "agent"}],
            "conditional_edges": [{"from": "agent", "condition_key": "tool_route", "condition_type": "tool_route",
                                   "routes": {"builtin": "tools", "caller": "__end__", "none": "__end__"}}]})}
        workflow, limit = _build_workflow(record, nodes)
        app = workflow.compile(checkpointer=MemorySaver())
        cfg = {"configurable": {"thread_id": "run-3"}, "recursion_limit": limit}
        state = {"customer_id": "cust-1", "client": "test", "data_type": "text", "request_source": "conversation",
                 "original_query": "What's the weather tomorrow?", "llm_credentials": {}, "llm_provider": "openai",
                 "llm_model": "gpt-run", "conversation_history": [], "query_images": [], "query_files": [],
                 "tools": [], "query_tool_results": [], "builtin_tools": ["ask_user"], "loop_messages": [],
                 "trace": [], "scratch": {}, "usage": {}, "memory_enabled": False,
                 "node_configs": {"agent": {"output_key": "generated_response", "include_conversation_history": False},
                                  "tools": {"tools": ["ask_user"]}},
                 "request_system_prompt": "persona"}
        with patch.object(llm_node_module, "_build_llm_and_structured", side_effect=build), \
                patch.object(llm_node_module, "credentials_for", return_value={}):
            await app.ainvoke(state, cfg)
            asked = [i.value["prompt"] for t in (await app.aget_state(cfg)).tasks for i in t.interrupts]
            out = await app.ainvoke(Command(resume={"reply": "Kyoto"}), cfg)

        self.assertEqual(asked, ["Which city?"])
        self.assertEqual(out["generated_response"], "Kyoto: mild, 18°C.")
        last_round = seen[-1]
        self.assertTrue(any(isinstance(m, ToolMessage) and m.content == "The person replied: Kyoto" for m in last_round))


class AskingThinkingTest(unittest.IsolatedAsyncioTestCase):
    """A step that can ask the person is told to ask with the tool, and reasons a
    little on models that don't by default."""

    async def _call(self, model="gpt-5.4-nano", tools=("ask_user",), agent=None, request_level=None):
        levels: list = []
        systems: list = []

        class _Answer:
            async def ainvoke(self, messages):
                systems.append(str(messages[0].content))
                reply = AIMessage(content="Done.")
                reply.usage_metadata = {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2}
                return reply

        def build(provider, creds, model, max_tokens, betas, tools_bound, tool_specs, *args, **kwargs):
            levels.append(kwargs.get("thinking_level"))
            return _Answer(), None

        agent_config = {"output_key": "generated_response", "include_conversation_history": False, **(agent or {})}
        nodes = [{"nodeId": "agent", "nodeType": "RESPONSE_GENERATOR", "config": json.dumps(agent_config)},
                 {"nodeId": "tools", "nodeType": "TOOL_EXECUTOR", "config": json.dumps({"tools": list(tools)})}]
        record = {"graphId": "GR", "entryPoint": "agent", "maxIterations": 4, "edges": json.dumps({
            "edges": [{"from": "tools", "to": "agent"}],
            "conditional_edges": [{"from": "agent", "condition_key": "tool_route", "condition_type": "tool_route",
                                   "routes": {"builtin": "tools", "caller": "__end__", "none": "__end__"}}]})}
        workflow, limit = _build_workflow(record, nodes)
        state = {"customer_id": "cust-1", "client": "test", "data_type": "text", "request_source": "conversation",
                 "original_query": "Book me a table for tonight.", "llm_credentials": {}, "llm_provider": "openai",
                 "llm_model": model, "conversation_history": [], "query_images": [], "query_files": [],
                 "tools": [], "query_tool_results": [], "builtin_tools": list(tools), "loop_messages": [],
                 "trace": [], "scratch": {}, "usage": {}, "memory_enabled": False,
                 "node_configs": {"agent": agent_config, "tools": {"tools": list(tools)}},
                 "request_system_prompt": "persona", "request_thinking_level": request_level}
        with patch.object(llm_node_module, "_build_llm_and_structured", side_effect=build), \
                patch.object(llm_node_module, "credentials_for", return_value={}):
            await workflow.compile().ainvoke(state, {"recursion_limit": limit})
        return levels[0], systems[0]

    async def _thinking_level(self, **kwargs):
        return (await self._call(**kwargs))[0]

    async def test_a_step_that_can_ask_runs_at_low(self):
        self.assertEqual(await self._thinking_level(), "low")

    async def test_a_step_without_ask_user_keeps_the_vendor_default(self):
        self.assertIsNone(await self._thinking_level(tools=("write_todos",)))

    async def test_a_model_that_reasons_by_default_keeps_it(self):
        self.assertIsNone(await self._thinking_level(model="gpt-5-mini"))

    async def test_the_step_s_own_level_and_the_person_s_choice_win(self):
        self.assertEqual(await self._thinking_level(agent={"thinking_level": "none"}), "none")
        self.assertEqual(await self._thinking_level(request_level="high"), "high")

    async def test_a_step_that_can_ask_is_told_to_ask_with_the_tool(self):
        for model in ("gpt-5.4-nano", "gpt-5-mini"):
            _, system = await self._call(model=model)
            self.assertIn(ASK_USER_INSTRUCTION, system)

    async def test_so_is_a_step_that_doesn_t_write_the_answer(self):
        _, system = await self._call(agent={"output_key": "draft", "tools": ["ask_user"], "system_prompt": "Draft it."})
        self.assertTrue(system.startswith("Draft it."))
        self.assertIn(ASK_USER_INSTRUCTION, system)

    async def test_a_step_without_ask_user_is_not(self):
        _, system = await self._call(tools=("write_todos",))
        self.assertNotIn("ask_user", system)


class HelperToolsTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_helper_never_gets_ask_user_even_when_its_profile_lists_it(self):
        bound: list = []

        class _Answer:
            async def ainvoke(self, messages):
                reply = AIMessage(content="done")
                reply.usage_metadata = {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2}
                return reply

        def build(provider, creds, model, max_tokens, betas, tools_bound, tool_specs, *args, **kwargs):
            bound.append([spec.get("name") or (spec.get("function") or {}).get("name") for spec in tool_specs or []])
            return _Answer(), None

        profile = {"name": "checker", "description": "checks", "prompt": "Check.", "tools": ["ask_user", "web_search"]}
        parent = {"customer_id": "cust-1", "client": "test", "data_type": "note", "request_source": "conversation",
                  "llm_provider": "openai", "llm_model": "gpt-test", "llm_credentials": {}, "conversation_history": [],
                  "scratch": {"fs_namespace": "ns"}}
        with patch.object(llm_node_module, "_build_llm_and_structured", side_effect=build), \
                patch.object(llm_node_module, "credentials_for", return_value={}), \
                patch("graph.subagent._run_child_loop", wraps=subagent_module._run_child_loop) as loop:
            await run_subagent(parent, profile, "x", 1)

        self.assertNotIn("ask_user", loop.call_args.args[0]["builtin_tools"])
        self.assertEqual(bound, [["web_search"]])


class UnansweredTest(unittest.TestCase):
    def test_only_a_model_s_question_goes_on_without_a_reply(self):
        self.assertEqual(runs._unanswered({"type": "ask_user", "prompt": "Which city?"}), NO_REPLY)
        self.assertIsNone(runs._unanswered({"type": "human_input", "prompt": "Approve?"}))
        self.assertIsNone(runs._unanswered("free text"))
