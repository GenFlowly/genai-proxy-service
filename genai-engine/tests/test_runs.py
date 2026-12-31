"""
Unit tests for the durable-run workflow body (runs._run_agent_graph) and the
RunRequest→RetrieveRequest mapping — no live DB, no DBOS, no LLM.

The graph, checkpointer and run_events channel are faked, so this exercises the
pure orchestration logic: event fan-out to the channel, the terminal status
event, credentials left unset (resolved from DDB downstream), and the summary
read from the checkpointed final state. Run with:
    .venv/bin/python -m unittest tests.test_runs
"""
import asyncio
import os
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import run_events
import runs
from graph import approvals
from graph.ask_user_tool import NO_REPLY
from models import RunRequest
from tests.event_fakes import published_through


class _FakeChunk:
    content = "Hello world"


class _FakeSnap:
    values = {
        "customer_id": "cust-1",
        "generated_response": "Hello world",
        "tool_calls": None,
        "generated_artifacts": [{"artifact_id": "a1"}],
        "usage": {"total_tokens": 42},
        "error": None,
    }


class _FakeGraph:
    def __init__(self, boom: bool = False):
        self.boom = boom

    async def astream_events(self, state, config=None, version=None):
        # A checkpointer-bound graph REQUIRES thread_id in config — assert the
        # workflow threaded it through.
        assert config.get("configurable", {}).get("thread_id"), "thread_id not passed to graph"
        yield {"event": "on_chain_start", "name": "n", "metadata": {"langgraph_node": "n"}}
        if self.boom:
            raise RuntimeError("rate limit exceeded")
        yield {"event": "on_chat_model_stream", "name": "x",
               "metadata": {"langgraph_node": "n"}, "data": {"chunk": _FakeChunk()}}

    async def aget_state(self, config):
        return _FakeSnap()


def _fake_resolve(customer_id, graph_id, checkpointer, snapshot=None):
    return _FakeGraph(), {"n": "RESPONSE_GENERATOR"}, {"n": "Gen"}, {"n": {}}, {"n"}, 10


def _fake_resolve_boom(customer_id, graph_id, checkpointer, snapshot=None):
    return _FakeGraph(boom=True), {"n": "RESPONSE_GENERATOR"}, {"n": "Gen"}, {"n": {}}, {"n"}, 10


class _CancelledGraph(_FakeGraph):
    """The preemptible LLM step aborted mid-call by POST /runs/{id}/cancel."""

    async def astream_events(self, state, config=None, version=None):
        from dbos._error import DBOSWorkflowCancelledError

        yield {"event": "on_chain_start", "name": "n", "metadata": {"langgraph_node": "n"}}
        raise DBOSWorkflowCancelledError("Workflow run_x is cancelled. Aborting preemptible step.")


def _fake_resolve_cancelled(customer_id, graph_id, checkpointer, snapshot=None):
    return _CancelledGraph(), {"n": "RESPONSE_GENERATOR"}, {"n": "Gen"}, {"n": {}}, {"n"}, 10


def _fake_resolve_needs_keys(customer_id, graph_id, checkpointer, snapshot=None):
    config = {"items": [{"vendor": "openai", "model": "gpt-5.4-nano"}, {"vendor": "xai", "model": "grok-4.3"}],
              "steps": ["n"], "saves": "answers", "minKeyedVendors": 2}
    return (_FakeGraph(), {"F": "FOR_EACH", "n": "RESPONSE_GENERATOR"}, {"F": "Compare", "n": "Gen"},
            {"F": config, "n": {}}, {"n"}, 10)


_RUN_INPUT = {
    "customer_id": "cust-1", "client": "test", "data_type": "conversation",
    "raw_data": {"query_data": "hi"}, "llm_provider": "anthropic", "agentic": True,
}


class RunRequestTest(unittest.TestCase):
    def test_excludes_credentials_and_stream(self):
        fields = set(RunRequest.model_fields)
        self.assertNotIn("llm_credentials", fields)
        self.assertNotIn("stream", fields)

    def test_maps_onto_retrieve_request_with_empty_creds(self):
        from models import RetrieveRequest
        req = RunRequest.model_validate(_RUN_INPUT)
        # Same reconstruction the workflow does — must validate with empty creds.
        rr = RetrieveRequest.model_validate({**req.model_dump(exclude={"run_id"}),
                                             "llm_credentials": {}, "stream": True})
        self.assertEqual(rr.llm_credentials, {})
        self.assertEqual(rr.raw_data.query_data, "hi")
        self.assertEqual(rr.llm_provider, "anthropic")


class LateReplyTest(unittest.IsolatedAsyncioTestCase):
    async def test_replies_waiting_before_a_question_are_dropped_not_taken_as_its_answer(self):
        from dbos import DBOS

        recv = AsyncMock(side_effect=[{"reply": "late"}, {"reply": "later"}, None])
        with patch.object(DBOS, "recv_async", recv):
            dropped = await runs._drain_replies()

        self.assertEqual(dropped, 2)
        self.assertEqual(recv.await_args_list[-1].kwargs, {"topic": runs._RESUME_TOPIC, "timeout_seconds": 0})


