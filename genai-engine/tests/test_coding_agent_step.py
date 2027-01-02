"""
The Coding agent step (graph.nodes.coding_agent) and the run's wait on it
(runs._run_agent_graph): the node against patched coding_jobs and interrupt(),
the wait against a fake graph and DBOS. No database, no LLM.

Run with: .venv/bin/python -m unittest tests.test_coding_agent_step
"""
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import coding_jobs
import run_events
import runs
from activity import recorder as activity_recorder
from graph import dynamic_graph, node_types
from graph.agent_names import AGENT_NAME_KEY, agent_name_of
from graph.nodes import coding_agent
from tests.event_fakes import published_through

NODE = "NODCODER001"
CONFIG = {"agent": "claude-code", "workspace": "website", "input_template": "Fix this: {original_query}",
          "max_level": "edit", "time_limit_minutes": 20, "output_key": "fix"}
RUN_CONFIG = {"configurable": {"thread_id": "run_1"}}
FINISHED = {"coding_job": "job", "status": "finished", "result": {
    "finalAnswer": "Changed the label; tests pass.", "exitStatus": 0,
    "filesChanged": [{"path": "src/a.ts", "added": 1, "removed": 1}],
    "usage": {"inputTokens": 900, "outputTokens": 120}, "diffTruncated": False}}


def _state(**extra) -> dict:
    return {"customer_id": "CU1", "original_query": "the pricing test", "node_configs": {NODE: CONFIG},
            "runner_id": "r1", "coding_preference": {"level": "edit_and_run", "source": "chat", "conversationId": "C1"},
            "coding_runs": {}, "scratch": {}, **extra}


class RegistrationTest(unittest.TestCase):
    def test_the_type_is_a_coding_step_everywhere(self):
        self.assertEqual(node_types.node_kind("CODING_AGENT", NODE), "coding")
        self.assertEqual(activity_recorder.kind_of("CODING_AGENT"), "coding")
        self.assertEqual(node_types.default_output_key("CODING_AGENT", {}), "coding_result")
        built = dynamic_graph._build_node_fn("CODING_AGENT", NODE, max_rounds=3)
        self.assertEqual(built.__name__, f"coding_agent_{NODE.lower()}")

    def test_the_time_limit_is_30_minutes_by_default_and_60_at_most(self):
        self.assertEqual(coding_agent.time_limit_minutes({}), 30)
        self.assertEqual(coding_agent.time_limit_minutes({"time_limit_minutes": 90}), 60)
        self.assertEqual(coding_agent.time_limit_minutes({"time_limit_minutes": 0}), 30)
        self.assertEqual(coding_agent.time_limit_minutes({"time_limit_minutes": "soon"}), 30)
        self.assertEqual(coding_agent.time_limit_minutes({"time_limit_minutes": 5}), 5)

    def test_a_steps_run_names_its_job_the_same_way_every_time(self):
        first = coding_agent.job_id_for("run_1", NODE, 1)
        self.assertEqual(first, coding_agent.job_id_for("run_1", NODE, 1))
        self.assertNotEqual(first, coding_agent.job_id_for("run_1", NODE, 2))
        self.assertRegex(first, r"^job_[0-9a-f]{32}$")


