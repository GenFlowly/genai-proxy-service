"""
Parallel step (fan-out and join): a real compiled graph
  Parallel{ branch 1: A1 → A2 · branch 2: B } → After
with only the vendor call stubbed (and, for durable recovery, DBOS faked).

Run with `python -m unittest tests.test_parallel`.
"""
import asyncio
import json
import unittest
from unittest.mock import patch

from langchain_core.messages import AIMessage
from langgraph.checkpoint.memory import MemorySaver

import graph.nodes.llm_node as llm_node_module
from activity.recorder import ActivityRecorder
from graph import parallel
from graph.dynamic_graph import _build_workflow


class _Crash(BaseException):
    """Stands in for the worker dying: not an Exception, so no branch catches it."""


# How long a step waits to see another one start before it gives up.
_WAIT_S = 10.0


class _Steps:
    """Each step answers with its name after `delays[name]` seconds; `waits`
    maps a step to a step it waits to see start (up to _WAIT_S) before it ends,
    `fail` names steps that raise, `crash_once` a step that kills the run the
    first time."""

    def __init__(self, delays=None, waits=None, fail=(), crash_once=None):
        self.delays, self.waits = delays or {}, waits or {}
        self.fail, self.crash_once = set(fail), crash_once
        self.calls = []
        self.log = []  # ("start" | "end", name), in the order they happened
        self.stuck = []  # (step, the step it waited for in vain)
        self._started = {}  # name -> asyncio.Event

    def started(self, name) -> asyncio.Event:
        return self._started.setdefault(name, asyncio.Event())

    def build(self, *args, **kwargs):
        steps = self

        class _LLM:
            async def ainvoke(self, messages):
                # The answering step's system prompt is the persona, not its id.
                name = str(messages[0].content)
                name = name if name in ("A1", "A2", "B", "B1", "B2") else "After"
                steps.calls.append((name, str(messages[-1].content)))
                steps.log.append(("start", name))
                steps.started(name).set()
                awaited = steps.waits.get(name)
                if awaited:
                    try:
                        await asyncio.wait_for(steps.started(awaited).wait(), _WAIT_S)
                    except asyncio.TimeoutError:
                        steps.stuck.append((name, awaited))
                await asyncio.sleep(steps.delays.get(name, 0))
                steps.log.append(("end", name))
                if name in steps.fail:
                    raise RuntimeError(f"{name} vendor down")
                if name == steps.crash_once:
                    steps.crash_once = None
                    raise _Crash()
                msg = AIMessage(content=f"{name} result")
                msg.usage_metadata = {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2}
                return msg

        return _LLM(), None


def _graph(branch_two=("B",)):
    """Parallel{ A1 → A2 · branch_two } → After; A2 writes facts, branch two's last step summary."""
    def step(node_id, key, template="{original_query}"):
        return {"nodeId": node_id, "nodeType": "GENERATION", "config": {}}, {
            "system_prompt": node_id, "output_key": key, "input_template": template,
            "include_conversation_history": False}

    steps = [step("A1", "draft"), step("A2", "facts", "{draft}")]
    for i, node_id in enumerate(branch_two):
        last = i == len(branch_two) - 1
        steps.append(step(node_id, "summary" if last else f"{node_id.lower()}_out",
                          f"{{{branch_two[i - 1].lower()}_out}}" if i else "{original_query}"))
    steps.append(step("After", "generated_response", "facts={facts} summary={summary}"))
    par = {"nodeId": "P", "nodeType": "PARALLEL",
           "config": json.dumps({"branches": [["A1", "A2"], list(branch_two)], "join": ["facts", "summary"]})}
    nodes = [par] + [n for n, _ in steps]
    record = {"graphId": "GR", "entryPoint": "P", "maxIterations": 5,
              "edges": json.dumps({"edges": [{"from": "P", "to": "After"}, {"from": "After", "to": "__end__"}]})}
    workflow, limit = _build_workflow(record, nodes)
    configs = {n["nodeId"]: c for n, c in steps}
    configs["P"] = json.loads(par["config"])
    types = {n["nodeId"]: n["nodeType"] for n in nodes}
    return workflow, limit, configs, types


def _state(configs):
    return {"customer_id": "c", "llm_provider": "openai", "llm_model": "m", "llm_credentials": {},
            "original_query": "q", "conversation_history": [], "node_configs": configs, "scratch": {},
            "trace": [], "usage": {}}


def _patched(steps):
    return (patch.object(llm_node_module, "_build_llm_and_structured", side_effect=steps.build),
            patch.object(llm_node_module, "credentials_for", return_value={}))


