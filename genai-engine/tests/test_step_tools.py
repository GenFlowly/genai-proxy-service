"""
Tools on any LLM step: a real graph where a pipeline step (A) and the
answering step (B) each list their own tools and loop through their own Tools
step. Only the vendor call and the web-search provider are stubbed.

Run with `python -m unittest tests.test_step_tools`.
"""
import json
import unittest
from unittest.mock import patch

from langchain_core.messages import AIMessage, ToolMessage

import graph.nodes.llm_node as llm_node_module
import graph.nodes.tool_executor as tool_executor_module
from activity.recorder import ActivityRecorder
from graph.dynamic_graph import _build_workflow
from graph_tools.base import ToolResult
from graph_tools.tools.web_search import WebSearchTool

_ROUTE = {"condition_type": "tool_route"}


class _Steps:
    """Step A (system prompt STEP-A) and step B (the answering step) each ask
    for their scripted tool calls once, then answer. Records what each call
    was given."""

    def __init__(self, a_calls, b_calls):
        self.script = {"A": list(a_calls), "B": list(b_calls)}
        self.calls = []  # (step, bound tool names, messages)

    def build(self, provider, creds, model, max_tokens, betas, tools_bound, tool_specs, *args, **kwargs):
        names = [s.get("name") or (s.get("function") or {}).get("name") for s in tool_specs or []]
        steps = self

        class _LLM:
            async def ainvoke(self, messages):
                step = "A" if "STEP-A" in str(messages[0].content) else "B"
                steps.calls.append((step, names, messages))
                pending = steps.script[step]
                if pending and names:
                    calls = pending.pop(0)
                    msg = AIMessage(content=f"{step} looks things up.", tool_calls=[
                        {"id": f"{step}-{i}", "name": n, "args": a} for i, (n, a) in enumerate(calls)
                    ])
                else:
                    msg = AIMessage(content=f"{step} done.")
                msg.usage_metadata = {"input_tokens": 3, "output_tokens": 1, "total_tokens": 4}
                return msg

        return _LLM(), None


def _graph(a_tools, b_tools):
    nodes = [
        {"nodeId": "A", "nodeType": "QUERY_ANALYZER"}, {"nodeId": "TA", "nodeType": "TOOL_EXECUTOR"},
        {"nodeId": "B", "nodeType": "RESPONSE_GENERATOR"}, {"nodeId": "TB", "nodeType": "TOOL_EXECUTOR"},
    ]
    record = {"graphId": "GR", "entryPoint": "A", "maxIterations": 6, "edges": json.dumps({
        "edges": [{"from": "TA", "to": "A"}, {"from": "TB", "to": "B"}],
        "conditional_edges": [
            {"from": "A", **_ROUTE, "routes": {"builtin": "TA", "caller": "B", "none": "B"}},
            {"from": "B", **_ROUTE, "routes": {"builtin": "TB", "caller": "__end__", "none": "__end__"}},
        ]})}
    workflow, limit = _build_workflow(record, nodes)
    configs = {
        "A": {"output_key": "notes", "system_prompt": "STEP-A", "input_template": "{original_query}",
              "include_conversation_history": False, "tools": a_tools},
        "TA": {"tools": []},
        "B": {"output_key": "generated_response", "input_template": "{original_query}",
              "include_conversation_history": False, "tools": b_tools},
        "TB": {"tools": []},
    }
    return workflow.compile(), limit, configs


def _state(configs, builtin):
    return {
        "customer_id": "cust-1", "client": "test", "data_type": "text", "request_source": "conversation",
        "original_query": "q", "llm_credentials": {}, "llm_provider": "openai", "llm_model": "gpt-test",
        "conversation_history": [], "query_images": [], "query_files": [], "tools": [], "query_tool_results": [],
        "builtin_tools": builtin, "loop_messages": [], "trace": [], "scratch": {}, "usage": {},
        "memory_enabled": False, "node_configs": configs, "request_system_prompt": "STEP-B persona",
        "entitlements": {"is_web_search_enabled": True},
    }


