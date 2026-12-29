"""
Loop step: a real compiled graph
  Loop{ Critique [→ Revise] } → After
with only the vendor call and the web-search provider stubbed.

Run with `python -m unittest tests.test_loop`.
"""
import json
import unittest
from unittest.mock import patch

from langchain_core.messages import AIMessage, ToolMessage

import graph.nodes.llm_node as llm_node_module
import graph.nodes.tool_executor as tool_executor_module
from activity.recorder import ActivityRecorder
from graph import for_each, loop
from graph.dynamic_graph import _build_workflow
from graph_tools.base import ToolResult
from graph_tools.tools.web_search import WebSearchTool

_CRITIQUE = {"system_prompt": "CRITIQUE", "output_key": "verdict", "include_conversation_history": False,
             "input_template": "Critique: {draft}"}
_REVISE = {"system_prompt": "REVISE", "output_key": "draft", "include_conversation_history": False,
           "input_template": "Revise: {draft}"}
_EXIT = {"key": "verdict", "type": "value", "value": "approved"}


class _Vendor:
    """CRITIQUE answers the next of `verdicts` (the last one repeats); REVISE
    answers its draft with a "+"; `searches` makes CRITIQUE search once first."""

    def __init__(self, verdicts=("fixable",), searches=0):
        self.verdicts, self.searches = list(verdicts), searches
        self.calls = []  # (step, last message)

    def build(self, provider, creds, model, max_tokens, betas, tools_bound, tool_specs, *args, **kwargs):
        vendor = self

        class _LLM:
            async def ainvoke(self, messages):
                prompt = str(messages[0].content)
                step = "CRITIQUE" if "CRITIQUE" in prompt else "REVISE" if "REVISE" in prompt else "AFTER"
                last = str(messages[-1].content)
                vendor.calls.append((step, last))
                searched = any(isinstance(m, ToolMessage) for m in messages)
                if step == "CRITIQUE" and vendor.searches and tool_specs and not searched:
                    msg = AIMessage(content="Looking.", tool_calls=[
                        {"id": f"s{len(vendor.calls)}", "name": "web_search", "args": {"query": "q"}}])
                elif step == "CRITIQUE":
                    msg = AIMessage(content=vendor.verdicts.pop(0) if len(vendor.verdicts) > 1 else vendor.verdicts[0])
                elif step == "REVISE":
                    msg = AIMessage(content=last.removeprefix("Revise: ") + "+")
                else:
                    msg = AIMessage(content=f"final: {last}")
                msg.usage_metadata = {"input_tokens": 2, "output_tokens": 1, "total_tokens": 3}
                return msg

        return _LLM(), None


def _graph(loop_config, inner=(("Critique", _CRITIQUE),)):
    nodes = [{"nodeId": "L", "nodeType": "LOOP", "name": "Review loop", "config": json.dumps(loop_config)}]
    nodes += [{"nodeId": node_id, "nodeType": "QUERY_ANALYZER", "config": json.dumps(c)} for node_id, c in inner]
    nodes.append({"nodeId": "After", "nodeType": "RESPONSE_GENERATOR"})
    record = {"graphId": "GR", "entryPoint": "L", "maxIterations": 4, "edges": json.dumps(
        {"edges": [{"from": "L", "to": "After"}, {"from": "After", "to": "__end__"}]})}
    workflow, limit = _build_workflow(record, nodes)
    configs = {"L": loop_config, **dict(inner), "After": {
        "output_key": "generated_response", "input_template": "{draft} / {verdict} / capped={loop_capped}",
        "include_conversation_history": False}}
    types = {n["nodeId"]: n["nodeType"] for n in nodes}
    return workflow, limit, configs, types


def _state(configs, builtin=()):
    return {"customer_id": "cust-1", "client": "test", "data_type": "text", "request_source": "conversation",
            "original_query": "q", "llm_credentials": {}, "llm_provider": "openai", "llm_model": "gpt-run",
            "conversation_history": [], "query_images": [], "query_files": [], "tools": [],
            "query_tool_results": [], "builtin_tools": list(builtin), "loop_messages": [], "trace": [],
            "scratch": {"draft": "v0"}, "usage": {}, "memory_enabled": False, "node_configs": configs,
            "request_system_prompt": "persona", "entitlements": {"is_web_search_enabled": True}}