class ParallelTest(unittest.IsolatedAsyncioTestCase):
    async def _run(self, steps, checkpointer=None, config=None):
        workflow, limit, configs, types = _graph()
        graph = workflow.compile(checkpointer=checkpointer)
        a, b = _patched(steps)
        with a, b:
            return await graph.ainvoke(_state(configs), config={"recursion_limit": limit, **(config or {})})

    async def test_branches_run_at_the_same_time(self):
        # A1 can't end before B starts, and B can't end before A2 starts. Both
        # happen only when the branches run side by side and B holds up only
        # its own branch. One branch after the other, or one step of each at a
        # time, leaves a step waiting in vain. No wall-clock limit, so a busy
        # machine can't fail it.
        steps = _Steps(waits={"A1": "B", "B": "A2"})
        await self._run(steps)
        self.assertEqual(steps.stuck, [], steps.log)
        at = steps.log.index
        self.assertLess(at(("start", "B")), at(("end", "A1")), steps.log)
        self.assertLess(at(("start", "A2")), at(("end", "B")), steps.log)  # B holds up only its own branch
        self.assertEqual([c[0] for c in steps.calls][-1], "After")

    async def test_the_step_after_the_join_sees_every_branchs_keys(self):
        steps = _Steps()
        result = await self._run(steps)

        after_input = [inp for name, inp in steps.calls if name == "After"]
        self.assertEqual(after_input, ["facts=A2 result summary=B result"])
        self.assertEqual(result["scratch"][parallel.result_key("P")], {"failed": {}, "missing": []})
        self.assertEqual(result["generated_response"], "After result")

    async def test_a_failed_branch_is_recorded_and_the_join_still_runs(self):
        steps = _Steps(fail={"A1"})
        result = await self._run(steps)

        self.assertNotIn("A2", [c[0] for c in steps.calls])  # the rest of a failed branch is skipped
        joined = result["scratch"][parallel.result_key("P")]
        self.assertEqual(list(joined["failed"]), [1])
        self.assertIn("A1 vendor down", joined["failed"][1])
        self.assertEqual(joined["missing"], ["facts"])
        self.assertEqual(result["scratch"]["summary"], "B result")
        self.assertEqual(result["generated_response"], "After result")

    async def test_a_crash_resumes_from_the_checkpoint_without_rerunning_a_finished_branch(self):
        saver = MemorySaver()
        config = {"configurable": {"thread_id": "t1"}}
        steps = _Steps(delays={"B": 0.2}, crash_once="B")
        workflow, limit, configs, types = _graph()
        graph = workflow.compile(checkpointer=saver)
        recorder = ActivityRecorder(node_type_map=types, node_name_map={}, streaming_nodes=set(),
                                    branches=parallel.branch_map(configs, types))
        events = []
        a, b = _patched(steps)
        with a, b:
            with self.assertRaises(_Crash):
                await graph.ainvoke(_state(configs), config={"recursion_limit": limit, **config})
            first = [c[0] for c in steps.calls]
            async for event in graph.astream_events(None, config={"recursion_limit": limit, **config}, version="v2"):
                events.extend(recorder.observe(event))
        resumed = [c[0] for c in steps.calls][len(first):]
        result = (await graph.aget_state(config)).values

        self.assertEqual(sorted(first), ["A1", "A2", "B"])
        self.assertEqual(resumed, ["B", "After"])
        self.assertEqual(result["generated_response"], "After result")
        self.assertEqual([(e["type"], e["node"]) for e in events if e["type"] in ("step.start", "step.end")],
                         [("step.start", "B"), ("step.end", "B"), ("step.start", "After"), ("step.end", "After")])

    async def test_activity_names_the_branch_of_every_step_inside_it(self):
        workflow, limit, configs, types = _graph()
        recorder = ActivityRecorder(node_type_map=types, node_name_map={}, streaming_nodes=set(),
                                    branches=parallel.branch_map(configs, types))
        events = []
        steps = _Steps(fail={"B"})
        a, b = _patched(steps)
        with a, b:
            async for event in workflow.compile().astream_events(_state(configs), config={"recursion_limit": limit}, version="v2"):
                events.extend(recorder.observe(event))

        starts = {e["node"]: e for e in events if e["type"] == "step.start"}
        self.assertEqual(set(starts), {"A1", "A2", "B", "After"})  # no Parallel or join step
        self.assertEqual((starts["A1"]["parallel"], starts["A1"]["branch"]), ("P", 1))
        self.assertEqual((starts["A2"]["parallel"], starts["A2"]["branch"]), ("P", 1))
        self.assertEqual((starts["B"]["parallel"], starts["B"]["branch"]), ("P", 2))
        self.assertNotIn("branch", starts["After"])
        b_end = next(e for e in events if e["type"] == "step.end" and e["node"] == "B")
        self.assertEqual(b_end["branch"], 2)
        self.assertEqual(b_end["error"], "The provider returned an error (openai): B vendor down")
        self.assertEqual(b_end["error_code"], "TURN_PROVIDER_ERROR")
        self.assertEqual(b_end["error_params"], {"provider": "openai"})
        self.assertEqual(b_end["error_detail"], "B vendor down")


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

    async def test_a_recovered_run_replays_each_branch_its_own_responses(self):
        # First run: A1 is slow, so branch two's calls take the step ids
        # before A2's; then A2's call crashes the worker. On recovery every
        # recorded call replays at once and A2 calls before B2 would: without
        # reserved ids A2 would replay B2's response.
        dbos = _FakeDBOS()
        steps = _Steps(delays={"A1": 0.2}, crash_once="A2")
        workflow, limit, configs, _ = _graph(branch_two=("B1", "B2"))
        graph = workflow.compile()
        with patch.object(llm_node_module, "_build_llm_and_structured", side_effect=steps.build), \
                patch.object(llm_node_module, "resolve_credentials", return_value={}), \
                patch.object(llm_node_module, "_dbos_active", return_value=True), \
                patch.object(llm_node_module, "_durable_llm_invoke", dbos.step(llm_node_module._llm_invoke_step)), \
                patch.object(parallel, "_workflow_id", return_value="wf"), \
                patch.object(parallel, "_reserve_step", side_effect=dbos.reserve_step):
            with self.assertRaises(_Crash):
                await graph.ainvoke(_state(configs), config={"recursion_limit": limit})
            first = [c[0] for c in steps.calls]
            dbos.restart()
            result = await graph.ainvoke(_state(configs), config={"recursion_limit": limit})
        recovered = steps.calls[len(first):]

        self.assertEqual(sorted(first), ["A1", "A2", "B1", "B2"])
        self.assertEqual([name for name, _ in recovered], ["A2", "After"])  # only what never finished
        self.assertEqual(recovered[0][1], "A1 result")
        self.assertEqual(recovered[1][1], "facts=A2 result summary=B2 result")
        self.assertEqual(result["generated_response"], "After result")


if __name__ == "__main__":
    unittest.main()
