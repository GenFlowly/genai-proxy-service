"""
GET /runs/{id}/stream while the run is quiet (it waits on the person): the
stream sends an SSE comment every _KEEPALIVE_SEC, so the proxy's read, which
times out after minutes of silence, never drops a reply that only waits, and
it stays open longer than the run can wait.

Run with `python -m unittest tests.test_run_stream_keepalive`.
"""
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import routes.runs as runs_route
import service_auth


class _Request:
    headers: dict = {}
    scope = {"state": {service_auth.STATE_KEY: service_auth.ServiceIdentity("CU1", signed=True)}}

    async def is_disconnected(self):
        return False


async def _body(response) -> list[str]:
    return [part if isinstance(part, str) else part.decode() async for part in response.body_iterator]


class RunStreamKeepAliveTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.reads: list = []
        self.patches = [
            patch.object(runs_route, "_require_ready", lambda: None),
            patch.object(runs_route, "_owner", AsyncMock(return_value="CU1")),
            patch.object(runs_route, "_POLL_INTERVAL_SEC", 1.0),
            patch.object(runs_route, "_KEEPALIVE_SEC", 3.0),
            patch.object(runs_route, "_status", AsyncMock(return_value=SimpleNamespace(status="PENDING"))),
            patch.object(runs_route.asyncio, "sleep", AsyncMock()),
            patch.object(runs_route.run_events, "elapsed_ms", AsyncMock(return_value=1200)),
            patch.object(runs_route.run_events, "read_since", AsyncMock(side_effect=self._read)),
            patch.object(runs_route.run_events, "awaiting_input", AsyncMock(return_value=False)),
        ]
        for p in self.patches:
            p.start()

    async def asyncTearDown(self):
        for p in self.patches:
            p.stop()

    async def _read(self, run_id, from_seq):
        return self.reads.pop(0) if self.reads else []

    async def test_a_quiet_run_gets_a_comment_every_few_seconds_and_its_events_still_arrive(self):
        asked = {"seq": 4, "event": {"awaiting_input": {"type": "ask_user"}}, "terminal": False}
        done = {"seq": 5, "event": {"status": "completed", "run_id": "run_1"}, "terminal": True}
        # Asked, then seven quiet polls, then the reply's run finishes.
        self.reads = [[asked]] + [[]] * 7 + [[done]]

        parts = await _body(await runs_route.stream_run("run_1", _Request(), from_seq=3))

        self.assertEqual(parts[0], 'data: {"clock_ms": 1200}\n\n')
        self.assertEqual(parts[1], 'id: 4\ndata: {"awaiting_input": {"type": "ask_user"}}\n\n')
        self.assertEqual(parts[2:4], [": keepalive\n\n"] * 2)
        self.assertEqual(parts[4:], ['id: 5\ndata: {"status": "completed", "run_id": "run_1"}\n\n', "data: [DONE]\n\n"])

    async def test_a_busy_run_sends_no_comment(self):
        self.reads = [[{"seq": n, "event": {"content": "x"}, "terminal": n == 6}] for n in range(1, 7)]

        parts = await _body(await runs_route.stream_run("run_1", _Request()))

        self.assertNotIn(": keepalive\n\n", parts)


    async def test_a_quiet_run_that_is_not_waiting_on_the_person_sends_no_comment(self):
        thinking = {"seq": 4, "event": {"activity": {"type": "step.start"}}, "terminal": False}
        done = {"seq": 5, "event": {"status": "completed", "run_id": "run_1"}, "terminal": True}
        self.reads = [[thinking]] + [[]] * 7 + [[done]]

        parts = await _body(await runs_route.stream_run("run_1", _Request(), from_seq=3))

        self.assertNotIn(": keepalive\n\n", parts)
        self.assertEqual(parts[-1], "data: [DONE]\n\n")

    async def test_a_reattached_stream_of_a_run_already_waiting_keeps_alive(self):
        runs_route.run_events.awaiting_input.return_value = True
        self.reads = [[]] * 4 + [[{"seq": 9, "event": {"status": "completed", "run_id": "run_1"}, "terminal": True}]]

        parts = await _body(await runs_route.stream_run("run_1", _Request(), from_seq=8))

        self.assertEqual(parts[1], ": keepalive\n\n")

    async def test_a_run_dbos_no_longer_knows_ends_its_stream(self):
        runs_route._status.return_value = None
        runs_route.run_events.awaiting_input.return_value = True

        parts = await _body(await runs_route.stream_run("run_1", _Request(), from_seq=8))

        self.assertEqual(parts[-1], "data: [DONE]\n\n")
        self.assertLessEqual(len(parts), 2 + int(runs_route._UNKNOWN_RUN_SEC / runs_route._KEEPALIVE_SEC) + 1)

    async def test_one_failed_status_read_doesnt_end_the_stream(self):
        runs_route._status.side_effect = [None, None, SimpleNamespace(status="PENDING"), SimpleNamespace(status="SUCCESS")]

        parts = await _body(await runs_route.stream_run("run_1", _Request(), from_seq=8))

        self.assertEqual(runs_route._status.call_count, 4)
        self.assertEqual(parts[-1], "data: [DONE]\n\n")


class RunStreamCapTest(unittest.TestCase):
    def test_a_stream_outlasts_the_longest_wait_on_the_person(self):
        self.assertGreater(runs_route._STREAM_MAX_SEC, runs_route.runs_module._RESUME_TIMEOUT_SEC)


if __name__ == "__main__":
    unittest.main()
