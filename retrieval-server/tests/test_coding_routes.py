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


if __name__ == "__main__":
    unittest.main()