class _ApprovalGraph(_FakeGraph):
    """Pauses once on an Approval step's request, then ends on whatever resumes it."""
    request = {"type": "approval", "request_id": "APPR:1", "node": "APPR", "content": "Draft 1",
               "round": 1, "max_rounds": 3, "can_change": True}

    def __init__(self):
        super().__init__()
        self.inputs: list = []

    async def astream_events(self, state, config=None, version=None):
        self.inputs.append(state)
        async for event in super().astream_events(state, config, version):
            yield event

    async def aget_state(self, config):
        snap = _FakeSnap()
        snap.interrupts = [SimpleNamespace(value=self.request)] if len(self.inputs) == 1 else []
        return snap


class ApprovalWaitTest(unittest.IsolatedAsyncioTestCase):
    async def _run(self, graph, recv, status=None):
        from dbos import DBOS

        published = []

        async def workflow_status(run_id):
            return status

        async def fake_publish(run_id, event, terminal=False):
            published.append(event)
            return len(published)

        async def no_events(run_id):
            return 0

        def resolve(*args, **kwargs):
            return graph, {"n": "RESPONSE_GENERATOR"}, {"n": "Gen"}, {"n": {}}, {"n"}, 10

        with patch.object(runs, "_resolve_durable_graph", resolve), \
             patch.object(runs.durable_runtime, "get_checkpointer", lambda: object()), \
             published_through(fake_publish), \
             patch.object(run_events, "latest_seq", no_events), \
             patch.object(DBOS, "recv_async", recv), \
             patch.object(DBOS, "get_workflow_status_async", workflow_status):
            await runs._run_agent_graph("run_x", dict(_RUN_INPUT))
        return published

    async def test_an_answer_waiting_before_the_ask_is_dropped_and_no_reply_is_not_approved(self):
        graph = _ApprovalGraph()
        waiting = [{"request_id": "APPR:1", "decision": "approve"}]

        async def recv(topic, timeout_seconds):
            if timeout_seconds == 0:
                return waiting.pop() if waiting else None
            return None

        published = await self._run(graph, recv)

        self.assertIn({"awaiting_input": {**_ApprovalGraph.request, "run_id": "run_x"}}, published)
        self.assertEqual(len(graph.inputs), 2)
        self.assertEqual(graph.inputs[1].resume, approvals.NO_REPLY_ANSWER)

    async def test_a_coding_jobs_end_is_never_the_persons_answer_and_the_wait_goes_on_with_the_time_it_has_left(self):
        for request, no_answer in ((_ApprovalGraph.request, approvals.NO_REPLY_ANSWER),
                                   ({"type": "ask_user", "request_id": "q", "prompt": "Which day?"}, NO_REPLY),
                                   ({"type": "human_input", "request_id": "H", "prompt": "Deploy it?"}, None)):
            for answer in ({"request_id": request["request_id"], "reply": "Monday", "decision": "approve"}, None):
                with self.subTest(type=request["type"], answered=answer is not None):
                    graph = _ApprovalGraph()
                    graph.request = request
                    now = [1000.0]
                    messages = [{"coding_job": "job_1", "status": "finished", "result": {"diff": "--- a"}},
                                {"coding_job": "job_2", "status": "failed", "code": "CODING_AGENT_FAILED"}, answer]
                    waits = []

                    async def recv(topic, timeout_seconds):
                        if timeout_seconds == 0:
                            return None
                        waits.append(timeout_seconds)
                        now[0] += 100
                        return messages.pop(0)

                    with patch.object(runs.time, "monotonic", lambda: now[0]):
                        await self._run(graph, recv)
                    whole = runs._RESUME_TIMEOUT_SEC
                    self.assertEqual(waits, [whole, whole - 100, whole - 200])
                    self.assertEqual([i.resume for i in graph.inputs[1:]], [a for a in [answer or no_answer] if a])

    async def test_coding_jobs_that_keep_ending_dont_hold_a_wait_open_past_its_time(self):
        graph, now = _ApprovalGraph(), [1000.0]

        async def recv(topic, timeout_seconds):
            if timeout_seconds == 0:
                return None
            now[0] += runs._RESUME_TIMEOUT_SEC / 2
            return {"coding_job": "job_1", "status": "finished"}

        with patch.object(runs.time, "monotonic", lambda: now[0]):
            await self._run(graph, recv)
        self.assertEqual(graph.inputs[1].resume, approvals.NO_REPLY_ANSWER)

    async def test_an_answer_that_arrives_after_stop_resumes_nothing(self):
        from dbos._error import DBOSWorkflowCancelledError

        graph = _ApprovalGraph()

        async def recv(topic, timeout_seconds):
            if timeout_seconds == 0:
                return None
            runs.signal_cancel("run_x")
            return {"request_id": "APPR:1", "decision": "approve"}

        with self.assertRaises(DBOSWorkflowCancelledError):
            await self._run(graph, recv)
        self.assertEqual(len(graph.inputs), 1, "the cancelled run was never resumed")

    async def test_an_answer_after_stop_reached_another_machine_resumes_nothing(self):
        from dbos._error import DBOSWorkflowCancelledError

        graph = _ApprovalGraph()

        async def recv(topic, timeout_seconds):
            return None if timeout_seconds == 0 else {"request_id": "APPR:1", "decision": "approve"}

        with self.assertRaises(DBOSWorkflowCancelledError):
            await self._run(graph, recv, status=SimpleNamespace(status="CANCELLED"))
        self.assertEqual(len(graph.inputs), 1, "the cancelled run was never resumed")

    async def test_an_answer_to_a_run_still_going_resumes_it(self):
        graph = _ApprovalGraph()

        async def recv(topic, timeout_seconds):
            return None if timeout_seconds == 0 else {"request_id": "APPR:1", "decision": "approve"}

        await self._run(graph, recv, status=SimpleNamespace(status="PENDING"))
        self.assertEqual(len(graph.inputs), 2)
        self.assertEqual(graph.inputs[1].resume, {"request_id": "APPR:1", "decision": "approve"})


