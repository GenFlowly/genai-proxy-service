"""An account removed from this Mac while a call for it is under way: one that waits writes nothing
once it goes on, one that writes is waited for, and nothing of the account remains."""
import asyncio
import json
import threading
import time
import unittest
from concurrent.futures import Future, ThreadPoolExecutor
from unittest import mock

import httpx
from fastapi import FastAPI
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient

from hosts.mac.tests import test_sidecar_sync
from hosts.mac.tests.test_sidecar_sync import IDENTITY, P, PHOTO, RUNNER, THEIRS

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
        held = self.script.held["check"] = (threading.Event(), threading.Event())
        saved = self.asked(lambda: self.sidecar.post("/api/v1/store-api-key", headers=IDENTITY, json={"aiVendor": "OPENAI", "apiKey": "sk-good-1"}))
        go_on = self.held(held)
        self.remove()
        go_on.set()
        said = saved.result(WAIT_S)
        self.assertEqual(self.left(), {}, said.text)
        self.assertEqual((said.status_code, said.json()), (409, {"code": "ACCOUNT_NOT_SIGNED_IN"}))
        self.assertEqual({where: key for where, key in self.script.vault.items() if where[0] == P}, {}, "nor is the key in the vault")

    def sign_out(self) -> None:
        self.sidecar.post("/engine/sync/account", json={"mode": "local", "partition": "local", "user": None, "runnerId": RUNNER})

    def test_a_body_that_is_still_coming(self):
        """Of any call, and also when the app is somebody else by the time it is here."""
        presigned = self.sidecar.post("/api/v1/attachments", headers=IDENTITY,
                                      json={"fileName": "photo", "mediaType": "image/png", "sizeBytes": len(PHOTO)}).json()
        turn = {"aiConfig": [{"aiVendor": "OPENAI", "model": "gpt-test"}], "conversationId": "", "client": "mac", "prompt": {"prompt": "Hello?"}}
        for method, path, media_type, raw in (
                ("PUT", presigned["uploadUrl"], "image/png", PHOTO),
                ("POST", "/api/v1/generate-text", "application/json", json.dumps(turn).encode()),
                ("POST", "/api/v1/store-api-key", "application/json", b'{"aiVendor": "OPENAI", "apiKey": "sk-good-1"}'),
                ("POST", "/api/v1/project", "application/json", b'{"name": "Porto", "space": "build"}'),
                ("POST", "/api/v1/memories", "application/json", b'{"text": "Lives in Porto.", "kind": "CORE"}')):
            with self.subTest(path):
                held = (threading.Event(), threading.Event())

                def halves(raw=raw, held=held):
                    yield raw[:10]
                    held[0].set()
                    held[1].wait(WAIT_S)
                    yield raw[10:]

                def send(method=method, path=path, media_type=media_type, halves=halves):
                    with self.sidecar.client() as c:
                        return c.request(method, path, content=halves(), headers={**IDENTITY, "Content-Type": media_type})

                sent = self.asked(send)
                go_on = self.held(held)
                self.wait_for_the_call()
                self.remove()
                self.sign_out()
                go_on.set()
                said = sent.result(WAIT_S)
                self.assertEqual((said.status_code, said.json()), (409, {"code": "ACCOUNT_NOT_SIGNED_IN"}))
                self.assertEqual(self.left(), {})
                self.assertEqual(self.script.calls, [], "no model was asked")

    def wait_for_the_call(self) -> None:
        """The sidecar reads what came before this one's answer."""
        for _ in range(3):
            self.sidecar.get("/engine/health")

    def test_the_next_model_of_a_request(self):
        self.script.delay_sec = 0.02
        for n in range(4):
            asked = len(self.script.calls)
            turn = self.asked(lambda: self.sidecar.post("/api/v1/generate-text", headers=IDENTITY, json={
                "aiConfig": [{"aiVendor": "OPENAI", "model": "gpt-test"}, {"aiVendor": "ANTHROPIC", "model": "claude-test"}],
                "conversationId": "", "client": "mac", "prompt": {"prompt": f"question {n}"}}))
            self.wait("the first model is asked", lambda: len(self.script.calls) > asked)

            def removed() -> bool:
                with self.sidecar.client() as c:
                    return c.delete(f"/engine/partitions/{P}").status_code == 200

            self.wait("the removal", removed)
            said = turn.result(WAIT_S)
            self.assertEqual(said.status_code, 200, said.text)
            codes = [(answer.get("error") or {}).get("code") for answer in said.json()["results"]]
            self.assertIn(codes, ([None, None], [None, "ACCOUNT_NOT_SIGNED_IN"]))
            self.assertEqual(self.left(), {}, codes)
            self.sign_out()

    def test_a_key_that_is_being_removed_is_waited_for(self):
        self.assertEqual(self.sidecar.post("/api/v1/tool-credentials", headers=IDENTITY, json={
            "toolType": "WEB_SEARCH", "authType": "API_KEY", "credentials": {"api_key": "tvly-made-up"}}).status_code, 200)
        held = self.script.held["delete"] = (threading.Event(), threading.Event())

        def delete():
            with self.sidecar.client() as c:
                return c.delete("/api/v1/tool-credentials/WEB_SEARCH", headers=IDENTITY)

        key = self.asked(delete)
        go_on = self.held(held)
        account = self.asked(self.remove)
        time.sleep(0.5)
        self.assertFalse(account.done(), "the rows wait for the key's")
        go_on.set()
        self.assertEqual(key.result(WAIT_S).status_code, 204)
        account.result(WAIT_S)
        self.assertEqual(self.left(), {})


