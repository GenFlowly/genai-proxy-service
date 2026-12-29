"""
For each step: a real compiled graph
  For each{ Ans [→ Sum] } → After
with only the vendor call and the web-search provider stubbed (and, for
durable recovery, DBOS faked).

Run with `python -m unittest tests.test_for_each`.
"""
import asyncio
import json
import unittest
from unittest.mock import patch

from langchain_core.messages import AIMessage, ToolMessage

import graph.nodes.llm_node as llm_node_module
import graph.nodes.tool_executor as tool_executor_module
from activity.recorder import ActivityRecorder
from graph import for_each, parallel
from graph.dynamic_graph import _build_workflow
from graph_tools.base import Source, ToolResult
from graph_tools.tools.web_search import WebSearchTool
from streaming import stream_events_dicts

VENDORS = [{"vendor": "OPENAI", "model": "gpt-a"}, {"vendor": "xai", "model": "grok-b"},
           {"vendor": "anthropic", "model": "claude-c"}]

_ANS = {"system_prompt": "ANS", "output_key": "answer", "include_conversation_history": False,
        "input_template": "Answer {original_query} as {item.vendor}", "vendor": "{item.vendor}",
        "model_override": "{item.model}"}
_SUM = {"system_prompt": "SUM", "output_key": "summary", "include_conversation_history": False,
        "input_template": "Sum up: {answer}", "vendor": "{item.vendor}", "model_override": "{item.model}"}


class _Crash(BaseException):
    """Stands in for the worker dying: not an Exception, so no branch catches it."""


def _text(content) -> str:
    """A message's text; Anthropic's newest message is a block list carrying
    the cache mark."""
    if isinstance(content, list):
        return "".join(b.get("text", "") for b in content if isinstance(b, dict))
    return str(content)


class _Vendors:
    """The vendor call. Answers "<STEP> <model>"; `delays`, `fail` and
    `crash_once` take (step, model) pairs; `searches` makes the Ans step ask
    for that many web searches once."""

    def __init__(self, delays=None, fail=(), crash_once=None, searches=0):
        self.delays, self.fail, self.crash_once, self.searches = delays or {}, set(fail), crash_once, searches
        self.calls = []  # (step, provider, model, last message)
        self.bound = []  # (step, bound tool names)
        self.running = self.most_running = 0

    def build(self, provider, creds, model, max_tokens, betas, tools_bound, tool_specs, *args, **kwargs):
        vendors = self

        class _LLM:
            async def ainvoke(self, messages):
                prompt = str(messages[0].content)  # blocks, with Anthropic's cache marks
                step = "ANS" if "ANS" in prompt else "SUM" if "SUM" in prompt else "AFTER"
                vendors.calls.append((step, provider, model, _text(messages[-1].content)))
                vendors.bound.append((step, [s.get("name") or (s.get("function") or {}).get("name")
                                             for s in tool_specs or []]))
                vendors.running += 1
                vendors.most_running = max(vendors.most_running, vendors.running)
                try:
                    await asyncio.sleep(vendors.delays.get((step, model), 0))
                finally:
                    vendors.running -= 1
                if (step, model) in vendors.fail:
                    raise RuntimeError(f"{model} is down")
                if (step, model) == vendors.crash_once:
                    vendors.crash_once = None
                    raise _Crash()
                searched = any(isinstance(m, ToolMessage) for m in messages)
                if step == "ANS" and vendors.searches and tool_specs and not searched:
                    msg = AIMessage(content="Looking.", tool_calls=[
                        {"id": f"{model}-{i}", "name": "web_search", "args": {"query": f"{model} {i}"}}
                        for i in range(vendors.searches)])
                else:
                    msg = AIMessage(content=f"{step} {model}")
                msg.usage_metadata = {"input_tokens": 2, "output_tokens": 1, "total_tokens": 3}
                return msg

        return _LLM(), None