class RunAgentGraphTest(unittest.IsolatedAsyncioTestCase):
    async def _run(self, resolve, already_published: int = 0):
        published = []

        async def fake_publish(run_id, event, terminal=False):
            published.append((run_id, event, terminal))
            return len(published)

        async def fake_latest_seq(run_id):
            return already_published

        with patch.object(runs, "_resolve_durable_graph", resolve), \
             patch.object(runs.durable_runtime, "get_checkpointer", lambda: object()), \
             published_through(fake_publish), \
             patch.object(run_events, "latest_seq", fake_latest_seq), \
             patch.object(runs, "_attributes", AsyncMock(return_value={})), patch.object(runs, "_note", AsyncMock()), \
             patch.object(runs, "_steps", lambda _run_id: 0), \
             patch.object(runs.allocator, "release_soon") as self.release_soon:
            summary = await runs._run_agent_graph("run_x", dict(_RUN_INPUT))
        return summary, published

    async def test_a_run_that_ends_schedules_a_memory_release(self):
        await self._run(_fake_resolve)
        self.release_soon.assert_called_once()

    async def test_happy_path_streams_and_summarizes(self):
        summary, published = await self._run(_fake_resolve)

        kinds = [next(iter(ev)) for _, ev, _ in published if not _is_terminal(ev)]
        # activity, content, usage streamed before the terminal event
        self.assertIn("content", [k for k in kinds])
        content = "".join(ev["content"] for _, ev, _ in published if "content" in ev)
        self.assertEqual(content, "Hello world")

        # Exactly one terminal event, last, status=completed, no secret fields
        terminals = [(ev, term) for _, ev, term in published if term]
        self.assertEqual(len(terminals), 1)
        term_ev, _ = terminals[0]
        self.assertEqual(term_ev["status"], "completed")
        self.assertEqual(published[-1][2], True)  # terminal is last

        # Summary reads generated_response/artifacts from the checkpointed state
        self.assertEqual(summary["generated_response"], "Hello world")
        self.assertEqual(summary["generated_artifacts"], [{"artifact_id": "a1"}])
        self.assertIsNone(summary["error"])
        self.assertNotIn("llm_credentials", summary)

    async def test_a_fresh_run_publishes_no_restart_marker(self):
        _, published = await self._run(_fake_resolve)

        self.assertFalse(any("run_restarted" in ev for _, ev, _ in published))

    async def test_a_run_says_that_it_began_before_its_agent_is_loaded_and_no_reader_shows_it(self):
        from turn_semantics.frames import chunks_of_event

        def cannot_load(*_args):
            raise RuntimeError("no agent")

        published = []

        async def publish(_run_id, event, terminal=False):
            published.append(event)

        async def no_events(_run_id):
            return 0

        with patch.object(runs, "_resolve_durable_graph", cannot_load), \
             patch.object(runs.durable_runtime, "get_checkpointer", lambda: object()), \
             published_through(publish), patch.object(run_events, "latest_seq", no_events):
            with self.assertRaises(RuntimeError):
                await runs._run_agent_graph("run_x", dict(_RUN_INPUT))
        self.assertEqual(published, [{"run_began": True}])
        self.assertEqual(chunks_of_event(published[0]), [])

        _, published = await self._run(_fake_resolve, already_published=1)
        self.assertFalse(any("run_began" in ev for _, ev, _ in published))

    async def test_a_recovered_run_marks_the_restart_before_its_new_events(self):
        _, published = await self._run(_fake_resolve, already_published=7)

        self.assertEqual(published[0][1], {"run_restarted": True})
        self.assertEqual(sum("run_restarted" in ev for _, ev, _ in published), 1)
        self.assertTrue(published[-1][2], "the rerun still ends on a terminal event")

    async def test_the_activity_log_opens_and_closes_the_run_once(self):
        # One recorder spans the whole run: a single turn.start first, a single
        # turn.end after the graph finished, both before the terminal event.
        _, published = await self._run(_fake_resolve)

        activity = [ev["activity"] for _, ev, term in published if not term and "activity" in ev]
        kinds = [a["type"] for a in activity]
        self.assertEqual(kinds[0], "turn.start")
        self.assertEqual(kinds.count("turn.start"), 1)
        self.assertEqual(kinds[-1], "turn.end")
        self.assertEqual(kinds.count("turn.end"), 1)
        self.assertEqual(activity[-1]["outcome"], "completed")
        last_activity = max(i for i, (_, ev, _) in enumerate(published) if "activity" in ev)
        terminal = next(i for i, (_, _, term) in enumerate(published) if term)
        self.assertLess(last_activity, terminal)

    async def test_graph_error_becomes_error_status(self):
        summary, published = await self._run(_fake_resolve_boom)

        # stream_events_dicts converts the raised error into an {'error': …} event
        self.assertTrue(any("error" in ev and ev.get("error") for _, ev, term in published if not term))
        terminals = [ev for _, ev, term in published if term]
        self.assertEqual(len(terminals), 1)
        self.assertEqual(terminals[0]["status"], "error")
        self.assertTrue(summary["error"])

    async def test_a_failed_runs_open_step_and_terminal_event_carry_the_errors_code(self):
        summary, published = await self._run(_fake_resolve_boom)

        ended = [ev["activity"] for _, ev, _ in published if ev.get("activity", {}).get("type") == "step.end"]
        self.assertEqual(len(ended), 1)
        self.assertEqual(ended[0]["error_code"], "TURN_RATE_LIMIT")
        self.assertEqual(ended[0]["error_params"], {"provider": "anthropic"})
        self.assertEqual(ended[0]["error_detail"], "rate limit exceeded")
        self.assertEqual(ended[0]["error"], "Rate limit or quota exceeded (anthropic): rate limit exceeded")
        terminal = next(ev for _, ev, term in published if term)
        self.assertEqual((terminal["code"], terminal["params"]), ("TURN_RATE_LIMIT", {"provider": "anthropic"}))

    async def test_a_test_run_short_of_vendor_keys_stops_with_a_coded_error_before_any_call(self):
        with patch("graph.for_each.resolve_credentials",
                   side_effect=lambda customer, provider: {"openai_api_key": "k"} if provider == "openai" else {}):
            summary, published = await self._run(_fake_resolve_needs_keys)

        self.assertFalse(any("content" in ev for _, ev, _ in published))
        error = next(ev for _, ev, term in published if not term and "error" in ev)
        self.assertEqual(error["error_type"], "agent_needs_keys")
        self.assertEqual(error["code"], "FOR_EACH_NEEDS_KEYS")
        self.assertEqual(error["params"], {"step": "Compare", "needed": "2", "count": "1", "keyed": "OpenAI",
                                           "missing": "xAI"})
        self.assertEqual(error["error"], "Step 'Compare' needs answers from at least 2 vendors with a key; this "
                                         "account has 1: OpenAI. Add a key for xAI in Settings, or change the "
                                         "step's vendors.")
        self.assertEqual((summary["error"], summary["code"]), (error["error"], "FOR_EACH_NEEDS_KEYS"))
        terminal = next(ev for _, ev, term in published if term)
        self.assertEqual((terminal["status"], terminal["code"]), ("error", "FOR_EACH_NEEDS_KEYS"))

    async def test_cancelled_run_publishes_no_terminal_and_counts_cancelled(self):
        from dbos._error import DBOSWorkflowCancelledError

        with patch.object(runs, "count") as counted:
            with self.assertRaises(DBOSWorkflowCancelledError):
                await self._run(_fake_resolve_cancelled)

        counted.assert_any_call("agent_run_total", status="cancelled", source="conversation")


    async def test_a_cancel_signalled_here_stops_publishing_at_the_next_event(self):
        from dbos._error import DBOSWorkflowCancelledError

        published = []

        async def publish_then_cancel(run_id, event, terminal=False):
            published.append(event)
            self.assertTrue(runs.signal_cancel(run_id))
            return len(published)

        async def no_events(run_id):
            return 0

        with patch.object(runs, "_resolve_durable_graph", _fake_resolve), \
             patch.object(runs.durable_runtime, "get_checkpointer", lambda: object()), \
             published_through(publish_then_cancel), \
             patch.object(run_events, "latest_seq", no_events):
            with self.assertRaises(DBOSWorkflowCancelledError):
                await runs._run_agent_graph("run_x", dict(_RUN_INPUT))

        self.assertEqual(len(published), 1)
        self.assertFalse(runs.signal_cancel("run_x"), "the run's stop signal outlives it")