class NodeTest(unittest.IsolatedAsyncioTestCase):
    async def _run(self, state, reply=FINISHED, job=None, online=True):
        self.create = AsyncMock()
        self.online = AsyncMock(return_value=online)
        self.interrupts = []

        def fake_interrupt(value):
            self.interrupts.append(value)
            return reply

        node = coding_agent.coding_agent(NODE)
        with patch.object(coding_jobs, "get_job", AsyncMock(return_value=job)), \
                patch.object(coding_jobs, "is_online", self.online), \
                patch.object(coding_jobs, "create_job", self.create), \
                patch.object(coding_agent, "interrupt", fake_interrupt):
            return await node(state, RUN_CONFIG)

    async def test_with_no_mac_app_online_the_step_fails_at_once(self):
        with self.assertRaises(coding_agent.CodingAgentError) as caught:
            await self._run(_state(), online=False)
        self.assertEqual(caught.exception.code, "CODING_AGENT_NO_RUNNER")
        self.create.assert_not_awaited()
        self.assertEqual(self.interrupts, [])

    async def test_a_run_from_a_browser_has_no_runner_to_ask(self):
        with self.assertRaises(coding_agent.CodingAgentError) as caught:
            await self._run(_state(runner_id=None))
        self.assertEqual(caught.exception.code, "CODING_AGENT_NO_RUNNER")
        self.online.assert_not_awaited()

    async def test_it_creates_the_job_with_the_capped_level_then_waits_with_its_time_limit(self):
        await self._run(_state())
        args, kwargs = self.create.await_args
        self.assertEqual(args[:5], ("CU1", "run_1", NODE, "r1", {
            "agent": "claude-code", "model": None, "workspace": "website", "maxLevel": "edit",
            "timeLimitMinutes": 20, "outputKey": "fix", "activityStepId": f"{NODE}:1",
            "stepName": None, "agentName": None}))
        self.assertEqual(args[5], "Fix this: the pricing test")
        self.assertEqual((kwargs["preferences"]["level"], kwargs["preferences"]["source"]), ("edit", "step"))
        self.assertEqual(kwargs["job_id"], coding_agent.job_id_for("run_1", NODE, 1))
        self.assertEqual(self.interrupts, [{"type": "coding_agent", "node": NODE,
                                            "job": kwargs["job_id"], "time_limit_sec": 1200}])

    async def test_the_job_carries_the_instruction_the_turn_was_picked_with(self):
        picked = {"id": "INS-1", "name": "Reviewer", "version": "2", "text": "Cite every source."}
        await self._run(_state(coding_instruction=picked))
        self.assertEqual(self.create.await_args.kwargs["instructions"], picked)
        await self._run(_state())
        self.assertIsNone(self.create.await_args.kwargs["instructions"])

    async def test_the_job_names_the_step_and_its_agent(self):
        configs = {NODE: dict(CONFIG), "NODLLM": {"input_template": "x"}}
        coding_agent.attach_names({"name": "Site fixer"}, {NODE: "CODING_AGENT", "NODLLM": "LLM"},
                                  {NODE: "Fix the build", "NODLLM": "Plan"}, configs)
        self.assertNotIn(coding_agent.STEP_NAME_KEY, configs["NODLLM"])
        self.assertIsNone(agent_name_of({"NODLLM": configs["NODLLM"]}))
        await self._run(_state(node_configs=configs))
        settings = self.create.await_args.args[4]
        self.assertEqual((settings["stepName"], settings["agentName"]), ("Fix the build", "Site fixer"))

    async def test_a_step_that_calls_tools_carries_its_agents_name_and_a_run_without_an_agent_none(self):
        types = {"NODT": "TOOL_EXECUTOR", "NODE": "FOR_EACH", "NODLOOP": "LOOP", "NODLLM": "LLM"}
        for node in ("NODT", "NODE", "NODLOOP"):
            configs = {"NODLLM": {"tools": []}, node: {"tools": ["web_search"]}}
            coding_agent.attach_names({"name": "Site fixer"}, {node: types[node], "NODLLM": "LLM"}, {}, configs)
            self.assertEqual(configs, {"NODLLM": {"tools": []}, node: {"tools": ["web_search"], AGENT_NAME_KEY: "Site fixer"}})
            self.assertEqual(agent_name_of(configs), "Site fixer")
        configs = {"NODT": {}}
        coding_agent.attach_names({}, {"NODT": "TOOL_EXECUTOR"}, {}, configs)
        self.assertEqual((configs, agent_name_of(configs), agent_name_of(None)), ({"NODT": {}}, None, None))

    async def test_the_job_is_keyed_by_the_chat_turn_step_and_pass(self):
        await self._run(_state(turn_id="msg_1"))
        self.assertEqual(self.create.await_args.kwargs["turn_key"], f"msg_1|{NODE}|1")
        await self._run(_state())
        self.assertIsNone(self.create.await_args.kwargs["turn_key"])

    async def test_another_models_run_of_the_same_turn_fails_with_one_model(self):
        node = coding_agent.coding_agent(NODE)
        with patch.object(coding_jobs, "get_job", AsyncMock(return_value=None)), \
                patch.object(coding_jobs, "is_online", AsyncMock(return_value=True)), \
                patch.object(coding_jobs, "create_job", AsyncMock(side_effect=coding_jobs.TurnTaken("msg_1"))), \
                patch.object(coding_agent, "interrupt", lambda value: self.fail("must not wait")):
            with self.assertRaises(coding_agent.CodingAgentError) as caught:
                await node(_state(turn_id="msg_1"), RUN_CONFIG)
        self.assertEqual(caught.exception.code, "CODING_AGENT_ONE_MODEL")

    async def test_a_resumed_step_finds_its_job_and_creates_none(self):
        await self._run(_state(), job={"job_id": "existing", "status": "finished"}, online=False)
        self.create.assert_not_awaited()
        self.online.assert_not_awaited()
        self.assertEqual(len(self.interrupts), 1)

    async def test_the_answer_is_the_response_and_the_rest_goes_on_the_step(self):
        out = await self._run(_state())
        self.assertEqual(out["scratch"]["fix"], "Changed the label; tests pass.")
        self.assertEqual(out["scratch"]["coding"], {
            "job": "job", "agent": "claude-code", "exit_status": 0, "files_changed": [{"path": "src/a.ts", "added": 1, "removed": 1}],
            "usage": {"inputTokens": 900, "outputTokens": 120}, "diff_truncated": False,
            "response": "Changed the label; tests pass."})
        self.assertEqual(out["coding_runs"], {NODE: 1})
        self.assertEqual(out["trace"][0]["node"], "CODING_AGENT")

    async def test_the_second_run_of_the_step_gets_a_job_of_its_own(self):
        await self._run(_state(coding_runs={NODE: 1}))
        self.assertEqual(self.create.await_args.kwargs["job_id"], coding_agent.job_id_for("run_1", NODE, 2))

    async def test_a_failure_names_its_job_so_its_record_can_be_opened(self):
        with self.assertRaises(coding_agent.CodingAgentError) as caught:
            await self._run(_state(), reply={"coding_job": "job_9", "status": "failed", "code": "CODING_AGENT_STOPPED"})
        self.assertEqual(caught.exception.params, {"job": "job_9"})
        self.assertEqual(str(caught.exception), "The coding agent was stopped on the Mac.")

    async def test_an_unanswered_run_dialog_shows_its_own_message(self):
        with self.assertRaises(coding_agent.CodingAgentError) as caught:
            await self._run(_state(), reply={"coding_job": "job_7", "status": "failed",
                                             "code": "CODING_AGENT_APPROVAL_NEEDED", "params": {}})
        self.assertEqual(caught.exception.code, "CODING_AGENT_APPROVAL_NEEDED")
        self.assertIn("Nobody answered on the Mac", str(caught.exception))

    async def test_failures_fail_the_step_with_their_message(self):
        cases = [
            ({"status": "failed", "code": "CODING_AGENT_CLI_MISSING", "params": {"agent": "codex"}},
             "CODING_AGENT_CLI_MISSING", {"agent": "codex"}),
            ({"status": "failed", "code": "CODING_AGENT_MODEL_UNKNOWN", "params": {"agent": "Claude Code", "model": "x"}},
             "CODING_AGENT_MODEL_UNKNOWN", {"agent": "Claude Code", "model": "x"}),
            ({"status": "failed", "code": "CODING_AGENT_UNSUPPORTED_VERSION", "params": {"agent": "Claude Code", "version": "3.0.0"}},
             "CODING_AGENT_UNSUPPORTED_VERSION", {"agent": "Claude Code", "version": "3.0.0"}),
            ({"status": "failed", "code": "CODING_AGENT_STOPPED"}, "CODING_AGENT_STOPPED", {}),
            ({"status": "failed", "code": "CODING_AGENT_APPROVAL_NEEDED"}, "CODING_AGENT_APPROVAL_NEEDED", {}),
            ({"status": "failed", "code": "CODING_AGENT_PROMPT_TOO_LONG"}, "CODING_AGENT_PROMPT_TOO_LONG", {}),
            ({"status": "failed", "code": "SOMETHING_ELSE"}, "CODING_AGENT_FAILED", {}),
            ({"status": "timeout"}, "CODING_AGENT_TIME_LIMIT", {"minutes": "20"}),
            (None, "CODING_AGENT_FAILED", {}),
        ]
        for reply, code, params in cases:
            with self.assertRaises(coding_agent.CodingAgentError) as caught:
                await self._run(_state(), reply=reply)
            self.assertEqual((caught.exception.code, caught.exception.params), (code, params), reply)