def _graph(fe, inner=(("Ans", _ANS),), after="answers={answers}"):
    nodes = [{"nodeId": "FE", "nodeType": "FOR_EACH", "name": "For each vendor", "config": json.dumps(fe)}]
    nodes += [{"nodeId": node_id, "nodeType": "QUERY_ANALYZER", "config": json.dumps(c)} for node_id, c in inner]
    nodes.append({"nodeId": "After", "nodeType": "RESPONSE_GENERATOR"})
    record = {"graphId": "GR", "entryPoint": "FE", "maxIterations": 4, "edges": json.dumps(
        {"edges": [{"from": "FE", "to": "After"}, {"from": "After", "to": "__end__"}]})}
    workflow, limit = _build_workflow(record, nodes)
    configs = {"FE": fe, **dict(inner), "After": {"output_key": "generated_response", "input_template": after,
                                                  "include_conversation_history": False}}
    types = {n["nodeId"]: n["nodeType"] for n in nodes}
    return workflow, limit, configs, types


def _state(configs, scratch=None, builtin=(), answer_tools=None):
    state = {"customer_id": "cust-1", "client": "test", "data_type": "text", "request_source": "conversation",
            "original_query": "q", "llm_credentials": {}, "llm_provider": "openai", "llm_model": "gpt-run",
            "conversation_history": [], "query_images": [], "query_files": [], "tools": [],
            "query_tool_results": [], "builtin_tools": list(builtin), "loop_messages": [], "trace": [],
            "scratch": dict(scratch or {}), "usage": {}, "memory_enabled": False, "node_configs": configs,
            "request_system_prompt": "persona", "entitlements": {"is_web_search_enabled": True}}
    if answer_tools is not None:
        state["answer_tools"] = list(answer_tools)
    return state


def _patches(vendors):
    return [patch.object(llm_node_module, "_build_llm_and_structured", side_effect=vendors.build),
            patch.object(llm_node_module, "credentials_for", return_value={}),
            patch.object(tool_executor_module, "resolve_tool_credentials_and_settings", return_value=({}, {}))]


async def _run(fe, vendors, inner=(("Ans", _ANS),), scratch=None, builtin=(), answer_tools=None):
    workflow, limit, configs, _ = _graph(fe, inner)
    patches = _patches(vendors) + [patch.object(WebSearchTool, "run", _fake_search)]
    for p in patches:
        p.start()
    try:
        return await workflow.compile().ainvoke(_state(configs, scratch, builtin, answer_tools),
                                                config={"recursion_limit": limit})
    finally:
        for p in patches:
            p.stop()


async def _fake_search(self, args, context):
    return ToolResult(content=f"results for {args.get('query')}")


def _fe(**overrides):
    return {"items": VENDORS, "steps": ["Ans"], "saves": "answers", **overrides}