class EveryRouteTest(unittest.TestCase):
    # What at_work.py sees no call in: the app's own, none for one account but the removal itself.
    THE_APPS = {
        "POST /engine/partitions/attach", "DELETE /engine/partitions/{account_id}", "POST /engine/sync/account", "POST /engine/sync/now", "POST /engine/sync/changed",
        "POST /engine/search/documents", "POST /engine/search/keep", "POST /engine/search/query", "POST /engine/search/pause",
        "PUT /engine/search/model", "POST /engine/search/reindex",
    }

    def app(self):
        from hosts.mac import api, use_mac_bindings

        use_mac_bindings()
        import durable_runtime

        ready = mock.patch.object(durable_runtime, "is_ready", return_value=True)
        ready.start()
        self.addCleanup(ready.stop)
        return api.create_app(b"token", version="1").app

    def test_a_new_route_of_the_page_is_under_way_from_its_start_to_its_answer(self):
        from hosts.mac import at_work

        app, seen = self.app(), []

        async def new(body: dict):
            seen.append((at_work.current().partition, at_work.current().writing, await at_work.written(P, 0.01)))
            return body

        for path, headers in (("/api/v1/new", IDENTITY), (f"/engine/partitions/{P}/new", {})):
            seen.clear()
            app.router.routes.insert(0, APIRoute(path, new, methods=["POST"]))
            said = TestClient(app).post(path, json={"a": 1}, headers=headers)
            self.assertEqual((said.status_code, said.json(), seen), (200, {"a": 1}, [(P, True, False)]), path)
        self.assertEqual(at_work._calls, set())

    def test_what_writes_outside_them_is_known(self):
        from hosts.mac import at_work

        found = {f"{method} {route.path}" for route in _routes(self.app().routes)
                 for method in route.methods - {"GET", "HEAD"} if not (route.path.startswith(at_work.PAGE_CALLS) or at_work.ACCOUNT_CALLS.match(route.path))}
        self.assertEqual(found, self.THE_APPS)


