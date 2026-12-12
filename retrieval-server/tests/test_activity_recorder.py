"""
Unit tests for activity.recorder: LangGraph events → the activity log.

Run with `python -m unittest tests.test_activity_recorder`.

The golden tests replay the scripted turns in tests/activity_scenarios.py and
compare the result with tests/fixtures/activity/*.json, the files the client
reducers are tested against. Set REGENERATE_ACTIVITY_FIXTURES=1 to rewrite
them after a deliberate contract change.
"""
import json
import os
import unittest

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage

from activity import ActivityRecorder
from activity.recorder import _llm_payload, _memory_payload, attach_step_order, planned_steps, step_order
from activity.schema import TURN_COMPLETED, validate
from graph import messages
from graph.nodes.llm_node import COMPACTION_SYSTEM
from graph.route import result_key
from tests import activity_scenarios as sc


class GoldenLogTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("REGENERATE_ACTIVITY_FIXTURES") == "1":
            sc.write_all()

    def test_every_scenario_matches_its_fixture(self):
        for scenario in sc.SCENARIOS:
            with self.subTest(scenario=scenario.name):
                path = sc.FIXTURE_DIR / f"{scenario.name}.json"
                self.assertTrue(path.exists(), f"missing fixture {path.name}; regenerate")
                self.assertEqual(json.loads(path.read_text()), json.loads(json.dumps(sc.fixture(scenario))))

    def test_every_fixture_event_honors_the_contract(self):
        for path in sorted(sc.FIXTURE_DIR.glob("*.json")):
            for event in json.loads(path.read_text())["events"]:
                with self.subTest(fixture=path.name, type=event.get("type")):
                    validate(event)

    def test_the_completed_turn_matches_the_design_numbers(self):
        events = sc.run(sc.SCENARIOS[0])
        self.assertEqual(events[-1], {"v": 2, "at": 22000, "type": "turn.end", "duration_ms": 22000,
                                      "outcome": "completed", "cited": [1, 3, 12, 21, 26, 27]})
        tools = [e for e in events if e["type"] == "step.end" and e["kind"] == "tools"]
        calls = [c for t in tools for c in t["calls"]]
        self.assertEqual(len(calls), 6)
        self.assertEqual(sum(len(c["sources"]) for c in calls), 31)
        memory = next(e for e in events if e["type"] == "step.end" and e["kind"] == "memory")
        self.assertEqual(memory["counts"], {"core": 14, "recalled": 2})


def _recorder(clock=None, **kwargs):
    clock = clock or sc.FakeClock()
    kwargs = {"node_type_map": sc.NODE_TYPES, "node_name_map": sc.NODE_NAMES, **kwargs}
    return ActivityRecorder(streaming_nodes=sc.STREAMING, started_at=clock.t, clock=clock, **kwargs), clock


def _types(events):
    return [e["type"] for e in events]


class StepCorrelationTests(unittest.TestCase):
    def test_a_node_that_runs_twice_becomes_two_steps(self):
        rec, _ = _recorder()
        out = []
        for ev in (sc.start(sc.AGENT, "r1"), sc.end(sc.AGENT, "r1", {"generated_response": "x", "tool_calls": [{"id": "1", "name": "t"}]}),
                   sc.start(sc.AGENT, "r2"), sc.end(sc.AGENT, "r2", {"generated_response": "done"})):
            out += rec.observe(ev)
        ids = [e["id"] for e in out if e["type"] == "step.end"]
        self.assertEqual(ids, [f"{sc.AGENT}:1", f"{sc.AGENT}:2"])

    def test_events_without_run_ids_correlate_by_node(self):
        rec, _ = _recorder()
        start = {"event": "on_chain_start", "name": sc.MEMORY, "metadata": {"langgraph_node": sc.MEMORY}}
        end = {"event": "on_chain_end", "name": sc.MEMORY, "metadata": {"langgraph_node": sc.MEMORY}, "data": {"output": {}}}
        out = rec.observe(start) + rec.observe(end)
        self.assertEqual(_types(out), ["turn.start", "step.start", "step.end"])
        self.assertEqual(out[-1]["counts"], {"core": 0, "recalled": 0})

    def test_parallel_runs_of_one_node_end_by_run_id(self):
        rec, clock = _recorder()
        rec.observe(sc.start(sc.AGENT, "x"))
        clock.t += 1
        rec.observe(sc.start(sc.AGENT, "y"))
        clock.t += 1
        first_end = rec.observe(sc.end(sc.AGENT, "x", {"generated_response": "a"}))[0]
        self.assertEqual(first_end["id"], f"{sc.AGENT}:1")
        self.assertEqual(first_end["duration_ms"], 2000)

    def test_inner_chains_of_a_node_are_not_steps(self):
        rec, _ = _recorder()
        inner = {"event": "on_chain_start", "name": "RunnableSequence", "metadata": {"langgraph_node": sc.AGENT}}
        self.assertEqual(_types(rec.observe(inner)), ["turn.start"])

    def test_a_subagents_graph_events_are_ignored(self):
        rec, _ = _recorder()
        rec.observe(sc.start(sc.TOOLS, "t"))
        nested = [sc.start("subagent_generator", "c", nested=True),
                  sc.stream("subagent_generator", "hi", nested=True),
                  sc.call_done(sc.TOOLS, {"name": "web_search", "mode": "run"}, nested=True),
                  sc.end("subagent_generator", "c", {"generated_response": "r"}, nested=True)]
        for ev in nested:
            self.assertEqual(rec.observe(ev), [])