class ForEachTest(unittest.IsolatedAsyncioTestCase):
    async def test_each_vendor_item_calls_its_own_vendor_and_model(self):
        vendors = _Vendors()
        await _run(_fe(), vendors)

        asked = sorted((p, m) for step, p, m, _ in vendors.calls if step == "ANS")
        self.assertEqual(asked, [("anthropic", "claude-c"), ("openai", "gpt-a"), ("xai", "grok-b")])
        prompts = sorted(last for step, _, _, last in vendors.calls if step == "ANS")
        self.assertEqual(prompts, ["Answer q as OPENAI", "Answer q as anthropic", "Answer q as xai"])

    async def test_a_step_that_names_no_model_still_runs_on_each_items_vendor_and_model(self):
        vendors = _Vendors()
        own = {k: v for k, v in _ANS.items() if k not in ("vendor", "model_override")}
        await _run(_fe(), vendors, inner=(("Ans", own),))

        asked = sorted((p, m) for step, p, m, _ in vendors.calls if step == "ANS")
        self.assertEqual(asked, [("anthropic", "claude-c"), ("openai", "gpt-a"), ("xai", "grok-b")])

    async def test_the_items_vendor_and_model_win_over_the_steps_own(self):
        vendors = _Vendors()
        own = {**_ANS, "vendor": "openai", "model_override": "gpt-fixed"}
        await _run(_fe(), vendors, inner=(("Ans", own),))

        asked = sorted((p, m) for step, p, m, _ in vendors.calls if step == "ANS")
        self.assertEqual(asked, [("anthropic", "claude-c"), ("openai", "gpt-a"), ("xai", "grok-b")])

    async def test_items_without_a_vendor_and_model_leave_the_steps_own(self):
        vendors = _Vendors()
        own = {**_ANS, "vendor": "xai", "model_override": "grok-fixed", "input_template": "Check: {item.claim}"}
        await _run({"items": [{"claim": "a"}, {"claim": "b", "vendor": "openai"}], "steps": ["Ans"],
                    "saves": "evidence"}, vendors, inner=(("Ans", own),))

        asked = sorted((p, m) for step, p, m, _ in vendors.calls if step == "ANS")
        self.assertEqual(asked, [("xai", "grok-fixed"), ("xai", "grok-fixed")])

    async def test_results_keep_item_order_when_the_last_branch_finishes_first(self):
        vendors = _Vendors(delays={("ANS", "gpt-a"): 0.2, ("ANS", "grok-b"): 0.1})
        result = await _run(_fe(), vendors)

        answers = result["scratch"]["answers"]
        self.assertEqual([a["result"] for a in answers], ["ANS gpt-a", "ANS grok-b", "ANS claude-c"])
        self.assertEqual([a["item"] for a in answers], VENDORS)
        finished = [m for step, _, m, _ in vendors.calls if step == "ANS"]
        self.assertEqual(len(finished), 3)
        after = [last for step, _, _, last in vendors.calls if step == "AFTER"]
        self.assertEqual(after, ["answers=" + json.dumps(answers, ensure_ascii=False)])

    async def test_items_from_an_empty_list_run_nothing_and_the_next_step_runs(self):
        vendors = _Vendors()
        result = await _run({"itemsFrom": "claims", "steps": ["Ans"], "saves": "answers"}, vendors,
                            scratch={"claims": []})

        self.assertEqual([step for step, *_ in vendors.calls], ["AFTER"])
        self.assertEqual(result["scratch"]["answers"], [])
        self.assertEqual(vendors.calls[0][3], "answers=[]")

    async def test_items_from_a_list_of_text_reach_the_template_as_written(self):
        vendors = _Vendors()
        check = {**_ANS, "vendor": "", "model_override": "", "input_template": "Check: {item}"}
        result = await _run({"itemsFrom": "claims", "steps": ["Ans"], "saves": "evidence"}, vendors,
                            inner=(("Ans", check),), scratch={"claims": ["Height is 330 m", "Uses {original_query}"]})

        prompts = sorted(last for step, _, _, last in vendors.calls if step == "ANS")
        self.assertEqual(prompts, ["Check: Height is 330 m", "Check: Uses {original_query}"])
        self.assertEqual([e["item"] for e in result["scratch"]["evidence"]], ["Height is 330 m", "Uses {original_query}"])

    async def test_too_many_items_fail_before_any_call_and_name_the_step(self):
        vendors = _Vendors()
        items = [{"vendor": "openai", "model": f"m{i}"} for i in range(21)]
        with self.assertRaises(for_each.ForEachError) as caught:
            await _run(_fe(items=items), vendors)

        self.assertEqual(vendors.calls, [])
        self.assertEqual(str(caught.exception), "Step 'For each vendor' has 21 items; it runs at most 20.")
        self.assertEqual(caught.exception.code, "FOR_EACH_TOO_MANY_ITEMS")
        self.assertEqual(caught.exception.params, {"step": "For each vendor", "count": "21", "max": "20"})

    async def test_a_step_over_too_many_items_fails_the_turn_with_its_code(self):
        vendors = _Vendors()
        workflow, limit, configs, types = _graph(_fe(items=[{"vendor": "openai", "model": f"m{i}"} for i in range(21)]))
        payloads = []
        patches = _patches(vendors)
        for p in patches:
            p.start()
        try:
            async for payload in stream_events_dicts(_state(configs), graph=workflow.compile(), node_type_map=types,
                                                     node_name_map={"FE": "For each vendor"}, streaming_nodes=set(),
                                                     recursion_limit=limit):
                payloads.append(payload)
        finally:
            for p in patches:
                p.stop()

        self.assertEqual(vendors.calls, [])
        self.assertEqual(payloads[-1], {
            "error": "Step 'For each vendor' has 21 items; it runs at most 20.",
            "code": "FOR_EACH_TOO_MANY_ITEMS",
            "params": {"step": "For each vendor", "count": "21", "max": "20"},
            "error_type": "agent_error",
        })

    async def test_at_most_max_parallel_branches_run_at_once(self):
        items = [{"vendor": "openai", "model": f"m{i}"} for i in range(5)]
        vendors = _Vendors(delays={("ANS", f"m{i}"): 0.05 for i in range(5)})
        result = await _run(_fe(items=items, maxParallel=2), vendors)

        self.assertEqual(vendors.most_running, 2)
        self.assertEqual(len(result["scratch"]["answers"]), 5)

    async def test_a_failed_branch_is_recorded_and_the_others_finish(self):
        vendors = _Vendors(fail={("ANS", "grok-b")})
        result = await _run(_fe(), vendors)

        answers = result["scratch"]["answers"]
        self.assertEqual(answers[0]["result"], "ANS gpt-a")
        self.assertEqual(answers[1]["error"], "RuntimeError: grok-b is down")  # the next step reads the raw failure
        self.assertEqual(answers[2]["result"], "ANS claude-c")
        self.assertEqual(list(result["scratch"][for_each.result_key("FE")]["failed"]), [2])
        self.assertEqual(result["generated_response"], "AFTER gpt-run")

    async def test_the_web_search_budget_is_per_branch(self):
        searching = {**_ANS, "tools": ["web_search"], "maxWebSearches": 2}
        result = await _run(_fe(), _Vendors(searches=2), inner=(("Ans", searching),), builtin=["web_search"])

        modes = {c["id"]: c["mode"] for t in result["trace"] for c in t.get("calls") or []}
        self.assertEqual(len(modes), 6)
        self.assertEqual(set(modes.values()), {"run"})
        self.assertEqual([a["result"] for a in result["scratch"]["answers"]], ["ANS gpt-a", "ANS grok-b", "ANS claude-c"])
        self.assertNotIn("web_search_calls:Ans", result["scratch"])  # each branch counted its own

    async def test_activity_has_one_branch_record_per_item_and_steps_name_their_branch(self):
        workflow, limit, configs, types = _graph(_fe())
        vendors = _Vendors(fail={("ANS", "claude-c")})
        hidden_types, hidden_names = for_each.hidden_steps(configs, types)
        recorder = ActivityRecorder(node_type_map={**types, **hidden_types}, node_name_map={"FE": "For each vendor", **hidden_names},
                                    streaming_nodes=set())
        events = []
        patches = _patches(vendors)
        for p in patches:
            p.start()
        try:
            async for event in workflow.compile().astream_events(_state(configs), config={"recursion_limit": limit},
                                                                 version="v2"):
                events.extend(recorder.observe(event))
        finally:
            for p in patches:
                p.stop()

        branches = sorted((e for e in events if e["type"] == "step.branch"), key=lambda e: e["branch"])
        self.assertEqual([(e["branch"], e["label"], e["status"]) for e in branches],
                         [(1, "OpenAI · gpt-a", "ok"), (2, "xAI · grok-b", "ok"), (3, "Anthropic · claude-c", "failed")])
        self.assertTrue(all(isinstance(e["duration_ms"], int) and e["node"] == "FE" for e in branches))
        self.assertEqual(branches[0]["name"], "For each vendor")
        self.assertEqual(branches[2]["error"], "The provider returned an error (anthropic): claude-c is down")
        self.assertEqual(branches[2]["error_code"], "TURN_PROVIDER_ERROR")
        self.assertEqual(branches[2]["error_params"], {"provider": "anthropic"})
        self.assertEqual(branches[2]["error_detail"], "claude-c is down")
        self.assertNotIn("error_code", branches[0])
        self.assertEqual([e.get("item") for e in branches], VENDORS)  # each branch names its item
        starts = [e for e in events if e["type"] == "step.start"]
        self.assertNotIn("FE", {e["node"] for e in starts})
        inner = sorted((e["branch"], e["label"], e["forEach"]) for e in starts if e["node"] == "Ans")
        self.assertEqual(inner, [(1, "OpenAI · gpt-a", "FE"), (2, "xAI · grok-b", "FE"), (3, "Anthropic · claude-c", "FE")])


    async def test_the_log_learns_how_each_branch_s_sources_were_renumbered(self):
        searching = {**_ANS, "tools": ["web_search"], "maxWebSearches": 1}
        workflow, limit, configs, types = _graph(_fe(), inner=(("Ans", searching),))
        hidden_types, hidden_names = for_each.hidden_steps(configs, types)
        recorder = ActivityRecorder(node_type_map={**types, **hidden_types},
                                    node_name_map={"FE": "For each vendor", **hidden_names}, streaming_nodes=set())

        async def one_source(self, args, context):
            return ToolResult(content="Found.", sources=[Source(title=args.get("query"), url=f"https://{args.get('query').split()[0]}.example")])

        events = []
        patches = _patches(_Vendors(searches=1)) + [patch.object(WebSearchTool, "run", one_source)]
        for p in patches:
            p.start()
        try:
            async for event in workflow.compile().astream_events(
                    _state(configs, builtin=["web_search"]), config={"recursion_limit": limit}, version="v2"):
                events.extend(recorder.observe(event))
        finally:
            for p in patches:
                p.stop()

        reported = sorted({s["index"] for e in events if e["type"] == "step.end" and e.get("kind") == "tools"
                           for c in e["calls"] for s in c.get("sources") or []})
        self.assertEqual(reported, [1])  # every branch numbered its own from 1
        renumbers = sorted((e["branch"], e["renumber"]) for e in events if e["type"] == "step.sources")
        self.assertEqual(renumbers, [(2, {"1": 2}), (3, {"1": 3})])
        self.assertTrue(all(e["node"] == "FE" and e["name"] == "For each vendor"
                            for e in events if e["type"] == "step.sources"))