async def _fake_search(self, args, context):
    return ToolResult(content=f"results for {args.get('query')}")


async def _run(a_tools, b_tools, a_calls, b_calls, record=False):
    steps = _Steps(a_calls, b_calls)
    graph, limit, configs = _graph(a_tools, b_tools)
    builtin = sorted(set(a_tools) | set(b_tools))
    activity = []
    recorder = ActivityRecorder(node_type_map={"A": "QUERY_ANALYZER", "TA": "TOOL_EXECUTOR", "B": "RESPONSE_GENERATOR",
                                               "TB": "TOOL_EXECUTOR"}, node_name_map={}, streaming_nodes=set())
    with patch.object(llm_node_module, "_build_llm_and_structured", side_effect=steps.build), \
            patch.object(llm_node_module, "credentials_for", return_value={}), \
            patch.object(tool_executor_module, "resolve_tool_credentials_and_settings", return_value=({}, {})), \
            patch.object(WebSearchTool, "run", _fake_search):
        result = None
        async for event in graph.astream_events(_state(configs, builtin), config={"recursion_limit": limit}, version="v2"):
            if record:
                activity.extend(recorder.observe(event))
            if event.get("event") == "on_chain_end" and not (event.get("metadata") or {}).get("langgraph_node"):
                result = (event.get("data") or {}).get("output")
    return steps, result, activity


def _search(q):
    return ("web_search", {"query": q})


class StepToolsTest(unittest.IsolatedAsyncioTestCase):
    async def test_each_step_sees_only_its_own_tools(self):
        steps, result, _ = await _run(["write_todos"], ["web_search"],
                                      [[("write_todos", {"todos": ["x"]})]], [[_search("b1")]])

        bound = {(step, tuple(names)) for step, names, _ in steps.calls if names}
        self.assertEqual(bound, {("A", ("write_todos",)), ("B", ("web_search",))})
        self.assertEqual(result["generated_response"], "B done.")
        self.assertEqual(result["scratch"]["notes"], "A done.")

    async def test_step_b_never_sees_step_a_tool_calls_or_results(self):
        steps, _, _ = await _run(["write_todos"], ["web_search"],
                                 [[("write_todos", {"todos": ["secret-plan"]})]], [[_search("b1")]])

        for step, _, messages in steps.calls:
            ids = {c["id"] for m in messages if isinstance(m, AIMessage) for c in (m.tool_calls or [])}
            ids |= {m.tool_call_id for m in messages if isinstance(m, ToolMessage)}
            other = "A" if step == "B" else "B"
            self.assertFalse({i for i in ids if i.startswith(other)}, f"{step} saw {other}'s calls")
        b_final = [m for s, _, m in steps.calls if s == "B"][-1]
        self.assertNotIn("secret-plan", " ".join(str(m.content) for m in b_final))

    async def test_the_web_search_budget_is_per_step(self):
        a = [[_search("a1"), _search("a2"), _search("a3")]]
        b = [[_search("b1"), _search("b2"), _search("b3")]]
        _, result, _ = await _run(["web_search"], ["web_search"], a, b)

        modes = {c["id"]: c["mode"] for t in result["trace"] for c in t.get("calls") or []}
        self.assertEqual({k: v for k, v in modes.items() if k.startswith("A")}, {"A-0": "run", "A-1": "run", "A-2": "run"})
        self.assertEqual({k: v for k, v in modes.items() if k.startswith("B")}, {"B-0": "run", "B-1": "run", "B-2": "run"})
        self.assertEqual(result["scratch"]["web_search_calls:A"], 3)
        self.assertEqual(result["scratch"]["web_search_calls:B"], 3)

    async def test_a_step_with_no_tools_makes_one_call(self):
        steps, result, _ = await _run([], ["web_search"], [], [[_search("b1")]])

        a_calls = [names for step, names, _ in steps.calls if step == "A"]
        self.assertEqual(a_calls, [[]])
        self.assertEqual(result["generated_response"], "B done.")

    async def test_every_tool_call_names_its_step(self):
        _, result, activity = await _run(["write_todos"], ["web_search"],
                                         [[("write_todos", {"todos": ["x"]})]], [[_search("b1")]], record=True)

        live = [e["call"] for e in activity if e["type"] == "step.call"]
        ended = [c for e in activity if e["type"] == "step.end" and e["kind"] == "tools" for c in e["calls"]]
        self.assertEqual(sorted((c["name"], c["step"]) for c in live), [("web_search", "B"), ("write_todos", "A")])
        self.assertEqual(sorted((c["name"], c["step"]) for c in ended), [("web_search", "B"), ("write_todos", "A")])
        steps_in_history = {m.get("step") for m in result["loop_messages"]}
        self.assertEqual(steps_in_history, {"A", "B"})

    async def test_another_steps_tool_round_leaves_the_answer_alone(self):
        from graph.nodes.tool_executor import tool_executor

        state = {**_state({"A": {"output_key": "notes", "tools": ["write_todos"]}, "TA": {}}, ["write_todos"]),
                 "generated_response": "Earlier answer.", "tool_step": "A",
                 "tool_calls": [{"id": "A-0", "name": "write_todos", "args": {"todos": ["x"]}}]}
        update = await tool_executor("TA")(state)
        self.assertNotIn("generated_response", update)
        self.assertEqual({m["step"] for m in update["loop_messages"]}, {"A"})