class LlmStepTests(unittest.TestCase):
    def test_reasoning_and_calls_are_surfaced_for_a_tool_round(self):
        payload = _llm_payload({"generated_response": "  I'll search the latest.  ",
                                "tool_calls": [{"id": "c1", "name": "web_search", "args": {"query": "MGM"}}]},
                               structured=False)
        self.assertEqual(payload["outcome"], "tool_calls")
        self.assertEqual(payload["reasoning"], "I'll search the latest.")
        self.assertEqual(payload["tool_calls"], [{"id": "c1", "name": "web_search", "args": {"query": "MGM"}}])

    def test_no_reasoning_key_when_the_model_wrote_no_text(self):
        payload = _llm_payload({"generated_response": "", "tool_calls": [{"id": "c1", "name": "t"}]}, structured=False)
        self.assertNotIn("reasoning", payload)

    def test_every_call_of_a_round_is_kept_in_order(self):
        calls = [{"id": f"c{i}", "name": "web_search", "args": {"query": f"q{i}"}} for i in range(3)]
        payload = _llm_payload({"tool_calls": calls}, structured=False)
        self.assertEqual([c["id"] for c in payload["tool_calls"]], ["c0", "c1", "c2"])

    def test_a_step_s_audited_values_reach_its_end(self):
        audit = {"atomic_claims": [{"id": "c1", "answer": {"vendor": "xai", "model": "grok-4.3"}, "claim": "324 m."}]}
        payload = _llm_payload({"scratch": {"atomic_claims": []},
                                "trace": [{"node": "QUERY_ANALYZER", "prompt": "p", "audit": audit}]},
                               structured=False)
        self.assertEqual(payload["audit"], audit)
        self.assertNotIn("audit", _llm_payload({"generated_response": "Hi"}, structured=False))

    def test_a_failed_step_s_trace_entry_reaches_its_end_with_its_code(self):
        failure = {"node": "B", "error": "The provider returned an error (openai): down", "error_code": "TURN_PROVIDER_ERROR",
                   "error_params": {"provider": "openai"}, "error_detail": "down"}
        payload = _llm_payload({"trace": [failure]}, structured=False)
        self.assertEqual({k: payload[k] for k in ("error", "error_code", "error_params", "error_detail")},
                         {k: failure[k] for k in ("error", "error_code", "error_params", "error_detail")})
        self.assertNotIn("error_code", _llm_payload({"generated_response": "Hi"}, structured=False))

    def test_an_answer_and_a_structured_answer(self):
        self.assertEqual(_llm_payload({"generated_response": "Hi"}, structured=False)["outcome"], "answer")
        self.assertEqual(_llm_payload({"generated_response": "{}"}, structured=True)["outcome"], "structured")

    def test_an_intermediate_node_reports_what_it_produced(self):
        payload = _llm_payload({"query_intent": "factual", "needs_rewrite": False}, structured=False)
        self.assertEqual(payload["outcome"], "output")
        self.assertEqual(payload["summary"], "Intent: factual (needs rewrite: no)")

    def test_nothing_produced_is_empty(self):
        self.assertEqual(_llm_payload({"usage": {"input_tokens": 3}, "trace": []}, structured=False)["outcome"], "empty")

    def test_developer_excerpts_skip_text_the_log_already_has(self):
        answer = _llm_payload({"generated_response": "Hi", "trace": sc.trace("prompt", "Hi")}, structured=False)
        self.assertEqual(answer["developer"], {"prompt_excerpt": "prompt"})
        tool_round = _llm_payload({"generated_response": "why", "tool_calls": [{"id": "1", "name": "t"}],
                                   "trace": sc.trace("prompt", "why")}, structured=False)
        self.assertNotIn("response_excerpt", tool_round["developer"])
        other = _llm_payload({"query_intent": "x", "trace": sc.trace("p", "raw output")}, structured=False)
        self.assertEqual(other["developer"]["response_excerpt"], "raw output")

    def test_a_step_whose_text_does_not_stream_reports_it(self):
        draft = _llm_payload({"generated_response": "Draft", "trace": sc.trace("p", "Draft")},
                             structured=False, answer_streams=False)
        self.assertEqual(draft["outcome"], "answer")
        self.assertEqual(draft["developer"], {"prompt_excerpt": "p", "response_excerpt": "Draft"})

    def test_a_long_output_is_cut_and_says_how_long_it_was(self):
        long = "x" * 1600
        cut = _llm_payload({"query_intent": "x", "trace": sc.trace("p", long)}, structured=False)
        self.assertEqual(len(cut["developer"]["response_excerpt"]), 1500)
        self.assertEqual(cut["developer"]["response_chars"], 1600)
        whole = _llm_payload({"generated_response": long, "trace": sc.trace("p", long[:1500])},
                             structured=False, answer_streams=False, test_run=True)
        self.assertEqual(whole["developer"]["response_excerpt"], long)
        self.assertNotIn("response_chars", whole["developer"])

    def test_a_test_run_reports_what_the_step_wrote_not_its_cut_trace(self):
        value = {"answer": "y" * 2000, "claims": [{"claim": "c", "kind": "date"}]}
        output = {"scratch": {**value, "compaction": {"summary": "s", "upto": 3}}, "usage": {"input_tokens": 1},
                  "rounds": {"r": 1}, "trace": sc.trace("p", json.dumps(value)[:1500])}
        payload = _llm_payload(output, structured=False, test_run=True)
        self.assertEqual(json.loads(payload["developer"]["response_excerpt"]), value)
        self.assertEqual(len(_llm_payload(output, structured=False)["developer"]["response_excerpt"]), 1500)

    def test_a_test_run_reports_a_text_step_saved_under_a_name_as_text(self):
        facts = "z" * 2000
        output = {"scratch": {"facts": facts}, "trace": sc.trace("p", facts[:1500])}
        self.assertEqual(_llm_payload(output, structured=False, test_run=True)["developer"]["response_excerpt"], facts)
        one_field = {"scratch": {"verdict": "ok"}, "trace": sc.trace("p", '{"verdict": "ok"}')}
        self.assertEqual(_llm_payload(one_field, structured=False, test_run=True)["developer"]["response_excerpt"],
                         '{"verdict": "ok"}')

    def test_a_test_run_keeps_each_step_s_whole_output(self):
        answer = "y" * 4000
        output = {"scratch": {"answer": answer}, "trace": sc.trace("p", json.dumps({"answer": answer})[:1500])}
        for test_run, chars in ((False, 1500), (True, len(json.dumps({"answer": answer})))):
            rec, _ = _recorder(test_run=test_run)
            rec.observe(sc.start(sc.BRANCH_STEP, "a"))
            end = rec.observe(sc.end(sc.BRANCH_STEP, "a", output))[0]
            self.assertEqual(len(end["developer"]["response_excerpt"]), chars)

    def test_first_token_is_reported_once_per_step(self):
        rec, clock = _recorder()
        rec.observe(sc.start(sc.AGENT, "a"))
        clock.t += 0.5
        first = rec.observe(sc.stream(sc.AGENT, "Hello"))
        clock.t += 0.5
        again = rec.observe(sc.stream(sc.AGENT, " world"))
        self.assertEqual(first[0]["type"], "step.progress")
        self.assertEqual(first[0]["first_token_ms"], 500)
        self.assertEqual(again, [])
        end = rec.observe(sc.end(sc.AGENT, "a", {"generated_response": "Hello world"}))[0]
        self.assertEqual(end["first_token_ms"], 500)

    def test_tool_call_argument_deltas_are_not_a_first_token(self):
        rec, _ = _recorder()
        rec.observe(sc.start(sc.AGENT, "a"))
        delta = sc.stream(sc.AGENT, "")
        delta["data"]["chunk"].content = [{"type": "tool_use", "input": "{\"q\""}]
        self.assertEqual(_types(rec.observe(delta)), ["step.calling"])

    def test_the_first_tool_call_chunk_is_reported_once_per_step(self):
        rec, clock = _recorder()
        rec.observe(sc.start(sc.AGENT, "a"))
        clock.t += 0.4
        rec.observe(sc.stream(sc.AGENT, "Let me look that up."))
        clock.t += 0.3
        calling = rec.observe(sc.calling(sc.AGENT))
        self.assertEqual(calling, [{"v": 2, "at": 700, "type": "step.calling", "id": "NODAGENT001:1"}])
        self.assertEqual(rec.observe(sc.calling(sc.AGENT)), [])
        rec.observe(sc.end(sc.AGENT, "a", {"generated_response": "", "tool_calls": [sc.R1[0]]}))
        rec.observe(sc.start(sc.AGENT, "b"))
        self.assertEqual(_types(rec.observe(sc.calling(sc.AGENT))), ["step.calling"])

    def test_more_text_than_a_preamble_is_reported_once_as_writing(self):
        rec, clock = _recorder()
        rec.observe(sc.start(sc.AGENT, "a"))
        clock.t += 0.5
        self.assertEqual(_types(rec.observe(sc.stream(sc.AGENT, "x" * 240))), ["step.progress"])
        clock.t += 0.5
        self.assertEqual(rec.observe(sc.stream(sc.AGENT, "y")), [{"v": 2, "at": 1000, "type": "step.writing",
                                                                 "id": "NODAGENT001:1"}])
        self.assertEqual(rec.observe(sc.stream(sc.AGENT, "z" * 500)), [])

    def test_a_preamble_followed_by_a_tool_call_is_never_writing(self):
        rec, _ = _recorder()
        rec.observe(sc.start(sc.AGENT, "a"))
        rec.observe(sc.stream(sc.AGENT, "Let me look that up."))
        rec.observe(sc.calling(sc.AGENT))
        self.assertEqual(rec.observe(sc.stream(sc.AGENT, "x" * 500)), [])

    def test_structured_output_and_other_nodes_never_report_writing(self):
        rec, _ = _recorder(structured_output=True)
        rec.observe(sc.start(sc.AGENT, "a"))
        self.assertNotIn("step.writing", _types(rec.observe(sc.stream(sc.AGENT, "x" * 500))))
        rec, _ = _recorder()
        rec.observe(sc.start("NODANALYZER", "q"))
        self.assertEqual(rec.observe(sc.stream("NODANALYZER", "x" * 500)), [])

    def test_a_subagents_tool_calls_and_non_streaming_nodes_report_no_calling(self):
        rec, _ = _recorder(structured_output=False)
        rec.observe(sc.start(sc.TOOLS, "t"))
        self.assertEqual(rec.observe(sc.calling("subagent_generator", nested=True)), [])
        rec.observe(sc.start("NODANALYZER", "q"))
        self.assertEqual(rec.observe(sc.calling("NODANALYZER")), [])

    def test_structured_output_never_reports_a_first_token(self):
        rec, _ = _recorder(structured_output=True)
        rec.observe(sc.start(sc.AGENT, "a"))
        self.assertNotIn("step.progress", _types(rec.observe(sc.stream(sc.AGENT, "{\"a\""))))

    def test_non_streaming_nodes_never_report_a_first_token(self):
        rec, _ = _recorder()
        rec.observe(sc.start("NODANALYZER", "q"))
        self.assertEqual(rec.observe(sc.stream("NODANALYZER", "factual")), [])


