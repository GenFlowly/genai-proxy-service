"""
Route step: its rules, the router of its edge, and a real compiled graph
  Check → Route{ approved | nothing | Otherwise } → Publish / End / Revise
with only the vendor call stubbed.

Run with `python -m unittest tests.test_route`.
"""
import json
import unittest
from unittest.mock import patch

from langchain_core.messages import AIMessage

import graph.nodes.llm_node as llm_node_module
from activity.recorder import ActivityRecorder, attach_routes, routes_of, value_routes
from activity.schema import validate
from graph import route
from graph.dynamic_graph import _build_workflow, _make_condition_router
from streaming import stream_events_dicts

_STATE = {
    "original_query": "  Is it Approved?  ",
    "error": None,
    "scratch": {
        "verdict": " Approved ",
        "score": "7.5",
        "count": 3,
        "flag": True,
        "off": False,
        "blank": "   ",
        "none": None,
        "tags": ["Alpha", "beta"],
        "claims": [{"claim": "The tower is 330 m.", "stance": "agree"},
                   {"claim": "Built in 1889.", "stance": "Disagree"}, "not a claim"],
        "item": {"vendor": "OpenAI", "meta": {"tier": 2}},
        "evidence": [],
        "found": {},
        "payload": {"a": 1, "b": [True, None]},
        "zero": 0,
    },
}


def _holds(key, op, value=None):
    return route.holds({"key": key, "op": op, "value": value}, _STATE)