class RecoveredRunStateTest(unittest.IsolatedAsyncioTestCase):
    """A recovered run runs from START on its own input, whatever its first attempt left in the thread."""

    async def test_the_first_attempts_state_reaches_no_step_of_the_rerun(self):
        from langgraph.checkpoint.memory import MemorySaver
        from langgraph.graph import END, StateGraph

        from graph.state import RetrievalState

        seen, saver = [], MemorySaver()

        async def step(state):
            seen.append((len(state.get("loop_messages") or []), dict(state.get("coding_runs") or {}),
                         dict(state.get("scratch") or {})))
            return {"loop_messages": [{"role": "tool", "tool_call_id": "call_1", "content": "read"}],
                    "coding_runs": {"code": 1}, "scratch": {"approval:gate": {"decision": "changes", "round": 1}}}

        builder = StateGraph(RetrievalState)
        builder.add_node("n", step)
        builder.set_entry_point("n")
        builder.add_edge("n", END)
        graph = builder.compile(checkpointer=saver)
        published = []

        async def publish(run_id, event, terminal=False):
            published.append(event)
            return len(published)

        async def latest_seq(run_id):
            return len(published)

        def resolve(*args, **kwargs):
            return graph, {"n": "RESPONSE_GENERATOR"}, {"n": "Gen"}, {"n": {}}, {"n"}, 10

        with patch.object(runs, "_resolve_durable_graph", resolve), \
             patch.object(runs.durable_runtime, "get_checkpointer", lambda: saver), \
             published_through(publish), patch.object(run_events, "latest_seq", latest_seq), \
             patch.object(runs, "_attributes", AsyncMock(return_value={})), patch.object(runs, "_note", AsyncMock()), \
             patch.object(runs, "_steps", lambda _run_id: 0), \
             patch.object(runs.allocator, "release_soon"):
            await runs._run_agent_graph("run_x", dict(_RUN_INPUT))
            self.assertTrue(list(saver.list({"configurable": {"thread_id": "run_x"}})), "the first attempt left its state")
            await runs._run_agent_graph("run_x", dict(_RUN_INPUT))

        self.assertIn({"run_restarted": True}, published)
        self.assertEqual(seen, [(0, {}, {}), (0, {}, {})])


class FirstEventTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_run_publishes_while_its_first_step_works(self):
        """A run that published nothing and was cut off isn't run again when its start may have been given up (_may_be_given_up)."""
        from langgraph.checkpoint.memory import MemorySaver
        from langgraph.graph import END, StateGraph

        from graph.state import RetrievalState

        published, heard, saver = [], asyncio.Event(), MemorySaver()

        async def step(_state):
            await asyncio.wait_for(heard.wait(), 30)
            return {"generated_response": "Hello"}

        async def publish(_run_id, event, terminal=False):
            published.append(event)
            heard.set()
            return len(published)

        builder = StateGraph(RetrievalState)
        builder.add_node("n", step)
        builder.set_entry_point("n")
        builder.add_edge("n", END)
        graph = builder.compile(checkpointer=saver)
        resolved = (graph, {"n": "RESPONSE_GENERATOR"}, {"n": "Gen"}, {"n": {}}, {"n"}, 10)
        with patch.object(runs, "_resolve_durable_graph", return_value=resolved), \
             patch.object(runs.durable_runtime, "get_checkpointer", lambda: saver), \
             published_through(publish), patch.object(run_events, "latest_seq", AsyncMock(return_value=0)), \
             patch.object(runs.allocator, "release_soon"):
            await runs._run_agent_graph("run_x", dict(_RUN_INPUT))
        self.assertEqual(published[-1]["status"], "completed")


class _SlowGraph(_FakeGraph):
    """Counts how many runs are inside the graph at once."""
    inside = 0
    most = 0

    async def astream_events(self, state, config=None, version=None):
        type(self).inside += 1
        type(self).most = max(type(self).most, type(self).inside)
        try:
            await asyncio.sleep(0.05)
            async for event in super().astream_events(state, config, version):
                yield event
        finally:
            type(self).inside -= 1


def _slow_resolve(customer_id, graph_id, checkpointer, snapshot=None):
    return _SlowGraph(), {"n": "RESPONSE_GENERATOR"}, {"n": "Gen"}, {"n": {}}, {"n"}, 10


class RecoveryPacingTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        _SlowGraph.inside = _SlowGraph.most = 0
        self.published, self.rows, self.steps = {}, {}, {}

        async def fake_publish(run_id, event, terminal=False):
            self.published.setdefault(run_id, []).append(event)
            return len(self.published[run_id])

        async def fake_latest_seq(run_id):
            return 7 if run_id.startswith("recovered") else 0

        for p in (patch.object(runs, "_resolve_durable_graph", _slow_resolve),
                  patch.object(runs.durable_runtime, "get_checkpointer", lambda: object()),
                  published_through(fake_publish),
                  patch.object(run_events, "latest_seq", fake_latest_seq),
                  patch.object(runs, "_attributes", self._row),
                  patch.object(runs, "_note", self._note),
                  patch.object(runs, "_steps", lambda run_id: self.steps.get(run_id, 0)),
                  patch.object(runs.allocator, "release_soon"),
                  patch.object(runs, "_RECOVERY_CONCURRENCY", 1),
                  patch.object(runs, "_RECOVERY_POLL_SEC", 0.005),
                  patch.object(runs, "_RECOVERY_HEARTBEAT_SEC", 0.0)):
            p.start()
            self.addCleanup(p.stop)

    async def _row(self, run_id):
        return dict(self.rows.get(run_id, {}))

    async def _note(self, run_id, what):
        self.rows.setdefault(run_id, {}).update(what)

    async def test_only_a_crash_while_a_recovered_run_works_counts(self):
        for name, row, steps, counted in (
                ("the first recovery", {}, 0, 0), ("it worked", {"crashes": 1, "at_work": True, "steps": 2}, 2, 2),
                ("it waited, or its engine was stopped in order", {"crashes": 2, "at_work": False, "steps": 2}, 2, 2),
                ("it worked and had got further", {"crashes": 2, "at_work": True, "steps": 2}, 3, 0)):
            with self.subTest(name):
                self.rows, self.steps = {"recovered-x": dict(row)}, {"recovered-x": steps}
                await runs._run_agent_graph("recovered-x", dict(_RUN_INPUT))
                self.assertEqual(self.rows["recovered-x"], {"crashes": counted, "at_work": False, "steps": steps})

    async def _crash_again_and_again(self, waits, waiting) -> tuple[list, dict]:
        """Four starts of an engine with two recovered runs, `waits` and one under which it breaks down each time, once
        `waiting` is set: how often each worked when it did, and what became of them at the fifth."""
        loads, at_work = [], asyncio.Event()

        class Kills(_FakeGraph):
            async def astream_events(self, state, config=None, version=None):
                at_work.set()
                await asyncio.sleep(3600)
                yield {}

        def resolve(_customer, graph_id, _checkpointer, _snapshot=None):
            loads.append(graph_id)
            return (Kills() if graph_id == "kills" else waits), {"n": "RESPONSE_GENERATOR"}, {"n": "Gen"}, {"n": {}}, {"n"}, 10

        with patch.object(runs, "_resolve_durable_graph", resolve), patch.object(runs, "_RECOVERY_CONCURRENCY", 2), \
             patch.object(runs, "_give_up", AsyncMock(side_effect=RuntimeError("given up"))):
            for _ in range(4):
                at_work.clear()
                waiting.clear()
                started = {name: asyncio.create_task(runs._run_agent_graph(f"recovered-{name}", {**_RUN_INPUT, "graph_id": name}))
                           for name in ("waits", "kills")}
                if (await asyncio.wait({started["kills"], asyncio.create_task(at_work.wait())}, timeout=10,
                                       return_when=asyncio.FIRST_COMPLETED))[0] == set():
                    self.fail("the run that kills never worked")
                await asyncio.wait_for(waiting.wait(), 10)
                ended = {name: str(task.exception()) for name, task in started.items() if task.done()}
                for task in started.values():  # the engine breaks down: nobody notes anything any more
                    task.cancel()
                await asyncio.gather(*started.values(), return_exceptions=True)
        return loads, ended

    async def test_a_run_that_waits_for_its_coding_job_outlives_one_that_brings_the_engine_down(self):
        class Coding(_FakeGraph):
            async def aget_state(self, config):
                snap = _FakeSnap()
                snap.interrupts = [SimpleNamespace(value={"type": "coding_agent", "job": "J", "time_limit_sec": 3600})]
                return snap

        waiting = asyncio.Event()

        async def job(_request):
            waiting.set()
            await asyncio.sleep(3600)

        with patch.object(runs, "_wait_for_coding_job", job):
            loads, ended = await self._crash_again_and_again(Coding(), waiting)
        self.assertEqual(ended, {"kills": "given up"})
        self.assertEqual((loads.count("waits"), loads.count("kills")), (4, 3))
        self.assertEqual(self.rows["recovered-waits"], {"crashes": 0, "at_work": False, "steps": 0})

    async def test_a_run_that_only_waits_for_its_slot_has_no_part_in_a_crash(self):
        before = {"crashes": 1, "at_work": False, "steps": 0}
        self.rows = {"recovered-x": dict(before)}
        with patch.object(runs, "_recovering", 1):  # the only slot is taken
            queued = asyncio.create_task(runs._run_agent_graph("recovered-x", dict(_RUN_INPUT)))
            await asyncio.sleep(0.05)
            self.assertIn({"recovery_queued": True}, self.published["recovered-x"])
            self.assertEqual(self.rows["recovered-x"], before)
            queued.cancel()
            await asyncio.gather(queued, return_exceptions=True)
        self.assertEqual(self.rows["recovered-x"], before)

    async def test_an_ordered_stop_takes_the_mark_only_off_a_run_that_works(self):
        self.rows = {"recovered-x": {"crashes": 2, "at_work": True, "steps": 0}}  # it worked when the last engine broke down
        with patch.object(runs, "_note_now", lambda run_id, what: self.rows[run_id].update(what)):
            with patch.object(runs, "_recovering", 1):
                queued = asyncio.create_task(runs._run_agent_graph("recovered-x", dict(_RUN_INPUT)))
                await asyncio.sleep(0.05)
                await runs.engine_stops()
                queued.cancel()
                await asyncio.gather(queued, return_exceptions=True)
            self.assertEqual(await runs._crashes("recovered-x"), (3, 0))

            self.rows["recovered-x"] = {"crashes": 2, "at_work": False, "steps": 0}
            works = asyncio.create_task(runs._run_agent_graph("recovered-x", dict(_RUN_INPUT)))
            while "recovered-x" not in runs._working:
                await asyncio.sleep(0)
            await runs.engine_stops()
            works.cancel()
            await asyncio.gather(works, return_exceptions=True)
            self.assertEqual(await runs._crashes("recovered-x"), (2, 0))

    def test_a_database_that_is_away_holds_the_end_of_the_process_up_for_the_notes_time_only(self):
        """The write is tried again until the database is back, as DBOS does it."""
        back = threading.Event()
        self.addCleanup(back.set)

        async def main():
            await runs.engine_stops()

        begun = time.monotonic()
        with patch.object(runs, "_note_now", lambda *_: back.wait(30)), patch.object(runs, "_working", {"works"}), \
             patch.object(runs, "_STOP_NOTE_SEC", 0.2), self.assertLogs(runs.logger, "WARNING"):
            asyncio.run(main())
            self.assertLess(time.monotonic() - begun, 5)
            self.assertEqual([thread.daemon for thread in threading.enumerate() if thread.name == "engine-stops"], [True])

    async def test_a_run_under_which_engines_broke_down_too_often_loads_nothing_and_ends_what_it_started(self):
        self.rows = {"recovered-x": {"crashes": 2, "at_work": True}}
        ended = []

        async def children(**which):
            self.assertEqual(which["parent_workflow_id"], "recovered-x")
            return [SimpleNamespace(workflow_id="child")]

        async def cancel(run_id):
            ended.append(run_id)

        async def stop_jobs(run_id):
            ended.append(f"jobs of {run_id}")

        with patch("dbos.DBOS.list_workflows_async", children), patch("dbos.DBOS.cancel_workflow_async", cancel), \
             patch.object(runs.coding_jobs, "stop_run_jobs", stop_jobs), self.assertLogs(runs.logger, "ERROR"):
            with self.assertRaises(RuntimeError):
                await runs._run_agent_graph("recovered-x", dict(_RUN_INPUT))
        self.assertEqual((ended, self.published, _SlowGraph.most), (["child", "jobs of recovered-x"], {}, 0))

    async def test_a_run_under_which_an_engine_broke_down_again_goes_alone(self):
        self.rows = {"recovered-1": {"crashes": 1}}
        with patch.object(runs, "_RECOVERY_CONCURRENCY", 2):
            await asyncio.gather(*(runs._run_agent_graph(f"recovered-{i}", dict(_RUN_INPUT)) for i in range(2)))
            self.assertEqual(_SlowGraph.most, 1)
            self.rows = {}
            await asyncio.gather(*(runs._run_agent_graph(f"recovered-{i}", dict(_RUN_INPUT)) for i in range(2)))
            self.assertEqual(_SlowGraph.most, 2)
        self.assertEqual(runs._recovering, 0)

    def test_the_steps_that_dbos_recorded_are_counted(self):
        import subprocess
        import sys
        import tempfile
        from pathlib import Path

        with tempfile.TemporaryDirectory() as directory:
            for url in filter(None, (f"sqlite:///{directory}/dbos.sqlite", os.environ.get("CODING_TEST_DATABASE_URL"))):
                with self.subTest(url.split(":")[0]):
                    out = subprocess.run([sys.executable, "-B", "-c", (
                        "import os, uuid, tests, runs\n"
                        "from dbos import DBOS, SetWorkflowID\n"
                        "@DBOS.step()\n"
                        "def step(): return 'text'\n"
                        "@DBOS.workflow()\n"
                        "def work(): step(); step()\n"
                        "DBOS.launch()\n"
                        "name = f'steps-{uuid.uuid4()}'\n"
                        "with SetWorkflowID(name): work()\n"
                        "print(runs._steps(name), runs._steps('nobody'), flush=True); os._exit(0)")],
                        cwd=Path(__file__).resolve().parents[1], env={**os.environ, "DATABASE_URL": url}, capture_output=True, text=True, timeout=120)
                    self.assertEqual(out.stdout.split(), ["2", "0"], out.stderr[-2000:])

    def test_ordinary_deploys_end_no_run_that_dbos_counts_for(self):
        import subprocess
        import sys
        import tempfile
        from pathlib import Path

        with tempfile.TemporaryDirectory() as directory:
            env = {**os.environ, "DATABASE_URL": f"sqlite:///{directory}/dbos.sqlite"}
            out = subprocess.run([sys.executable, "-B", "-c", (
                "import tests, runs, os; from graph import subagent; from dbos._registrations import get_func_info as info\n"
                "print(*(info(f).max_recovery_attempts for f in (runs.request_agent_run, subagent._subagent_workflow)), flush=True); os._exit(0)")],
                cwd=Path(__file__).resolve().parents[1], env=env, capture_output=True, text=True, timeout=120)
        self.assertEqual(out.stdout.split(), ["10", "10"], out.stderr[-2000:])

    async def test_recovered_runs_take_turns_and_queued_ones_publish_heartbeats(self):
        await asyncio.gather(*(runs._run_agent_graph(f"recovered-{i}", dict(_RUN_INPUT)) for i in range(3)))
        self.assertEqual(_SlowGraph.most, 1)
        heartbeats = [sum("recovery_queued" in e for e in evs) for evs in self.published.values()]
        self.assertEqual(sorted(heartbeats)[0], 0)  # the first one never waited
        self.assertTrue(all(h > 0 for h in sorted(heartbeats)[1:]))
        for evs in self.published.values():
            self.assertEqual(evs[0], {"run_restarted": True})  # the marker comes before any heartbeat
            self.assertIn("status", evs[-1])
        self.assertEqual(runs._recovering, 0)

    async def test_runs_started_normally_are_never_paced(self):
        await asyncio.gather(*(runs._run_agent_graph(f"fresh-{i}", dict(_RUN_INPUT)) for i in range(3)))
        self.assertEqual(_SlowGraph.most, 3)
        self.assertFalse(any("recovery_queued" in e for evs in self.published.values() for e in evs))

    async def test_a_cancel_reaches_a_queued_recovered_run(self):
        from dbos._error import DBOSWorkflowCancelledError

        with patch.object(runs, "_recovering", 1):  # the only slot is taken
            task = asyncio.ensure_future(runs._run_agent_graph("recovered-x", dict(_RUN_INPUT)))
            await asyncio.sleep(0.05)
            self.assertTrue(runs.signal_cancel("recovered-x"))
            with self.assertRaises(DBOSWorkflowCancelledError):
                await task
        self.assertEqual(_SlowGraph.most, 0)