class MemoryStepTests(unittest.TestCase):
    def test_distinguishes_core_and_recalled(self):
        payload = _memory_payload(sc.memory_output(["Core fact A.", "Core fact B."], ["Recalled fact."]))
        self.assertEqual(payload["counts"], {"core": 2, "recalled": 1})
        self.assertEqual(payload["memories"], {"core": ["Core fact A.", "Core fact B."], "recalled": ["Recalled fact."]})

    def test_nothing_is_capped_or_truncated(self):
        long = "L" * 300
        core = [f"Core fact {i}. {long}" for i in range(8)]
        payload = _memory_payload(sc.memory_output(core, [f"Recalled fact. {long}"]))
        self.assertEqual(payload["memories"]["core"], core)
        self.assertEqual(payload["memories"]["recalled"], [f"Recalled fact. {long}"])

    def test_falls_back_to_line_count_without_stats(self):
        payload = _memory_payload({"memories_block": "## What you know\nintro:\n- Core fact A."})
        self.assertEqual(payload["counts"], {"core": 1, "recalled": 0})
        self.assertEqual(payload["memories"]["core"], ["Core fact A."])

    def test_nothing_to_inject_reads_as_zero_memories(self):
        self.assertEqual(_memory_payload({}), {"counts": {"core": 0, "recalled": 0},
                                               "memories": {"core": [], "recalled": []}})