class RuleTest(unittest.TestCase):
    def test_is_compares_text_without_case_or_surrounding_space(self):
        self.assertTrue(_holds("verdict", "is", "approved"))
        self.assertTrue(_holds("verdict", "is", "  APPROVED"))
        self.assertFalse(_holds("verdict", "is", "approve"))
        self.assertTrue(_holds("flag", "is", "true"))
        self.assertTrue(_holds("off", "is", "False"))
        self.assertTrue(_holds("count", "is", 3))
        self.assertTrue(_holds("count", "is", "3"))
        self.assertTrue(_holds("payload", "is", '{"a":1,"b":[true,null]}'))
        self.assertTrue(_holds("none", "is", ""))

    def test_is_on_a_list_holds_for_any_item(self):
        self.assertTrue(_holds("tags", "is", "alpha"))
        self.assertFalse(_holds("tags", "is", "gamma"))
        self.assertFalse(_holds("evidence", "is", ""))

    def test_is_not_is_the_opposite_of_is(self):
        self.assertFalse(_holds("verdict", "is_not", "approved"))
        self.assertTrue(_holds("verdict", "is_not", "fixable"))
        self.assertFalse(_holds("tags", "is_not", "BETA"))
        self.assertTrue(_holds("tags", "is_not", "gamma"))

    def test_contains_finds_the_value_in_the_text(self):
        self.assertTrue(_holds("verdict", "contains", "PROV"))
        self.assertFalse(_holds("verdict", "contains", "fix"))
        self.assertTrue(_holds("payload", "contains", '"a":1'))
        self.assertTrue(_holds("count", "contains", "3"))

    def test_contains_on_a_list_holds_when_any_item_contains_the_value(self):
        self.assertTrue(_holds("tags", "contains", "ET"))
        self.assertFalse(_holds("tags", "contains", "gam"))
        self.assertFalse(_holds("evidence", "contains", "x"))

    def test_not_contains_is_the_opposite_of_contains(self):
        self.assertTrue(_holds("verdict", "not_contains", "fix"))
        self.assertFalse(_holds("verdict", "not_contains", "approved"))
        self.assertFalse(_holds("tags", "not_contains", "alp"))
        self.assertTrue(_holds("evidence", "not_contains", "x"))

    def test_empty_values(self):
        for key in ("none", "blank", "evidence", "found", "off"):
            with self.subTest(key=key):
                self.assertTrue(_holds(key, "is_empty"))
                self.assertFalse(_holds(key, "is_not_empty"))
        for key in ("verdict", "zero", "flag", "tags", "payload"):
            with self.subTest(key=key):
                self.assertFalse(_holds(key, "is_empty"))
                self.assertTrue(_holds(key, "is_not_empty"))

    def test_numbers_compare_as_numbers(self):
        self.assertTrue(_holds("score", "greater_than", 7))
        self.assertTrue(_holds("score", "greater_than", "7.49"))
        self.assertFalse(_holds("score", "greater_than", 7.5))
        self.assertTrue(_holds("score", "less_than", "10"))
        self.assertFalse(_holds("count", "less_than", 3))
        self.assertTrue(_holds("count", "less_than", " 3.5 "))

    def test_a_value_that_is_not_a_number_never_compares(self):
        for key, value in (("verdict", 1), ("count", "many"), ("count", None), ("flag", 0), ("tags", 0),
                           ("none", 0), ("count", True)):
            with self.subTest(key=key, value=value):
                self.assertFalse(_holds(key, "greater_than", value))
                self.assertFalse(_holds(key, "less_than", value))

    def test_dotted_keys_read_fields_and_every_items_field(self):
        self.assertTrue(_holds("item.vendor", "is", "openai"))
        self.assertTrue(_holds("item.meta.tier", "greater_than", 1))
        self.assertTrue(_holds("claims.stance", "is", "disagree"))
        self.assertTrue(_holds("claims.claim", "contains", "1889"))
        self.assertFalse(_holds("claims.claim", "contains", "1887"))
        self.assertTrue(_holds("item.model", "is_empty"))
        self.assertTrue(_holds("verdict.anything", "is_empty"))
        self.assertTrue(_holds("evidence.claim", "is_empty"))

    def test_a_state_field_is_read_before_scratch(self):
        self.assertTrue(_holds("original_query", "contains", "is it approved"))
        self.assertTrue(_holds("error", "is_empty"))
        state = {"verdict": "first-class", "scratch": {"verdict": "scratch"}}
        self.assertTrue(route.holds({"key": "verdict", "op": "is", "value": "first-class"}, state))

    def test_a_rule_that_cannot_be_checked_does_not_hold(self):
        for op in ("is", "is_not", "contains", "not_contains", "is_empty", "is_not_empty", "greater_than",
                   "less_than"):
            with self.subTest(op=op):
                self.assertFalse(_holds("missing", op, "x"))
                self.assertFalse(_holds("missing.field", op, "x"))
        self.assertFalse(_holds("verdict", "matches", "approved"))
        self.assertFalse(_holds("verdict", None, "approved"))
        self.assertFalse(_holds("verdict", ["is"], "approved"))
        self.assertFalse(route.holds({"op": "is_not_empty"}, _STATE))
        self.assertFalse(route.holds({"key": "  ", "op": "is_not_empty"}, _STATE))
        self.assertFalse(route.holds({"key": 3, "op": "is_not_empty"}, _STATE))

    def test_the_first_path_whose_rule_holds_wins(self):
        paths = [{"id": "fixable", "key": "verdict", "op": "is", "value": "fixable"},
                 {"id": "approved", "key": "verdict", "op": "is", "value": "approved"},
                 {"id": "any", "key": "verdict", "op": "is_not_empty"}]
        self.assertEqual(route.choose(paths, _STATE), "approved")
        self.assertEqual(route.choose(paths[2:], _STATE), "any")

    def test_no_path_holding_is_otherwise(self):
        paths = [{"id": "fixable", "key": "verdict", "op": "is", "value": "fixable"},
                 {"key": "verdict", "op": "is", "value": "approved"}]
        self.assertEqual(route.choose(paths, _STATE), route.DEFAULT)
        self.assertEqual(route.choose([], _STATE), route.DEFAULT)


