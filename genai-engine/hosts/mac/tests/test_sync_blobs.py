"""Attachments both ways through the sync (UA-638), against the fake proxy's
blob route and bucket (fake_sync_server.py): each blob goes up once after
the push, under the per-pass budget and the per-file cap; a pulled message's
missing blob is wanted, fetched on demand by the view route and a turn or
drained in the background; a key the cloud lacks stays a 404; an attach
moves the blobs, the keys and the marks; a removal clears them."""
import asyncio
import json
import os
import shutil
import tempfile
import unittest
import uuid
from unittest import mock

from fastapi import FastAPI
from fastapi.testclient import TestClient

from hosts.mac.blobs import FolderBlobs
from hosts.mac.sync import blobs as blob_sync
from hosts.mac.tests import sandbox
from hosts.mac.tests.test_sync import P, THEIRS, Harness

load_tests = sandbox.whole_module(__name__)

PNG = b"\x89PNG\r\n\x1a\n" + b"x" * 92
PDF = b"%PDF-1.4\n" + b"0" * 91
IDENTITY = json.dumps({"mode": "signedIn", "partition": P, "user": {"id": P, "name": "Ana", "email": None}})


def key_for(partition: str, attachment_id: str) -> str:
    return f"customers/{partition}/attachments/{attachment_id}"


def ref(key: str, media_type: str = "image/png") -> dict:
    return {"attachmentId": key.rsplit("/", 1)[-1], "s3Key": key, "mediaType": media_type, "filename": None}


class BlobSyncTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        import ports

        self.h = Harness(self)
        self.folder = FolderBlobs(tempfile.mkdtemp(prefix="blobs"))
        self.addCleanup(shutil.rmtree, self.folder.root, True)
        ports.install("blobs", self.folder)
        self.h.storage.blobs = self.folder
        self.sync = self.install()

    def install(self, **limits) -> blob_sync.BlobSync:
        """The blob sync beside the harness's client; with limits, in place of the one setUp installed."""
        previous = blob_sync.installed()
        if previous is not None:
            self.h.client.appliers.remove(previous.applier)
            self.h.storage._markers.remove(previous.changed)
        self.addCleanup(blob_sync.install, None)
        return blob_sync.install(self.h.client, **limits)

    async def asyncTearDown(self):
        await self.h.client.stop()

    # --- helpers --------------------------------------------------------------------------
    def blob(self, data: bytes = PNG, partition: str = P) -> str:
        key = key_for(partition, str(uuid.uuid4()))
        self.folder.write(key, data)
        return key

    def mine_with(self, *keys: str, role: str = "user") -> tuple[str, str]:
        conversation = self.h.conversation("Photos")
        message = self.h.message(conversation, role, "look", attachments=[ref(k) for k in keys])
        return conversation, message

    def theirs_with(self, key: str) -> None:
        h = self.h
        h.server.put_conversation({"id": THEIRS, "title": "From the web", "createdAt": "2026-12-01T00:00:00.000Z",
                                   "updatedAt": "2026-12-01T00:00:00.000Z"})
        h.server.put_message({"id": str(uuid.uuid4()), "conversationId": THEIRS, "role": "user", "text": "see",
                              "attachments": [ref(key)]})

    def view(self, attachment_id: str):
        from hosts.mac.routes import attachments

        app = FastAPI()
        app.include_router(attachments.router)
        with TestClient(app) as client:
            url = client.get("/api/v1/attachments/url", params={"attachmentId": attachment_id}, headers={"X-Identity": IDENTITY})
            if url.status_code != 200:
                return url, None
            return url, client.get(url.json()["url"], headers={"X-Identity": IDENTITY})

    def put_asks(self) -> list[dict]:
        return [a for a in self.h.server.blob_asks if a.get("put")]

    # --- up ---------------------------------------------------------------------------------
    async def test_uploads_each_blob_once_after_the_push_with_the_type_its_bytes_say(self):
        h = self.h
        image, document = self.blob(PNG), self.blob(PDF)
        _, message = self.mine_with(image, document, role="assistant")
        h.sign_in()
        await h.synced()

        self.assertEqual(h.server.messages[message]["attachments"][0]["s3Key"], image, "the wire carries the references")
        self.assertEqual((h.server.blobs[image], h.server.blob_types[image]), (PNG, "image/png"))
        self.assertEqual((h.server.blobs[document], h.server.blob_types[document]), (PDF, "application/pdf"))
        self.assertEqual(sorted(h.server.blob_puts), sorted([image, document]))
        self.assertIsNotNone(self.sync.marks.row(P, image)["uploaded_at"])
        self.assertEqual(len(self.put_asks()), 1)

        await h.client.sync_now()
        await h.synced()
        await h.client.sync_now()
        await h.synced()
        self.assertEqual(len(h.server.blob_puts), 2, "a blob goes up once")
        self.assertEqual(len(self.put_asks()), 1, "nothing to ask for once everything is up")

    async def test_a_message_and_its_attachments_wait_for_the_sync_in_the_same_write(self):
        """A stop of the engine right after the write leaves both, or neither."""
        seen = []

        class Stopped(BaseException):
            pass

        def stop(account_id, table, pk, fields=None):
            if table == "Message":
                seen.append([r[0] for r in self.h.database.conn().execute("SELECT key FROM blob_sync")])
                raise Stopped

        key = self.blob()
        conversation = self.h.conversation("Photos")
        self.h.storage.add_marker(stop)
        with self.assertRaises(Stopped):
            self.h.message(conversation, "user", "look", attachments=[ref(key)])
        self.assertEqual(seen, [[key]], "marked before the message's write ended")
        self.assertIsNone(self.sync.marks.row(P, key), "and not without the message")

    async def test_a_blob_the_cloud_already_has_is_marked_without_an_upload(self):
        h = self.h
        key = self.blob()
        h.server.blobs[key] = PNG
        self.mine_with(key)
        h.sign_in()
        await h.synced()
        self.assertEqual(h.server.blob_puts, [])
        self.assertIsNotNone(self.sync.marks.row(P, key)["uploaded_at"])

    async def test_the_pass_budget_spreads_a_large_history_over_runs(self):
        h = self.h
        self.sync = self.install(pass_budget=250)
        keys = [self.blob() for _ in range(3)]
        self.mine_with(*keys)
        h.sign_in()
        await h.synced()
        self.assertEqual(len(h.server.blob_puts), 2, "two 100-byte blobs fit a 250-byte pass")
        await h.client.sync_now()
        await h.synced()
        self.assertEqual(sorted(h.server.blob_puts), sorted(keys))
        self.assertEqual(len(self.put_asks()), 2)
        self.assertEqual([sorted(a["put"]) for a in self.put_asks()], [sorted(h.server.blob_puts[:2]), h.server.blob_puts[2:]])

    async def test_a_blob_over_the_cap_is_skipped_once_with_a_log(self):
        h = self.h
        self.sync = self.install(max_blob_bytes=50)
        key = self.blob()
        self.mine_with(key)
        h.sign_in()
        with self.assertLogs("hosts.mac.sync.blobs", level="WARNING") as logs:
            await h.synced()
        self.assertTrue(any("over the 50 byte cap" in line for line in logs.output), logs.output)
        self.assertEqual(h.server.blob_puts, [])
        self.assertEqual(self.sync.marks.row(P, key)["skipped"], blob_sync.SKIPPED_TOO_LARGE)
        await h.client.sync_now()
        await h.synced()
        self.assertEqual(self.put_asks(), [], "never asked again")

    async def test_a_blob_gone_from_this_mac_before_it_went_up_is_forgotten(self):
        h = self.h
        key = self.blob()
        self.mine_with(key)
        self.folder.delete(key)
        h.sign_in()
        await h.synced()
        self.assertEqual(self.put_asks(), [])
        self.assertIsNone(self.sync.marks.row(P, key))

    # --- down -------------------------------------------------------------------------------
    async def test_a_pulled_messages_missing_blob_is_wanted_and_stays_so_while_the_cloud_lacks_it(self):
        h = self.h
        key = key_for(P, str(uuid.uuid4()))
        self.theirs_with(key)
        h.sign_in()
        await h.synced()
        row = self.sync.marks.row(P, key)
        self.assertEqual((row["wanted"], row["fetched_at"]), (1, None))
        self.assertIsNone(self.folder.size(key))
        self.assertEqual([a["get"] for a in h.server.blob_asks if a.get("get")], [[key]])
        self.assertEqual(h.server.blob_gets, [], "nothing to fetch yet")

    async def test_the_background_drain_brings_a_wanted_blob_down_within_the_budget(self):
        h = self.h
        key = key_for(P, str(uuid.uuid4()))
        h.server.blobs[key] = PNG
        self.theirs_with(key)
        h.sign_in()
        await h.synced()
        self.assertEqual(self.folder.read(key), PNG)
        self.assertIsNotNone(self.sync.marks.row(P, key)["fetched_at"])
        self.assertEqual(h.server.blob_gets, [key])
        await h.client.sync_now()
        await h.synced()
        self.assertEqual(h.server.blob_gets, [key], "fetched once")

    async def test_the_view_route_fetches_a_wanted_blob_on_demand_and_a_missing_one_stays_404(self):
        h = self.h
        key = key_for(P, str(uuid.uuid4()))
        self.theirs_with(key)
        h.sign_in()
        await h.synced()
        self.assertEqual(h.server.blob_gets, [])

        url, _ = await asyncio.to_thread(self.view, key.rsplit("/", 1)[-1])
        self.assertEqual((url.status_code, url.json()), (404, {"code": "ATTACHMENT_NOT_FOUND"}), "the cloud lacks it")
        asked = len(h.server.blob_asks)
        never = str(uuid.uuid4())
        url, _ = await asyncio.to_thread(self.view, never)
        self.assertEqual(url.status_code, 404)
        self.assertEqual(len(h.server.blob_asks), asked, "a key no pull named asks nothing")

        h.server.blobs[key] = PNG
        url, served = await asyncio.to_thread(self.view, key.rsplit("/", 1)[-1])
        self.assertEqual(url.status_code, 200)
        self.assertEqual((served.status_code, served.headers["content-type"], served.content), (200, "image/png", PNG))
        self.assertEqual(self.folder.read(key), PNG)
        self.assertEqual(h.server.blob_gets, [key])
        self.assertIsNotNone(self.sync.marks.row(P, key)["fetched_at"])

    async def test_a_turn_brings_its_wanted_attachment_down_before_the_check(self):
        from hosts.mac.routes import attachments

        h = self.h
        key = key_for(P, str(uuid.uuid4()))
        self.theirs_with(key)
        h.sign_in()
        await h.synced()
        h.server.blobs[key] = PNG
        prompt = {"prompt": "look", "attachments": [ref(key)]}
        await attachments.fetch_for_turn(prompt, P)
        self.assertEqual(self.folder.read(key), PNG)
        attachments.check_turn(prompt, P)

    async def test_a_blob_over_the_cap_in_the_cloud_is_skipped_with_a_log(self):
        h = self.h
        self.sync = self.install(max_blob_bytes=50)
        key = key_for(P, str(uuid.uuid4()))
        h.server.blobs[key] = PNG
        self.theirs_with(key)
        h.sign_in()
        with self.assertLogs("hosts.mac.sync.blobs", level="WARNING") as logs:
            await h.synced()
        self.assertTrue(any("over the 50 byte cap" in line for line in logs.output), logs.output)
        self.assertIsNone(self.folder.size(key))
        self.assertEqual(self.sync.marks.row(P, key)["skipped"], blob_sync.SKIPPED_TOO_LARGE)

    # --- attach, remove -----------------------------------------------------------------------
    async def test_an_attach_moves_the_blobs_the_keys_and_the_marks_and_the_accounts_blobs_go_up(self):
        h = self.h
        local = self.blob(partition="local")
        conversation = h.conversation("Mine", partition="local")
        message_id = str(uuid.uuid4())
        h.storage.put_item("local", "Message", {"messageId": message_id, "conversationId": conversation, "role": "user", "text": "look",
                                                "sequence": 0, "previousMessageId": "", "createdAt": h.stamp(), "updatedAt": h.stamp(),
                                                "attachments": [ref(local)]})
        self.sync.marks.offer("local", [local])
        moved = key_for(P, local.rsplit("/", 1)[-1])

        out = h.storage.attach_partition("local", P)

        self.assertEqual((out["attachments"], out["blob_sync"], out["blobs"], h.storage.files_due()), (1, 1, 1, False))
        self.assertEqual(self.folder.read(moved), PNG)
        self.assertIsNone(self.folder.size(local))
        self.assertEqual(h.storage.get_item(P, "Message", {"messageId": message_id})["attachments"][0]["s3Key"], moved)
        self.assertIsNone(self.sync.marks.row("local", local))
        self.assertIsNone(self.sync.marks.row(P, moved)["uploaded_at"])

        h.sign_in()
        await h.synced()
        self.assertEqual(h.server.blobs[moved], PNG)
        self.assertEqual(h.server.messages[message_id]["attachments"][0]["s3Key"], moved)

    async def test_removing_the_account_clears_its_marks_and_blobs(self):
        h = self.h
        key = self.blob()
        self.mine_with(key)
        h.sign_in()
        await h.synced()
        self.assertIsNotNone(self.sync.marks.row(P, key))

        out = h.storage.remove_partition(P, delete_workflows=lambda ids: None)

        self.assertEqual(out["blob_sync"], 1)
        self.assertIsNone(self.sync.marks.row(P, key))
        self.assertFalse(os.path.exists(os.path.join(self.folder.root, "customers", P)))
        self.assertFalse(h.storage.files_due())

    # --- cut off between the rows and the files -------------------------------------------------
    def cut_off(self, after: int, change) -> None:
        """The change's rows are written, and `after` of its files dealt with, when the engine ends."""
        def ends(*prefixes):
            keys = self.folder.list(prefixes[0] + "/")[:after]
            for key in keys:
                self.folder.move(key, prefixes[1] + key[len(prefixes[0]):]) if len(prefixes) == 2 else self.folder.delete(key)
            raise KeyboardInterrupt

        with mock.patch.object(FolderBlobs, "move_prefix", lambda _self, *prefixes: ends(*prefixes)), \
                mock.patch.object(FolderBlobs, "remove_prefix", lambda _self, *prefixes: ends(*prefixes)):
            with self.assertRaises(KeyboardInterrupt):
                change()

    async def test_an_attach_that_was_cut_off_before_its_files_moved_is_finished_and_they_go_up(self):
        from hosts.mac.sync import only_here

        h = self.h
        keys = sorted(self.blob(partition="local") for _ in range(3))
        self.mine_with()
        chat = h.conversation("Mine", partition="local")
        h.storage.put_item("local", "Message", {"messageId": str(uuid.uuid4()), "conversationId": chat, "role": "user", "text": "look", "sequence": 0,
                                                "previousMessageId": "", "createdAt": h.stamp(), "updatedAt": h.stamp(), "attachments": [ref(k) for k in keys]})
        self.cut_off(1, lambda: h.storage.attach_partition("local", P))
        moved = [key.replace("customers/local/", f"customers/{P}/") for key in keys]
        self.assertEqual([self.folder.size(key) is not None for key in moved], [True, False, False])
        self.assertEqual(only_here.count(h.storage, P), 4 + 3, "two chats with a message each and three files")
        # A sync before it is finished finds two of them missing, and doesn't take them for deleted.
        h.sign_in()
        await h.synced()
        self.assertEqual((sorted(h.server.blobs), only_here.count(h.storage, P)), (moved[:1], 2))
        # Written since: it is This Mac's own.
        later = self.blob(partition="local")

        self.assertEqual(h.storage.finish_files(), 2)
        self.assertEqual((h.storage.files_due(), self.folder.list("customers/local/")), (False, [later]))
        await h.client.sync_now()
        await h.synced()
        self.assertEqual((sorted(h.server.blobs), only_here.count(h.storage, P)), (moved, 0))

    async def test_a_removal_that_was_cut_off_before_its_files_went_is_finished(self):
        h = self.h
        self.mine_with(self.blob(), self.blob())
        partial = os.path.join(self.folder.root, "customers", P, "attachments", ".blob-half")
        with open(partial, "wb") as f:
            f.write(PNG)
        self.cut_off(0, lambda: h.storage.remove_partition(P, delete_workflows=lambda ids: None))
        self.assertEqual(h.storage.query(P, "Message"), [])
        self.assertEqual(len(self.folder.list(f"customers/{P}/")), 2)
        # The account came back since, with a file of its own; and somebody else's was never meant.
        since, other = self.blob(), self.blob(partition=f"{P}2")

        self.assertEqual(h.storage.finish_files(), 3)
        self.assertEqual((h.storage.files_due(), self.folder.list("customers/"), os.path.exists(partial)), (False, sorted([since, other]), False))
        self.folder.delete(since)
        self.folder.prune(f"customers/{P}")
        self.assertEqual(os.listdir(os.path.join(self.folder.root, "customers")), [f"{P}2"])

    async def test_the_next_attach_or_removal_finishes_the_one_before_it_first(self):
        h = self.h
        mine = self.blob(partition="local")
        self.cut_off(0, lambda: h.storage.attach_partition("local", P))
        h.storage.attach_partition("local", "cust-2")
        self.assertEqual(self.folder.list("customers/"), [mine.replace("customers/local/", f"customers/{P}/")])
        self.cut_off(0, lambda: h.storage.remove_partition(P, delete_workflows=lambda ids: None))
        h.storage.remove_partition("cust-2", delete_workflows=lambda ids: None)
        self.assertEqual((self.folder.list("customers/"), h.storage.files_due()), ([], False))

    async def test_a_change_that_wasnt_made_moves_no_file(self):
        h = self.h
        mine, theirs = self.blob(partition="local"), self.blob()
        for change in (lambda: h.storage.attach_partition("local", P), lambda: h.storage.remove_partition(P, delete_workflows=lambda ids: None)):
            with mock.patch.object(h.storage, "_note_files", side_effect=OSError("disk full")):
                with self.assertRaises(OSError):
                    change()
        self.assertEqual((h.storage.finish_files(), self.folder.list("customers/")), (0, sorted([mine, theirs])))


if __name__ == "__main__":
    unittest.main()