class ToolsStepTests(unittest.TestCase):
    def test_a_finished_call_becomes_a_live_step_call(self):
        rec, _ = _recorder()
        rec.observe(sc.start(sc.TOOLS, "t"))
        out = rec.observe(sc.call_done(sc.TOOLS, {"id": "c", "seq": 1, "name": "web_search", "mode": "run",
                                                  "duration_ms": 900, "result_count": 4, "error": None,
                                                  "secret": "never forwarded"}))
        self.assertEqual(out[0]["type"], "step.call")
        self.assertEqual(out[0]["call"], {"id": "c", "seq": 1, "name": "web_search", "mode": "run",
                                          "duration_ms": 900, "result_count": 4})

    def test_a_call_report_outside_a_tools_step_is_dropped(self):
        rec, _ = _recorder()
        rec.begin()
        self.assertEqual(rec.observe(sc.call_done(sc.TOOLS, {"name": "web_search", "mode": "run"})), [])

    def test_a_malformed_call_report_is_dropped(self):
        rec, _ = _recorder()
        rec.observe(sc.start(sc.TOOLS, "t"))
        self.assertEqual(rec.observe(sc.call_done(sc.TOOLS, {"name": "web_search", "mode": "bogus"})), [])
        self.assertEqual(rec.observe(sc.call_done(sc.TOOLS, "not a dict")), [])

    def test_budget_and_todos_come_from_the_trace_entry(self):
        rec, _ = _recorder()
        rec.observe(sc.start(sc.TOOLS, "t"))
        output = sc.tools_output([], {"used": 2, "max": 5})
        output["trace"][0]["todos"] = [{"content": "Search", "status": "completed"}]
        end = rec.observe(sc.end(sc.TOOLS, "t", output))[0]
        self.assertEqual(end["budget"], {"used": 2, "max": 5})
        self.assertEqual(end["todos"], [{"content": "Search", "status": "completed"}])
        self.assertEqual(end["calls"], [])


class LifecycleTests(unittest.TestCase):
    def test_pause_ends_open_steps_and_excludes_the_wait(self):
        rec, clock = _recorder()
        rec.observe(sc.start(sc.INPUT, "h1"))
        clock.t += 1
        paused = rec.pause()
        self.assertEqual(paused[0]["type"], "step.end")
        self.assertTrue(paused[0]["interrupted"])
        clock.t += 300  # the human takes five minutes
        rec.resume()
        rec.observe(sc.start(sc.INPUT, "h2"))
        clock.t += 1
        resumed_end = rec.observe(sc.end(sc.INPUT, "h2", {}))[0]
        self.assertEqual(resumed_end["id"], f"{sc.INPUT}:2")
        self.assertEqual(resumed_end["at"], 2000)
        self.assertEqual(rec.finish(TURN_COMPLETED)[0]["duration_ms"], 2000)

    def test_a_failed_turn_ends_open_steps_with_the_failure_s_code(self):
        rec, clock = _recorder()
        rec.observe(sc.start(sc.AGENT, "a1"))
        clock.t += 1
        error = messages.payload("STEP_OUTPUT_INVALID", {"path": "claims[0].stance"},
                                 "'maybe' is not one of ['agree', 'disagree']")
        ended = rec.fail(error)

        self.assertEqual(_types(ended), ["step.end"])
        validate(ended[0])
        self.assertEqual(ended[0]["error"], error["error"])
        self.assertEqual(ended[0]["error_code"], "STEP_OUTPUT_INVALID")
        self.assertEqual(ended[0]["error_params"], {"path": "claims[0].stance"})
        self.assertEqual(ended[0]["error_detail"], "'maybe' is not one of ['agree', 'disagree']")

    def test_a_failure_without_params_or_detail_carries_only_its_code(self):
        rec, _ = _recorder()
        rec.observe(sc.start(sc.AGENT, "a1"))
        ended = rec.fail(messages.payload("RUN_INPUT_TIMEOUT"))[0]
        self.assertEqual((ended["error"], ended["error_code"]), ("timed out waiting for input", "RUN_INPUT_TIMEOUT"))
        self.assertNotIn("error_params", ended)
        self.assertNotIn("error_detail", ended)

    def test_a_failed_for_each_branch_carries_its_code(self):
        rec, _ = _recorder()
        rec.observe(sc.start(sc.AGENT, "a1"))
        failure = messages.payload("TURN_RATE_LIMIT", {"provider": "xai"}, "slow down")
        record = {"branch": 2, "label": "xAI · grok-4.3", "status": "failed", "duration_ms": 40,
                  "error": failure["error"], "error_code": failure["code"], "error_params": failure["params"],
                  "error_detail": failure["detail"]}
        branch = rec.observe({"event": "on_custom_event", "name": "activity.branch", "run_id": "custom",
                              "metadata": {"langgraph_node": sc.AGENT}, "data": record})[0]

        validate(branch)
        self.assertEqual(branch["type"], "step.branch")
        self.assertEqual(branch["error"], "Rate limit or quota exceeded (xai): slow down")
        self.assertEqual((branch["error_code"], branch["error_params"], branch["error_detail"]),
                         ("TURN_RATE_LIMIT", {"provider": "xai"}, "slow down"))

    def test_finish_is_idempotent_and_closes_the_log(self):
        rec, _ = _recorder()
        self.assertEqual(_types(rec.finish(TURN_COMPLETED)), ["turn.start", "turn.end"])
        self.assertEqual(rec.finish(TURN_COMPLETED), [])
        self.assertEqual(rec.observe(sc.start(sc.AGENT, "late")), [])

    def test_cited_indices_ride_on_turn_end_sorted_and_unique(self):
        rec, _ = _recorder()
        rec.cite([5, 1, 5])
        self.assertEqual(rec.finish(TURN_COMPLETED)[-1]["cited"], [1, 5])

    def test_turn_end_has_no_cited_key_when_nothing_was_found(self):
        rec, _ = _recorder()
        self.assertNotIn("cited", rec.finish(TURN_COMPLETED)[-1])

    def test_turn_start_is_emitted_once(self):
        rec, _ = _recorder()
        self.assertEqual(_types(rec.observe(sc.start(sc.MEMORY, "m"))), ["turn.start", "step.start"])
        self.assertEqual(_types(rec.observe(sc.end(sc.MEMORY, "m", {}))), ["step.end"])


