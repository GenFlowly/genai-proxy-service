"""The app goes from one account to another while the first one's sync is in the
middle of something (UA-840): a pull, a push, a file, an ask for its keys, an
attach. What was under way is the first account's to its end: none
of it goes on over the second one's line, and no row, file or status of one
turns up in the other's. Run with
`python -m unittest hosts.mac.tests.test_sync_switch`."""
import asyncio
import json
import shutil
import tempfile
import threading
import unittest
import uuid
from unittest import mock

from hosts.mac.embed_gateway import account_vendors
from hosts.mac.sync import blobs as blob_sync
from hosts.mac.sync import embedding as account_embedding
from hosts.mac.sync import keys as cloud_keys
from hosts.mac.sync import wire
from hosts.mac.tests import sandbox
from hosts.mac.tests.fake_sync_server import FakeSyncServer
from hosts.mac.tests.test_sync import P as ANA
from hosts.mac.tests.test_sync import RUNNER, Harness
from hosts.mac.tests.test_sync_blobs import PNG, key_for, ref

load_tests = sandbox.whole_module(__name__)

BEN = "cust-2"
SYNC = "/api/v1/sync/build"
AT = "2026-12-01T00:00:00.000Z"


class Accounts(FakeSyncServer):
    """Our API for one account; the keys route answers that there are none."""

    model = None

    def respond(self, method, path, query, headers, text):
        if path == f"/api/v1/devices/{RUNNER}/keys":
            return 200, {"keys": [], "now": AT}
        if path == account_embedding.MODEL_PATH:
            return 200, {"model": self.model}
        return super().respond(method, path, query, headers, text)

    def titles(self) -> list[str]:
        return sorted(c["title"] for c in self.conversations.values())


class SwitchTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        import ports
        from hosts.mac.blobs import FolderBlobs

        self.h = Harness(self, server=Accounts)
        self.ana, self.ben = self.h.server, Accounts(clock=self.h.clock)
        self.h.cloud.others[BEN] = self.ben
        self.folder = FolderBlobs(tempfile.mkdtemp(prefix="blobs"))
        self.addCleanup(shutil.rmtree, self.folder.root, True)
        ports.install("blobs", self.folder)
        self.h.storage.blobs = self.folder
        self.files = blob_sync.install(self.h.client)
        self.addCleanup(blob_sync.install, None)
        cloud_keys.register(self.h.client)
        self.addCleanup(setattr, cloud_keys, "_cloud_keys", None)

    async def asyncTearDown(self):
        await self.h.client.stop()

    # --- helpers --------------------------------------------------------------------------
    def theirs(self, server: Accounts, title: str, attachment: str = "") -> None:
        chat = str(uuid.uuid4())
        server.put_conversation({"id": chat, "title": title, "createdAt": AT, "updatedAt": AT})
        if attachment:
            server.blobs[attachment] = PNG
            server.put_message({"id": str(uuid.uuid4()), "conversationId": chat, "role": "user", "text": "see", "attachments": [ref(attachment)]})

    def here(self, partition: str) -> list[str]:
        return sorted(c["title"] for c in self.h.storage.query(partition, "Conversation"))

    async def arrived(self, event: threading.Event) -> None:
        self.assertTrue(await asyncio.to_thread(event.wait, 15), "the call never came")

    def switch(self, by_way_of_this_mac: bool = True) -> int:
        """Ana signs out and Ben signs in; how many calls there were before."""
        before = len(self.h.cloud.seen)
        if by_way_of_this_mac:
            self.h.client.account(mode="local", partition=None, user=None, runner_id=RUNNER)
        self.h.sign_in(partition=BEN)
        return before

    async def done(self, held: threading.Event) -> None:
        held.set()
        await self.h.settle()

    def only_ben_since(self, before: int) -> None:
        # The call that was held is counted when it is answered.
        self.assertEqual([call for call in self.h.cloud.seen[before:] if call[0] != BEN][1:], [], "Ana's sync went on")