class RulesRouterTest(unittest.TestCase):
    ROUTES = {"approved": "Publish", "nothing": "__end__", "__default__": "Revise"}

    def _router(self, routes=None):
        return _make_condition_router({"from": "R", "condition_type": "rules"}, routes or self.ROUTES)

    def test_needs_no_condition_key(self):
        _make_condition_router({"from": "R", "condition_type": "rules", "condition_key": ""}, self.ROUTES)
        self._router()

    def test_goes_down_the_path_the_route_step_chose(self):
        self.assertEqual(self._router()({"scratch": {"route:R": "approved"}}), "Publish")
        self.assertEqual(self._router()({"scratch": {"route:R": "nothing"}}), "__end__")

    def test_otherwise_and_then_the_first_route(self):
        self.assertEqual(self._router()({"scratch": {"route:R": "__default__"}}), "Revise")
        self.assertEqual(self._router()({"scratch": {"route:R": "gone"}}), "Revise")
        self.assertEqual(self._router()({"scratch": {}}), "Revise")
        self.assertEqual(self._router()({}), "Revise")
        no_otherwise = {"approved": "Publish", "nothing": "__end__"}
        self.assertEqual(self._router(no_otherwise)({"scratch": {"route:R": "gone"}}), "Publish")

    def test_another_route_steps_choice_is_not_read(self):
        self.assertEqual(self._router()({"scratch": {"route:Q": "approved"}}), "Revise")


_CHECK = {"system_prompt": "CHECK", "output_key": "verdict", "include_conversation_history": False,
          "input_template": "Check {draft}"}
_PUBLISH = {"system_prompt": "PUBLISH", "output_key": "published", "include_conversation_history": False,
            "input_template": "Publish {draft}"}
_REVISE = {"system_prompt": "REVISE", "output_key": "revised", "include_conversation_history": False,
           "input_template": "Revise {draft}"}
_PATHS = [{"id": "approved", "key": "verdict", "op": "is", "value": "approved"},
          {"id": "nothing", "key": "evidence", "op": "is_empty"}]
_TYPES = {"Check": "QUERY_ANALYZER", "R": "ROUTE", "Publish": "QUERY_ANALYZER", "Revise": "QUERY_ANALYZER"}
_NAMES = {"Check": "Check", "R": "Verdict?", "Publish": "Publish", "Revise": "Revise"}


class _Vendor:
    def __init__(self, verdict):
        self.verdict = verdict
        self.calls = []

    def build(self, *args, **kwargs):
        vendor = self

        class _LLM:
            async def ainvoke(self, messages):
                prompt = str(messages[0].content)
                step = next(s for s in ("CHECK", "PUBLISH", "REVISE") if s in prompt)
                vendor.calls.append(step)
                msg = AIMessage(content=vendor.verdict if step == "CHECK" else f"{step.lower()}d")
                msg.usage_metadata = {"input_tokens": 2, "output_tokens": 1, "total_tokens": 3}
                return msg

        return _LLM(), None


def _graph(paths=_PATHS):
    nodes = [{"nodeId": "Check", "nodeType": "QUERY_ANALYZER", "config": json.dumps(_CHECK)},
             {"nodeId": "R", "nodeType": "ROUTE", "name": "Verdict?", "config": json.dumps({"paths": paths})},
             {"nodeId": "Publish", "nodeType": "QUERY_ANALYZER", "config": json.dumps(_PUBLISH)},
             {"nodeId": "Revise", "nodeType": "QUERY_ANALYZER", "config": json.dumps(_REVISE)}]
    edges = {"edges": [{"from": "Check", "to": "R"}, {"from": "Publish", "to": "__end__"},
                       {"from": "Revise", "to": "__end__"}],
             "conditional_edges": [{"from": "R", "condition_type": "rules", "condition_key": "",
                                    "routes": {"approved": "Publish", "nothing": "__end__",
                                               "__default__": "Revise"}}]}
    record = {"graphId": "GR", "entryPoint": "Check", "maxIterations": 4, "edges": json.dumps(edges)}
    workflow, limit = _build_workflow(record, nodes)
    return workflow, limit, record


def _state(evidence, node_configs=None):
    return {"customer_id": "cust-1", "client": "test", "data_type": "text", "request_source": "conversation",
            "original_query": "q", "llm_credentials": {}, "llm_provider": "openai", "llm_model": "gpt-run",
            "conversation_history": [], "query_images": [], "query_files": [], "tools": [],
            "query_tool_results": [], "builtin_tools": [], "loop_messages": [], "trace": [],
            "scratch": {"draft": "v0", "evidence": evidence, "kept": "yes"}, "usage": {}, "memory_enabled": False,
            "node_configs": node_configs or {"Check": _CHECK, "Publish": _PUBLISH, "Revise": _REVISE},
            "request_system_prompt": "persona"}