def _of(events, type_):
    return [e for e in events if e["type"] == type_]


def _feed(rec, clock, timeline):
    out = []
    for dt, event in timeline:
        clock.t += dt
        out += rec.observe(event)
    for event in out:
        validate(event)
    return out


class PlannedStepsTests(unittest.TestCase):
    GRAPH = {"entryPoint": "M", "edges": json.dumps({
        "edges": [{"from": "M", "to": "A"}, {"from": "T", "to": "A"}, {"from": "FE", "to": "P"},
                  {"from": "P", "to": "R"}, {"from": "Fix", "to": "__end__"}],
        "conditional_edges": [{"from": "A", "condition_type": "tool_route", "routes": {"builtin": "T", "none": "FE"}},
                              {"from": "R", "condition_type": "rules",
                               "routes": {"bad": "Fix", "ok": "__end__", "__default__": "Ask"}}]})}
    TYPES = {"M": "MEMORY", "A": "RESPONSE_GENERATOR", "T": "TOOL_EXECUTOR", "FE": "FOR_EACH", "X": "QUERY_ANALYZER",
             "Y": "GENERATION", "P": "PARALLEL", "B1": "QUERY_ANALYZER", "B2": "QUERY_ANALYZER", "R": "ROUTE",
             "Fix": "RESPONSE_GENERATOR", "Ask": "HUMAN_INPUT", "Unused": "QUERY_ANALYZER"}
    CONFIGS = {"FE": {"steps": ["X", "Y"]}, "P": {"branches": [["B1"], ["B2"]]}}

    def test_the_graph_is_walked_breadth_first_with_inner_steps_at_their_flow_step(self):
        self.assertEqual(step_order(self.GRAPH, self.CONFIGS),
                         ["M", "A", "T", "FE", "X", "Y", "P", "B1", "B2", "R", "Fix", "Ask"])

    def test_turn_start_lists_the_steps_people_see_once_each(self):
        configs = {k: dict(v) for k, v in self.CONFIGS.items()}
        attach_step_order(self.GRAPH, configs)
        names = {"M": "Memory", "A": "Agent", "X": "Extract", "Ask": "Ask the user"}
        expected = [{"node": "M", "name": "Memory", "kind": "memory"}, {"node": "A", "name": "Agent", "kind": "llm"},
                    {"node": "X", "name": "Extract", "kind": "llm"}, {"node": "Y", "name": "GENERATION", "kind": "llm"},
                    {"node": "B1", "name": "QUERY_ANALYZER", "kind": "llm"},
                    {"node": "B2", "name": "QUERY_ANALYZER", "kind": "llm"},
                    {"node": "Fix", "name": "RESPONSE_GENERATOR", "kind": "llm"},
                    {"node": "Ask", "name": "Ask the user", "kind": "input"}]
        self.assertEqual(planned_steps(configs, self.TYPES, names), expected)
        rec = ActivityRecorder(node_type_map=self.TYPES, node_name_map=names, node_configs=configs)
        start = rec.begin()[0]
        validate(start)
        self.assertEqual(start["steps"], expected)

    def test_without_the_graph_turn_start_has_no_steps(self):
        rec = ActivityRecorder(node_type_map=self.TYPES, node_configs=self.CONFIGS)
        self.assertEqual(rec.begin(), [{"v": 2, "at": 0, "type": "turn.start"}])
        self.assertIsNone(planned_steps({}, self.TYPES, {}))


class StepStartTests(unittest.TestCase):
    def test_a_step_start_says_its_node_type_contract_and_output_name(self):
        rec, _ = _recorder(node_configs=sc.NODE_CONFIGS)
        out = rec.observe(sc.start(sc.REVIEWER, "v")) + rec.observe(sc.start(sc.AGENT, "a"))
        reviewer, agent = _of(out, "step.start")
        self.assertEqual(reviewer["node_type"], "QUERY_ANALYZER")
        self.assertEqual(reviewer["fields"], [{"key": "verdict", "label": "verdict", "type": "choice",
                                               "choices": ["approved", "fixable"]},
                                              {"key": "issues", "label": "issues", "type": "text"}])
        self.assertNotIn("saves", reviewer)
        self.assertEqual((agent["node_type"], agent["saves"]), ("RESPONSE_GENERATOR", "generated_response"))
        self.assertNotIn("fields", agent)

    def test_a_contract_stored_as_json_is_normalized_with_nested_fields(self):
        rec, _ = _recorder(node_configs=sc.NODE_CONFIGS)
        [start] = _of(rec.observe(sc.branch_start(1)), "step.start")
        claims = start["fields"][1]
        self.assertEqual(start["fields"][0], {"key": "answer", "label": "Answer", "type": "text"})
        self.assertEqual((claims["key"], claims["label"], claims["type"]), ("claims", "claims", "list"))
        self.assertEqual(claims["fields"][1], {"key": "confidence", "label": "Confidence", "type": "choice",
                                               "choices": ["high", "medium", "low"]})
        self.assertNotIn("choices", claims)

    def test_a_non_llm_step_has_no_fields(self):
        rec, _ = _recorder(node_configs={sc.MEMORY: {"output": [{"key": "x", "type": "text"}]}})
        [start] = _of(rec.observe(sc.start(sc.MEMORY, "m")), "step.start")
        self.assertEqual(start["node_type"], "MEMORY")
        self.assertNotIn("fields", start)


