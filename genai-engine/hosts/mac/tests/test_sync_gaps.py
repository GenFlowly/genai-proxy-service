"""What the cloud sends once and this Mac can't apply is kept, tried again and never in the way of the rest (sync/gaps.py)."""
import errno
import shutil
import sqlite3
import tempfile
import unittest
from unittest import mock

import ports
from hosts.mac import memory
from hosts.mac.blobs import FolderBlobs
from hosts.mac.sync import blobs as blob_sync
from hosts.mac.sync import gaps, items, rows, settings, wire
from hosts.mac.tests import sandbox
from hosts.mac.tests.test_sync import P, new_id
from hosts.mac.tests.test_sync_items import ItemsHarness

load_tests = sandbox.whole_module(__name__)

CHAT, NEXT_CHAT = "33333333-3333-4333-8333-333333333330", "33333333-3333-4333-8333-333333333331"
MESSAGE = "44444444-4444-4444-8444-444444444440"
PART = "PRT-55555555-5555-4555-8555-555555555550"
FILE = f"customers/{P}/attachments/photo"
SECRET = "the words of the row"
TIME = "2026-12-01T00:00:00.000Z"
ALL_TRIED = len(gaps.RETRY_AFTER_S) + 1


class NotApplied(ValueError):
    def __init__(self, *_):
        super().__init__(SECRET)


