"""
POST /runs/{id}/resume while a Coding agent step's CLI asks the person something (UA-480):
the reply answers the coding question and never reaches the run's own resume topic. Also the
awaiting_input the question is published as (durable_runtime).

Run with `python -m unittest tests.test_coding_question_resume`.
"""
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch


import coding_jobs
import durable_runtime
import routes.runs as runs_route
from tests.service_auth_support import guarded_app, signed_client


class CodingQuestionResumeTest(unittest.TestCase):
    def setUp(self):
        self.client = signed_client(guarded_app(runs_route.router))
        self.patches = [
            patch.object(runs_route, "_require_ready", lambda: None),
            patch.object(runs_route, "_owner", AsyncMock(return_value="CU1")),
            patch.object(runs_route, "_status", AsyncMock(return_value=SimpleNamespace(status="PENDING"))),
        ]
        for p in self.patches:
            p.start()
            self.addCleanup(p.stop)

    def resume(self, body, answered):
        with patch.object(coding_jobs, "answer_question", AsyncMock(return_value=answered)) as answer, \
                patch("dbos.DBOS.send_async", AsyncMock()) as send:
            response = self.client.post("/runs/run_1/resume", json=body, headers={"X-Customer-Id": "CU1"})
        return response, answer, send

    def test_a_reply_answers_the_open_coding_question_and_the_run_is_left_waiting(self):
        response, answer, send = self.resume({"request_id": "toolu_1:0", "reply": "Blue", "selections": ["Blue"]}, True)
        self.assertEqual(response.json(), {"run_id": "run_1", "status": "resume_delivered"})
        self.assertEqual(answer.await_args.args, ("run_1", "toolu_1:0", "Blue", ["Blue"]))
        send.assert_not_awaited()

    def test_a_reply_with_no_open_question_resumes_the_run_as_before(self):
        response, answer, send = self.resume({"request_id": "call_9", "reply": "98103"}, False)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(answer.await_args.args, ("run_1", "call_9", "98103", None))
        self.assertEqual(send.await_args.args, ("run_1", {"request_id": "call_9", "reply": "98103"}))

    def test_a_decision_never_goes_to_a_coding_question(self):
        response, answer, send = self.resume({"request_id": "APPR:1", "decision": "approve"}, True)
        self.assertEqual(response.status_code, 200)
        answer.assert_not_awaited()
        send.assert_awaited_once()


class CodingQuestionPublishTest(unittest.IsolatedAsyncioTestCase):
    async def test_the_question_becomes_the_runs_awaiting_input_naming_the_run_step_and_job(self):
        job = {"jobId": "job_1", "runId": "run_1", "nodeId": "code"}
        request = {"type": "coding_question", "request_id": "toolu_1:0", "prompt": "Which colour?",
                   "options": [{"label": "Red"}], "multiSelect": False, "tool": "AskUserQuestion"}
        with patch("run_events.publish", AsyncMock()) as publish:
            await durable_runtime._publish_coding_question(job, request)
        self.assertEqual(publish.await_args.args, ("run_1", {"awaiting_input": {**request, "run_id": "run_1", "node": "code", "job": "job_1"}}))

    async def test_phase_and_question_events_keep_their_fields_in_the_step(self):
        from activity import schema
        event = schema.step_coding(10, "code:1", "code", [
            coding_jobs.phase_event("claimed"),
            {"seq": 3, "type": "question", "status": "answered", "text": "Which colour?", "answer": "Blue"},
        ])
        self.assertEqual(event["events"], [
            {"type": "phase", "phase": "claimed", "seq": -1},
            {"seq": 3, "type": "question", "status": "answered", "text": "Which colour?", "answer": "Blue"},
        ])