class AnswerToolsTest(unittest.IsolatedAsyncioTestCase):
    """An answering step without its own `tools` list binds what the graph's
    Tools steps enable, never another step's own list."""

    def test_the_run_executes_every_list_and_the_answer_inherits_only_the_tools_steps(self):
        from models import RawData, RetrieveRequest
        from routes.retrieve import _build_state, _enabled_builtin_tools, _tools_step_tools

        types = {"A": "QUERY_ANALYZER", "TA": "TOOL_EXECUTOR", "B": "RESPONSE_GENERATOR"}
        configs = {"A": {"tools": ["spawn_agent"]}, "TA": {"tools": ["web_search"]}, "B": {}}
        self.assertEqual(_enabled_builtin_tools(types, configs), ["web_search", "spawn_agent"])
        self.assertEqual(_tools_step_tools(types, configs), ["web_search"])

        request = RetrieveRequest(customer_id="c", client="t", data_type="text", raw_data=RawData(query_data="q"),
                                  llm_credentials={}, memory_enabled=False)
        state = _build_state(request, configs, ["web_search", "spawn_agent", "search_memories"],
                             ["web_search", "search_memories"])
        self.assertEqual(state["builtin_tools"], ["web_search", "spawn_agent"])
        self.assertEqual(state["answer_tools"], ["web_search"])

    async def test_a_tool_only_another_step_listed_is_not_bound_or_described_on_the_answer(self):
        steps = _Steps([], [])
        graph, limit, configs = _graph(["spawn_agent"], None)
        configs["TB"] = {"tools": ["web_search"]}
        state = _state(configs, ["spawn_agent", "web_search"])
        state["answer_tools"] = ["web_search"]
        with patch.object(llm_node_module, "_build_llm_and_structured", side_effect=steps.build), \
                patch.object(llm_node_module, "credentials_for", return_value={}):
            await graph.ainvoke(state, config={"recursion_limit": limit})

        answer = [(names, messages) for step, names, messages in steps.calls if step == "B"]
        self.assertEqual(answer[0][0], ["web_search"])
        self.assertNotIn("Available agent types", str(answer[0][1][0].content))
        self.assertIn("use the web_search tool", str(answer[0][1][0].content))