class StepPromptTests(unittest.TestCase):
    MEMORY_OUT = sc.memory_output(["Core fact."], [])
    SYSTEM = f"{sc.PERSONA}\n\n{MEMORY_OUT['memories_block']}"

    def test_a_tool_loop_sends_its_prompt_once_and_its_first_end_drops_the_excerpt(self):
        rec, clock = _recorder()
        round_1 = sc.model_start(sc.AGENT, self.SYSTEM, sc.USER_PROMPT, sc.EARLIER_TURNS,
                                 (HumanMessage(content="This is round 1 of 4."),))
        round_2 = sc.model_start(sc.AGENT, self.SYSTEM, sc.USER_PROMPT, sc.EARLIER_TURNS, (
            AIMessage(content="", tool_calls=[{"id": "c1", "name": "web_search", "args": {}, "type": "tool_call"}]),
            ToolMessage(content="results", tool_call_id="c1"), HumanMessage(content="This is round 2 of 4.")))
        calls = {"generated_response": "", "tool_calls": [sc.R1[0]], "trace": sc.trace(sc.USER_PROMPT)}
        out = _feed(rec, clock, [
            (0, sc.start(sc.MEMORY, "m")), (0.1, sc.end(sc.MEMORY, "m", self.MEMORY_OUT)),
            (0, sc.start(sc.AGENT, "a1")), (0.2, round_1), (1, sc.end(sc.AGENT, "a1", calls)),
            (0, sc.start(sc.AGENT, "a2")), (0.2, round_2), (1, sc.end(sc.AGENT, "a2", calls))])
        self.assertEqual(_of(out, "step.prompt"), [{
            "v": 2, "at": 300, "type": "step.prompt", "id": "NODAGENT001:1", "prompt": sc.USER_PROMPT,
            "chars": len(sc.USER_PROMPT), "history": 2,
            "inputs": [{"key": "original_query", "from": "question"}, {"key": "memories", "from": "memory"}]}])
        first, second = [e for e in out if e["type"] == "step.end" and e["kind"] == "llm"]
        self.assertNotIn("developer", first)
        self.assertEqual(second["developer"], {"prompt_excerpt": sc.USER_PROMPT})

    def test_inputs_name_the_step_that_wrote_each_value(self):
        configs = {"NODREWRITE1": {"output_key": "rewritten_query"},
                   sc.AGENT: {"input_template": "{?context}Context: {context}\n{/context}Q: {query} on {current_date}"
                                                "\nNotes: {facts.short} {facts} {missing}\nPlan: {plan}"}}
        types = {**sc.NODE_TYPES, "NODREWRITE1": "QUERY_ANALYZER", "NODSEARCH01": "QUERY_ANALYZER",
                 "NODPLAN0001": "QUERY_ANALYZER"}
        names = {**sc.NODE_NAMES, "NODREWRITE1": "Rewrite", "NODSEARCH01": "Search", "NODPLAN0001": "Plan"}
        rec, clock = _recorder(node_configs=configs, node_type_map=types, node_name_map=names)
        out = _feed(rec, clock, [
            (0, sc.start("NODREWRITE1", "r")), (0, sc.end("NODREWRITE1", "r", {"rewritten_query": "better q"})),
            (0, sc.start("NODSEARCH01", "s")),
            (0, sc.end("NODSEARCH01", "s", {"ranked_results": [{"text": "x"}], "scratch": {"facts": {"short": "f"},
                                                                                         "compaction": {"x": 1}}})),
            (0, sc.start("NODPLAN0001", "p")), (0, sc.end("NODPLAN0001", "p", {"scratch": {"plan": "p"}})),
            (0, sc.start(sc.AGENT, "a")), (0, sc.model_start(sc.AGENT, sc.PERSONA, "rendered"))])
        self.assertEqual(_of(out, "step.prompt")[0]["inputs"], [
            {"key": "context", "from": "step", "node": "NODSEARCH01", "name": "Search"},
            {"key": "query", "from": "step", "node": "NODREWRITE1", "name": "Rewrite"},
            {"key": "plan", "from": "step", "node": "NODPLAN0001", "name": "Plan"}])

    def test_a_for_each_s_writes_belong_to_its_first_inner_step(self):
        rec, clock = _recorder(node_configs=sc.NODE_CONFIGS)
        out = _feed(rec, clock, [
            (0, sc.start(sc.FOR_EACH, "f")), (0, sc.branch_start(1)), (0, sc.branch_call(1)), (1, sc.branch_end(1)),
            (0, sc.end(sc.FOR_EACH, "f", {"scratch": {"answers": sc.FE_ANSWERS, "answer": "overwritten"}})),
            (0, sc.start(sc.REPORT, "r")), (0, sc.model_start(sc.REPORT, sc.PERSONA, "Question: ..."))])
        branch_prompt, report_prompt = _of(out, "step.prompt")
        self.assertEqual(branch_prompt["inputs"], [{"key": "original_query", "from": "question"},
                                                   {"key": "item.vendor", "from": "item"}])
        self.assertEqual(report_prompt["inputs"], [
            {"key": "original_query", "from": "question"},
            {"key": "answers", "from": "step", "node": sc.BRANCH_STEP, "name": "Answer + claims"}])

    def test_inputs_from_one_step_merge_into_its_first_key(self):
        rec, clock = _recorder(node_configs={sc.AGENT: {"input_template": "{verdict} {issues} {original_query}"}})
        out = _feed(rec, clock, [
            (0, sc.start(sc.REVIEWER, "v")), (0, sc.end(sc.REVIEWER, "v", {"scratch": {"verdict": "ok", "issues": "i"}})),
            (0, sc.start(sc.AGENT, "a")), (0, sc.model_start(sc.AGENT, sc.PERSONA, "ok i q"))])
        self.assertEqual(_of(out, "step.prompt")[0]["inputs"], [
            {"key": "verdict", "from": "step", "node": sc.REVIEWER, "name": "Reviewer"},
            {"key": "original_query", "from": "question"}])

    def test_two_for_each_items_with_the_same_prompt_each_get_one(self):
        rec, clock = _recorder(node_configs=sc.NODE_CONFIGS)
        same = [sc.model_start(sc.BRANCH_STEP, "s", sc.FE_Q, metadata=sc._branch_meta(sc.BRANCH_STEP, b),
                               parents=[f"b{b}"]) for b in (1, 2)]
        out = _feed(rec, clock, [(0, sc.branch_start(1)), (0, sc.branch_start(2)), (0, same[0]), (0, same[1])])
        self.assertEqual([e["id"] for e in _of(out, "step.prompt")], [f"{sc.BRANCH_STEP}:1", f"{sc.BRANCH_STEP}:2"])

    def test_a_multimodal_prompt_is_its_text(self):
        rec, clock = _recorder()
        content = [{"type": "text", "text": "What is in this picture?"},
                   {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}},
                   {"type": "text", "text": "[the PDF's text]"}]
        out = _feed(rec, clock, [(0, sc.start(sc.AGENT, "a")), (0, sc.model_start(sc.AGENT, sc.PERSONA, content))])
        self.assertEqual(_of(out, "step.prompt")[0]["prompt"], "What is in this picture?\n[the PDF's text]")

    def test_a_long_prompt_is_cut_and_says_how_long_it_was(self):
        rec, clock = _recorder()
        out = _feed(rec, clock, [(0, sc.start(sc.AGENT, "a")), (0, sc.model_start(sc.AGENT, sc.PERSONA, "p" * 4000))])
        prompt = _of(out, "step.prompt")[0]
        self.assertEqual((len(prompt["prompt"]), prompt["chars"]), (1500, 4000))

    def test_a_compaction_summary_call_is_not_the_step_s_prompt(self):
        rec, clock = _recorder()
        out = _feed(rec, clock, [
            (0, sc.start(sc.AGENT, "a")), (0, sc.model_start(sc.AGENT, COMPACTION_SYSTEM, "round 1: searched x")),
            (0, sc.model_start(sc.AGENT, sc.PERSONA, sc.USER_PROMPT)),
            (0, sc.model_start(sc.AGENT, sc.PERSONA, "Your reply was: ... fix it"))])
        self.assertEqual([e["prompt"] for e in _of(out, "step.prompt")], [sc.USER_PROMPT])

    def test_a_subagent_s_model_calls_send_nothing(self):
        rec, clock = _recorder()
        out = _feed(rec, clock, [
            (0, sc.start(sc.TOOLS, "t")),
            (0, sc.model_start("subagent_generator", "You are a subagent.", "child prompt", nested=True))])
        self.assertEqual(_of(out, "step.prompt"), [])
        end = rec.observe(sc.end(sc.TOOLS, "t", sc.tools_output([])))
        self.assertEqual(_types(end), ["step.end"])