class Switching(SwitchTest):
    # --- one switch each ----------------------------------------------------------------------
    async def test_during_a_pull(self):
        await self._during_a_pull(directly=False)

    async def test_during_a_pull_without_a_sign_out_between(self):
        await self._during_a_pull(directly=True)

    async def _during_a_pull(self, directly: bool):
        h = self.h
        # More than a page, so Ana's pull would go on.
        for n in range(wire.MAX_PULL_LIMIT + 1):
            self.theirs(self.ana, f"Ana {n}")
        self.theirs(self.ben, "Ben's own")
        started, go_on = h.cloud.hold(ANA, f"GET {SYNC}")
        h.sign_in(partition=ANA)
        await self.arrived(started)
        before = self.switch(by_way_of_this_mac=not directly)
        await self.done(go_on)

        self.only_ben_since(before)
        self.assertEqual([t for t in self.here(ANA) if not t.startswith("Ana")], [])
        self.assertEqual(self.here(BEN), ["Ben's own"])
        status = h.status()
        self.assertEqual((status["account"], status["phase"], status["lastError"]), (BEN, "idle", None))
        self.assertIsNotNone(status["lastSyncAt"])
        self.assertEqual(self.ana.pushes, [])
        self.assertEqual(self.ben.pushes, [])

        # Ana's whole history is still hers to have.
        h.sign_in(partition=ANA)
        await h.settle()
        self.assertEqual(len(self.here(ANA)), len(self.ana.conversations))
        self.assertEqual(self.here(BEN), ["Ben's own"])

    async def test_during_a_push(self):
        h = self.h
        for n in range(wire.MAX_ROWS_PER_TABLE + 1):
            h.conversation(f"Ana {n}", partition=ANA)
        h.conversation("Ben's own", partition=BEN)
        started, go_on = h.cloud.hold(ANA, f"POST {SYNC}")
        h.sign_in(partition=ANA)
        await self.arrived(started)
        before = self.switch()
        await self.done(go_on)

        self.only_ben_since(before)
        self.assertEqual(self.ben.titles(), ["Ben's own"])
        self.assertEqual(h.state.pending_count(ANA), wire.MAX_ROWS_PER_TABLE + 1, "nobody heard that the first batch arrived")
        h.sign_in(partition=ANA)
        await h.settle()
        self.assertEqual((len(self.ana.titles()), self.ben.titles()), (wire.MAX_ROWS_PER_TABLE + 1, ["Ben's own"]))
        self.assertEqual(h.state.pending_count(ANA), 0)

    async def test_a_run_keeps_the_line_it_began_with(self):
        h = self.h
        for n in range(wire.MAX_PULL_LIMIT + 1):
            self.theirs(self.ana, f"Ana {n}")
        self.theirs(self.ben, "Ben's own")
        started, go_on = h.cloud.hold(ANA, f"GET {SYNC}")
        h.sign_in(partition=ANA)
        await self.arrived(started)
        # The client's line alone, so that nothing but the run's own stands between the accounts.
        h.client._wire = wire.Wire(BEN)
        await self.done(go_on)
        self.assertEqual({p for p, call in h.cloud.seen if call.endswith(SYNC)}, {ANA})
        self.assertEqual(len(self.here(ANA)), wire.MAX_PULL_LIMIT + 1)

    async def test_a_push_keeps_the_line_it_began_with(self):
        h = self.h
        for n in range(wire.MAX_ROWS_PER_TABLE + 1):
            h.conversation(f"Ana {n}", partition=ANA)
        started, go_on = h.cloud.hold(ANA, f"POST {SYNC}")
        h.sign_in(partition=ANA)
        await self.arrived(started)
        h.client._wire = wire.Wire(BEN)
        await self.done(go_on)
        self.assertEqual([p for p, call in h.cloud.seen if call == f"POST {SYNC}"], [ANA, ANA])
        self.assertEqual((len(self.ana.conversations), len(self.ben.conversations)), (wire.MAX_ROWS_PER_TABLE + 1, 0))

    async def test_during_a_file_coming_down(self):
        h = self.h
        hers, his = key_for(ANA, "photo"), key_for(BEN, "photo")
        self.theirs(self.ana, "Ana", hers)
        self.theirs(self.ben, "Ben", his)
        started, go_on = h.cloud.hold(ANA, "GET /file")
        h.sign_in(partition=ANA)
        await self.arrived(started)
        before = self.switch()
        await self.done(go_on)
        self.only_ben_since(before)
        self.assertEqual((self.folder.size(hers), self.folder.size(his)), (None, len(PNG)))
        self.assertIsNone(self.files.marks.row(ANA, hers)["fetched_at"], "it is still wanted")

        h.sign_in(partition=ANA)
        await h.settle()
        self.assertEqual(self.folder.size(hers), len(PNG))

    async def test_during_a_file_going_up(self):
        h = self.h
        keys = [key_for(ANA, "one"), key_for(ANA, "two")]
        for key in keys:
            self.folder.write(key, PNG)
        chat = h.conversation("Photos", partition=ANA)
        h.message(chat, "user", "look", attachments=[ref(k) for k in keys])
        started, go_on = h.cloud.hold(ANA, "PUT /file")
        h.sign_in(partition=ANA)
        await self.arrived(started)
        before = self.switch()
        await self.done(go_on)
        self.only_ben_since(before)
        self.assertEqual(self.ben.blobs, {})
        h.sign_in(partition=ANA)
        await h.settle()
        self.assertEqual(sorted(self.ana.blobs), sorted(keys))

    async def test_during_a_file_somebody_asked_for(self):
        h = self.h
        hers = key_for(ANA, "photo")
        h.sign_in(partition=ANA)
        await h.settle()
        self.files.marks.want(ANA, [hers])
        self.ana.blobs[hers] = PNG
        started, go_on = h.cloud.hold(ANA, "GET /file")
        asked = asyncio.ensure_future(blob_sync.fetch(ANA, hers))
        await self.arrived(started)
        self.switch()
        self.assertFalse(await asyncio.wait_for(asked, 10), "whoever asked hears that it isn't had")
        await self.done(go_on)
        self.assertIsNone(self.folder.size(hers))

    async def test_during_an_ask_for_the_keys(self):
        h = self.h
        started, go_on = h.cloud.hold(ANA, f"GET /api/v1/devices/{RUNNER}/keys")
        h.sign_in(partition=ANA)
        await self.arrived(started)
        self.assertIsNone(cloud_keys.answered(ANA))
        self.switch()
        self.assertIs(cloud_keys.answered(ANA), False, "what is known is of the account in use")
        await self.done(go_on)
        self.assertIs(cloud_keys.answered(BEN), True)
        self.assertIs(cloud_keys.answered(ANA), False)
        self.assertEqual(h.cloud.calls.count("GET /api/v1/devices/%s/keys" % RUNNER), 2, "Ana's one, and Ben's own")

    async def test_while_somebody_waits_for_a_run(self):
        """A turn and Sync now wait for a run: neither ends with the account the run was for."""
        h = self.h
        self.theirs(self.ana, "Ana")
        h.sign_in(partition=ANA)
        await h.settle()
        chat = next(iter(self.ana.conversations))
        started, go_on = h.cloud.hold(ANA, f"GET {SYNC}")
        turn = asyncio.ensure_future(h.client.pull_before_turn(ANA, chat))
        await self.arrived(started)
        self.switch()
        now = await asyncio.wait_for(h.client.sync_now(), 15)
        self.assertEqual((now["account"], now["phase"]), (BEN, "idle"), "Ben's own run was waited for")
        self.assertIsNone(await asyncio.wait_for(turn, 10))
        await self.done(go_on)

    async def test_during_an_attach(self):
        """This Mac's data goes to the account the person chose, and to no other, whoever signs in meanwhile."""
        h = self.h
        h.conversation("This Mac's own", partition="local")
        h.sign_in(partition=ANA)
        await h.settle()
        moving, go_on = threading.Event(), threading.Event()
        write = h.database.write

        def slow(change):
            moved = write(change)
            moving.set()
            go_on.wait(15)
            return moved

        h.storage.db = type("Slow", (), {"write": staticmethod(slow), "conn": staticmethod(h.database.conn)})()
        attaching = asyncio.create_task(asyncio.to_thread(h.storage.attach_partition, "local", ANA))
        await self.arrived(moving)
        h.storage.db = h.database
        self.switch()
        go_on.set()
        await attaching
        await h.client.sync_now()
        await h.settle()
        self.assertEqual((self.here("local"), self.here(ANA), self.here(BEN)), ([], ["This Mac's own"], []))
        self.assertEqual((self.ana.titles(), self.ben.titles()), ([], []), "Ben's sync takes none of it")
        h.sign_in(partition=ANA)
        await h.settle()
        self.assertEqual((self.ana.titles(), self.ben.titles()), (["This Mac's own"], []))

    async def test_what_the_first_account_came_to_isnt_said_of_the_second(self):
        h = self.h
        for name, failure in (("backoff", {"status": 500, "remaining": 1}),
                              ("halted", {"status": 426, "body": {"code": "DESKTOP_UPDATE_REQUIRED", "params": {"minimumVersion": "9.0.0"}}, "remaining": 1})):
            with self.subTest(name):
                self.ana.failures = failure
                h.sign_in(partition=ANA)
                await h.settle()
                self.assertEqual(h.status()["phase"], name)
                h.sign_in(partition=BEN)
                await h.settle()
                status = h.status()
                self.assertEqual((status["account"], status["phase"], status["lastError"], status["minimumVersion"], status["nextRetryAt"]),
                                 (BEN, "idle", None, None, None))

    async def test_the_same_account_away_and_back_goes_on_where_it_was(self):
        h = self.h
        for n in range(wire.MAX_PULL_LIMIT + 1):
            self.theirs(self.ana, f"Ana {n}")
        started, go_on = h.cloud.hold(ANA, f"GET {SYNC}")
        h.sign_in(partition=ANA)
        await self.arrived(started)
        h.client.account(mode="cached", partition=ANA, user=None, runner_id=RUNNER)
        go_on.set()
        await h.settle()
        self.assertEqual((h.status()["phase"], self.here(ANA)), ("offline", []), "the run ended with the sign-in it was for")
        h.sign_in(partition=ANA)
        await h.settle()
        self.assertEqual((h.status()["phase"], len(self.here(ANA))), ("idle", wire.MAX_PULL_LIMIT + 1))