def _vendor_patches(vendor):
    return (patch.object(llm_node_module, "_build_llm_and_structured", side_effect=vendor.build),
            patch.object(llm_node_module, "credentials_for", return_value={}))


class RouteGraphTest(unittest.IsolatedAsyncioTestCase):
    async def _run(self, verdict, evidence, paths=_PATHS):
        vendor = _Vendor(verdict)
        workflow, limit, _ = _graph(paths)
        build, creds = _vendor_patches(vendor)
        with build as built, creds:
            result = await workflow.compile().ainvoke(_state(evidence), config={"recursion_limit": limit})
        self.assertEqual(built.call_count, len(vendor.calls))
        return result, vendor.calls

    async def test_a_path_whose_rule_holds_sends_the_run_to_its_step(self):
        result, calls = await self._run("approved", ["a source"])

        self.assertEqual(calls, ["CHECK", "PUBLISH"])
        self.assertEqual(result["scratch"]["route:R"], "approved")
        self.assertEqual(result["scratch"]["published"], "publishd")
        self.assertEqual(result["scratch"]["kept"], "yes")

    async def test_a_later_path_can_end_the_run(self):
        result, calls = await self._run("fixable", [])

        self.assertEqual(calls, ["CHECK"])
        self.assertEqual(result["scratch"]["route:R"], "nothing")

    async def test_no_path_holding_goes_down_otherwise(self):
        result, calls = await self._run("fixable", ["a source"])

        self.assertEqual(calls, ["CHECK", "REVISE"])
        self.assertEqual(result["scratch"]["route:R"], "__default__")

    async def test_a_route_step_without_paths_goes_down_otherwise(self):
        result, calls = await self._run("approved", [], paths=[])

        self.assertEqual(calls, ["CHECK", "REVISE"])
        self.assertEqual(result["scratch"]["route:R"], "__default__")

    async def test_a_route_step_with_a_plain_edge_just_goes_on(self):
        nodes = [{"nodeId": "R", "nodeType": "ROUTE"},
                 {"nodeId": "Publish", "nodeType": "QUERY_ANALYZER", "config": json.dumps(_PUBLISH)}]
        record = {"graphId": "GR", "entryPoint": "R", "maxIterations": 4, "edges": json.dumps(
            {"edges": [{"from": "R", "to": "Publish"}, {"from": "Publish", "to": "__end__"}]})}
        workflow, limit = _build_workflow(record, nodes)
        vendor = _Vendor("approved")
        build, creds = _vendor_patches(vendor)
        with build, creds:
            result = await workflow.compile().ainvoke(_state([]), config={"recursion_limit": limit})

        self.assertEqual(vendor.calls, ["PUBLISH"])
        self.assertEqual(result["scratch"]["route:R"], "__default__")