class StepDetailTests(unittest.TestCase):
    def _run(self, timeline, **kwargs):
        rec, clock = _recorder(**kwargs)
        return _feed(rec, clock, timeline)

    def test_an_ended_step_s_whole_texts_follow_its_end(self):
        output = {"query_intent": "factual", "needs_rewrite": True, "trace": sc.trace("q", "raw")}
        out = self._run([(0, sc.start(sc.REVIEWER, "v")), (0, sc.model_start(sc.REVIEWER, "sys", "q")),
                         (1, sc.end(sc.REVIEWER, "v", output))])
        self.assertEqual(_types(out)[-2:], ["step.end", "step.detail"])
        self.assertEqual(out[-1], {"v": 2, "at": 1000, "type": "step.detail", "id": f"{sc.REVIEWER}:1",
                                   "system": "sys", "prompt": "q",
                                   "response": '{"query_intent": "factual", "needs_rewrite": true}'})

    def test_each_text_is_cut_at_its_cap_and_says_how_long_it_was(self):
        long = {"system": "s" * 60_000, "prompt": "p" * 120_000, "response": "r" * 150_000}
        output = {"scratch": {"notes": long["response"]}, "trace": sc.trace(long["prompt"][:1500], "r" * 1500)}
        out = self._run([(0, sc.start(sc.REVIEWER, "v")),
                         (0, sc.model_start(sc.REVIEWER, long["system"], long["prompt"])),
                         (0, sc.end(sc.REVIEWER, "v", output))])
        detail = out[-1]
        sizes = {k: len(v) if isinstance(v, str) else v for k, v in detail.items() if k not in ("v", "at", "type", "id")}
        self.assertEqual(sizes,
                         {"system": 50_000, "system_chars": 60_000, "prompt": 100_000, "prompt_chars": 120_000,
                          "response": 100_000, "response_chars": 150_000})

    def test_later_rounds_carry_only_what_changed(self):
        calls = {"generated_response": "", "tool_calls": [sc.R1[0]], "trace": sc.trace("q")}
        out = self._run([
            (0, sc.start(sc.AGENT, "a1")), (0, sc.model_start(sc.AGENT, "sys", "q")), (0, sc.end(sc.AGENT, "a1", calls)),
            (0, sc.start(sc.AGENT, "a2")), (0, sc.model_start(sc.AGENT, "sys", "q")), (0, sc.end(sc.AGENT, "a2", calls)),
            (0, sc.start(sc.AGENT, "a3")), (0, sc.model_start(sc.AGENT, "sys", "q")),
            (0, sc.end(sc.AGENT, "a3", {"generated_response": "Answer", "trace": sc.trace("q", "Answer")}))])
        self.assertEqual([{k: e[k] for k in e if k in ("id", "system", "prompt", "response")}
                          for e in _of(out, "step.detail")], [{"id": f"{sc.AGENT}:1", "system": "sys", "prompt": "q"}])

    def test_a_step_whose_answer_does_not_stream_carries_it(self):
        out = self._run([(0, sc.start(sc.REPORT, "r")), (0, sc.model_start(sc.REPORT, "sys", "q")),
                         (0, sc.end(sc.REPORT, "r", {"generated_response": "Draft", "trace": sc.trace("q", "Draft")}))])
        self.assertEqual(out[-1]["response"], "Draft")

    def test_the_call_that_sent_the_traced_prompt_wins(self):
        output = {"scratch": {"verdict": "ok"}, "trace": sc.trace("Review this", '{"verdict": "ok"}')}
        out = self._run([(0, sc.start(sc.REVIEWER, "v")),
                         (0, sc.model_start(sc.REVIEWER, COMPACTION_SYSTEM, "summarize")),
                         (0, sc.model_start(sc.REVIEWER, "sys", "Review this report")),
                         (0, sc.model_start(sc.REVIEWER, "sys", "Your reply was: bad")),
                         (0, sc.end(sc.REVIEWER, "v", output))])
        self.assertEqual((out[-1]["system"], out[-1]["prompt"]), ("sys", "Review this report"))

    def test_without_a_matching_call_the_first_that_ran_the_step_wins(self):
        output = {"scratch": {"verdict": "ok"}, "trace": sc.trace("Q", '{"verdict": "ok"}')}
        out = self._run([(0, sc.start(sc.REVIEWER, "v")),
                         (0, sc.model_start(sc.REVIEWER, "sys", "<conversation_context>…</conversation_context>\n\nQ")),
                         (0, sc.model_start(sc.REVIEWER, "sys", "Your reply was: bad")),
                         (0, sc.end(sc.REVIEWER, "v", output))])
        self.assertTrue(out[-1]["prompt"].startswith("<conversation_context>"))

    def test_a_tool_round_with_nothing_new_sends_no_detail(self):
        calls = {"generated_response": "", "tool_calls": [sc.R1[0]], "trace": sc.trace("q")}
        out = self._run([(0, sc.start(sc.AGENT, "a1")), (0, sc.end(sc.AGENT, "a1", calls))])
        self.assertEqual(_of(out, "step.detail"), [])

    def test_a_failed_step_s_prompt_is_kept(self):
        rec, clock = _recorder()
        _feed(rec, clock, [(0, sc.start(sc.AGENT, "a")), (0, sc.model_start(sc.AGENT, "sys", "q"))])
        failed = rec.fail(messages.payload("RUN_INPUT_TIMEOUT"))
        self.assertEqual(_types(failed), ["step.end", "step.detail"])
        self.assertEqual((failed[1]["system"], failed[1]["prompt"]), ("sys", "q"))


