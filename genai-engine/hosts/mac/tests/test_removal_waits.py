"""An account removed from this Mac while a call for it waits for something: the call writes nothing
once it goes on, and nothing of the account remains."""
import asyncio
import threading
import unittest
from concurrent.futures import Future, ThreadPoolExecutor
from unittest import mock

from hosts.mac.tests import test_sidecar_sync
from hosts.mac.tests.test_sidecar_sync import IDENTITY, P, PHOTO, THEIRS

WAIT_S = 30


class RemovalWhileACallWaitsTest(unittest.TestCase):
    setUp = test_sidecar_sync.SidecarSyncTest.setUp
    sign_in = test_sidecar_sync.SidecarSyncTest.sign_in
    wait = test_sidecar_sync.SidecarSyncTest.wait

    def asked(self, call) -> Future:
        """`call` beside the test: its answer."""
        pool = ThreadPoolExecutor(1)
        self.addCleanup(pool.shutdown)
        return pool.submit(call)

    def held(self, held: tuple[threading.Event, threading.Event]) -> threading.Event:
        """What holds the call is let go whatever the test comes to."""
        arrived, go_on = held
        self.addCleanup(go_on.set)
        self.assertTrue(arrived.wait(WAIT_S), self.sidecar.logs()[-3000:])
        return go_on

    def remove(self):
        with self.sidecar.client() as c:
            removed = c.delete(f"/engine/partitions/{P}")
        self.assertEqual(removed.status_code, 200, removed.text)

    def left(self) -> dict:
        """What the file has of the account, table by table, and its files."""
        conn = self.sidecar.db()
        try:
            out = {}
            for (table,) in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall():
                columns = [r[1] for r in conn.execute(f"PRAGMA table_info({table})")]
                if "account_id" in columns:
                    out[table] = conn.execute(f"SELECT COUNT(*) FROM {table} WHERE account_id = ?", (P,)).fetchone()[0]
            out["workflow_status"] = conn.execute("SELECT COUNT(*) FROM workflow_status").fetchone()[0]
        finally:
            conn.close()
        out["files"] = sum(path.is_file() for path in (self.base / "data" / "blobs" / "customers" / P).rglob("*"))
        return {what: n for what, n in out.items() if n}

    def test_a_turn_that_waits_for_the_pull(self):
        self.api.put_conversation({"id": THEIRS, "title": "From the web", "space": "chat", "createdAt": "2026-12-01T00:00:00.000Z",
                                   "updatedAt": "2026-12-01T00:00:00.000Z"})
        self.sign_in()
        self.wait("the chat comes down", lambda: self.left().get("items") and self.sidecar.get("/engine/sync/status").json()["phase"] == "idle")
        held = self.cloud.hold(P, "GET /api/v1/sync/build")
        turn = self.asked(lambda: self.sidecar.post("/api/v1/generate-text", headers=IDENTITY, json={
            "aiConfig": [{"aiVendor": "OPENAI", "model": "gpt-test"}], "conversationId": THEIRS, "client": "mac", "prompt": {"prompt": "And now?"}}))
        self.held(held)
        self.remove()
        said = turn.result(WAIT_S)
        self.assertEqual(self.left(), {}, said.text)
        self.assertEqual((said.status_code, said.json()), (409, {"code": "ACCOUNT_NOT_SIGNED_IN"}))
        self.assertEqual(self.script.calls, [], "no model was asked")

    def test_a_key_that_its_vendor_checks(self):
        held = self.script.held_check = (threading.Event(), threading.Event())
        saved = self.asked(lambda: self.sidecar.post("/api/v1/store-api-key", headers=IDENTITY, json={"aiVendor": "OPENAI", "apiKey": "sk-good-1"}))
        go_on = self.held(held)
        self.remove()
        go_on.set()
        said = saved.result(WAIT_S)
        self.assertEqual(self.left(), {}, said.text)
        self.assertEqual((said.status_code, said.json()), (409, {"code": "ACCOUNT_NOT_SIGNED_IN"}))
        self.assertEqual({where: key for where, key in self.script.vault.items() if where[0] == P}, {}, "nor is the key in the vault")

    def test_a_file_that_is_still_coming(self):
        presigned = self.sidecar.post("/api/v1/attachments", headers=IDENTITY,
                                      json={"fileName": "photo", "mediaType": "image/png", "sizeBytes": len(PHOTO)}).json()
        held = (threading.Event(), threading.Event())

        def halves():
            yield PHOTO[:1000]
            held[0].set()
            held[1].wait(WAIT_S)
            yield PHOTO[1000:]

        def put():
            with self.sidecar.client() as c:
                return c.put(presigned["uploadUrl"], content=halves(), headers={**IDENTITY, "Content-Type": "image/png"})

        sent = self.asked(put)
        go_on = self.held(held)
        self.sidecar.get("/engine/health")
        self.remove()
        go_on.set()
        said = sent.result(WAIT_S)
        self.assertEqual(self.left(), {}, said.text)
        self.assertEqual((said.status_code, said.json()), (409, {"code": "ACCOUNT_NOT_SIGNED_IN"}))


