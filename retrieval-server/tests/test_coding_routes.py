"""
The coding job API the proxy calls (routes/coding.py): status codes and bodies, over a
patched coding_jobs. Also checks the job and runner objects against the runner API
contract the proxy and the Mac app share (genai-proxy-server/src/test/resources/runner-api).
"""
import json
import os
import unittest
from datetime import datetime, timezone
from unittest.mock import AsyncMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

import coding_jobs
from routes.coding import router

CONTRACT_DIR = os.path.join(os.path.dirname(__file__), "..", "..", "genai-proxy-server", "src", "test", "resources", "runner-api")


def contract(name):
    with open(os.path.join(CONTRACT_DIR, name)) as f:
        return json.load(f)


def job_row(**overrides):
    now = datetime(2026, 12, 12, 10, 0, tzinfo=timezone.utc)
    row = {
        "job_id": "job_1", "customer_id": "CU1", "run_id": "run_1", "node_id": "code", "runner_id": "r1",
        "status": "running", "settings": {"agent": "claude-code"}, "prompt": "Fix it.", "preferences": None,
        "result": None, "error_code": None, "error_params": None, "last_seq": 0,
        "created_at": now, "started_at": now, "ended_at": None,
    }
    row.update(overrides)
    return row


class ContractTest(unittest.TestCase):
    def test_a_job_has_exactly_the_contract_keys(self):
        self.assertEqual(set(coding_jobs.job_view(job_row())), set(contract("job.response.json")))

    def test_a_runner_has_exactly_the_contract_keys(self):
        row = {"runner_id": "r1", "device_name": "Mac", "app_version": "0.1.0", "adapters": [],
               "last_heartbeat": datetime(2026, 12, 12, tzinfo=timezone.utc)}
        self.assertEqual(set(coding_jobs.runner_view(row)), set(contract("runner.response.json")))

    def test_the_events_reply_has_exactly_the_contract_keys(self):
        self.assertEqual({"jobId", "lastSeq", "accepted"}, set(contract("events.response.json")))