class StepTextTests(unittest.TestCase):
    def test_a_non_streaming_step_s_text_is_sent_at_most_every_400_ms(self):
        rec, clock = _recorder()
        out = _feed(rec, clock, [(0, sc.start(sc.REVIEWER, "v")), (0.5, sc.stream(sc.REVIEWER, "ab")),
                                 (0.2, sc.stream(sc.REVIEWER, "cd")), (0.3, sc.stream(sc.REVIEWER, "ef")),
                                 (0.1, sc.calling(sc.REVIEWER)), (0.5, sc.stream(sc.REVIEWER, "g"))])
        self.assertEqual(_of(out, "step.text"), [
            {"v": 2, "at": 500, "type": "step.text", "id": f"{sc.REVIEWER}:1", "text": "ab", "chars": 2},
            {"v": 2, "at": 1000, "type": "step.text", "id": f"{sc.REVIEWER}:1", "text": "abcdef", "chars": 6},
            {"v": 2, "at": 1600, "type": "step.text", "id": f"{sc.REVIEWER}:1", "text": "abcdefg", "chars": 7}])

    def test_the_text_stops_once_it_reached_its_cap(self):
        rec, clock = _recorder()
        out = _feed(rec, clock, [(0, sc.start(sc.REVIEWER, "v")), (0, sc.stream(sc.REVIEWER, "x" * 1000)),
                                 (1, sc.stream(sc.REVIEWER, "y" * 1000)), (1, sc.stream(sc.REVIEWER, "z"))])
        texts = _of(out, "step.text")
        self.assertEqual([(len(t["text"]), t["chars"]) for t in texts], [(1000, 1000), (1500, 2000)])

    def test_an_answer_that_streams_to_the_message_sends_none(self):
        rec, clock = _recorder()
        out = _feed(rec, clock, [(0, sc.start(sc.AGENT, "a")), (1, sc.stream(sc.AGENT, "Hello"))])
        self.assertEqual(_of(out, "step.text"), [])
        rec, clock = _recorder(structured_output=True)
        out = _feed(rec, clock, [(0, sc.start(sc.AGENT, "a")), (1, sc.stream(sc.AGENT, "{\"a\""))])
        self.assertEqual(len(_of(out, "step.text")), 1)

    def test_a_subagent_s_text_sends_none(self):
        rec, clock = _recorder()
        out = _feed(rec, clock, [(0, sc.start(sc.TOOLS, "t")),
                                 (1, sc.stream("subagent_generator", "child text", nested=True))])
        self.assertEqual(_of(out, "step.text"), [])


class StepRouteTests(unittest.TestCase):
    def test_a_route_names_the_step_it_goes_to_or_end(self):
        for path, to, to_name in (("fixable", sc.REVISE, "Revise"), ("approved", "End", "End")):
            rec, clock = _recorder(routes=sc.RT_ROUTES)
            out = _feed(rec, clock, [(0, sc.start(sc.ROUTE, "g")),
                                     (0, sc.end(sc.ROUTE, "g", {"scratch": {result_key(sc.ROUTE): path}}))])
            [route] = _of(out, "step.route")
            self.assertEqual((route["to"], route["to_name"]), (to, to_name))


if __name__ == "__main__":
    unittest.main()