class LabelTest(unittest.TestCase):
    def test_an_item_without_a_name_field_is_labelled_by_its_first_text_not_its_json(self):
        item = {"id": "c1", "reference": "Booth acted as part of a Confederate conspiracy.", "instead": "A lone act."}
        self.assertEqual(for_each.label_of({}, {"n": 3, **item}, 1), "c1")
        self.assertEqual(for_each.label_of({}, {"reference": item["reference"], "instead": "x"}, 1),
                         "Booth acted as part of a Confederate conspiracy.")
        self.assertEqual(for_each.label_of({}, {"score": 3}, 2), '{"score": 3}')


class EnabledToolsTest(unittest.TestCase):
    def test_a_step_inside_a_for_each_step_gets_its_own_tools_without_a_tools_step(self):
        from routes.retrieve import _enabled_builtin_tools

        types = {"FE": "FOR_EACH", "Ans": "QUERY_ANALYZER", "Other": "QUERY_ANALYZER", "After": "RESPONSE_GENERATOR"}
        configs = {"FE": {"steps": ["Ans"]}, "Ans": {"tools": ["web_search"]}, "Other": {"tools": ["fs_write"]}}
        self.assertEqual(_enabled_builtin_tools(types, configs), ["web_search"])


class AnswerAfterForEachTest(unittest.IsolatedAsyncioTestCase):
    async def test_the_answer_binds_no_tool_an_inner_step_listed_when_there_is_no_tools_step(self):
        from routes.retrieve import _enabled_builtin_tools, _tools_step_tools

        searching = {**_ANS, "tools": ["web_search"]}
        _, _, configs, types = _graph(_fe(), inner=(("Ans", searching),))
        self.assertEqual(_enabled_builtin_tools(types, configs), ["web_search"])
        self.assertEqual(_tools_step_tools(types, configs), [])

        vendors = _Vendors(searches=1)
        result = await _run(_fe(), vendors, inner=(("Ans", searching),), builtin=["web_search"], answer_tools=[])

        self.assertTrue(any(names == ["web_search"] for step, names in vendors.bound if step == "ANS"))
        self.assertEqual([names for step, names in vendors.bound if step == "AFTER"], [[]])
        self.assertEqual(result["generated_response"], "AFTER gpt-run")