class RoutesTest(unittest.TestCase):
    def setUp(self):
        app = FastAPI()
        app.include_router(router)
        self.client = TestClient(app)
        patcher = patch("durable_runtime.is_ready", return_value=True)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_everything_answers_503_when_durable_runs_are_off(self):
        with patch("durable_runtime.is_ready", return_value=False):
            self.assertEqual(self.client.get("/coding/runners/next-job", params={"customer_id": "c", "runner_id": "r"}).status_code, 503)

    def registered(self, value=True):
        return patch.object(coding_jobs, "is_registered", AsyncMock(return_value=value))

    def test_next_job_for_a_runner_this_account_never_registered_is_404(self):
        with self.registered(False), patch.object(coding_jobs, "wait_for_job", AsyncMock()) as wait:
            response = self.client.get("/coding/runners/next-job", params={"customer_id": "c", "runner_id": "r"})
        self.assertEqual(response.status_code, 404)
        self.assertEqual(response.json()["detail"]["error"], "runner not registered")
        wait.assert_not_awaited()

    def test_next_job_is_204_after_an_empty_wait_and_caps_the_wait(self):
        with self.registered(), patch.object(coding_jobs, "wait_for_job", AsyncMock(return_value=None)) as wait:
            response = self.client.get("/coding/runners/next-job", params={"customer_id": "c", "runner_id": "r", "wait": 999})
        self.assertEqual(response.status_code, 204)
        self.assertEqual(wait.await_args.args, ("c", "r", 25))

    def test_next_job_returns_the_job(self):
        job = coding_jobs.job_view(job_row())
        with self.registered(), patch.object(coding_jobs, "wait_for_job", AsyncMock(return_value=job)):
            response = self.client.get("/coding/runners/next-job", params={"customer_id": "c", "runner_id": "r"})
        self.assertEqual(response.json()["jobId"], "job_1")

    def test_a_heartbeat_passes_on_the_job_the_runner_holds_only_when_it_says(self):
        with patch.object(coding_jobs, "heartbeat", AsyncMock(return_value={"stopJobIds": []})) as beat:
            self.client.post("/coding/runners/heartbeat", json={"customer_id": "c", "runner_id": "r", "job_id": None})
            self.client.post("/coding/runners/heartbeat", json={"customer_id": "c", "runner_id": "r", "job_id": "job_1"})
            self.client.post("/coding/runners/heartbeat", json={"customer_id": "c", "runner_id": "r"})
        self.assertEqual([c.kwargs for c in beat.await_args_list], [{"holding": None}, {"holding": "job_1"}, {}])

    def test_a_heartbeat_from_an_unknown_runner_is_404(self):
        with patch.object(coding_jobs, "heartbeat", AsyncMock(return_value=None)):
            response = self.client.post("/coding/runners/heartbeat", json={"customer_id": "c", "runner_id": "r"})
        self.assertEqual(response.status_code, 404)

    def test_event_refusals(self):
        body = {"customer_id": "c", "runner_id": "r", "events": [{"seq": 1}]}
        cases = [
            (coding_jobs.JobNotFound("job_1"), 404, "job not found"),
            (coding_jobs.JobNotRunning("finished"), 409, "job not running"),
            (coding_jobs.EventGap(3), 409, "event gap"),
        ]
        for error, status, message in cases:
            with patch.object(coding_jobs, "accept_events", AsyncMock(side_effect=error)):
                response = self.client.post("/coding/jobs/job_1/events", json=body)
            self.assertEqual(response.status_code, status, message)
            self.assertEqual(response.json()["detail"]["error"], message)
        with patch.object(coding_jobs, "accept_events", AsyncMock(side_effect=coding_jobs.EventGap(3))):
            self.assertEqual(self.client.post("/coding/jobs/job_1/events", json=body).json()["detail"]["expected_seq"], 3)

    def test_events_need_numbers_and_a_bounded_batch(self):
        bad = self.client.post("/coding/jobs/job_1/events", json={"customer_id": "c", "runner_id": "r", "events": [{"type": "x"}]})
        self.assertEqual(bad.status_code, 422)
        big = self.client.post("/coding/jobs/job_1/events", json={
            "customer_id": "c", "runner_id": "r", "events": [{"seq": i} for i in range(1, 502)]})
        self.assertEqual(big.status_code, 413)

    def test_accepted_events_go_to_the_run(self):
        job = coding_jobs.job_view(job_row(last_seq=2))
        with patch.object(coding_jobs, "accept_events", AsyncMock(return_value=(job, [{"seq": 1}, {"seq": 2}]))), \
                patch.object(coding_jobs, "publish_events", AsyncMock()) as publish:
            response = self.client.post("/coding/jobs/job_1/events", json={"customer_id": "c", "runner_id": "r", "events": [{"seq": 1}, {"seq": 2}]})
        self.assertEqual(response.json(), {"jobId": "job_1", "lastSeq": 2, "accepted": 2})
        publish.assert_awaited_once()

    def test_finishing_an_ended_job_is_409(self):
        with patch.object(coding_jobs, "finish_job", AsyncMock(side_effect=coding_jobs.InvalidTransition("stopped", "finished"))):
            response = self.client.post("/coding/jobs/job_1/finish", json={"customer_id": "c", "runner_id": "r", "result": {}})
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()["detail"]["status"], "stopped")

    def test_fail_passes_the_code(self):
        with patch.object(coding_jobs, "fail_job", AsyncMock(return_value=coding_jobs.job_view(job_row(status="failed")))) as fail:
            response = self.client.post("/coding/jobs/job_1/fail", json={"customer_id": "c", "runner_id": "r", "code": "X", "params": {"a": 1}})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(fail.await_args.args, ("c", "job_1", "X", {"a": 1}))
        self.assertEqual(fail.await_args.kwargs, {"runner_id": "r"})