class LeavingTest(unittest.IsolatedAsyncioTestCase):
    """The order inside the sidecar, with what a removal waits for in the test's hands."""

    async def asyncSetUp(self):
        from hosts.mac import use_mac_bindings

        use_mac_bindings()
        import durable_runtime
        from hosts.mac import memory

        self.pending = 0

        async def pending_runs():
            return self.pending

        class Learner:
            async def leave(self, account_id):
                pass

        for patched in (mock.patch.object(durable_runtime, "pending_runs", pending_runs), mock.patch.object(memory, "learner", Learner)):
            patched.start()
            self.addCleanup(patched.stop)

    async def removal(self, done: list) -> None:
        from hosts.mac import api

        async with api._leaving(P):
            done.append("rows")

    async def test_the_rows_go_after_what_is_written_of_that_account_alone(self):
        from hosts.mac import at_work

        done: list = []
        with at_work.writing("another"), at_work.writing(P):
            removal = asyncio.create_task(self.removal(done))
            await asyncio.sleep(0.05)
            done.append("written")
        await asyncio.wait_for(removal, 5)
        self.assertEqual(done, ["written", "rows"])

    async def test_a_call_that_waited_is_turned_away_also_once_the_account_is_gone_and_nobody_elses(self):
        from hosts.mac import at_work

        with at_work.call(P) as theirs, at_work.call("another") as other:
            await self.removal([])
            other.writes()
            with self.assertRaises(at_work.TurnedAway):
                theirs.writes()
        with at_work.writing(P):
            pass

    async def test_the_rows_stay_when_a_turn_started_a_run_or_a_call_writes_for_too_long(self):
        from fastapi import HTTPException

        from hosts.mac import api, at_work

        done: list = []
        self.pending = 1
        with self.assertRaises(HTTPException) as busy:
            await self.removal(done)
        self.assertEqual((busy.exception.status_code, busy.exception.detail), (409, {"code": "PARTITION_BUSY"}))
        self.pending = 0
        with at_work.writing(P), mock.patch.object(api, "SAVED_WAIT_S", 0.05), self.assertRaises(HTTPException) as busy:
            await self.removal(done)
        self.assertEqual(busy.exception.detail, {"code": "PARTITION_BUSY"})
        self.assertEqual(done, [])

    async def test_an_attach_waits_for_what_is_written_too(self):
        from hosts.mac import api, at_work

        with at_work.writing("local"), mock.patch.object(api, "SAVED_WAIT_S", 0.05):
            self.assertFalse(await api._nothing_writes_for("local"))
        self.assertTrue(await api._nothing_writes_for("local"))


if __name__ == "__main__":
    unittest.main()
