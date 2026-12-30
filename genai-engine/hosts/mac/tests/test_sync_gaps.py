"""What the cloud sends once and this Mac can't apply is kept, tried again and never in the way of the rest (sync/gaps.py)."""
import shutil
import sqlite3
import tempfile
import unittest
from unittest import mock

import ports
from hosts.mac import memory
from hosts.mac.blobs import FolderBlobs
from hosts.mac.sync import blobs as blob_sync
from hosts.mac.sync import gaps, items, rows, settings
from hosts.mac.tests import sandbox
from hosts.mac.tests.test_sync import P, new_id
from hosts.mac.tests.test_sync_items import ItemsHarness

load_tests = sandbox.whole_module(__name__)

CHAT, NEXT_CHAT = "33333333-3333-4333-8333-333333333330", "33333333-3333-4333-8333-333333333331"
MESSAGE = "44444444-4444-4444-8444-444444444440"
FILE = f"customers/{P}/attachments/photo"
SECRET = "the words of the row"
TIME = "2026-12-01T00:00:00.000Z"
ALL_TRIED = len(gaps.RETRY_AFTER_S) + 1


class NotApplied(ValueError):
    def __init__(self, *_):
        super().__init__(SECRET)


class GapsTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.h = h = ItemsHarness(self)
        folder = FolderBlobs(tempfile.mkdtemp(prefix="blobs"))
        self.addCleanup(shutil.rmtree, folder.root, True)
        ports.install("blobs", folder)
        h.storage.blobs = folder
        self.addCleanup(blob_sync.install, None)
        self.sync = blob_sync.install(h.client)
        h.agent("Mine")
        h.sign_in()
        await h.settle()
        self.spec = next(iter(h.server.agents.values()))["spec"]

    async def asyncTearDown(self):
        await self.h.client.stop()

    async def run_on(self, seconds: float = 0) -> None:
        self.h.clock.now += seconds
        self.h.client.run("periodic")
        await self.h.settle()

    def failing(self, owner, name: str, when=lambda *_: True):
        """The function raises for the calls that `when` picks."""
        real = getattr(owner, name)

        def fn(*args, **kwargs):
            if when(*args):
                raise NotApplied
            return real(*args, **kwargs)

        return mock.patch.object(owner, name, fn)

    def chat(self, chat_id: str = CHAT, **row) -> None:
        self.h.server.put_conversation({"id": chat_id, "title": "Theirs", "createdAt": TIME, "updatedAt": TIME, **row})

    def message(self, **row) -> None:
        self.h.server.put_message({"id": MESSAGE, "conversationId": CHAT, "role": "user", "text": SECRET, **row})

    def left(self) -> int:
        return self.h.status()["notApplied"]

    def kept(self) -> list[tuple]:
        return [tuple(r) for r in self.h.database.conn().execute("SELECT kind, attempts FROM sync_gaps ORDER BY kind")]

    async def test_each_kind_is_kept_the_rest_goes_on_and_a_later_run_brings_it(self):
        h = self.h
        project, part, instruction = new_id(), "PRT-1", "INS-1"

        def title():
            row = h.row(CHAT)
            return row and (row["title"], bool(row.get("pinnedAt")))

        def photo():
            h.server.blobs[FILE] = b"\x89PNG\r\n\x1a\n"
            self.message(id=new_id(), attachments=[{"attachmentId": "photo", "s3Key": FILE, "mediaType": "image/png"}])

        def agent():
            self.agent = h.server.put_agent({"spec": {**self.spec, "name": "From the web"}, "updatedAt": h.stamp(60)})["id"]

        def item(table, **key):
            return lambda: h.storage.get_item(P, table, key) is not None

        def chat_deleted():
            h.server.delete_conversation(self.mine)

        self.mine = h.conversation("Mine")
        await h.client.sync_now()
        cases = {
            "projects": ((rows, "_apply_project"), lambda: h.server.put_project({"id": project, "name": SECRET, "createdAt": TIME, "updatedAt": TIME}),
                         item("CustomerProjects", projectId=project), 1),
            "conversations": ((rows, "_apply_conversation", lambda *a: a[3]["id"] == CHAT), lambda: self.chat(title=SECRET, pinnedAt=TIME),
                              lambda: title() == (SECRET, True), 1),
            "messages": ((rows, "_apply_message"), self.message, item("Message", messageId=MESSAGE), 1),
            "files": ((blob_sync, "attachment_keys"), photo, lambda: self.sync._blobs().size(FILE) is not None, 1),
            "parts": ((items, "_apply_item"), lambda: h.server.put_part(id=part, name="Tone", text=SECRET), lambda: part in h.part_ids(), 1),
            "instructions": ((items, "_apply_item"), lambda: h.server.put_instruction(id=instruction, name="Analyst", blocks=[{"type": "text", "text": SECRET}]),
                             lambda: instruction in h.instruction_ids(), 1),
            "agents": ((items, "_apply_agent"), agent, lambda: h.storage.get_item(P, "CustomerGraphs", {"graphId": self.agent}) is not None, 1),
            "connectors": ((settings, "_apply_connector"), lambda: h.server.put_mcp_connector(name="linear", url="https://mcp.linear.app/mcp", tools=[{"name": "list"}]),
                           item("CustomerTools", toolId="linear"), 1),
            "memoryOps": ((memory.MemoryStore, "apply_remote_op"), lambda: h.server.put_memory(SECRET, memory_id="MEM#1", at=h.stamp()),
                          item(memory.TABLE, memoryId="MEM#1"), 1),
            "tombstones": ((rows, "_apply_tombstone"), chat_deleted, lambda: h.row(self.mine) is None, 1),
        }
        for n, (kind, (fails, there, here, count)) in enumerate(cases.items()):
            with self.subTest(kind):
                beside = f"55555555-5555-4555-8555-55555555555{n}"
                there()
                self.chat(beside, title="Beside it")
                with self.failing(*fails), self.assertLogs("hosts.mac.sync", "INFO") as logs:
                    await self.run_on()
                    self.assertFalse(here())
                    self.assertEqual((self.left(), h.status()["phase"], h.status()["lastError"]), (count, "idle", None))
                    self.assertEqual(h.state.get(P)["cursor"], f"{h.server.seq}m")
                    self.assertEqual(h.row(beside)["title"], "Beside it")
                    await self.run_on(gaps.RETRY_AFTER_S[0] - 1)
                    self.assertIn((kind, 1), self.kept(), "it isn't due yet")
                said = "\n".join(logs.output)
                self.assertIn(f"kind={kind} attempt=1 error=NotApplied at test_sync_gaps.py:", said)
                for secret in (SECRET, CHAT, MESSAGE, FILE, project, part, instruction, "MEM#1", self.mine, "linear"):
                    self.assertNotIn(secret, said)
                await self.run_on(2)
                self.assertTrue(here())
                self.assertEqual((self.left(), self.kept()), (0, []))

    async def test_it_is_tried_a_few_times_across_restarts_then_when_the_engine_is_another_or_the_person_asks(self):
        h = self.h
        self.chat()
        seen = []

        def counted(*args):
            seen.append(args)
            return True

        with self.failing(rows, "_apply_conversation", counted):
            await self.run_on()
            for n, wait in enumerate((*gaps.RETRY_AFTER_S, 10 * 86400, 10 * 86400)):
                h.state.gaps = type(h.state.gaps)(h.database)  # a restart: only the file knows
                h.state.gaps.clock = h.clock
                await self.run_on(wait)
                self.assertEqual(len(seen), min(n + 2, ALL_TRIED))
            self.assertEqual(self.left(), 1, "it still counts")
            h.state.gaps._version = "99.0.0"
            await self.run_on()
            self.assertEqual((len(seen), self.kept()[0]), (ALL_TRIED + 1, ("conversations", 1)))
            await h.client.sync_now()
            self.assertEqual(len(seen), ALL_TRIED + 2)
        await h.client.sync_now()
        self.assertEqual((h.row(CHAT)["title"], self.left()), ("Theirs", 0))

    async def test_a_later_one_takes_its_place(self):
        h = self.h
        self.chat()
        with self.failing(rows, "_apply_conversation"):
            await self.run_on()
        self.chat(title="Later", updatedAt="2026-12-02T00:00:00.000Z")
        await self.run_on()
        self.assertEqual((h.row(CHAT)["title"], [kind for kind, _ in self.kept()]), ("Later", []))

    async def test_what_was_deleted_meanwhile_doesnt_come_back(self):
        h = self.h
        self.chat()
        self.message()
        h.server.put_memory(SECRET, memory_id="MEM#1", at=h.stamp())
        with self.failing(rows, "_apply_message"), self.failing(memory.MemoryStore, "apply_remote_op"):
            await self.run_on()
        self.assertEqual(self.left(), 2)
        h.server.delete_conversation(CHAT)
        h.server.delete_memory("MEM#1", at=h.stamp(5))
        await self.run_on()
        self.assertEqual(self.kept(), [])
        await self.run_on(86400)
        self.assertIsNone(h.row(CHAT))
        self.assertEqual([r for r in h.storage.query(P, "Message")], [])
        self.assertIsNone(h.storage.get_item(P, memory.TABLE, {"memoryId": "MEM#1"}))

    async def test_a_chat_deleted_here_doesnt_get_its_message(self):
        h = self.h
        self.chat()
        self.message()
        with self.failing(rows, "_apply_message"):
            await self.run_on()
        h.delete(CHAT)
        await h.client.sync_now()
        self.assertEqual((h.storage.query(P, "Message"), self.kept()), ([], []))

    async def test_a_deletion_that_was_kept_leaves_what_came_after_it(self):
        h = self.h
        self.chat()
        await self.run_on()
        h.server.delete_conversation(CHAT)
        with self.failing(rows, "_apply_tombstone"):
            await self.run_on()
            self.chat(title="Back", updatedAt="2026-12-03T00:00:00.000Z", deletedAt=None)
            await self.run_on()
        await self.run_on(86400)
        self.assertEqual((h.row(CHAT)["title"], self.kept()), ("Back", []))

    async def test_a_connector_that_fails_leaves_nothing_half_written_and_the_others_whole(self):
        h = self.h
        unmark = h.state.unmark

        def half(account, keys, *args):
            if ("CustomerTools", "linear") in keys:
                raise NotApplied  # its row is written by then
            unmark(account, keys, *args)

        for name in ("linear", "notion"):
            h.server.put_mcp_connector(name=name, url=f"https://{name}.example/mcp", tools=[{"name": "list"}])
        with mock.patch.object(h.state, "unmark", half):
            await self.run_on()
        self.assertEqual([r["toolId"] for r in h.storage.query(P, "CustomerTools")], ["notion"])
        self.assertEqual(self.kept(), [("connectors", 1)])
        h.server.remove_connector("linear")
        await self.run_on(86400)
        self.assertEqual(([r["toolId"] for r in h.storage.query(P, "CustomerTools")], self.kept()), (["notion"], []))

    async def test_when_the_file_fails_the_page_comes_again_and_nothing_is_kept(self):
        h = self.h
        before = h.state.get(P)["cursor"]

        def full(*_):
            error = sqlite3.OperationalError("database or disk is full")
            error.sqlite_errorcode = sqlite3.SQLITE_FULL
            raise error

        for owner, name in ((rows, "_apply_conversation"), (memory.MemoryStore, "apply_remote_op"), (blob_sync, "attachment_keys")):
            with self.subTest(name):
                self.chat(title=name, updatedAt=h.stamp())
                self.message(id=new_id(), attachments=[{"s3Key": FILE}])
                h.server.put_memory(name, memory_id=f"MEM#{name}", at=h.stamp())
                with mock.patch.object(owner, name, full):
                    await self.run_on()
                    self.assertEqual((h.status()["phase"], h.state.get(P)["cursor"], self.kept()), ("backoff", before, []))
                await self.run_on()
                self.assertEqual((h.status()["phase"], h.row(CHAT)["title"], self.left()), ("idle", name, 0))
                self.assertIsNotNone(h.storage.get_item(P, memory.TABLE, {"memoryId": f"MEM#{name}"}))
                before = h.state.get(P)["cursor"]
                h.clock.now += 60

    async def test_when_a_pages_files_cant_be_marked_at_all_the_page_comes_again(self):
        h = self.h
        before = h.state.get(P)["cursor"]
        self.chat()
        h.server.blobs[FILE] = b"\x89PNG\r\n\x1a\n"
        self.message(attachments=[{"attachmentId": "photo", "s3Key": FILE, "mediaType": "image/png"}])
        with self.failing(blob_sync.BlobSync, "_mark"), self.assertLogs("hosts.mac.sync", "INFO") as logs:
            await self.run_on()
            self.assertEqual((h.status()["phase"], h.state.get(P)["cursor"]), ("backoff", before))
        self.assertIn("NotApplied", "\n".join(logs.output))
        self.assertNotIn(SECRET, "\n".join(logs.output))
        await self.run_on()
        self.assertEqual((h.status()["phase"], h.state.get(P)["cursor"]), ("idle", f"{h.server.seq}m"))
        self.assertIsNotNone(self.sync._blobs().size(FILE))

    async def test_a_page_hook_that_writes_nothing_doesnt_hold_the_page_up(self):
        h = self.h
        self.chat()

        def hook(*_):
            raise NotApplied

        h.client.appliers.insert(0, hook)
        with self.assertLogs("hosts.mac.sync.engine", "WARNING") as logs:
            await self.run_on()
        self.assertEqual((h.status()["phase"], h.row(CHAT)["title"]), ("idle", "Theirs"))
        self.assertNotIn(SECRET, "".join(logs.output))

    async def test_a_removed_account_leaves_none(self):
        h = self.h
        self.chat()
        with self.failing(rows, "_apply_conversation"):
            await self.run_on()
        self.assertEqual(self.left(), 1)
        async with h.client.leaving(P):
            h.storage.remove_partition(P, delete_workflows=lambda ids: None)
        self.assertEqual(self.kept(), [])

    def test_a_name_of_any_shape_can_be_kept(self):
        for row in ({"id": "\ud800"}, {"id": ["x"]}, {}, {"id": "a", "text": float("nan")}):
            self.assertEqual(self.h.state.gaps.apply(P, "projects", row, mock.Mock(side_effect=NotApplied)), 0)
        self.assertEqual(self.h.state.gaps.count(P), 4)


if __name__ == "__main__":
    unittest.main()