class DeleteRoutesTest(unittest.TestCase):
    """The proxy's purges: what each deletion asks of coding_jobs, and the answers that make
    the purge retry (5xx) or stop (2xx, 4xx)."""

    def setUp(self):
        app = FastAPI()
        app.include_router(router)
        self.client = TestClient(app)
        for name, value in (("is_ready", True), ("config_present", True)):
            patcher = patch(f"durable_runtime.{name}", return_value=value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_a_chats_jobs_are_deleted_whoever_ran_them(self):
        with patch.object(coding_jobs, "delete_conversation_jobs", AsyncMock(return_value=3)) as delete:
            response = self.client.post("/coding/delete-conversation-jobs", json={"customer_id": "CU-1", "conversation_ids": ["C1", "C2"]})
        self.assertEqual((response.status_code, response.json()), (200, {"deleted": 3}))
        self.assertEqual(delete.await_args.args, (["C1", "C2"],))

    def test_a_runs_jobs_are_deleted_for_the_account(self):
        with patch.object(coding_jobs, "delete_run_jobs", AsyncMock(return_value=1)) as delete:
            response = self.client.post("/coding/delete-run-jobs", json={"customer_id": "CU-1", "run_ids": ["test_CU-1_a"]})
        self.assertEqual((response.status_code, response.json()), (200, {"deleted": 1}))
        self.assertEqual(delete.await_args.args, ("CU-1", ["test_CU-1_a"]))

    def test_an_accounts_jobs_and_runners_are_deleted(self):
        with patch.object(coding_jobs, "delete_customer", AsyncMock(return_value={"jobs": 2, "runners": 1})) as delete:
            response = self.client.post("/coding/delete-customer", json={"customer_id": "CU-1"})
        self.assertEqual((response.status_code, response.json()), (200, {"jobs": 2, "runners": 1}))
        self.assertEqual(delete.await_args.args, ("CU-1",))

    def test_an_id_the_proxy_never_deletes_by_is_refused(self):
        with patch.object(coding_jobs, "delete_customer", AsyncMock()) as delete:
            for customer_id in ("", "CU/1", "a" * 65):
                response = self.client.post("/coding/delete-customer", json={"customer_id": customer_id})
                self.assertEqual(response.status_code, 400, customer_id)
        delete.assert_not_awaited()

    def test_too_many_ids_at_once_are_refused(self):
        ids = [f"C{i}" for i in range(501)]
        with patch.object(coding_jobs, "delete_conversation_jobs", AsyncMock()) as delete:
            response = self.client.post("/coding/delete-conversation-jobs", json={"customer_id": "CU-1", "conversation_ids": ids})
        self.assertEqual(response.status_code, 413)
        delete.assert_not_awaited()

    def test_with_no_run_database_there_is_nothing_to_delete(self):
        with patch("durable_runtime.config_present", return_value=False), \
                patch("durable_runtime.is_ready", return_value=False), \
                patch.object(coding_jobs, "delete_customer", AsyncMock()) as delete:
            response = self.client.post("/coding/delete-customer", json={"customer_id": "CU-1"})
        self.assertEqual((response.status_code, response.json()), (200, {"jobs": 0, "runners": 0}))
        delete.assert_not_awaited()

    def test_a_run_database_that_is_not_up_answers_503_so_the_purge_retries(self):
        with patch("durable_runtime.is_ready", return_value=False), \
                patch.object(coding_jobs, "delete_conversation_jobs", AsyncMock()) as delete:
            response = self.client.post("/coding/delete-conversation-jobs", json={"customer_id": "CU-1", "conversation_ids": ["C1"]})
        self.assertEqual(response.status_code, 503)
        delete.assert_not_awaited()

    def test_a_database_error_answers_500_so_the_purge_retries(self):
        client = TestClient(self.client.app, raise_server_exceptions=False)
        with patch.object(coding_jobs, "delete_run_jobs", AsyncMock(side_effect=OSError("connection lost"))):
            response = client.post("/coding/delete-run-jobs", json={"customer_id": "CU-1", "run_ids": ["r"]})
        self.assertEqual(response.status_code, 500)


if __name__ == "__main__":
    unittest.main()


class QuestionRoutesTest(unittest.TestCase):
    """The coding agent's questions to the person, and the start notice (UA-480, UA-481)."""

    REQUEST = {"type": "coding_question", "request_id": "toolu_1:0", "prompt": "Which colour?", "tool": "AskUserQuestion"}

    def setUp(self):
        app = FastAPI()
        app.include_router(router)
        self.client = TestClient(app)
        patcher = patch("durable_runtime.is_ready", return_value=True)
        patcher.start()
        self.addCleanup(patcher.stop)

    def body(self, **more):
        return {"customer_id": "c", "runner_id": "r", **more}

    def test_a_claimed_job_publishes_the_claimed_phase(self):
        job = coding_jobs.job_view(job_row())
        with patch.object(coding_jobs, "is_registered", AsyncMock(return_value=True)), \
                patch.object(coding_jobs, "wait_for_job", AsyncMock(return_value=job)), \
                patch.object(coding_jobs, "publish_events", AsyncMock()) as publish:
            self.client.get("/coding/runners/next-job", params={"customer_id": "c", "runner_id": "r"})
        self.assertEqual(publish.await_args.args, (job, [{"type": "phase", "phase": "claimed", "seq": -1}]))

    def test_start_publishes_the_started_phase(self):
        job = coding_jobs.job_view(job_row())
        with patch.object(coding_jobs, "start_job", AsyncMock(return_value=job)) as start, \
                patch.object(coding_jobs, "publish_events", AsyncMock()) as publish:
            response = self.client.post("/coding/jobs/job_1/start", json=self.body())
        self.assertEqual(response.status_code, 204)
        self.assertEqual(start.await_args.args, ("c", "r", "job_1"))
        self.assertEqual(publish.await_args.args, (job, [{"type": "phase", "phase": "started", "seq": 0}]))

    def test_start_refusals(self):
        for error, status in ((coding_jobs.JobNotFound("job_1"), 404), (coding_jobs.JobNotRunning("finished"), 409)):
            with patch.object(coding_jobs, "start_job", AsyncMock(side_effect=error)), patch.object(coding_jobs, "publish_events", AsyncMock()) as publish:
                self.assertEqual(self.client.post("/coding/jobs/job_1/start", json=self.body()).status_code, status)
            publish.assert_not_awaited()

    def test_a_question_is_kept_and_put_in_front_of_the_person(self):
        job = coding_jobs.job_view(job_row())
        question = {"questionId": "cq_1", "requestId": "toolu_1:0", "status": "queued", "reply": None, "selections": None}
        with patch.object(coding_jobs, "ask_question", AsyncMock(return_value=(job, question))) as ask, \
                patch.object(coding_jobs, "publish_question", AsyncMock()) as publish:
            response = self.client.post("/coding/jobs/job_1/questions", json=self.body(request=self.REQUEST))
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"questionId": "cq_1", "requestId": "toolu_1:0"})
        self.assertEqual(ask.await_args.args, ("c", "r", "job_1", self.REQUEST))
        self.assertEqual(publish.await_args.args, (job, self.REQUEST))

    def test_question_refusals(self):
        for error, status, message in ((coding_jobs.JobNotFound("job_1"), 404, "job not found"), (coding_jobs.JobNotRunning("stopped"), 409, "job not running")):
            with patch.object(coding_jobs, "ask_question", AsyncMock(side_effect=error)), patch.object(coding_jobs, "publish_question", AsyncMock()) as publish:
                response = self.client.post("/coding/jobs/job_1/questions", json=self.body(request=self.REQUEST))
            self.assertEqual((response.status_code, response.json()["detail"]["error"]), (status, message))
            publish.assert_not_awaited()
        self.assertEqual(self.client.post("/coding/jobs/job_1/questions", json=self.body()).status_code, 422)

    def answer(self, status, **more):
        return {"questionId": "cq_1", "requestId": "toolu_1:0", "status": status, "reply": None, "selections": None, **more}

    def test_the_answer_poll_waits_at_most_the_cap_and_answers_by_the_questions_state(self):
        params = {"customer_id": "c", "runner_id": "r", "wait": 999}
        cases = [
            (None, 404, None),
            (self.answer("queued"), 204, None),
            (self.answer("withdrawn"), 410, None),
            (self.answer("answered", reply="Blue", selections=["Blue"]), 200, {"questionId": "cq_1", "reply": "Blue", "selections": ["Blue"]}),
        ]
        for question, status, body in cases:
            with patch.object(coding_jobs, "wait_for_answer", AsyncMock(return_value=question)) as wait:
                response = self.client.get("/coding/jobs/job_1/questions/cq_1", params=params)
            self.assertEqual(response.status_code, status, question)
            self.assertEqual(wait.await_args.args, ("c", "r", "job_1", "cq_1", 25))
            if body is not None:
                self.assertEqual(response.json(), body)