class _FakeDBOS:
    """DBOS as the durable path sees it: an LLM step takes the next step id when
    called (or the id it reserved) and is memoized by that id; a recovered run
    executes from the top again and replays the records in step-id order."""

    def __init__(self):
        self.records, self.next_id = {}, 0

    def restart(self):
        self.next_id = 0

    def _take(self):
        self.next_id += 1
        return self.next_id

    async def _run(self, step_id, fn, args, kwargs):
        await asyncio.sleep(0)  # the record lookup is a database read
        if step_id in self.records:
            return self.records[step_id]
        self.records[step_id] = out = await fn(*args, **kwargs)
        return out

    def step(self, fn):
        async def wrapper(*args, **kwargs):
            return await self._run(self._take(), fn, args, kwargs)
        return wrapper

    def reserve_step(self):
        dbos, step_id = self, self._take()

        class _Reservation:
            async def run_async(self, options, fn, *args, **kwargs):
                return await dbos._run(step_id, fn, args, kwargs)

        return _Reservation()


class DurableRecoveryTest(unittest.IsolatedAsyncioTestCase):
    def tearDown(self):
        parallel.release("wf")

    async def test_a_recovered_run_calls_only_the_unfinished_branch(self):
        # First run: branch 1's answer is slow, so the other branches' second
        # calls take step ids before branch 1's; then branch 1's second call
        # crashes the worker. On recovery every recorded call replays at once,
        # in a different order: without reserved ids branch 1's summary would
        # replay another branch's.
        dbos = _FakeDBOS()
        vendors = _Vendors(delays={("ANS", "gpt-a"): 0.2}, crash_once=("SUM", "gpt-a"))
        fe = {**_fe(), "steps": ["Ans", "Sum"]}
        workflow, limit, configs, _ = _graph(fe, inner=(("Ans", _ANS), ("Sum", _SUM)))
        graph = workflow.compile()
        with patch.object(llm_node_module, "_build_llm_and_structured", side_effect=vendors.build), \
                patch.object(llm_node_module, "resolve_credentials", return_value={}), \
                patch.object(llm_node_module, "_dbos_active", return_value=True), \
                patch.object(llm_node_module, "_durable_llm_invoke", dbos.step(llm_node_module._llm_invoke_step)), \
                patch.object(parallel, "_workflow_id", return_value="wf"), \
                patch.object(parallel, "_reserve_step", side_effect=dbos.reserve_step):
            with self.assertRaises(_Crash):
                await graph.ainvoke(_state(configs), config={"recursion_limit": limit})
            first = len(vendors.calls)
            dbos.restart()
            result = await graph.ainvoke(_state(configs), config={"recursion_limit": limit})
        recovered = vendors.calls[first:]

        self.assertEqual([(step, model) for step, _, model, _ in recovered], [("SUM", "gpt-a"), ("AFTER", "gpt-run")])
        self.assertEqual(recovered[0][3], "Sum up: ANS gpt-a")
        self.assertEqual([a["result"] for a in result["scratch"]["answers"]], ["SUM gpt-a", "SUM grok-b", "SUM claude-c"])


if __name__ == "__main__":
    unittest.main()
