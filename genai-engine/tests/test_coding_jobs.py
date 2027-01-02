"""
Coding jobs (coding_jobs.py): the rules, and the tables against a real Postgres.

The pure rules (event numbering, state changes) always run. The table tests need a
throwaway database in CODING_TEST_DATABASE_URL and are skipped without one, e.g.:

    docker run -d --name coding-pg-test -e POSTGRES_PASSWORD=test -e POSTGRES_DB=coding \\
        -p 127.0.0.1:54329:5432 postgres:16-alpine
    CODING_TEST_DATABASE_URL=postgresql://postgres:test@127.0.0.1:54329/coding \\
        .venv/bin/python -m unittest tests.test_coding_jobs
"""
import asyncio
import os
import time
import unittest
import uuid

import coding_jobs

DB_URL = os.getenv("CODING_TEST_DATABASE_URL")


class EventNumberingTest(unittest.TestCase):
    def ev(self, *seqs):
        return [{"seq": s, "type": "message"} for s in seqs]

    def test_new_events_come_back_in_order(self):
        self.assertEqual([e["seq"] for e in coding_jobs.new_events(0, self.ev(2, 1, 3))], [1, 2, 3])

    def test_a_resent_batch_has_nothing_new(self):
        self.assertEqual(coding_jobs.new_events(3, self.ev(1, 2, 3)), [])

    def test_an_overlapping_batch_keeps_only_the_new_part(self):
        self.assertEqual([e["seq"] for e in coding_jobs.new_events(2, self.ev(1, 2, 3, 4))], [3, 4])

    def test_a_batch_that_starts_late_is_refused_with_the_number_to_resend_from(self):
        with self.assertRaises(coding_jobs.EventGap) as caught:
            coding_jobs.new_events(2, self.ev(4, 5))
        self.assertEqual(caught.exception.expected_seq, 3)

    def test_a_batch_with_a_hole_is_refused(self):
        with self.assertRaises(coding_jobs.EventGap) as caught:
            coding_jobs.new_events(0, self.ev(1, 2, 4))
        self.assertEqual(caught.exception.expected_seq, 3)


class CappedPreferenceTest(unittest.TestCase):
    chat_edit = {"level": "edit", "source": "chat", "conversationId": "C1", "projectId": "P1"}

    def test_the_step_maximum_caps_a_higher_level_and_says_so(self):
        capped = coding_jobs.capped_preference(self.chat_edit, "read")
        self.assertEqual((capped["level"], capped["source"]), ("read", "step"))

    def test_a_lower_or_equal_level_is_left_alone(self):
        for max_level in ("edit", "edit_and_run", None):
            capped = coding_jobs.capped_preference(self.chat_edit, max_level)
            self.assertEqual((capped["level"], capped["source"]), ("edit", "chat"), max_level)

    def test_nothing_saved_stays_none_whatever_the_maximum(self):
        for preference in (None, {}, {"level": None, "source": "none", "agentId": "G1"}):
            capped = coding_jobs.capped_preference(preference, "read")
            self.assertEqual((capped["level"], capped["source"]), (None, "none"))

    def test_an_unknown_level_counts_as_none(self):
        capped = coding_jobs.capped_preference({"level": "admin", "source": "chat"}, None)
        self.assertEqual((capped["level"], capped["source"]), (None, "none"))

    def test_it_keeps_where_to_save_an_answer(self):
        capped = coding_jobs.capped_preference(self.chat_edit, "read")
        self.assertEqual((capped["conversationId"], capped["projectId"], capped["agentId"]), ("C1", "P1", None))

    def test_it_carries_the_mcp_servers_the_agent_may_use_and_none_by_default(self):
        servers = [{"kind": "connector", "id": "github", "name": "GitHub"},
                   {"kind": "local", "id": "lms_1", "name": "Browser", "command": "npx", "args": ["pw"], "secretNames": []}]
        self.assertEqual(coding_jobs.capped_preference({**self.chat_edit, "mcpServers": servers}, "read")["mcpServers"], servers)
        self.assertEqual(coding_jobs.capped_preference(self.chat_edit, None)["mcpServers"], [])
        self.assertEqual(coding_jobs.capped_preference({"mcpServers": ["junk", None]}, None)["mcpServers"], [])

    def test_its_keys_are_the_contracts(self):
        import json
        path = os.path.join(os.path.dirname(__file__), "..", "..", "genai-proxy-server", "src", "test",
                            "resources", "runner-api", "job.response.json")
        with open(path) as f:
            contract = json.load(f)["preferences"]
        self.assertEqual(set(coding_jobs.capped_preference(self.chat_edit, None)), set(contract))


