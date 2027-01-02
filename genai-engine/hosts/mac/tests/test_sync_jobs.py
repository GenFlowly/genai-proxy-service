"""Coding jobs in the sync client (UA-630): a job's record, its events as the
runner streamed them and the diff of a finished one go up from the sidecar's
coding job tables; a DESKTOP_EVENTS_GAP re-marks the events the server wants
again; an instruction the job names takes the server's id; an attach moves the
jobs with the rest."""
import json
import unittest
from unittest import mock

from hosts.mac import sync
from hosts.mac.sync import jobs
from hosts.mac.tests import sandbox
from hosts.mac.tests.test_sync import P, Harness, new_id
from hosts.mac.tests.test_sync_items import ItemsHarness, text

load_tests = sandbox.whole_module(__name__)


class JobsHarness(ItemsHarness):
    def __init__(self, test, **kw):
        super().__init__(test, **kw)
        from hosts.mac import coding, storage as mac_storage

        # coding.py reaches the open database and the installed sync client as the sidecar wires them.
        mac_storage._database = self.database
        test.addCleanup(setattr, mac_storage, "_database", None)
        sync.install(self.client)
        test.addCleanup(sync.install, None)
        self.coding = coding

    def job(self, partition: str = P, **record) -> str:
        job_id = f"job_{new_id().replace('-', '')}"
        full = {"jobId": job_id, "runId": "run-1", "nodeId": "n1", "status": "queued", "settings": {"agent": "codex"}, "prompt": "fix it",
                "preferences": None, "lastSeq": 0, "createdAt": self.stamp(), "startedAt": None, "endedAt": None, "errorCode": None, **record}
        self.database.conn().execute("INSERT INTO coding_jobs (job_id, account_id, run_id, node_id, status, record) VALUES (?, ?, ?, ?, ?, ?)",
                                     (job_id, partition, "run-1", "n1", "queued", json.dumps(full)))
        sync.changed(partition, "coding_jobs", job_id)
        return job_id

    async def event(self, job_id: str, seq: int, payload: dict) -> None:
        await self.coding._dispatch(job_id, "event", seq, json.dumps(payload))

    async def finish(self, job_id: str, seq: int | None, result: dict) -> None:
        await self.coding._dispatch(job_id, "finish", seq, json.dumps({"result": result}))


class JobsTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.h = JobsHarness(self)

    async def asyncTearDown(self):
        await self.h.client.stop()

    async def test_pushes_the_record_its_events_in_order_and_the_diff_once_finished_after_the_rest(self):
        h = self.h
        h.sign_in()
        await h.synced()
        job = h.job()
        await h.event(job, 1, {"type": "text", "text": "Looking"})
        await h.event(job, 2, {"type": "tool", "name": "edit"})
        await h.finish(job, 3, {"finalAnswer": "Done.", "exitStatus": 0, "diff": "--- a\n+++ b\n", "diffTruncated": False, "secret": "never"})
        h.conversation("Beside it")
        await h.client.sync_now()

        push = next(p for p in h.server.pushes if "jobs" in p)
        self.assertEqual(list(push), ["conversations", "pins", "jobs"])
        self.assertEqual(push["jobs"][0]["record"]["jobId"], job)
        self.assertEqual((push["jobs"][0]["record"]["status"], push["jobs"][0]["record"]["finalAnswer"], push["jobs"][0]["record"]["exitStatus"]),
                         ("finished", "Done.", 0))
        self.assertNotIn("secret", push["jobs"][0]["record"], "only recordEnd's fields of a result are kept")
        self.assertNotIn("lastSeq", push["jobs"][0]["record"])
        self.assertEqual([e["seq"] for e in push["jobs"][0]["events"]], [1, 2])
        self.assertEqual(push["jobs"][0]["events"][1]["name"], "edit")
        self.assertEqual(push["jobs"][0]["diffChunks"], ["--- a\n+++ b\n"])
        stored = h.server.jobs[job]
        self.assertEqual((stored["record"]["status"], len(stored["events"]), stored["diff"]), ("finished", 2, "--- a\n+++ b\n"))
        self.assertEqual(h.state.pending_count(P), 0)

    async def test_no_row_is_kept_without_the_mark_that_sends_it_up(self):
        h = self.h
        job = h.job()
        with mock.patch.object(sync, "changed", side_effect=OSError("the file is full")):
            with self.assertRaises(OSError):
                await h.event(job, 1, {"type": "text"})
            with self.assertRaises(OSError):
                await h.finish(job, 2, {"diff": "--- a\n"})
            with self.assertRaises(OSError):
                await h.coding.create_job(P, "run-2", "n1", "mac", {}, "fix it", job_id="job_2")
        rows = h.database.conn().execute("SELECT (SELECT COUNT(*) FROM coding_job_events), (SELECT COUNT(*) FROM coding_job_diffs),"
                                         " (SELECT group_concat(job_id || ' ' || status) FROM coding_jobs)").fetchone()
        self.assertEqual(tuple(rows), (0, 0, f"{job} running"))

    async def test_a_gap_in_the_events_re_marks_them_from_the_sequence_the_server_expects(self):
        h = self.h
        h.sign_in()
        await h.synced()
        job = h.job()
        for seq in (1, 2, 3):
            await h.event(job, seq, {"seq_was": seq})
        h.state.unmark(P, [("coding_job_events", f"{job}#1"), ("coding_job_events", f"{job}#2")])
        await h.client.sync_now()

        # The gap re-marks the events from 1; the same run's next push closes it.
        self.assertEqual([r["code"] for r in h.server.refusals], ["DESKTOP_EVENTS_GAP"])
        self.assertEqual(h.server.refusals[0]["params"]["expectedSeq"], "1")
        self.assertEqual([[e["seq"] for e in p["jobs"][0]["events"]] for p in h.server.pushes if "jobs" in p], [[3], [1, 2, 3]])
        self.assertEqual([e["seq_was"] for e in h.server.jobs[job]["events"]], [1, 2, 3])
        self.assertEqual(h.state.pending_count(P), 0)

    async def test_what_a_job_writes_waits_for_the_sync_in_the_same_write(self):
        """A stop of the engine right after a write: the row and its mark are both in the file, or neither."""
        h = self.h
        h.sign_in()
        await h.synced()
        job = h.job()
        await h.client.sync_now()
        self.assertEqual(h.state.pending_count(P), 0)

        class Stopped(BaseException):
            pass

        def rows() -> list[int]:
            return [h.database.conn().execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
                    for table in ("coding_job_events", "coding_job_diffs")]

        def stop(*_, **__):
            raise Stopped

        for write in (h.event(job, 1, {"type": "text"}), h.finish(job, None, {"finalAnswer": "Done.", "diff": "--- a"})):
            with mock.patch.object(h.state, "mark", stop), self.assertRaises(Stopped):
                await write
            self.assertEqual(rows(), [0, 0])
        with mock.patch.object(h.state, "mark", stop), self.assertRaises(Stopped):
            await self.h.coding.create_job(P, "run-2", "n1", "runner-1", {}, "Fix it", job_id="job_new")
        self.assertIsNone(self.h.coding._row("job_new"))

        await h.event(job, 1, {"type": "text"})
        await h.finish(job, None, {"finalAnswer": "Done.", "diff": "--- a"})
        await h.client.sync_now()
        stored = h.server.jobs[job]
        self.assertEqual((stored["record"]["status"], len(stored["events"]), stored["diff"]), ("finished", 1, "--- a"))

    async def test_a_jobs_end_alone_goes_up(self):
        h = self.h
        h.sign_in()
        await h.synced()
        failed, finished = h.job(), h.job()
        for job in (failed, finished):
            await h.event(job, 1, {"type": "text"})
        await h.client.sync_now()
        self.assertEqual(h.state.pending_count(P), 0)

        await self.h.coding._dispatch(failed, "fail", 2, json.dumps({"code": "CODING_AGENT_CLI_MISSING", "params": {"agent": "Codex"}}))
        await h.finish(finished, 2, {"finalAnswer": "Nothing to change.", "exitStatus": 0})
        self.assertEqual(h.state.pending_count(P), 2)
        await h.client.sync_now()
        record = h.server.jobs[failed]["record"]
        self.assertEqual((record["status"], record["errorCode"]), ("failed", "CODING_AGENT_CLI_MISSING"))
        self.assertEqual(h.server.jobs[finished]["record"]["status"], "finished")

    async def test_a_jobs_instruction_goes_up_by_its_id_and_not_its_text(self):
        h = self.h
        h.sign_in()
        await h.synced()
        with mock.patch.object(h.coding, "_send_to_runner", mock.AsyncMock()), mock.patch.object(h.coding, "_watch"):
            await h.coding.create_job(P, "run-2", "n1", "mac", {}, "fix it", job_id="job_2",
                                      instructions={"id": "INS-1", "name": "Reviewer", "version": "2", "text": "Cite every source."})
        record = jobs.record_of(h.database, P, "job_2")
        self.assertEqual((record["instructionId"], record["instructionVersion"]), ("INS-1", "2"))
        self.assertNotIn("Cite every source.", json.dumps(record))

    async def test_a_job_naming_an_instruction_takes_the_servers_id_for_it(self):
        h = self.h
        ins = h.instruction("Analyst", [text("You are an analyst.")])
        job = h.job(instructionId=ins, instructionVersion="1")
        h.sign_in()
        await h.synced()
        server_instruction = next(iter(h.server.instructions))
        self.assertNotEqual(server_instruction, ins)
        self.assertEqual(h.server.jobs[job]["record"]["instructionId"], server_instruction)
        self.assertEqual(json.loads(h.database.conn().execute("SELECT record FROM coding_jobs WHERE job_id = ?", (job,)).fetchone()[0])["instructionId"],
                         server_instruction)
        self.assertEqual(h.state.pending_count(P), 0)

    async def test_counts_this_macs_jobs_and_moves_them_with_an_attach(self):
        h = self.h
        job = h.job(partition="local")
        await h.event(job, 1, {"type": "text"})
        self.assertEqual(h.status()["local"]["jobs"], 1)
        self.assertEqual(h.state.pending_count("local"), 0, "This Mac's rows never sync")
        h.sign_in()
        await h.synced()
        self.assertEqual(h.storage.attach_partition("local", P)["sync_marks"], 2)
        h.client.run("attach")
        await h.synced()
        self.assertEqual(len(h.server.jobs[job]["events"]), 1)
        self.assertEqual(h.status()["local"]["jobs"], 0)
        self.assertEqual(h.state.pending_count(P), 0)
        h.storage.remove_partition(P, delete_workflows=lambda ids: None)
        self.assertEqual(h.database.conn().execute("SELECT COUNT(*) FROM coding_job_events").fetchone()[0], 0)


if __name__ == "__main__":
    unittest.main()