class ARemoval(SwitchTest):
    """The app says who it is with every new token: while an account's rows go from this Mac, that starts nothing (UA-840)."""
    async def asyncSetUp(self):
        for n in range(3):
            self.theirs(self.ana, f"Ana {n}")
        self.h.sign_in(partition=ANA)
        await self.h.settle()
        self.assertEqual(len(self.here(ANA)), 3)
        self.pulls = len(self.ana.pulls)

    def say(self, mode="signedIn", partition=ANA) -> bool:
        return self.h.client.account(mode=mode, partition=partition, user=None, runner_id=RUNNER)

    async def test_nothing_of_the_account_comes_back_when_the_app_says_again_that_it_is_signed_in_to_it(self):
        h = self.h
        async with h.client.leaving(ANA):
            self.assertFalse(self.say(), "before the rows went")
            await asyncio.to_thread(h.storage.remove_partition, ANA, lambda ids: None)
        for mode in ("signedIn", "cached", "signedIn"):
            self.assertFalse(self.say(mode), "after them, until it was signed out")
            h.client.local_changed()
            await h.client.sync_now()
            await h.settle()
            self.assertEqual((self.here(ANA), h.status()["phase"], h.status()["account"], len(self.ana.pulls)), ([], "signedOut", None, self.pulls))
        self.assertTrue(self.say("local", "local"))
        self.assertTrue(self.say(), "a sign-in after it is one like any other")
        await h.settle()
        self.assertEqual((len(self.here(ANA)), h.status()["phase"]), (3, "idle"))

    async def test_one_the_app_removed_and_still_signs_out_of_isnt_taken_until_it_is_signed_in_to_anew(self):
        h, who = self.h, {"mode": "signedIn", "partition": ANA, "user": None, "runner_id": RUNNER}
        for start in (lambda: h.client.removed([ANA, BEN]), lambda: None):
            self.say("local", "local")
            await asyncio.to_thread(h.storage.remove_partition, ANA, lambda ids: None)
            start()
            for _ in range(2):
                self.assertFalse(h.client.account(**who, leaving=True))
                await h.client.sync_now()
                await h.settle()
                self.assertEqual((self.here(ANA), h.status()["account"], h.client.is_leaving(ANA)), ([], None, True))
            with self.assertRaises(OSError):
                async with h.client.leaving(ANA):
                    raise OSError("disk full")
            self.assertTrue(h.client.is_leaving(ANA), "removed again in vain, it is held back all the same")
        self.assertTrue(h.client.account(**who), "signed out of and in to again before the app could say so")
        self.assertFalse(h.client.is_leaving(BEN), "the app was somebody else")
        await h.settle()
        self.assertEqual((len(self.here(ANA)), h.status()["phase"]), (3, "idle"))

    async def test_an_account_that_couldnt_be_removed_is_the_apps_again(self):
        h = self.h
        for again in (False, True):
            with self.assertRaises(OSError):
                async with h.client.leaving(ANA):
                    if again:
                        self.assertFalse(self.say())
                    raise OSError("disk full")
            await h.settle()
            self.assertEqual((h.status()["account"], h.status()["phase"], h.client.is_leaving(ANA)), (ANA, "idle", False))
        self.theirs(self.ana, "Ana 3")
        await h.client.sync_now()
        self.assertEqual(len(self.here(ANA)), 4)

    async def test_an_account_the_app_isnt_signed_in_to_goes_and_the_one_it_is_goes_on(self):
        h = self.h
        self.say(partition=BEN)
        await h.settle()
        async with h.client.leaving(ANA):
            self.assertTrue(self.say(partition=BEN))
            self.assertFalse(self.say(), "somebody signs in to it meanwhile")
            self.assertEqual(h.status()["account"], None, "and the app isn't Ben any more")
            await asyncio.to_thread(h.storage.remove_partition, ANA, lambda ids: None)
        await h.settle()
        self.assertEqual((h.status()["account"], h.status()["phase"], len(self.here(ANA))), (ANA, "idle", 3), "signed in to since: that sign-in counts now")

    async def test_its_calls_are_refused_too_and_nobody_elses(self):
        from fastapi import HTTPException, Request

        from hosts.mac import identity, sync

        def asked(partition):
            header = json.dumps({"mode": "local" if partition == "local" else "signedIn", "partition": partition, "user": None})
            return identity.identity_of(Request({"type": "http", "headers": [(b"x-identity", header.encode())]})).partition

        sync.install(self.h.client)
        self.addCleanup(sync.install, None)
        async with self.h.client.leaving(ANA):
            with self.assertRaises(HTTPException) as refused:
                asked(ANA)
            self.assertEqual((refused.exception.status_code, refused.exception.detail), (409, {"code": "ACCOUNT_NOT_SIGNED_IN"}))
            self.assertEqual([asked(BEN), asked("local")], [BEN, "local"])
        with self.assertRaises(HTTPException):
            asked(ANA)
        self.say("local", "local")
        self.assertEqual(asked(ANA), ANA)

    async def test_the_app_is_told_that_the_account_wasnt_taken(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient

        from hosts.mac import sync
        from hosts.mac.sync import routes

        class Client:
            def account(self, **said):
                return said["partition"] != ANA

            def status(self):
                return {"phase": "idle"}

        sync.install(Client())
        self.addCleanup(sync.install, None)
        app = FastAPI()
        app.include_router(routes.router)
        said = [TestClient(app).post("/engine/sync/account", json={"mode": "signedIn", "partition": p, "runnerId": RUNNER}) for p in (ANA, BEN)]
        self.assertEqual([(s.status_code, s.json()) for s in said], [(409, {"code": "ACCOUNT_NOT_SIGNED_IN"}), (200, {"phase": "idle"})])


class TheAccountsModel(SwitchTest):
    """The ask for the model an account embeds with (sync/embedding.py) is that account's to its end."""

    MODEL = f"GET {account_embedding.MODEL_PATH}"

    def setUp(self):
        super().setUp()
        from encoding_library.adapters.memory import HashVendor
        from encoding_library.adapters.onnx_vendor import OnnxVendor
        from hosts.mac import rag, search

        library = rag.open_rag(self.h.database, None, vendors={OnnxVendor.name: HashVendor(), **account_vendors()})
        self.models = search.install(self.h.database, library, self.h.storage).models
        self.addCleanup(search.reset)
        for partition in (ANA, BEN):
            self.models.use_account_key(partition, True)
        held = mock.patch.object(account_embedding.vault_keys, "held", return_value=True)
        held.start()
        self.addCleanup(held.stop)
        model = account_embedding.AccountModel(self.h.client, self.models, lambda: None)
        self.h.client.appliers.append(model.page_applied)
        self.ana.model, self.ben.model = "voyage/voyage-4-large", "openai/text-embedding-3-small"

    def noted(self, partition: str) -> list:
        return self.h.database.conn().execute("SELECT key FROM engine_meta WHERE key LIKE ?", (f"%{partition}%",)).fetchall()

    async def test_a_removal_of_the_account_ends_the_ask_and_nothing_of_it_is_written_afterwards(self):
        h = self.h
        started, go_on = h.cloud.hold(ANA, self.MODEL)
        h.sign_in(partition=ANA)
        await self.arrived(started)
        async with h.client.leaving(ANA):
            self.assertEqual(h.client._tasks, {})
            await asyncio.to_thread(h.storage.remove_partition, ANA, lambda ids: None)
        await self.done(go_on)
        self.assertEqual(([key for (key,) in self.noted(ANA)], self.models.uses_account_key(ANA)), ([], False))

    async def test_a_switch_during_the_ask_gives_each_account_its_own_model_and_no_other(self):
        started, go_on = self.h.cloud.hold(ANA, self.MODEL)
        self.h.sign_in(partition=ANA)
        await self.arrived(started)
        before = self.switch()
        await self.done(go_on)
        self.only_ben_since(before)
        self.assertEqual((self.models.of(BEN), self.models.of(ANA)), (self.ben.model, self.models.local()))


if __name__ == "__main__":
    unittest.main()