class _ContractStep:
    """One step with tools and an output contract: calls a tool once, then
    writes notes, then gives back the fields when the schema is asked for."""

    def __init__(self):
        self.calls = []  # (tools bound, schema asked)
        self.tool_round_done = False

    def build(self, provider, creds, model, max_tokens, betas, tools_bound, tool_specs, tool_choice, response_schema, **kwargs):
        step = self

        class _LLM:
            async def ainvoke(self, messages):
                step.calls.append((bool(tools_bound), response_schema is not None))
                if response_schema is not None:
                    raw = AIMessage(content="")
                    raw.usage_metadata = {"input_tokens": 3, "output_tokens": 1, "total_tokens": 4}
                    return {"raw": raw, "parsed": {"verdict": "agree"}, "parsing_error": None}
                if tools_bound and not step.tool_round_done:
                    step.tool_round_done = True
                    msg = AIMessage(content="Checking.", tool_calls=[
                        {"id": "A-0", "name": "write_todos", "args": {"todos": ["x"]}}])
                else:
                    msg = AIMessage(content="They agree.")
                msg.usage_metadata = {"input_tokens": 3, "output_tokens": 1, "total_tokens": 4}
                return msg

        model = _LLM()
        return model, (model if response_schema is not None else None)


class ContractWithToolsTest(unittest.IsolatedAsyncioTestCase):
    async def test_tool_rounds_then_one_call_gives_back_the_fields(self):
        nodes = [{"nodeId": "A", "nodeType": "QUERY_ANALYZER"}, {"nodeId": "TA", "nodeType": "TOOL_EXECUTOR"}]
        record = {"graphId": "GR", "entryPoint": "A", "maxIterations": 4, "edges": json.dumps({
            "edges": [{"from": "TA", "to": "A"}],
            "conditional_edges": [{"from": "A", **_ROUTE, "routes": {"builtin": "TA", "caller": "__end__", "none": "__end__"}}]})}
        workflow, limit = _build_workflow(record, nodes)
        configs = {"A": {"system_prompt": "STEP-A", "input_template": "{original_query}", "include_conversation_history": False,
                         "tools": ["write_todos"],
                         "output": [{"key": "verdict", "label": "Verdict", "type": "choice", "choices": ["agree", "disagree"]}]},
                   "TA": {"tools": []}}
        step = _ContractStep()
        with patch.object(llm_node_module, "_build_llm_and_structured", side_effect=step.build), \
                patch.object(llm_node_module, "credentials_for", return_value={}), \
                patch.object(llm_node_module, "supports_structured_output", return_value=True):
            result = await workflow.compile().ainvoke(_state(configs, ["write_todos"]), config={"recursion_limit": limit})

        self.assertEqual(step.calls, [(True, False), (True, False), (False, True)])
        self.assertEqual(result["scratch"]["verdict"], "agree")
        self.assertEqual(result["rounds"], {"A": 2})

    async def test_on_another_model_the_final_call_is_filed_under_that_model(self):
        nodes = [{"nodeId": "A", "nodeType": "QUERY_ANALYZER"}, {"nodeId": "TA", "nodeType": "TOOL_EXECUTOR"}]
        record = {"graphId": "GR", "entryPoint": "A", "maxIterations": 4, "edges": json.dumps({
            "edges": [{"from": "TA", "to": "A"}],
            "conditional_edges": [{"from": "A", **_ROUTE, "routes": {"builtin": "TA", "caller": "__end__", "none": "__end__"}}]})}
        workflow, limit = _build_workflow(record, nodes)
        configs = {"A": {"system_prompt": "STEP-A", "input_template": "{original_query}", "include_conversation_history": False,
                         "tools": ["write_todos"], "model_override": "gpt-other",
                         "output": [{"key": "verdict", "label": "Verdict", "type": "choice", "choices": ["agree", "disagree"]}]},
                   "TA": {"tools": []}}
        step = _ContractStep()
        with patch.object(llm_node_module, "_build_llm_and_structured", side_effect=step.build), \
                patch.object(llm_node_module, "credentials_for", return_value={}), \
                patch.object(llm_node_module, "supports_structured_output", return_value=True):
            result = await workflow.compile().ainvoke(_state(configs, ["write_todos"]), config={"recursion_limit": limit})

        # Three calls of 4 tokens, all on the step's model: the two rounds and the final call.
        self.assertEqual(result["usage"]["total_tokens"], 12)
        self.assertEqual(result["usage"]["by_model"]["openai/gpt-other"]["total_tokens"], 12)


if __name__ == "__main__":
    unittest.main()
