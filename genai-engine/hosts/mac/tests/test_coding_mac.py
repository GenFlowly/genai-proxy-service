"""The coding port's local transport on the Mac (UA-640): a Coding agent step
of the sidecar's graph reaches Electron's runner over the host socket, never
the cloud's runner API. The job record goes up with `POST /coding/jobs`, its
events come back on the job's SSE stream and feed the run's activity, its end
resumes the run, and a stop goes to `POST /coding/jobs/{id}/stop`. The cloud's
side of the same runner is the proxy's runner API (CompatibilityWindowTest);
the Electron runner serves both, each reporting on the channel it came from
(desktop-app/test/runner/jobSource.test.ts)."""
import asyncio
import datetime
import json
import unittest
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx

import ports
from hosts.mac import coding
from hosts.mac.tests.test_sync import P
from hosts.mac.tests.test_sync_jobs import JobsHarness


class FakeElectron:
    """Electron's coding routes as the sidecar sees them, over an httpx transport: the jobs posted,
    the stops asked, and one scripted event stream per job."""

    def __init__(self):
        self.posts: list[tuple[str, dict | None]] = []
        self.waits: dict[str, float | None] = {}  # how long an answer to each post is waited for
        self.streams: dict[str, list[tuple[str, int | None, dict]]] = {}
        self.client = httpx.AsyncClient(transport=httpx.MockTransport(self._handle), base_url="http://engine-host")

    def _handle(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if request.method == "POST":
            body = json.loads(request.content) if request.content else None
            self.posts.append((path, body))
            self.waits[path] = request.extensions["timeout"]["read"]
            return httpx.Response(200, json={"ok": True})
        job_id = path.split("/")[3]
        if job_id not in self.streams:
            return httpx.Response(404, json={"code": "NOT_FOUND"})
        start = int(request.url.params.get("from") or 0)
        lines = []
        for kind, seq, data in self.streams[job_id]:
            if seq is not None and seq <= start:
                continue
            lines.append((f"id: {seq}\n" if seq is not None else "") + f"event: {kind}\ndata: {json.dumps(data)}\n\n")
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content="".join(lines).encode())

    @asynccontextmanager
    async def stream(self, method, path, **kw):
        async with self.client.stream(method, path, **kw) as response:
            yield response

    async def post(self, path, **kw):
        return await self.client.post(path, **kw)


class CodingOnTheMacTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.h = JobsHarness(self)
        self.electron = FakeElectron()
        patcher = patch.object(coding, "_host", lambda: self.electron)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.runs: list[tuple[str, dict]] = []

        async def notify(run_id, message):
            self.runs.append((run_id, message))

        self.tell = coding._notify_run
        patcher = patch.object(coding, "_notify_run", notify)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.published: list[list[dict]] = []

        async def on_events(_job, events):
            self.published.append(events)

        coding.set_event_listener(on_events)
        self.addCleanup(coding.set_event_listener, None)

    async def asyncTearDown(self):
        await coding.stop_watchers()
        await self.electron.client.aclose()
        await self.h.client.stop()

    async def test_a_job_goes_to_electrons_runner_its_events_feed_the_run_and_its_end_resumes_it(self):
        self.electron.streams["job_local_1"] = [
            ("event", 1, {"type": "text", "text": "Reading"}),
            ("event", 2, {"type": "tool", "name": "edit"}),
            ("finish", None, {"result": {"finalAnswer": "Done.", "exitStatus": 0, "diff": "--- a\n+++ b\n"}}),
        ]
        from ports import partition

        with partition.use(P):
            record = await coding.create_job(P, "run-1", "code", "runner-1", {"agent": "codex"}, "Fix it", job_id="job_local_1",
                                             instructions={"id": "INS-1", "name": "Reviewer", "version": "2", "text": "Cite every source."})

        self.assertEqual(self.electron.posts, [("/coding/jobs", record)], "the record goes to Electron's runner, nothing else")
        self.assertEqual((record["jobId"], record["status"], record["prompt"]), ("job_local_1", "queued", "Fix it"))
        self.assertEqual((record["instructionId"], record["instructionVersion"]), ("INS-1", "2"))
        self.assertNotIn("Cite every source.", str(record))
        self.assertTrue(await coding.is_online(P, "runner-1"), "the runner is this Mac's own: online whenever the sidecar is")

        await coding._watchers["job_local_1"]

        self.assertEqual([e["type"] for batch in self.published for e in batch], ["text", "tool"], "each event reaches the run's activity")
        self.assertEqual(self.runs, [("run-1", {"coding_job": "job_local_1", "status": "finished", "result": {"finalAnswer": "Done.", "exitStatus": 0,
                                                                                                            "diff": "--- a\n+++ b\n"}})])
        view = await coding.get_job(P, "job_local_1")
        self.assertEqual((view["status"], view["lastSeq"], view["finalAnswer"]), ("finished", 2, "Done."))
        self.assertEqual(coding.diff_chunks_of(self.h.database, "job_local_1"), [{"chunk": 0, "text": "--- a\n+++ b\n"}])
        self.assertIsNone(await coding.get_job("someone-else", "job_local_1"), "another account's job is not found")

    async def test_a_job_began_and_ended_by_the_clouds_clock(self):
        ports.install("clock", SimpleNamespace(ahead_s=lambda: 3600.0))
        self.electron.streams["job_local_4"] = [("finish", None, {"result": {"finalAnswer": "Done.", "exitStatus": 0}})]
        here = datetime.datetime.now(datetime.timezone.utc)
        await coding.create_job(P, "run-1", "code", "runner-1", {"agent": "codex"}, "Fix it", job_id="job_local_4")
        await coding._watchers["job_local_4"]
        view = await coding.get_job(P, "job_local_4")
        for field in ("createdAt", "endedAt"):
            ahead = datetime.datetime.fromisoformat(view[field].replace("Z", "+00:00")) - here
            self.assertAlmostEqual(ahead.total_seconds(), 3600, delta=60, msg=field)

    async def test_a_run_hears_at_the_next_start_of_a_job_that_ended_as_the_engine_stopped(self):
        from ports import partition

        result = {"finalAnswer": "Done.", "exitStatus": 0, "diff": "--- a\n+++ b\n"}
        failure = {"code": "CODING_AGENT_CLI_MISSING", "params": {"agent": "codex"}}
        ends = {"run-1": [("finish", None, {"result": result})], "run-2": [("fail", None, failure)], "run-3": [("finish", None, {"result": result})]}

        async def stopped(_run_id, _message):
            raise asyncio.CancelledError

        with patch.object(coding, "_notify_run", stopped), partition.use(P):
            for run_id, stream in ends.items():
                job_id = f"job_{run_id}"
                self.electron.streams[job_id] = stream
                await coding.create_job(P, run_id, "code", "runner-1", {"agent": "codex"}, "Fix it", job_id=job_id)
                await asyncio.wait([coding._watchers[job_id]])
        conn = self.h.database.conn()
        conn.execute("CREATE TABLE IF NOT EXISTS workflow_status (workflow_uuid TEXT PRIMARY KEY, status TEXT)")
        conn.executemany("INSERT INTO workflow_status (workflow_uuid, status) VALUES (?, ?)",
                         [("run-1", "PENDING"), ("run-2", "PENDING"), ("run-3", "SUCCESS")])
        await coding.resume_watchers()
        self.assertEqual(sorted(self.runs), [("run-1", {"coding_job": "job_run-1", "status": "finished", "result": result}),
                                             ("run-2", {"coding_job": "job_run-2", "status": "failed", **failure})])

    async def test_every_word_of_one_jobs_end_has_one_key(self):
        from dbos import DBOS

        with patch.object(DBOS, "send_async", AsyncMock()) as send:
            for job_id in ("job_1", "job_1", "job_2"):
                await self.tell("run-1", {"coding_job": job_id, "status": "finished"})
        self.assertEqual([call.kwargs["idempotency_key"] for call in send.await_args_list], ["end:job_1", "end:job_1", "end:job_2"])

    async def test_a_stop_reaches_electron_and_a_failed_stream_fails_the_run_with_the_runners_code(self):
        self.electron.streams["job_local_2"] = [("fail", None, {"code": "CODING_AGENT_CLI_MISSING", "params": {"agent": "codex"}})]
        from ports import partition

        with partition.use(P):
            await coding.create_job(P, "run-2", "code", "runner-1", {"agent": "codex"}, "Fix it", job_id="job_local_2")
        await coding._watchers["job_local_2"]
        self.assertEqual(self.runs, [("run-2", {"coding_job": "job_local_2", "status": "failed", "code": "CODING_AGENT_CLI_MISSING",
                                                "params": {"agent": "codex"}})])
        self.assertIsNone(await coding.stop_job(P, "job_local_2"), "a job that ended can't be stopped")

        self.electron.streams["job_local_3"] = []
        with partition.use(P):
            await coding.create_job(P, "run-3", "code", "runner-1", {"agent": "codex"}, "Fix it", job_id="job_local_3")
        stopped = await coding.stop_job(P, "job_local_3")
        self.assertEqual(stopped["status"], "stopped")
        self.assertIn(("/coding/jobs/job_local_3/stop", None), self.electron.posts)
        self.assertEqual(self.electron.waits["/coding/jobs/job_local_3/stop"], coding.APP_TAKES_S)

    async def test_an_answer_reaches_electron_and_isnt_waited_for_without_end(self):
        from ports import partition

        self.electron.streams["job_local_4"] = []
        with partition.use(P):
            await coding.create_job(P, "run-4", "code", "runner-1", {"agent": "codex"}, "Fix it", job_id="job_local_4")
        coding._db().write(lambda conn: conn.execute(
            "UPDATE coding_jobs SET question = ? WHERE job_id = ?", (json.dumps({"request_id": "ask-1"}), "job_local_4")))
        self.assertTrue(await coding.answer_question("run-4", "ask-1", "Blue"))
        path = "/coding/jobs/job_local_4/answer"
        self.assertIn((path, {"requestId": "ask-1", "reply": "Blue", "selections": None}), self.electron.posts)
        self.assertEqual(self.electron.waits[path], coding.APP_TAKES_S)