class CancelRouteTest(unittest.IsolatedAsyncioTestCase):
    async def test_cancels_through_the_async_dbos_api(self):
        from dbos import DBOS

        import routes.runs as runs_route

        cancelled = []

        async def fake_cancel(run_id, **kwargs):
            cancelled.append((run_id, kwargs))

        async def fake_status(run_id):
            return object()

        async def fake_delete(run_id):
            return None

        def sync_cancel_refused(*args, **kwargs):
            raise AssertionError("sync cancel_workflow raises inside an event loop")

        from tests.service_auth_support import signed_request

        with patch.object(runs_route, "_require_ready", lambda: None), \
             patch.object(runs_route, "_owner", AsyncMock(return_value="CU1")), \
             patch.object(runs_route, "_status", fake_status), \
             patch.object(run_events, "delete_run", fake_delete), \
             patch.object(DBOS, "cancel_workflow_async", fake_cancel, create=True), \
             patch.object(DBOS, "cancel_workflow", sync_cancel_refused, create=True), \
             patch.object(runs, "signal_cancel") as signalled:
            body = await runs_route.cancel_run("run_x", signed_request("CU1"))

        # Subagents run as child workflows; Stop must cancel them too.
        self.assertEqual(cancelled, [("run_x", {"cancel_children": True})])
        signalled.assert_called_once_with("run_x")
        self.assertEqual(body["status"], "cancelled")