class _PausingGraph:
    """Starts the coding step, pauses on its job, then ends it once resumed."""

    def __init__(self):
        self.inputs = []

    async def astream_events(self, graph_input, config=None, version=None):
        self.inputs.append(graph_input)
        yield {"event": "on_chain_start", "name": "c", "run_id": f"c{len(self.inputs)}",
               "metadata": {"langgraph_node": "c"}}
        if len(self.inputs) > 1:
            yield {"event": "on_chain_end", "name": "c", "run_id": "c2", "metadata": {"langgraph_node": "c"},
                   "data": {"output": {"scratch": {"coding_result": "done", "coding": {"exit_status": 0}}}}}

    async def aget_state(self, config):
        if len(self.inputs) == 1:
            pending = {"type": "coding_agent", "node": "c", "job": "job_1", "time_limit_sec": 120}
            return SimpleNamespace(interrupts=[SimpleNamespace(value=pending)], tasks=[], values={})
        return SimpleNamespace(interrupts=[], tasks=[], values={"generated_response": "done", "usage": {}})


class WaitTest(unittest.IsolatedAsyncioTestCase):
    async def _run(self, replies):
        from dbos import DBOS

        self.graph = _PausingGraph()
        published = []

        async def fake_publish(run_id, event, terminal=False):
            published.append(event)
            return len(published)

        def resolve(customer_id, graph_id, checkpointer, snapshot=None):
            return self.graph, {"c": "CODING_AGENT"}, {"c": "Code"}, {"c": {}}, set(), 10

        self.recv = AsyncMock(side_effect=replies)
        self.stop = AsyncMock()
        with patch.object(runs, "_resolve_durable_graph", resolve), \
                patch.object(runs.durable_runtime, "get_checkpointer", lambda: object()), \
                published_through(fake_publish), \
                patch.object(run_events, "latest_seq", AsyncMock(return_value=0)), \
                patch.object(runs.allocator, "release_soon"), \
                patch.object(DBOS, "recv_async", self.recv), \
                patch.object(coding_jobs, "stop_job", self.stop):
            await runs._run_agent_graph("run_x", {
                "customer_id": "CU1", "client": "test", "data_type": "conversation",
                "raw_data": {"query_data": "fix it"}, "llm_provider": "openai", "agentic": True})
        return published

    async def test_the_wait_asks_no_one_keeps_the_step_open_and_uses_the_time_limit(self):
        published = await self._run([{"coding_job": "job_1", "status": "finished", "result": {}}])
        self.assertFalse(any("awaiting_input" in e for e in published))
        activity = [e["activity"] for e in published if "activity" in e]
        coding = [a for a in activity if a.get("node") == "c" and a["type"] in ("step.start", "step.end")]
        self.assertEqual([a["type"] for a in coding], ["step.start", "step.end"])
        self.assertFalse(coding[1].get("interrupted"))
        self.assertLessEqual(self.recv.await_args.kwargs["timeout_seconds"], 120)
        self.assertGreaterEqual(self.recv.await_args.kwargs["timeout_seconds"], 118)
        self.assertEqual(self.graph.inputs[1].resume["status"], "finished")
        self.stop.assert_not_awaited()

    async def test_the_time_limit_stops_the_job_and_resumes_with_a_timeout(self):
        await self._run([None])
        self.stop.assert_awaited_once_with("CU1", "job_1")
        self.assertEqual(self.graph.inputs[1].resume, {"coding_job": "job_1", "status": "timeout"})

    async def test_a_reply_for_something_else_is_dropped(self):
        await self._run([{"reply": "a late answer"}, {"coding_job": "job_9", "status": "finished"},
                         {"coding_job": "job_1", "status": "failed", "code": "CODING_AGENT_CLI_MISSING"}])
        self.assertEqual(self.recv.await_count, 3)
        self.assertEqual(self.graph.inputs[1].resume["code"], "CODING_AGENT_CLI_MISSING")



class PublishTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_batch_of_runner_events_carries_the_runs_clock(self):
        import durable_runtime
        published = []

        async def fake_publish(run_id, event, terminal=False):
            published.append((run_id, event))
            return 1

        job = {"runId": "run_1", "nodeId": NODE, "settings": {"activityStepId": f"{NODE}:1"}}
        with published_through(fake_publish), \
                patch.object(run_events, "elapsed_ms", AsyncMock(return_value=4321)):
            await durable_runtime._publish_coding_events(job, [{"seq": 1, "type": "message", "text": "Hi"}])
        run_id, event = published[0]
        self.assertEqual(run_id, "run_1")
        self.assertEqual(event["activity"]["type"], "step.coding")
        self.assertEqual(event["activity"]["at"], 4321)
        self.assertEqual(event["activity"]["id"], f"{NODE}:1")

    async def test_a_job_without_its_step_publishes_nothing(self):
        import durable_runtime
        publish = AsyncMock()
        with published_through(publish):
            await durable_runtime._publish_coding_events({"runId": "run_1", "nodeId": NODE, "settings": {}}, [{"seq": 1}])
        publish.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