class _ToolsSeen(_Vendor):
    """_Vendor that also records the tools each call binds."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.bound = []

    def build(self, provider, creds, model, max_tokens, betas, tools_bound, tool_specs, *args, **kwargs):
        self.bound.append(list(tool_specs or []))
        return super().build(provider, creds, model, max_tokens, betas, tools_bound, tool_specs, *args, **kwargs)


async def _fake_search(self, args, context):
    return ToolResult(content="results")


class LoopTest(unittest.IsolatedAsyncioTestCase):
    async def _run(self, loop_config, vendor, inner=(("Critique", _CRITIQUE),), builtin=(), recorder=None):
        workflow, limit, configs, types = _graph(loop_config, inner)
        events = []
        with patch.object(llm_node_module, "_build_llm_and_structured", side_effect=vendor.build), \
                patch.object(llm_node_module, "credentials_for", return_value={}), \
                patch.object(tool_executor_module, "resolve_tool_credentials_and_settings", return_value=({}, {})), \
                patch.object(WebSearchTool, "run", _fake_search):
            graph = workflow.compile()
            if recorder is None:
                return await graph.ainvoke(_state(configs, builtin), config={"recursion_limit": limit}), events
            hidden_types, hidden_names = for_each.hidden_steps(configs, types)
            rec = ActivityRecorder(node_type_map={**types, **hidden_types}, node_name_map=hidden_names,
                                   streaming_nodes=set())
            async for event in graph.astream_events(_state(configs, builtin), config={"recursion_limit": limit},
                                                    version="v2"):
                events.extend(rec.observe(event))
            return None, events

    async def test_the_exit_route_matching_on_pass_2_makes_exactly_2_passes(self):
        vendor = _Vendor(verdicts=("fixable", "approved"))
        result, _ = await self._run({"steps": ["Critique"], "exit": _EXIT, "maxPasses": 5}, vendor)

        self.assertEqual([step for step, _ in vendor.calls], ["CRITIQUE", "CRITIQUE", "AFTER"])
        self.assertEqual(result["scratch"][loop.result_key("L")], {"passes": 2, "capped": False})
        self.assertIs(result["scratch"]["loop_capped"], False)
        self.assertEqual(result["generated_response"], "final: v0 / approved / capped=False")

    async def test_at_the_cap_the_loop_ends_capped_and_the_run_goes_on(self):
        vendor = _Vendor(verdicts=("fixable",))
        result, _ = await self._run({"steps": ["Critique"], "exit": _EXIT, "maxPasses": 3}, vendor)

        self.assertEqual([step for step, _ in vendor.calls].count("CRITIQUE"), 3)
        self.assertEqual(result["scratch"][loop.result_key("L")], {"passes": 3, "capped": True})
        self.assertIs(result["scratch"]["loop_capped"], True)
        self.assertEqual(result["generated_response"], "final: v0 / fixable / capped=True")

    async def test_each_pass_sees_what_the_passes_before_it_wrote(self):
        vendor = _Vendor(verdicts=("fixable", "fixable", "approved"))
        result, _ = await self._run({"steps": ["Critique", "Revise"], "exit": _EXIT, "maxPasses": 5}, vendor,
                                    inner=(("Critique", _CRITIQUE), ("Revise", _REVISE)))

        self.assertEqual([last for step, last in vendor.calls if step == "CRITIQUE"],
                         ["Critique: v0", "Critique: v0+", "Critique: v0++"])
        self.assertEqual(result["scratch"]["draft"], "v0+++")
        self.assertEqual(result["scratch"][loop.result_key("L")]["passes"], 3)

    async def test_activity_names_the_pass_of_every_step_inside(self):
        vendor = _Vendor(verdicts=("fixable", "approved"))
        _, events = await self._run({"steps": ["Critique"], "exit": _EXIT, "maxPasses": 4}, vendor, recorder=True)

        starts = [e for e in events if e["type"] == "step.start"]
        self.assertNotIn("L", {e["node"] for e in starts})
        inner = [(e["node"], e["loop"], e["pass"], e["passes"]) for e in starts if e["node"] == "Critique"]
        self.assertEqual(inner, [("Critique", "L", 1, 4), ("Critique", "L", 2, 4)])
        ends = [(e["pass"], e["passes"]) for e in events if e["type"] == "step.end" and e["node"] == "Critique"]
        self.assertEqual(ends, [(1, 4), (2, 4)])

    async def test_a_step_inside_a_pass_can_search_the_web(self):
        searching = {**_CRITIQUE, "tools": ["web_search"], "maxWebSearches": 1}
        vendor = _Vendor(verdicts=("approved",), searches=1)
        result, _ = await self._run({"steps": ["Critique"], "exit": _EXIT, "maxPasses": 2}, vendor,
                                    inner=(("Critique", searching),), builtin=["web_search"])

        modes = [c["mode"] for t in result["trace"] for c in t.get("calls") or []]
        self.assertEqual(modes, ["run"])
        self.assertEqual(result["scratch"]["verdict"], "approved")


class ExitRouteTest(unittest.TestCase):
    def test_exit_route_kinds(self):
        state = {"scratch": {"verdict": "approved", "issues": [], "done": True}}
        self.assertTrue(loop.exits({"key": "verdict", "type": "value", "value": "approved"}, state))
        self.assertTrue(loop.exits({"key": "verdict", "type": "value", "value": ["ok", "approved"]}, state))
        self.assertFalse(loop.exits({"key": "verdict", "type": "value", "value": "fixable"}, state))
        self.assertTrue(loop.exits({"key": "issues", "type": "list_empty"}, state))
        self.assertTrue(loop.exits({"key": "done", "type": "bool"}, state))
        self.assertFalse(loop.exits({"key": "missing", "type": "bool"}, state))
        self.assertFalse(loop.exits({}, state))


if __name__ == "__main__":
    unittest.main()


class LoopHoldsTheAnswerTest(unittest.IsolatedAsyncioTestCase):
    """Loop{ Writer, Critique } -> End, built as a chat run builds it: the
    Writer has no output name, so it gives the run's answer."""

    async def test_a_step_inside_holds_the_answer_and_binds_only_the_tools_it_lists(self):
        from routes.retrieve import _build_node_configs
        loop_config = {"steps": ["W", "Critique"], "exit": _EXIT, "maxPasses": 3}
        critique = {**_CRITIQUE, "input_template": "Critique: {generated_response}"}
        nodes = [
            {"nodeId": "L", "nodeType": "LOOP", "name": "Review loop", "config": json.dumps(loop_config)},
            {"nodeId": "W", "nodeType": "GENERATION", "name": "Writer",
             "config": json.dumps({"input_template": "Write: {draft}", "include_conversation_history": False})},
            {"nodeId": "Critique", "nodeType": "QUERY_ANALYZER", "config": json.dumps(critique)},
        ]
        record = {"graphId": "GR", "entryPoint": "L", "maxIterations": 4,
                  "edges": json.dumps({"edges": [{"from": "L", "to": "__end__"}]})}
        workflow, limit = _build_workflow(record, nodes)
        _, configs, _ = _build_node_configs(nodes)
        self.assertEqual(configs["W"]["output_key"], "generated_response")
        state = {**_state(configs, builtin=("web_search",)), "answer_tools": ["web_search"]}
        vendor = _ToolsSeen(verdicts=("fixable", "approved"))
        with patch.object(llm_node_module, "_build_llm_and_structured", side_effect=vendor.build), \
                patch.object(llm_node_module, "credentials_for", return_value={}):
            result = await workflow.compile().ainvoke(state, config={"recursion_limit": limit})

        self.assertEqual([step for step, _ in vendor.calls], ["AFTER", "CRITIQUE", "AFTER", "CRITIQUE"])
        self.assertEqual(vendor.calls[1][1], "Critique: final: Write: v0")  # the Critique read the answer
        self.assertEqual(result["generated_response"], "final: Write: v0")
        self.assertEqual(vendor.bound, [[], [], [], []])  # the Tools steps' fallback never reached inside
        self.assertEqual(result["answer_tools"], ["web_search"])  # and the run's own stays for later steps