class StateChangeTest(unittest.TestCase):
    def test_allowed_changes(self):
        allowed = [("queued", "running"), ("queued", "failed"), ("queued", "stopped"),
                   ("running", "finished"), ("running", "failed"), ("running", "stopped")]
        for current, target in allowed:
            self.assertTrue(coding_jobs.can_move(current, target), (current, target))

    def test_everything_else_is_refused(self):
        refused = [("queued", "finished"), ("running", "queued"), ("finished", "failed"),
                   ("failed", "running"), ("stopped", "finished"), ("finished", "finished")]
        for current, target in refused:
            self.assertFalse(coding_jobs.can_move(current, target), (current, target))


@unittest.skipUnless(DB_URL, "set CODING_TEST_DATABASE_URL to a throwaway Postgres")
class CodingJobTablesTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        from psycopg.rows import dict_row
        from psycopg_pool import AsyncConnectionPool

        self.pool = AsyncConnectionPool(
            conninfo=DB_URL, min_size=1, max_size=4, open=False,
            kwargs={"autocommit": True, "prepare_threshold": 0, "row_factory": dict_row},
        )
        await self.pool.open(wait=True, timeout=10)
        async with self.pool.connection() as conn:
            await conn.execute(f"DROP TABLE IF EXISTS {coding_jobs.JOBS_TABLE}, {coding_jobs.RUNNERS_TABLE}, {coding_jobs.QUESTIONS_TABLE}")
        self.sent = []

        async def notify(run_id, message):
            self.sent.append((run_id, message))

        await coding_jobs.setup(self.pool, notify_run=notify)
        self.customer = f"CU{uuid.uuid4().hex[:10].upper()}"
        self.runner = str(uuid.uuid4())

    async def asyncTearDown(self):
        await self.pool.close()

    async def _job(self, runner=None, run_id="run_1", node_id="code", preferences=None):
        return await coding_jobs.create_job(
            self.customer, run_id, node_id, runner or self.runner,
            {"agent": "claude-code", "workspace": "repo"}, "Fix the tests.", preferences or {"level": "edit"})

    async def _age_heartbeat(self, seconds):
        async with self.pool.connection() as conn:
            await conn.execute(
                f"UPDATE {coding_jobs.RUNNERS_TABLE} SET last_heartbeat = now() - make_interval(secs => %s)"
                " WHERE customer_id = %s", (seconds, self.customer))

    async def _age_jobs(self, seconds):
        async with self.pool.connection() as conn:
            await conn.execute(
                f"UPDATE {coding_jobs.JOBS_TABLE} SET created_at = now() - make_interval(secs => %s)"
                " WHERE customer_id = %s", (seconds, self.customer))

    async def test_the_runner_gets_the_instruction_the_turn_was_picked_with(self):
        picked = {"id": "INS-1", "name": "Reviewer", "version": "2", "text": "Cite\x00 every source."}
        await coding_jobs.create_job(self.customer, "run_1", "code", self.runner, {}, "p", instructions=picked)
        claimed = await coding_jobs.claim_next_job(self.customer, self.runner)
        self.assertEqual(claimed["instructions"], {**picked, "text": "Cite\ufffd every source."})
        await coding_jobs.create_job(self.customer, "run_2", "code", self.runner, {}, "p")
        self.assertIsNone((await coding_jobs.claim_next_job(self.customer, self.runner))["instructions"])

    async def test_setup_twice_is_harmless(self):
        await coding_jobs.setup(self.pool)
        await coding_jobs.setup(self.pool)

    async def test_register_then_heartbeat(self):
        runner = await coding_jobs.register_runner(
            self.customer, self.runner, "Neel's Mac", "0.1.0", [{"id": "claude-code", "version": "2.1"}])
        self.assertEqual(runner["runnerId"], self.runner)
        self.assertEqual(runner["adapters"], [{"id": "claude-code", "version": "2.1"}])
        self.assertEqual(await coding_jobs.heartbeat(self.customer, self.runner), {"stopJobIds": []})
        self.assertTrue(await coding_jobs.is_online(self.customer, self.runner))

    async def test_registering_again_updates_the_runner(self):
        await coding_jobs.register_runner(self.customer, self.runner, "Old", "0.1.0", [])
        runner = await coding_jobs.register_runner(self.customer, self.runner, "New", "0.2.0", [])
        self.assertEqual((runner["deviceName"], runner["appVersion"]), ("New", "0.2.0"))

    async def test_a_heartbeat_from_an_unknown_runner_is_refused(self):
        self.assertIsNone(await coding_jobs.heartbeat(self.customer, self.runner))

    async def test_a_runner_is_offline_after_two_minutes_without_a_heartbeat(self):
        await coding_jobs.register_runner(self.customer, self.runner, None, None, [])
        await self._age_heartbeat(coding_jobs.OFFLINE_AFTER_SEC + 1)
        self.assertFalse(await coding_jobs.is_online(self.customer, self.runner))
        await coding_jobs.heartbeat(self.customer, self.runner)
        self.assertTrue(await coding_jobs.is_online(self.customer, self.runner))

    async def test_another_account_does_not_see_the_runner(self):
        await coding_jobs.register_runner(self.customer, self.runner, None, None, [])
        self.assertFalse(await coding_jobs.is_online("CUOTHER", self.runner))
        self.assertIsNone(await coding_jobs.heartbeat("CUOTHER", self.runner))
        self.assertTrue(await coding_jobs.is_registered(self.customer, self.runner))
        self.assertFalse(await coding_jobs.is_registered("CUOTHER", self.runner))

    async def test_creating_a_job_twice_with_its_id_is_harmless(self):
        first = await coding_jobs.create_job(self.customer, "run_1", "code", self.runner, {}, "p", job_id="job_fixed")
        second = await coding_jobs.create_job(self.customer, "run_1", "code", self.runner, {}, "p", job_id="job_fixed")
        self.assertEqual(first["jobId"], second["jobId"])
        self.assertEqual(second["status"], "queued")

    async def test_claim_takes_the_oldest_queued_job_once(self):
        first = await self._job(run_id="run_a")
        await self._job(run_id="run_b")
        claimed = await coding_jobs.claim_next_job(self.customer, self.runner)
        self.assertEqual((claimed["jobId"], claimed["status"]), (first["jobId"], "running"))
        self.assertIsNotNone(claimed["startedAt"])
        again = await coding_jobs.claim_next_job(self.customer, self.runner)
        self.assertNotEqual(again["jobId"], first["jobId"])
        self.assertIsNone(await coding_jobs.claim_next_job(self.customer, self.runner))

    async def test_a_runner_only_claims_its_own_jobs(self):
        await self._job(runner=str(uuid.uuid4()))
        self.assertIsNone(await coding_jobs.claim_next_job(self.customer, self.runner))
        await self._job()
        self.assertIsNone(await coding_jobs.claim_next_job("CUOTHER", self.runner))

    async def test_two_claims_at_once_never_take_the_same_job(self):
        await self._job()
        results = await asyncio.gather(*(coding_jobs.claim_next_job(self.customer, self.runner) for _ in range(4)))
        self.assertEqual(len([r for r in results if r is not None]), 1)

    async def test_long_poll_returns_a_job_created_while_waiting(self):
        async def create_later():
            await asyncio.sleep(0.2)
            await self._job()

        started = time.monotonic()
        job, _ = await asyncio.gather(
            coding_jobs.wait_for_job(self.customer, self.runner, 5, poll_sec=0.1), create_later())
        self.assertIsNotNone(job)
        self.assertLess(time.monotonic() - started, 1.0)

    async def test_long_poll_returns_nothing_at_the_end_of_the_wait(self):
        started = time.monotonic()
        self.assertIsNone(await coding_jobs.wait_for_job(self.customer, self.runner, 0.6, poll_sec=0.2))
        self.assertGreaterEqual(time.monotonic() - started, 0.55)

    async def test_a_batch_sent_twice_is_kept_once(self):
        await self._job()
        job = await coding_jobs.claim_next_job(self.customer, self.runner)
        batch = [{"seq": 1, "type": "message"}, {"seq": 2, "type": "command"}]
        view, fresh = await coding_jobs.accept_events(self.customer, self.runner, job["jobId"], batch)
        self.assertEqual((view["lastSeq"], len(fresh)), (2, 2))
        view, fresh = await coding_jobs.accept_events(self.customer, self.runner, job["jobId"], batch)
        self.assertEqual((view["lastSeq"], len(fresh)), (2, 0))

    async def test_a_batch_with_a_gap_is_refused(self):
        await self._job()
        job = await coding_jobs.claim_next_job(self.customer, self.runner)
        await coding_jobs.accept_events(self.customer, self.runner, job["jobId"], [{"seq": 1}])
        with self.assertRaises(coding_jobs.EventGap) as caught:
            await coding_jobs.accept_events(self.customer, self.runner, job["jobId"], [{"seq": 3}])
        self.assertEqual(caught.exception.expected_seq, 2)

    async def test_events_for_a_job_that_is_not_running_are_refused(self):
        queued = await self._job()
        with self.assertRaises(coding_jobs.JobNotRunning):
            await coding_jobs.accept_events(self.customer, self.runner, queued["jobId"], [{"seq": 1}])

    async def test_another_runner_or_account_cannot_send_events(self):
        await self._job()
        job = await coding_jobs.claim_next_job(self.customer, self.runner)
        with self.assertRaises(coding_jobs.JobNotFound):
            await coding_jobs.accept_events(self.customer, str(uuid.uuid4()), job["jobId"], [{"seq": 1}])
        with self.assertRaises(coding_jobs.JobNotFound):
            await coding_jobs.accept_events("CUOTHER", self.runner, job["jobId"], [{"seq": 1}])

    async def test_one_job_per_chat_turn_step_and_pass(self):
        """The runs of one turn on two models share its turn: only the first gets the job."""
        await coding_jobs.create_job(self.customer, "run_a", "code", self.runner, {}, "p", job_id="job_turn_a", turn_key="m1|code|1")
        with self.assertRaises(coding_jobs.TurnTaken):
            await coding_jobs.create_job(self.customer, "run_b", "code", self.runner, {}, "p", job_id="job_turn_b", turn_key="m1|code|1")
        self.assertIsNone(await coding_jobs.get_job(self.customer, "job_turn_b"))
        # A replay of the first run finds its own job again.
        replay = await coding_jobs.create_job(self.customer, "run_a", "code", self.runner, {}, "p", job_id="job_turn_a", turn_key="m1|code|1")
        self.assertEqual(replay["jobId"], "job_turn_a")
        # The next pass of the step, another account, and runs with no turn are not held back.
        await coding_jobs.create_job(self.customer, "run_a", "code", self.runner, {}, "p", job_id="job_turn_a2", turn_key="m1|code|2")
        await coding_jobs.create_job("CU_other", "run_c", "code", self.runner, {}, "p", job_id="job_turn_c", turn_key="m1|code|1")
        await coding_jobs.create_job(self.customer, "run_d", "code", self.runner, {}, "p", job_id="job_turn_d")
        await coding_jobs.create_job(self.customer, "run_e", "code", self.runner, {}, "p", job_id="job_turn_e")

    async def test_finish_keeps_the_result_and_resumes_the_run(self):
        await self._job(run_id="run_finish")
        job = await coding_jobs.claim_next_job(self.customer, self.runner)
        result = {"finalAnswer": "Done.", "exitStatus": 0}
        view = await coding_jobs.finish_job(self.customer, self.runner, job["jobId"], result)
        self.assertEqual(view["status"], "finished")
        self.assertEqual(self.sent, [("run_finish", {"coding_job": job["jobId"], "status": "finished", "result": result})])

    async def test_text_with_nul_is_kept_and_resumes_the_run(self):
        """A binary file or a command's raw bytes can put NUL in a CLI's text; Postgres can't store it."""
        await self._job(run_id="run_nul")
        job = await coding_jobs.claim_next_job(self.customer, self.runner)
        result = {"finalAnswer": "Done.", "diff": "Binary\x00file", "events": [{"text": "a\x00b"}]}
        view = await coding_jobs.finish_job(self.customer, self.runner, job["jobId"], result)
        self.assertEqual(view["status"], "finished")
        kept = {"finalAnswer": "Done.", "diff": "Binary\ufffdfile", "events": [{"text": "a\ufffdb"}]}
        self.assertEqual(self.sent, [("run_nul", {"coding_job": job["jobId"], "status": "finished", "result": kept})])
        row = await coding_jobs.get_job(self.customer, job["jobId"])
        self.assertEqual(row["result"], kept)

    async def test_failure_params_with_nul_are_kept(self):
        await self._job(run_id="run_nul_fail")
        job = await coding_jobs.claim_next_job(self.customer, self.runner)
        view = await coding_jobs.fail_job(self.customer, job["jobId"], "CODING_AGENT_FAILED", {"detail": "x\x00y"}, runner_id=self.runner)
        self.assertEqual(view["status"], "failed")
        self.assertEqual(self.sent[0][1]["params"], {"detail": "x\ufffdy"})

    async def test_a_job_ends_only_once(self):
        await self._job()
        job = await coding_jobs.claim_next_job(self.customer, self.runner)
        await coding_jobs.finish_job(self.customer, self.runner, job["jobId"], {})
        with self.assertRaises(coding_jobs.InvalidTransition):
            await coding_jobs.finish_job(self.customer, self.runner, job["jobId"], {})
        with self.assertRaises(coding_jobs.InvalidTransition):
            await coding_jobs.fail_job(self.customer, job["jobId"], "X", runner_id=self.runner)
        self.assertEqual(len(self.sent), 1)

    async def test_fail_resumes_the_run_with_the_code(self):
        await self._job(run_id="run_fail")
        job = await coding_jobs.claim_next_job(self.customer, self.runner)
        view = await coding_jobs.fail_job(self.customer, job["jobId"], "CODING_AGENT_CLI_MISSING",
                                          {"agent": "codex"}, runner_id=self.runner)
        self.assertEqual((view["status"], view["errorCode"]), ("failed", "CODING_AGENT_CLI_MISSING"))
        self.assertEqual(self.sent[0][1]["code"], "CODING_AGENT_CLI_MISSING")

    async def test_a_stopped_job_is_reported_to_its_runner_heartbeat(self):
        await coding_jobs.register_runner(self.customer, self.runner, None, None, [])
        await self._job()
        job = await coding_jobs.claim_next_job(self.customer, self.runner)
        stopped = await coding_jobs.stop_job(self.customer, job["jobId"])
        self.assertEqual(stopped["status"], "stopped")
        self.assertEqual(self.sent, [])
        self.assertEqual(await coding_jobs.heartbeat(self.customer, self.runner), {"stopJobIds": [job["jobId"]]})

    async def _hand_out(self, seconds_ago: int):
        await coding_jobs.register_runner(self.customer, self.runner, None, None, [])
        await self._job()
        job = await coding_jobs.claim_next_job(self.customer, self.runner)
        async with self.pool.connection() as conn:
            await conn.execute(f"UPDATE {coding_jobs.JOBS_TABLE} SET started_at = now() - make_interval(secs => %s)"
                               " WHERE job_id = %s", (seconds_ago, job["jobId"]))
        return job

    async def test_a_job_the_runner_never_got_is_queued_again(self):
        job = await self._hand_out(coding_jobs.LOST_HANDOFF_SEC + 5)
        await coding_jobs.heartbeat(self.customer, self.runner, holding=None)
        again = await coding_jobs.claim_next_job(self.customer, self.runner)
        self.assertEqual(again["jobId"], job["jobId"])
        self.assertEqual(again["status"], "running")

    async def test_a_job_the_runner_holds_stays_running(self):
        job = await self._hand_out(coding_jobs.LOST_HANDOFF_SEC + 5)
        await coding_jobs.heartbeat(self.customer, self.runner, holding=job["jobId"])
        self.assertIsNone(await coding_jobs.claim_next_job(self.customer, self.runner))
        self.assertEqual((await coding_jobs.get_job(self.customer, job["jobId"]))["status"], "running")

    async def test_a_job_just_handed_out_stays_running_while_it_is_on_the_way(self):
        await self._hand_out(2)
        await coding_jobs.heartbeat(self.customer, self.runner, holding=None)
        self.assertIsNone(await coding_jobs.claim_next_job(self.customer, self.runner))

    async def test_a_job_that_sent_events_is_never_queued_again(self):
        job = await self._hand_out(coding_jobs.LOST_HANDOFF_SEC + 5)
        await coding_jobs.accept_events(self.customer, self.runner, job["jobId"], [{"seq": 1, "type": "message", "text": "hi"}])
        await coding_jobs.heartbeat(self.customer, self.runner, holding=None)
        self.assertIsNone(await coding_jobs.claim_next_job(self.customer, self.runner))

    async def test_a_heartbeat_that_says_nothing_about_its_job_changes_nothing(self):
        await self._hand_out(coding_jobs.LOST_HANDOFF_SEC + 5)
        await coding_jobs.heartbeat(self.customer, self.runner)
        self.assertIsNone(await coding_jobs.claim_next_job(self.customer, self.runner))

    async def test_the_run_dialogs_servers_are_kept_on_a_job_that_had_none_saved(self):
        await coding_jobs.register_runner(self.customer, self.runner, None, None, [])
        await self._job()
        job = await coding_jobs.claim_next_job(self.customer, self.runner)
        servers = [{"kind": "connector", "id": "deepwiki", "name": "DeepWiki"}]
        view = await coding_jobs.allow_servers(self.customer, self.runner, job["jobId"], servers)
        self.assertEqual(view["preferences"]["mcpServers"], servers)
        self.assertEqual((await coding_jobs.get_job(self.customer, job["jobId"]))["preferences"]["mcpServers"], servers)

    async def test_the_run_dialogs_servers_are_refused_for_a_saved_preference_another_runner_or_an_ended_job(self):
        await coding_jobs.register_runner(self.customer, self.runner, None, None, [])
        await self._job(preferences={"level": "edit", "source": "chat", "conversationId": "C1", "mcpServers": []})
        job = await coding_jobs.claim_next_job(self.customer, self.runner)
        servers = [{"kind": "connector", "id": "deepwiki", "name": "DeepWiki"}]
        with self.assertRaises(coding_jobs.ServersAlreadySaved):
            await coding_jobs.allow_servers(self.customer, self.runner, job["jobId"], servers)
        with self.assertRaises(coding_jobs.JobNotFound):
            await coding_jobs.allow_servers(self.customer, "other-runner", job["jobId"], servers)
        await coding_jobs.finish_job(self.customer, self.runner, job["jobId"], {})
        with self.assertRaises(coding_jobs.JobNotRunning):
            await coding_jobs.allow_servers(self.customer, self.runner, job["jobId"], servers)

    async def test_stopping_an_ended_job_changes_nothing(self):
        await self._job()
        job = await coding_jobs.claim_next_job(self.customer, self.runner)
        await coding_jobs.finish_job(self.customer, self.runner, job["jobId"], {})
        self.assertIsNone(await coding_jobs.stop_job(self.customer, job["jobId"]))

    async def test_the_sweep_fails_jobs_whose_runner_went_offline(self):
        await coding_jobs.register_runner(self.customer, self.runner, None, None, [])
        await self._job(run_id="run_gone")
        job = await coding_jobs.claim_next_job(self.customer, self.runner)
        self.assertEqual(await coding_jobs.sweep_disconnected(), 0)
        await self._age_heartbeat(coding_jobs.OFFLINE_AFTER_SEC + 5)
        await self._age_jobs(coding_jobs.OFFLINE_AFTER_SEC + 5)
        self.assertGreaterEqual(await coding_jobs.sweep_disconnected(), 1)
        row = await coding_jobs.get_job(self.customer, job["jobId"])
        self.assertEqual((row["status"], row["error_code"]), ("failed", coding_jobs.DISCONNECTED_CODE))
        self.assertIn(("run_gone", {"coding_job": job["jobId"], "status": "failed",
                                    "code": coding_jobs.DISCONNECTED_CODE, "params": {}}), self.sent)

    async def test_a_listener_receives_only_new_events(self):
        received = []

        async def listener(job, events):
            received.append([e["seq"] for e in events])

        coding_jobs.set_event_listener(listener)
        self.addCleanup(coding_jobs.set_event_listener, None)
        await self._job()
        job = await coding_jobs.claim_next_job(self.customer, self.runner)
        view, fresh = await coding_jobs.accept_events(self.customer, self.runner, job["jobId"], [{"seq": 1}])
        await coding_jobs.publish_events(view, fresh)
        view, fresh = await coding_jobs.accept_events(self.customer, self.runner, job["jobId"], [{"seq": 1}])
        await coding_jobs.publish_events(view, fresh)
        self.assertEqual(received, [[1]])

    async def _jobs_left(self):
        async with self.pool.connection() as conn:
            cur = await conn.execute(f"SELECT customer_id, run_id FROM {coding_jobs.JOBS_TABLE} ORDER BY customer_id, run_id")
            return [(row["customer_id"], row["run_id"]) for row in await cur.fetchall()]

    async def _job_of(self, customer, run_id, conversation_id=None, agent_id=None):
        await coding_jobs.create_job(customer, run_id, "code", self.runner, {}, "Fix the tests.",
                                     coding_jobs.capped_preference({"conversationId": conversation_id, "agentId": agent_id}, None))

    async def test_deleting_a_chat_deletes_its_jobs_whoever_ran_them(self):
        editor = f"CU{uuid.uuid4().hex[:10].upper()}"
        await self._job_of(self.customer, "run_owner", conversation_id="C1")
        await self._job_of(editor, "run_editor", conversation_id="C1")
        await self._job_of(self.customer, "run_other_chat", conversation_id="C2")
        await self._job_of(self.customer, "run_test", agent_id="G1")

        self.assertEqual(await coding_jobs.delete_conversation_jobs(["C1"]), 2)

        self.assertEqual(await self._jobs_left(), [(self.customer, "run_other_chat"), (self.customer, "run_test")])
        self.assertEqual(await coding_jobs.delete_conversation_jobs(["C1"]), 0)

    async def test_deleting_runs_deletes_only_the_accounts_jobs_of_them(self):
        other = f"CU{uuid.uuid4().hex[:10].upper()}"
        await self._job_of(self.customer, "test_a", agent_id="G1")
        await self._job_of(self.customer, "test_b", agent_id="G1")
        await self._job_of(other, "test_a", agent_id="G1")

        self.assertEqual(await coding_jobs.delete_run_jobs(self.customer, ["test_a", "test_missing"]), 1)

        self.assertEqual(sorted(await self._jobs_left()), sorted([(self.customer, "test_b"), (other, "test_a")]))
        self.assertEqual(await coding_jobs.delete_run_jobs(self.customer, ["test_a"]), 0)

    async def test_deleting_an_account_deletes_its_jobs_in_every_chat_and_its_runners(self):
        owner = f"CU{uuid.uuid4().hex[:10].upper()}"
        await coding_jobs.register_runner(self.customer, self.runner, "Neel's Mac", "0.1.0", [{"id": "claude-code"}])
        await coding_jobs.register_runner(owner, str(uuid.uuid4()), "Owner's Mac", "0.1.0", [])
        await self._job_of(self.customer, "run_own_chat", conversation_id="C1")
        # A chat someone else owns and shared with this account to edit: this account's Mac ran it.
        await self._job_of(self.customer, "run_shared_chat", conversation_id="C_OWNER")
        await self._job_of(owner, "run_owner", conversation_id="C_OWNER")

        self.assertEqual(await coding_jobs.delete_customer(self.customer), {"jobs": 2, "runners": 1})

        self.assertEqual(await self._jobs_left(), [(owner, "run_owner")])
        self.assertFalse(await coding_jobs.is_registered(self.customer, self.runner))
        async with self.pool.connection() as conn:
            cur = await conn.execute(f"SELECT customer_id FROM {coding_jobs.RUNNERS_TABLE}")
            self.assertEqual([row["customer_id"] for row in await cur.fetchall()], [owner])
        self.assertEqual(await coding_jobs.delete_customer(self.customer), {"jobs": 0, "runners": 0})

    async def test_a_run_still_waiting_on_a_deleted_job_is_told_it_stopped(self):
        await self._job_of(self.customer, "run_running", conversation_id="C1")
        await coding_jobs.claim_next_job(self.customer, self.runner)
        await self._job_of(self.customer, "run_queued", conversation_id="C1")
        await self._job_of(self.customer, "run_done", conversation_id="C1")
        done = await self._row_of("run_done")
        async with self.pool.connection() as conn:
            await conn.execute(f"UPDATE {coding_jobs.JOBS_TABLE} SET status = 'finished', ended_at = now() WHERE job_id = %s",
                               (done["job_id"],))
        self.sent.clear()

        self.assertEqual(await coding_jobs.delete_conversation_jobs(["C1"]), 3)

        told = sorted((run_id, message["status"], message["code"]) for run_id, message in self.sent)
        self.assertEqual(told, [("run_queued", "stopped", "CODING_AGENT_STOPPED"), ("run_running", "stopped", "CODING_AGENT_STOPPED")])

    async def _row_of(self, run_id):
        async with self.pool.connection() as conn:
            cur = await conn.execute(f"SELECT * FROM {coding_jobs.JOBS_TABLE} WHERE run_id = %s", (run_id,))
            return await cur.fetchone()

    async def test_naming_nothing_deletes_nothing(self):
        await self._job_of(self.customer, "run_1", conversation_id="C1")
        self.assertEqual(await coding_jobs.delete_conversation_jobs([]), 0)
        self.assertEqual(await coding_jobs.delete_conversation_jobs([""]), 0)
        self.assertEqual(await coding_jobs.delete_run_jobs(self.customer, []), 0)
        self.assertEqual(await coding_jobs.delete_customer("CUNOBODY"), {"jobs": 0, "runners": 0})
        self.assertEqual(await self._jobs_left(), [(self.customer, "run_1")])