def _routes(routes) -> list:
    """The app's own, and those of the routers it includes."""
    return [route for one in routes for route in
            (_routes(one.original_router.routes) if hasattr(one, "original_router") else [one] if isinstance(one, APIRoute) else [])]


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
        with at_work.call("another"), at_work.call(P):
            removal = asyncio.create_task(self.removal(done))
            await asyncio.sleep(0.05)
            done.append("written")
        await asyncio.wait_for(removal, 5)
        self.assertEqual(done, ["written", "rows"])

    async def test_a_call_that_waits_is_turned_away_also_once_the_account_is_gone_and_nobody_elses(self):
        from hosts.mac import at_work

        with at_work.call("another") as other, at_work.call(P) as theirs:
            with other.waiting(), self.assertRaises(at_work.TurnedAway), theirs.waiting():
                await self.removal([])
        with at_work.call(P) as later, later.waiting():
            pass

    async def test_a_call_that_begins_to_wait_during_the_removal_is_turned_away_too(self):
        from hosts.mac import at_work

        done: list = []
        with at_work.call(P) as theirs:
            removal = asyncio.create_task(self.removal(done))
            await asyncio.sleep(0.05)
            with self.assertRaises(at_work.TurnedAway), theirs.waiting():
                await asyncio.wait_for(removal, 5)
        self.assertEqual(done, ["rows"])

    async def test_the_rows_stay_when_a_run_was_started_or_something_isnt_written_in_time(self):
        from fastapi import HTTPException

        from hosts.mac import api, at_work, turns

        done: list = []

        async def busy() -> None:
            with self.assertRaises(HTTPException) as refused:
                await self.removal(done)
            self.assertEqual((refused.exception.status_code, refused.exception.detail), (409, {"code": "PARTITION_BUSY"}))

        self.pending = 1
        await busy()
        self.pending = 0
        reply = asyncio.create_task(asyncio.sleep(60))
        self.addCleanup(reply.cancel)
        with mock.patch.object(api, "SAVED_WAIT_S", 0.05):
            with at_work.call(P):
                await busy()
            with mock.patch.object(turns, "savers", lambda: [reply]):
                await busy()
        self.assertEqual(done, [])
        await self.removal(done)
        self.assertEqual(done, ["rows"])

    async def test_a_request_starts_no_further_model_once_its_account_is_going(self):
        from turn_semantics import results
        from turn_semantics.turn import TurnRefused

        from hosts.mac import at_work, turns

        started, refused, done = [], [], []

        async def start(_ident, _body, config, *_):
            self.assertTrue(at_work.current().writing)
            started.append(config)

        async def answers(_store, _first, body, configs, start_next):
            await start_next(body, configs[0])
            await self.removal(done)
            try:
                await start_next(body, configs[1])
            except TurnRefused as e:
                refused.append((e.status, e.body()["code"]))
            return []

        app = FastAPI()
        app.add_middleware(at_work.CallsAtWork)
        app.include_router(turns.router)
        with mock.patch.object(turns, "start_turn", start), mock.patch.object(turns, "_store"), mock.patch.object(results, "answers", answers):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://engine") as client:
                said = await client.post("/api/v1/generate-text", headers=IDENTITY, json={"aiConfig": ["one", "two", "three"]})
        self.assertEqual(said.status_code, 200, said.text)
        self.assertEqual((started, done, refused), (["one", "two"], ["rows"], [(409, "ACCOUNT_NOT_SIGNED_IN")]))

    async def test_a_call_ends_as_its_answer_begins(self):
        from hosts.mac import at_work

        seen = []

        async def app(_scope, _receive, send):
            seen.append(await at_work.written(P, 0.01))
            await send({"type": "http.response.start", "status": 200, "headers": []})
            seen.append(await at_work.written(P, 0.01))
            await send({"type": "http.response.body", "body": b"", "more_body": False})

        async def send(_message):
            pass

        scope = {"type": "http", "method": "POST", "path": "/api/v1/new", "headers": [(b"x-identity", IDENTITY["X-Identity"].encode())]}
        await at_work.CallsAtWork(app)(scope, None, send)
        self.assertEqual(seen, [False, True])

    async def test_an_attach_waits_for_what_is_written_too(self):
        from hosts.mac import api, at_work

        with at_work.call("local"), mock.patch.object(api, "SAVED_WAIT_S", 0.05):
            self.assertFalse(await api._nothing_writes_for("local"))
        self.assertTrue(await api._nothing_writes_for("local"))


if __name__ == "__main__":
    unittest.main()