def disk_full() -> sqlite3.OperationalError:
    error = sqlite3.OperationalError("database or disk is full")
    error.sqlite_errorcode = sqlite3.SQLITE_FULL
    return error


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
                              lambda: title() == (SECRET, True), 2),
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
            self.assertEqual(self.left(), 2, "they still count")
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
            raise disk_full()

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

    def on_pull(self, answer) -> mock._patch:
        """`answer()` runs as a pull arrives at the server; what it returns, if anything, is the reply."""
        respond = self.h.server.respond

        def fn(method, path, *args):
            said = answer() if method == "GET" and path == "/api/v1/sync/build" else None
            return said or respond(method, path, *args)

        return mock.patch.object(self.h.server, "respond", fn)

    async def older_part_kept(self) -> str:
        """A part that is here, and a change to it from the cloud that couldn't be applied."""
        self.h.server.put_part(id=PART, name="Tone", text="First")
        await self.run_on()
        self.h.clock.now += 1
        self.h.server.put_part(id=PART, name="Tone", text="Theirs")
        with self.failing(items, "_apply_item"):
            await self.run_on()
        self.assertEqual(self.kept(), [("parts", 1)])
        return PART

    def part_text(self, part_id: str) -> tuple:
        return self.h.latest_part(part_id)["text"], self.h.server.parts[part_id]["versions"][-1]["text"]

    async def test_what_was_kept_never_goes_over_a_later_edit_made_here(self):
        h = self.h
        part = await self.older_part_kept()
        h.clock.now += 1
        h.commit_part(part, "Mine")
        with self.on_pull(lambda: (500, {"code": "FAILED"})):
            await self.run_on(86400)
            self.assertEqual((h.status()["phase"], self.part_text(part), self.kept()), ("backoff", ("Mine", "Mine"), [("parts", 1)]))
        await self.run_on(86400)
        self.assertEqual((h.status()["phase"], self.part_text(part), self.kept()), ("idle", ("Mine", "Mine"), []))

    async def test_what_was_kept_never_goes_over_an_edit_made_during_the_pull(self):
        h = self.h
        part = await self.older_part_kept()
        h.clock.now += 1
        h.commit_part(part, "Mine")
        again = iter(["Mine again"])

        def edit():
            for words in again:
                h.clock.now += 1
                h.commit_part(part, words)

        with self.on_pull(edit):
            await self.run_on(86400)
        await h.client.sync_now()
        self.assertEqual((self.part_text(part), self.kept()), (("Mine again", "Mine again"), []))

    async def test_a_connector_deleted_here_doesnt_come_back(self):
        from items import connectors

        h = self.h
        h.server.put_mcp_connector(name="linear", url="https://linear.example/mcp", tools=[{"name": "list"}])
        await self.run_on()
        h.server.put_mcp_connector(name="linear", url="https://linear.example/v2", tools=[{"name": "list"}])
        with self.failing(settings, "_apply_connector"):
            await self.run_on()
        self.assertEqual(self.kept(), [("connectors", 1)])
        connectors.delete(h.storage, P, "linear")
        with self.on_pull(lambda: (500, {"code": "FAILED"})):
            await self.run_on(86400)
            self.assertEqual((h.server.tools, h.storage.query(P, "CustomerTools")), ({}, []))
        await self.run_on(86400)
        self.assertEqual((h.server.tools, h.storage.query(P, "CustomerTools"), self.kept()), ({}, [], []))

    async def test_an_agent_that_cant_be_written_is_kept_and_nothing_of_it_is_half_written(self):
        from items import agent_spec, agents

        h = self.h
        agent = h.server.put_agent({"spec": {**self.spec, "name": "First"}, "updatedAt": h.stamp(60)})["id"]
        await self.run_on()

        def name() -> str:
            return h.storage.get_item(P, "CustomerGraphs", {"graphId": agent})["name"]

        for at, (owner, fails) in enumerate(((agent_spec, "create_request"), (agents, "_commit")), 2):
            with self.subTest(fails):
                h.server.put_agent({"id": agent, "spec": {**self.spec, "name": f"Name {at}"}, "updatedAt": h.stamp(60 * at)})
                before = name()
                with self.failing(owner, fails):
                    await self.run_on()
                    self.assertEqual((name(), self.kept()), (before, [("agents", 1)]))
                await self.run_on(gaps.RETRY_AFTER_S[0])
                self.assertEqual((name(), self.kept()), (f"Name {at}", []))
        cursor = h.state.get(P)["cursor"]
        h.server.put_agent({"id": agent, "spec": {**self.spec, "name": "Last"}, "updatedAt": h.stamp(600)})
        with mock.patch.object(agent_spec, "create_request", side_effect=disk_full()):
            await self.run_on()
        self.assertEqual((h.status()["phase"], h.state.get(P)["cursor"], self.kept()), ("backoff", cursor, []))
        await self.run_on()
        self.assertEqual(name(), "Last")

    async def test_a_part_whose_content_this_engine_refuses_is_kept(self):
        from items import common, parts

        h = self.h
        h.server.put_part(id=PART, name="Tone", text="Newer than this engine")
        with mock.patch.object(parts, "snapshot_from", side_effect=common.Refused(400, "PART_INVALID")):
            await self.run_on()
        self.assertEqual((h.part_ids(), self.kept()), ([], [("parts", 1)]))
        await self.run_on(gaps.RETRY_AFTER_S[0])
        self.assertEqual((h.part_ids(), self.kept()), ([PART], []))

    async def test_unshared_and_shared_again_both_kept_leaves_it_here(self):
        h = self.h
        h.server.put_part(id=PART, name="Tone", text="First")
        await self.run_on()
        for still in (False, True):
            with self.subTest(the_row_fails_again=still):
                with self.failing(items, "_apply_item"), self.failing(items, "_apply_tombstone"):
                    h.clock.now += 1
                    h.server.delete_item("parts", PART)
                    await self.run_on(1)
                    h.server.parts[PART]["deletedAt"] = None
                    h.server.put_part(id=PART, name="Tone", text="Shared again")
                    await self.run_on()
                self.assertEqual(self.kept(), [("parts", 1)])
                if still:
                    with self.failing(items, "_apply_item"):
                        await self.run_on(gaps.RETRY_AFTER_S[0])
                    self.assertEqual((h.part_ids(), self.kept()), ([PART], [("parts", 2)]))
                await self.run_on(86400)
                self.assertEqual((h.part_ids(), self.kept()), ([PART], []))
                self.assertEqual(h.latest_part(PART)["text"], "Shared again")

    async def test_a_file_that_cant_be_read_is_one_row_and_a_full_disk_ends_the_run(self):
        h = self.h
        self.chat()
        self.message(attachments=[{"attachmentId": "photo", "s3Key": FILE, "mediaType": "image/png"}])
        h.server.blobs[FILE] = b"\x89PNG\r\n\x1a\n"
        with mock.patch.object(self.sync._blobs(), "size", side_effect=OSError(errno.EIO, "")):
            await self.run_on()
            self.assertEqual((h.status()["phase"], self.kept()), ("idle", [("files", 1)]))
        with mock.patch.object(self.sync._blobs(), "size", side_effect=OSError(errno.ENOSPC, "")):
            await self.run_on(gaps.RETRY_AFTER_S[0])
            self.assertEqual((h.status()["phase"], self.kept()), ("backoff", [("files", 1)]))
        await self.run_on()
        self.assertEqual(self.kept(), [])
        self.assertIsNotNone(self.sync._blobs().size(FILE))

    async def test_a_pin_waits_only_for_a_chat_that_isnt_here(self):
        h = self.h
        self.chat()
        with self.failing(rows, "_apply_conversation"):
            await self.run_on()
            self.assertEqual((self.kept(), self.left()), ([("conversations", 1), ("pins", 0)], 2))
        await self.run_on(gaps.RETRY_AFTER_S[0])
        self.assertEqual(self.kept(), [])
        self.chat(title="Renamed", updatedAt="2026-12-02T00:00:00.000Z", pinnedAt=TIME, pinUpdatedAt="2026-12-02T00:00:00.000Z")
        with self.failing(rows, "_apply_conversation"):
            await self.run_on()
        self.assertEqual((h.row(CHAT)["title"], h.row(CHAT).get("pinnedAt"), self.kept()), ("Theirs", TIME, [("conversations", 1)]))

    async def test_past_so_many_rows_the_account_is_pulled_from_the_start_once_that_may_help(self):
        h = self.h
        h.server.put_mcp_connector(name="linear", url="https://linear.example/mcp", tools=[{"name": "list"}])
        await self.run_on()
        mine = h.conversation("Mine")
        await h.client.sync_now()
        parts = [f"PRT-{n}" for n in range(4)]
        with mock.patch.object(gaps, "MAX_KEPT", 2), self.failing(items, "_apply_item"), self.failing(rows, "_apply_tombstone"):
            for part in parts:
                h.server.put_part(id=part, name="Tone", text=SECRET)
            h.server.delete_conversation(mine)
            await self.run_on()
            self.assertEqual(self.kept(), [("more", 0), ("parts", 1), ("parts", 1), ("tombstones", 1)])
            await self.run_on(gaps.RETRY_AFTER_S[0])
        self.assertNotIn(None, [p["since"] for p in h.server.pulls[-2:]])
        with self.failing(rows, "_apply_tombstone"):
            h.state.gaps._version = "99.0.0"
            await self.run_on()
        self.assertIsNone(h.server.pulls[-2]["since"])
        self.assertEqual((h.part_ids(), [kind for kind, _ in self.kept()]), (parts, ["tombstones"]))
        await self.run_on(86400)
        self.assertEqual((h.row(mine), self.kept()), (None, []))

    async def past_the_cap(self) -> tuple[str, list[str]]:
        """More rows than are kept; then a part and a memory that are here are deleted elsewhere, and a memory edited."""
        h = self.h
        gone = h.server.put_part(name="Gone", text="x")["id"]
        for memory_id in ("MEM#gone", "MEM#edited"):
            h.server.put_memory("Before", memory_id=memory_id, at=h.stamp())
        await self.run_on()
        self.assertEqual((h.part_ids(), self.memory_texts()), ([gone], {"MEM#gone": "Before", "MEM#edited": "Before"}))
        with mock.patch.object(gaps, "MAX_KEPT", 2), self.failing(items, "_apply_item"):
            parts = [h.server.put_part(name="Tone", text=SECRET)["id"] for _ in range(4)]
            await self.run_on(1)
        self.assertEqual(self.kept(), [("more", 0), ("parts", 1), ("parts", 1)])
        h.clock.now += 60
        h.server.delete_item("parts", gone)
        h.server.delete_memory("MEM#gone", at=h.stamp())
        h.server.edit_memory("MEM#edited", "After", at=h.stamp())
        return gone, parts

    def memory_texts(self) -> dict:
        return {m["memoryId"]: m["text"] for m in memory.MemoryStore(self.h.storage).memories(P)}

    async def test_the_pull_from_the_start_loses_no_deletion_and_no_change_to_a_memory(self):
        h = self.h
        _, parts = await self.past_the_cap()
        await h.client.sync_now()
        self.assertEqual((sorted(h.part_ids()), self.memory_texts(), self.kept()), (sorted(parts), {"MEM#edited": "After"}, []))

    async def test_a_pull_from_the_start_that_is_cut_off_goes_on_where_it_was(self):
        h = self.h
        _, parts = await self.past_the_cap()
        before = h.state.get(P)["cursor"]
        asked = len(h.server.pulls)
        replies = iter((None, (503, {"code": "BUSY"})))
        with mock.patch.object(wire, "MAX_PULL_LIMIT", 3):
            with self.on_pull(lambda: next(replies)):
                await h.client.sync_now()
            self.assertEqual((h.state.get(P)["cursor"], self.kept()), (before, [("start", 0)]))
            await h.client.sync_now()
        since = [p["since"] for p in h.server.pulls[asked:]]
        self.assertEqual((since.count(None), before in since), (1, True))
        self.assertEqual((sorted(h.part_ids()), self.memory_texts(), self.kept()), (sorted(parts), {"MEM#edited": "After"}, []))

    async def test_operations_on_memories_are_kept_past_so_many_rows(self):
        h = self.h
        with mock.patch.object(gaps, "MAX_KEPT", 1), self.failing(memory.MemoryStore, "apply_remote_op"):
            for n in range(3):
                h.server.put_memory(f"Fact {n}", memory_id=f"MEM#{n}", at=h.stamp(n))
            await self.run_on()
        self.assertEqual(self.kept(), [("memoryOps", 1)] * 3)
        await h.client.sync_now()
        self.assertEqual((len(self.memory_texts()), self.kept()), (3, []))

    async def test_a_refused_cursor_leaves_the_kept_edit_of_a_memory_that_is_here_and_brings_none_back(self):
        h = self.h
        h.server.put_memory("Before", memory_id="MEM#here", at=h.stamp())
        await self.run_on()
        h.clock.now += 60
        with self.failing(memory.MemoryStore, "apply_remote_op"):
            h.server.edit_memory("MEM#here", "After", at=h.stamp())
            h.server.put_memory("Never here", memory_id="MEM#other", at=h.stamp())
            await self.run_on()
        self.assertEqual(self.kept(), [("memoryOps", 1)] * 2)
        h.server.delete_memory("MEM#other", at=h.stamp(1))
        h.state.set(P, cursor="not-this-accounts")
        await h.client.sync_now()
        self.assertEqual((self.memory_texts(), self.kept()), ({"MEM#here": "After"}, []))

    async def test_a_refused_cursor_brings_all_again_so_nothing_older_is_kept(self):
        h = self.h
        h.server.put_part(id=PART, name="Tone", text=SECRET)
        h.server.put_mcp_connector(name="linear", url="https://linear.example/mcp", tools=[{"name": "list"}])
        with self.failing(items, "_apply_item"), self.failing(settings, "_apply_connector"):
            await self.run_on()
        self.assertEqual(self.kept(), [("connectors", 1), ("parts", 1)])
        h.state.set(P, cursor="not-this-accounts")
        await self.run_on()
        self.assertEqual((self.kept(), h.part_ids(), len(h.storage.query(P, "CustomerTools"))), ([], [PART], 1))

    def test_a_run_reads_only_the_bodies_that_are_due(self):
        gap = self.h.state.gaps
        for n in range(3):
            gap.apply(P, "projects", {"id": str(n)}, mock.Mock(side_effect=NotApplied))
        read = []
        self.h.database.conn().set_trace_callback(lambda sql: read.append(sql) if "body" in sql else None)
        self.addCleanup(self.h.database.conn().set_trace_callback, None)
        self.assertEqual((gap.apply_due(P, {"projects": lambda row: 1}), read), (0, []))
        plan = " ".join(r["detail"] for r in self.h.database.conn().execute(
            "EXPLAIN QUERY PLAN DELETE FROM sync_gaps WHERE account_id = ? AND about = ?", (P, "x")))
        self.assertIn("sync_gaps_about", plan)

    async def test_a_removed_account_leaves_none(self):
        h = self.h
        self.chat()
        with self.failing(rows, "_apply_conversation"):
            await self.run_on()
        self.assertEqual(self.left(), 2)
        async with h.client.leaving(P):
            h.storage.remove_partition(P, delete_workflows=lambda ids: None)
        self.assertEqual(self.kept(), [])

    def test_a_name_of_any_shape_can_be_kept(self):
        for row in ({"id": "\ud800"}, {"id": ["x"]}, {}, {"id": "a", "text": float("nan")}):
            self.assertEqual(self.h.state.gaps.apply(P, "projects", row, mock.Mock(side_effect=NotApplied)), 0)
        self.assertEqual(self.h.state.gaps.count(P), 4)


if __name__ == "__main__":
    unittest.main()