class RouteActivityTest(unittest.IsolatedAsyncioTestCase):
    async def _events(self, verdict, evidence):
        vendor = _Vendor(verdict)
        workflow, limit, record = _graph()
        recorder = ActivityRecorder(node_type_map=_TYPES, node_name_map=_NAMES, streaming_nodes=set(),
                                    routes=value_routes(record))
        events = []
        build, creds = _vendor_patches(vendor)
        with build, creds:
            async for event in workflow.compile().astream_events(_state(evidence), config={"recursion_limit": limit},
                                                                 version="v2"):
                events.extend(recorder.observe(event))
        for event in events:
            validate(event)
        return events

    async def test_the_route_step_is_one_step_route_record_and_never_a_step(self):
        events = await self._events("approved", ["a source"])

        routed = [{k: v for k, v in e.items() if k != "at"} for e in events if e["type"] == "step.route"]
        self.assertEqual(routed, [{"v": 2, "type": "step.route", "node": "R", "name": "Verdict?", "path": "approved",
                                   "to": "Publish", "to_name": "Publish"}])
        steps = [(e["type"], e["node"]) for e in events if e["type"] in ("step.start", "step.end")]
        self.assertEqual(steps, [("step.start", "Check"), ("step.end", "Check"),
                                 ("step.start", "Publish"), ("step.end", "Publish")])

    async def test_a_path_to_the_end_and_otherwise(self):
        ended = [e for e in await self._events("fixable", []) if e["type"] == "step.route"]
        otherwise = [e for e in await self._events("fixable", ["x"]) if e["type"] == "step.route"]

        self.assertEqual([(e["path"], e["to"]) for e in ended], [("nothing", "End")])
        self.assertEqual([(e["path"], e["to"]) for e in otherwise], [("__default__", "Revise")])

    async def test_the_retrieve_path_finds_the_routes_on_the_run_configs(self):
        workflow, limit, record = _graph()
        configs = {"Check": dict(_CHECK), "R": {"paths": _PATHS}, "Publish": dict(_PUBLISH),
                   "Revise": dict(_REVISE)}
        attach_routes(record, configs)
        self.assertEqual(routes_of(configs), {"R": {"key": "", "type": "rules", "routes": {
            "approved": "Publish", "nothing": "__end__", "__default__": "Revise"}}})
        vendor = _Vendor("fixable")
        payloads = []
        build, creds = _vendor_patches(vendor)
        with build, creds:
            async for payload in stream_events_dicts(_state(["x"], configs), graph=workflow.compile(),
                                                     node_type_map=_TYPES, node_name_map=_NAMES,
                                                     streaming_nodes=set(), recursion_limit=limit):
                payloads.append(payload)

        routed = [p["activity"] for p in payloads if p.get("activity", {}).get("type") == "step.route"]
        self.assertEqual([(e["node"], e["path"], e["to"]) for e in routed], [("R", "__default__", "Revise")])


class RecorderTest(unittest.TestCase):
    def _observe(self, output, routes=None):
        recorder = ActivityRecorder(node_type_map=_TYPES, node_name_map=_NAMES, routes=routes, clock=lambda: 0.0)
        meta = {"langgraph_node": "R"}
        return recorder.observe({"event": "on_chain_start", "name": "R", "run_id": "1", "metadata": meta}) + \
            recorder.observe({"event": "on_chain_end", "name": "R", "run_id": "1", "metadata": meta,
                              "data": {"output": output}})

    def test_without_routes_the_record_has_no_destination(self):
        events = self._observe({"scratch": {"route:R": "approved"}})
        self.assertEqual([e["type"] for e in events], ["turn.start", "step.route"])
        self.assertEqual(events[-1], {"v": 2, "at": 0, "type": "step.route", "node": "R", "name": "Verdict?",
                                      "path": "approved"})
        validate(events[-1])

    def test_a_route_step_output_without_a_choice_reads_as_otherwise(self):
        routes = {"R": {"key": "", "type": "rules", "routes": {"approved": "Publish", "__default__": "__end__"}}}
        self.assertEqual(self._observe({}, routes)[-1]["path"], "__default__")
        self.assertEqual(self._observe({}, routes)[-1]["to"], "End")

    def test_rules_edges_are_routes_without_a_key_and_never_a_value_route(self):
        record = {"edges": {"conditional_edges": [
            {"from": "R", "condition_type": "rules", "routes": {"a": "X"}},
            {"from": "V", "condition_key": "verdict", "condition_type": "value", "routes": {"ok": "Y"}},
            {"from": "W", "condition_type": "value", "routes": {"ok": "Y"}}]}}
        self.assertEqual(value_routes(record), {
            "R": {"key": "", "type": "rules", "routes": {"a": "X"}},
            "V": {"key": "verdict", "type": "value", "routes": {"ok": "Y"}}})
        recorder = ActivityRecorder(node_type_map={"R": "QUERY_ANALYZER"}, routes=value_routes(record),
                                    clock=lambda: 0.0)
        meta = {"langgraph_node": "R"}
        recorder.observe({"event": "on_chain_start", "name": "R", "run_id": "1", "metadata": meta})
        end = recorder.observe({"event": "on_chain_end", "name": "R", "run_id": "1", "metadata": meta,
                                "data": {"output": {"scratch": {"route:R": "a"}}}})[0]
        self.assertNotIn("route", end)


if __name__ == "__main__":
    unittest.main()