if __name__ == "__main__":
    unittest.main()


@unittest.skipUnless(DB_URL, "set CODING_TEST_DATABASE_URL to a throwaway Postgres")
class CodingQuestionTablesTest(CodingJobTablesTest):
    """A coding agent's questions to the person (UA-480), on the same tables."""

    QUESTION = {"type": "coding_question", "request_id": "toolu_1:0", "prompt": "Which colour?",
                "options": [{"label": "Red"}, {"label": "Blue"}], "multiSelect": False, "tool": "AskUserQuestion"}

    async def _running_job(self):
        await coding_jobs.register_runner(self.customer, self.runner, "Mac", "0.2.3", [])
        job = await self._job()
        claimed = await coding_jobs.claim_next_job(self.customer, self.runner)
        self.assertEqual(claimed["jobId"], job["jobId"])
        return job["jobId"]

    async def test_a_question_is_kept_open_on_the_running_job_with_its_request_id(self):
        job_id = await self._running_job()
        job, question = await coding_jobs.ask_question(self.customer, self.runner, job_id, self.QUESTION)
        self.assertEqual(job["jobId"], job_id)
        self.assertTrue(question["questionId"].startswith("cq_"))
        self.assertEqual((question["requestId"], question["status"], question["reply"]), ("toolu_1:0", "queued", None))
        got = await coding_jobs.get_question(self.customer, self.runner, job_id, question["questionId"])
        self.assertEqual(got, question)

    async def test_only_the_runners_running_job_can_ask(self):
        job_id = await self._running_job()
        with self.assertRaises(coding_jobs.JobNotFound):
            await coding_jobs.ask_question(self.customer, "someone-else", job_id, self.QUESTION)
        await coding_jobs.finish_job(self.customer, self.runner, job_id, {"finalAnswer": "done"})
        with self.assertRaises(coding_jobs.JobNotRunning):
            await coding_jobs.ask_question(self.customer, self.runner, job_id, self.QUESTION)

    async def test_the_answer_reaches_the_question_by_run_and_request_id(self):
        job_id = await self._running_job()
        _, first = await coding_jobs.ask_question(self.customer, self.runner, job_id, self.QUESTION)
        _, second = await coding_jobs.ask_question(self.customer, self.runner, job_id, {**self.QUESTION, "request_id": "toolu_1:1", "prompt": "Which size?"})
        self.assertTrue(await coding_jobs.answer_question("run_1", "toolu_1:0", "Blue", ["Blue"]))
        answered = await coding_jobs.get_question(self.customer, self.runner, job_id, first["questionId"])
        self.assertEqual((answered["status"], answered["reply"], answered["selections"]), ("answered", "Blue", ["Blue"]))
        still = await coding_jobs.get_question(self.customer, self.runner, job_id, second["questionId"])
        self.assertEqual(still["status"], "queued")
        self.assertFalse(await coding_jobs.answer_question("run_1", "toolu_1:0", "Red"), "answered once")

    async def test_an_answer_without_a_request_id_goes_to_the_newest_open_question(self):
        job_id = await self._running_job()
        await coding_jobs.ask_question(self.customer, self.runner, job_id, self.QUESTION)
        _, newest = await coding_jobs.ask_question(self.customer, self.runner, job_id, {**self.QUESTION, "request_id": "toolu_1:1"})
        self.assertTrue(await coding_jobs.answer_question("run_1", None, "Large"))
        got = await coding_jobs.get_question(self.customer, self.runner, job_id, newest["questionId"])
        self.assertEqual((got["status"], got["reply"], got["selections"]), ("answered", "Large", None))

    async def test_a_run_with_no_open_question_takes_no_answer(self):
        await self._running_job()
        self.assertFalse(await coding_jobs.answer_question("run_1", None, "hello"))
        self.assertFalse(await coding_jobs.answer_question("run_other", "toolu_1:0", "hello"))

    async def test_waiting_for_the_answer_returns_when_it_comes(self):
        job_id = await self._running_job()
        _, question = await coding_jobs.ask_question(self.customer, self.runner, job_id, self.QUESTION)
        still = await coding_jobs.wait_for_answer(self.customer, self.runner, job_id, question["questionId"], 0.2, poll_sec=0.05)
        self.assertEqual(still["status"], "queued")

        async def answer_soon():
            await asyncio.sleep(0.15)
            await coding_jobs.answer_question("run_1", "toolu_1:0", "Blue")

        started = time.monotonic()
        answered, _ = await asyncio.gather(
            coding_jobs.wait_for_answer(self.customer, self.runner, job_id, question["questionId"], 5, poll_sec=0.05),
            answer_soon())
        self.assertEqual((answered["status"], answered["reply"]), ("answered", "Blue"))
        self.assertLess(time.monotonic() - started, 2)
        self.assertIsNone(await coding_jobs.wait_for_answer(self.customer, "someone-else", job_id, question["questionId"], 0))

    async def test_a_job_that_ends_withdraws_its_open_questions(self):
        job_id = await self._running_job()
        _, open_one = await coding_jobs.ask_question(self.customer, self.runner, job_id, self.QUESTION)
        _, answered = await coding_jobs.ask_question(self.customer, self.runner, job_id, {**self.QUESTION, "request_id": "toolu_1:1"})
        await coding_jobs.answer_question("run_1", "toolu_1:1", "Blue")
        await coding_jobs.fail_job(self.customer, job_id, "CODING_AGENT_STOPPED", runner_id=self.runner)
        self.assertEqual((await coding_jobs.get_question(self.customer, self.runner, job_id, open_one["questionId"]))["status"], "withdrawn")
        self.assertEqual((await coding_jobs.get_question(self.customer, self.runner, job_id, answered["questionId"]))["status"], "answered")
        self.assertFalse(await coding_jobs.answer_question("run_1", "toolu_1:0", "late"))

    async def test_stopping_the_run_withdraws_its_questions_and_deleting_the_job_removes_them(self):
        job_id = await self._running_job()
        _, question = await coding_jobs.ask_question(self.customer, self.runner, job_id, self.QUESTION)
        self.assertEqual(await coding_jobs.stop_run_jobs("run_1"), [job_id])
        self.assertEqual((await coding_jobs.get_question(self.customer, self.runner, job_id, question["questionId"]))["status"], "withdrawn")
        self.assertEqual(await coding_jobs.delete_run_jobs(self.customer, ["run_1"]), 1)
        self.assertIsNone(await coding_jobs.get_question(self.customer, self.runner, job_id, question["questionId"]))

    def test_phase_events_sort_before_the_runners_events(self):
        self.assertEqual(coding_jobs.phase_event("claimed"), {"type": "phase", "phase": "claimed", "seq": -1})
        self.assertEqual(coding_jobs.phase_event("started"), {"type": "phase", "phase": "started", "seq": 0})