class StartRunTest(unittest.IsolatedAsyncioTestCase):
    async def test_starts_the_workflow_directly_under_the_run_id(self):
        from dbos import DBOS
        from dbos._context import get_workflow_start_options

        seen = {}

        async def fake_start(func, *args):
            seen["func"], seen["args"] = func, args
            seen["workflow_id"] = get_workflow_start_options().assigned_id.workflow_id
            return "handle"

        with patch.object(runs.durable_runtime, "is_ready", return_value=True), \
             patch.object(DBOS, "start_workflow_async", fake_start):
            handle = await runs.start_run("run_x", dict(_RUN_INPUT))

        self.assertEqual(handle, "handle")
        self.assertIs(seen["func"], runs.agent_run)
        self.assertEqual(seen["args"], ("run_x", _RUN_INPUT))
        self.assertEqual(seen["workflow_id"], "run_x")

    async def test_refuses_before_the_runtime_is_ready(self):
        with patch.object(runs.durable_runtime, "is_ready", return_value=False):
            with self.assertRaises(RuntimeError):
                await runs.start_run("run_x", dict(_RUN_INPUT))


def _is_terminal(ev: dict) -> bool:
    return ev.get("status") in ("completed", "error")


if __name__ == "__main__":
    unittest.main()


class _ConnectedRequest:
    headers: dict = {}

    def __init__(self):
        import service_auth

        self.scope = {"state": {service_auth.STATE_KEY: service_auth.ServiceIdentity("CU1", signed=True)}}

    async def is_disconnected(self):
        return False


class StreamRouteClockTest(unittest.IsolatedAsyncioTestCase):
    async def _lines(self, clock):
        import routes.runs as runs_route

        async def fake_elapsed(run_id):
            if isinstance(clock, Exception):
                raise clock
            return clock

        async def fake_read_since(run_id, from_seq=0, limit=500):
            return [{"seq": 7, "event": {"status": "success", "run_id": run_id}, "terminal": True}]

        with patch.object(runs_route, "_require_ready", lambda: None), \
             patch.object(runs_route, "_owner", AsyncMock(return_value="CU1")), \
             patch.object(run_events, "elapsed_ms", fake_elapsed), \
             patch.object(runs, "_steps", lambda _run_id: 0), \
             patch.object(run_events, "read_since", fake_read_since):
            response = await runs_route.stream_run("run_x", _ConnectedRequest(), from_seq=3)
            return [chunk async for chunk in response.body_iterator]

    async def test_the_clock_comes_first_and_carries_no_seq(self):
        lines = await self._lines(41250)
        self.assertEqual(lines[0], 'data: {"clock_ms": 41250}\n\n')
        self.assertTrue(lines[1].startswith("id: 7\n"))
        self.assertEqual(lines[-1], "data: [DONE]\n\n")

    async def test_a_run_with_no_activity_yet_sends_a_null_clock(self):
        lines = await self._lines(None)
        self.assertEqual(lines[0], 'data: {"clock_ms": null}\n\n')

    async def test_a_clock_read_failure_still_streams_the_run(self):
        lines = await self._lines(RuntimeError("pool closed"))
        self.assertEqual(lines[0], 'data: {"clock_ms": null}\n\n')
        self.assertTrue(lines[1].startswith("id: 7\n"))


class DraftSnapshotTests(unittest.TestCase):
    """A test run of a draft builds the agent it's given, not graph_id's published one."""

    def test_a_snapshot_is_built_as_it_is_without_loading_or_caching(self):
        snapshot = {
            "graph": {"graphId": "GRP1", "entryPoint": "new-1",
                      "edges": '{"edges":[{"from":"new-1","to":"__end__"}]}', "maxIterations": 3},
            "nodes": [{"nodeId": "new-1", "nodeType": "RESPONSE_GENERATOR", "name": "Writer",
                       "config": '{"output_key":"generated_response","is_streaming":true}'}],
        }
        built = object()
        with patch.object(runs, "get_graph_and_nodes_by_id") as load, \
             patch.object(runs, "get_or_build_durable_graph") as cached, \
             patch.object(runs, "build_durable_graph_for_customer", return_value=(built, 3)) as build, \
             patch.object(runs, "attach_helpers"):
            graph, types, names, configs, streaming, max_iterations = runs._resolve_durable_graph(
                "cust-1", "GRP1", checkpointer=object(), snapshot=snapshot)
        load.assert_not_called()
        cached.assert_not_called()
        self.assertIs(build.call_args.args[0], snapshot["graph"])
        self.assertIs(graph, built)
        self.assertEqual((types, names, streaming, max_iterations),
                         ({"new-1": "RESPONSE_GENERATOR"}, {"new-1": "Writer"}, {"new-1"}, 3))
        self.assertEqual(configs["new-1"]["output_key"], "generated_response")

    def test_run_request_carries_the_snapshot(self):
        req = RunRequest.model_validate({
            "customer_id": "c", "client": "REACT_APP", "data_type": "text", "raw_data": {"query_data": "q"},
            "graph_snapshot": {"graph": {"graphId": "G"}, "nodes": []},
        })
        self.assertEqual(req.graph_snapshot, {"graph": {"graphId": "G"}, "nodes": []})
