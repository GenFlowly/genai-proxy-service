"""The sync client in the sidecar (UA-630), one behaviour per test as
desktop-app/src/sync/syncEngine.test.ts has them, against a fake of the
proxy's sync route (fake_sync_server.py) that the fake app reaches for the
client (harness.FakeCloud), and a fake of what the client tells and asks
Electron. The whole module runs in the sidecar's sandbox (sandbox.py). The clock and the timers are driven by hand,
so the whole suite runs in seconds."""
import asyncio
import json
import os
import secrets
import shutil
import tempfile
import time
import unittest
import uuid
from types import SimpleNamespace
from typing import Callable, Optional
from unittest import mock

from fastapi import FastAPI
from fastapi.testclient import TestClient

from hosts.mac import hostclient, removals
from hosts.mac.sync import engine as sync_engine
from hosts.mac.sync import state as sync_state
from hosts.mac.sync.engine import BACKOFF_MS, CODES, DEBOUNCE_MS, PERIODIC_MS, PROBE_MS, SyncClient
from hosts.mac.sync.state import SyncState, iso
from hosts.mac.tests import sandbox
from hosts.mac.tests.fake_sync_server import FakeSyncServer
from hosts.mac.tests.harness import FakeCloud, FakeHost, Script, cleanup, short_dir

load_tests = sandbox.whole_module(__name__)

NOW = 1_800_000_000.0
P = "cust-1"
USER = {"id": P, "name": "Ana"}
THEIRS = "33333333-3333-4333-8333-333333333333"
RUNNER = "99999999-9999-4999-8999-999999999999"


def new_id() -> str:
    return str(uuid.uuid4())


class FakeClock:
    def __init__(self, now: float):
        self.now = now

    def __call__(self) -> float:
        return self.now


class FakeTimers:
    """The client's timers, fired by `advance`, each followed by the loop settling."""

    def __init__(self, clock: FakeClock, settle):
        self.clock = clock
        self.settle = settle
        self.timers: list[list] = []
        self.seq = 0
        self.loop = None

    def later(self, delay_s, fn):
        self.loop = asyncio.get_running_loop()
        self.seq += 1
        handle = [self.clock.now + delay_s, self.seq, fn, True]
        self.timers.append(handle)
        return handle

    def cancel(self, handle) -> None:
        handle[3] = False
        if handle in self.timers:
            self.timers.remove(handle)

    def soon(self, fn) -> None:
        """From any thread, as the client's own; a thread's goes to the loop that set the timers."""
        (asyncio._get_running_loop() or self.loop).call_soon_threadsafe(fn)

    def pending(self) -> list[int]:
        """The live timers' delays from now, in ms, soonest first."""
        return sorted(int(round((t[0] - self.clock.now) * 1000)) for t in self.timers if t[3])

    async def advance(self, ms: int) -> None:
        # A write's debounce reaches the loop through `soon`: it is a timer before the clock moves.
        await self.settle()
        target = self.clock.now + ms / 1000
        while True:
            due = sorted((t for t in self.timers if t[3] and t[0] <= target + 1e-9), key=lambda t: (t[0], t[1]))
            if not due:
                break
            timer = due[0]
            self.timers.remove(timer)
            self.clock.now = max(self.clock.now, timer[0])
            timer[2]()
            await self.settle()
        self.clock.now = target
        await self.settle()


class FakeApp:
    """What the client tells Electron and asks it (engine.AppLink)."""

    def __init__(self):
        self.statuses: list[dict] = []
        self.keys: list[dict] = []
        # The MCP secrets Electron's vault holds, by server id.
        self.secrets: dict[str, set] = {}
        self.asked_servers: list[dict] = []

    async def post(self, status: dict) -> None:
        self.statuses.append(status)

    async def post_keys(self, body: dict) -> None:
        self.keys.append(body)

    async def held_servers(self, partition: str, servers: list[dict]) -> list[str]:
        self.asked_servers = servers
        return [s["id"] for s in servers if all(name in self.secrets.get(s["id"], ()) for name in s["secretNames"])]

    def phases(self) -> list[str]:
        return [s["phase"] for s in self.statuses]


class Harness:
    def __init__(self, test: unittest.TestCase, *, app_version: str = "1.0.0", periodic_ms: int = PERIODIC_MS, device_name: str = "",
                 server: type = FakeSyncServer, runner_id: str = RUNNER, before: Optional[Callable[[str], None]] = None,
                 beside: Optional["Harness"] = None):
        """`before` writes the file an earlier version left. `beside` is the account's first Mac: the same cloud and the same time."""
        import ports
        from hosts.mac import db, use_mac_bindings
        from hosts.mac.storage import SqliteStorage

        use_mac_bindings()
        self.dir = tempfile.mkdtemp(prefix="engs")
        test.addCleanup(shutil.rmtree, self.dir, True)
        path = os.path.join(self.dir, "engine.sqlite")
        if before is not None:
            before(path)
        db.migrate(path)
        self.database = db.Database(path)
        test.addCleanup(self.database.close)
        self.storage = SqliteStorage(self.database)
        ports.install("storage", self.storage)
        test.addCleanup(ports.reset)
        self.clock = beside.clock if beside else FakeClock(NOW)
        self.server = beside.server if beside else server(clock=self.clock)
        self.cloud = FakeCloud(self.server, runner_id, version=app_version)
        self.script = Script()
        self.script.cloud = self.cloud
        sockets, token = short_dir("engs"), secrets.token_bytes(16)
        test.addCleanup(cleanup, sockets)
        self.host = FakeHost(str(sockets / "h.sock"), token, self.script).start()
        test.addCleanup(self.host.stop)
        hostclient.install(hostclient.HostSocket(self.host.socket_path, token))
        test.addCleanup(hostclient.install, None)
        self.timers = FakeTimers(self.clock, self.settle)
        self.sink = FakeApp()
        self.state = SyncState(self.database)
        # The marks go by the same clock as the rows.
        for name, value in () if beside else (("time", SimpleNamespace(time=self.clock)), ("_last_number", 0)):
            patched = mock.patch.object(sync_state, name, value)
            patched.start()
            test.addCleanup(patched.stop)
        self.client = SyncClient(storage=self.storage, state=self.state, app=self.sink,
                                 clock=self.clock, scheduler=self.timers, periodic_ms=periodic_ms)
        self.storage.add_marker(self.client.changed)
        self.device_name = device_name

    def sign_in(self, mode: str = "signedIn", partition: str = P) -> None:
        self.client.account(mode=mode, partition=partition, user=USER, runner_id=self.cloud.runner_id, device_name=self.device_name)

    async def settle(self, timeout: float = 15.0) -> None:
        """Waits for the run in flight and every status post."""
        deadline = time.time() + timeout
        while time.time() < deadline:
            await asyncio.sleep(0.005)
            if self.client._running is None and not self.client._tasks:
                return
        raise AssertionError("the client did not settle")

    async def synced(self) -> None:
        await self.settle()

    # --- local rows, as the item layer writes them --------------------------------------
    def stamp(self, offset_s: float = 0) -> str:
        return iso(self.clock.now + offset_s)

    def conversation(self, title: str, *, partition: str = P, at: float = 0, **extra) -> str:
        conversation_id = extra.pop("id", None) or new_id()
        row = {"conversationId": conversation_id, "client": "MAC_APP", "title": title, "createdAt": self.stamp(at),
               "updatedAt": self.stamp(at), **extra}
        self.storage.put_item(partition, "Conversation", row)
        return conversation_id

    def message(self, conversation_id: str, role: str, text: str, *, previous: str = "", sequence: int = 0, **extra) -> str:
        message_id = extra.pop("id", None) or new_id()
        row = {"messageId": message_id, "conversationId": conversation_id, "role": role, "text": text, "sequence": sequence,
               "previousMessageId": previous, "createdAt": self.stamp(), "updatedAt": self.stamp(), **extra}
        self.storage.put_item(P, "Message", row)
        return message_id

    def edit(self, conversation_id: str, *, at: float = 0, **changes) -> None:
        self.storage.update_item(P, "Conversation", {"conversationId": conversation_id}, {**changes, "updatedAt": self.stamp(at)})

    def delete(self, conversation_id: str) -> None:
        from items import conversations

        conversations.delete(self.storage, P, conversation_id)

    def row(self, conversation_id: str, partition: str = P):
        return self.storage.get_item(partition, "Conversation", {"conversationId": conversation_id})

    def messages(self, conversation_id: str) -> list[str]:
        from items import messages

        return [m["text"] for m in messages.ordered(self.storage.conversation_messages(P, conversation_id))]

    def pending(self, table: str) -> list[str]:
        return self.state.pending(P, table)

    def status(self) -> dict:
        return self.client.status()


class SyncTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.h = Harness(self)

    async def asyncTearDown(self):
        await self.h.client.stop()


class PushAndPull(SyncTest):
    async def test_pushes_local_rows_and_pulls_the_servers_marking_nothing_pulled_pending(self):
        h = self.h
        h.server.put_conversation({"id": THEIRS, "title": "From the web", "createdAt": "2026-12-01T00:00:00.000Z",
                                   "updatedAt": "2026-12-01T00:00:00.000Z"})
        h.server.put_message({"id": "44444444-4444-4444-8444-444444444444", "conversationId": THEIRS, "role": "user",
                              "text": "hello from the web"})
        mine = h.conversation("Fix the build")
        prompt = h.message(mine, "user", "fix it")
        h.message(mine, "assistant", "done", previous=prompt, sequence=1, aiConfig=[{"aiVendor": "anthropic", "model": "claude"}])
        self.assertEqual(h.state.pending_count(P), 3, "an account's rows are pending before the account is known")
        h.sign_in()
        await h.synced()

        self.assertEqual(h.server.conversations[mine]["title"], "Fix the build")
        self.assertEqual(h.server.conversations[mine]["client"], "MAC_APP")
        self.assertEqual([m["text"] for m in h.server.messages.values() if m["conversationId"] == mine], ["fix it", "done"])
        self.assertEqual(next(m for m in h.server.messages.values() if m["text"] == "done")["aiConfig"],
                         [{"aiVendor": "anthropic", "model": "claude"}])
        pulled = h.row(THEIRS)
        self.assertEqual((pulled["title"], pulled["syncOrigin"]), ("From the web", "cloud"))
        self.assertEqual(h.messages(THEIRS), ["hello from the web"])
        self.assertIsNone(h.row(mine).get("syncOrigin"))
        self.assertEqual(h.state.pending_count(P), 0)
        status = h.status()
        self.assertEqual((status["account"], status["phase"], status["online"], status["pendingCount"], status["lastError"]),
                         (P, "idle", True, 0, None))
        self.assertEqual(status["lastSyncAt"], iso(NOW))
        self.assertEqual(h.state.get(P)["cursor"], f"{h.server.seq}m", "the cursor carries the memory-history flag")

    async def test_asks_for_both_spaces_and_a_chat_conversation_round_trips_as_chat(self):
        h = self.h
        h.server.put_conversation({"id": THEIRS, "title": "A build chat", "createdAt": "2026-12-01T00:00:00.000Z",
                                   "updatedAt": "2026-12-01T00:00:00.000Z"})
        theirs_chat = "55555555-5555-4555-8555-555555555555"
        h.server.put_conversation({"id": theirs_chat, "title": "From the Chat page", "space": "chat", "createdAt": "2026-12-01T00:00:00.000Z",
                                   "updatedAt": "2026-12-01T00:00:00.000Z"})
        mine_chat = h.conversation("My chat")
        mine_build = h.conversation("My build", space="build")
        h.storage.put_item(P, "CustomerProjects", {"projectId": new_id(), "name": "Chat project", "createdAt": h.stamp(), "updatedAt": h.stamp()})
        h.sign_in()
        await h.synced()

        self.assertEqual([p["spaces"] for p in h.server.pulls], ["build,chat"])
        push = h.server.pushes[0]
        self.assertEqual({c["id"]: c["space"] for c in push["conversations"]}, {mine_chat: "chat", mine_build: "build"})
        self.assertEqual({p["id"]: p["space"] for p in push["pins"]}, {mine_chat: "chat", mine_build: "build"})
        self.assertEqual([p["space"] for p in push["projects"]], ["chat"])
        self.assertEqual((h.server.conversations[mine_chat]["space"], h.server.conversations[mine_build]["space"]), ("chat", "build"))
        self.assertNotIn("space", h.row(theirs_chat), "a pulled Chat row lands in Chat (no space written)")
        self.assertEqual(h.row(THEIRS)["space"], "build")
        h.delete(mine_chat)
        await h.client.sync_now()
        self.assertEqual(h.server.pushes[-1]["tombstones"], [{"table": "conversations", "id": mine_chat, "deletedAt": h.server.conversations[mine_chat]["deletedAt"], "space": "chat"}])

    async def test_marks_rows_written_while_signed_in_and_pushes_them_after_the_debounce(self):
        h = self.h
        h.sign_in()
        await h.synced()
        mine = h.conversation("Later")
        self.assertEqual(h.pending("Conversation"), [mine])
        await h.timers.advance(DEBOUNCE_MS)
        self.assertEqual(h.server.conversations[mine]["title"], "Later")
        self.assertEqual(h.pending("Conversation"), [])

    async def test_advances_the_cursor_so_a_second_pull_brings_only_what_changed(self):
        h = self.h
        h.sign_in()
        await h.synced()
        first = h.state.get(P)["cursor"]
        h.server.put_conversation({"id": THEIRS, "title": "Later", "createdAt": "2026-12-02T00:00:00.000Z",
                                   "updatedAt": "2026-12-02T00:00:00.000Z"})

        await h.client.sync_now()

        self.assertEqual([p["since"] for p in h.server.pulls], [None, first])
        self.assertNotEqual(h.state.get(P)["cursor"], first)
        self.assertEqual(h.row(THEIRS)["title"], "Later")

    async def test_keeps_the_marks_and_backs_off_on_a_server_error_then_pushes_when_it_comes_back(self):
        # The ladder alone: the periodic run (its own test) would try in between.
        await self.h.client.stop()
        h = self.h = Harness(self, periodic_ms=100 * PERIODIC_MS)
        h.server.failures = {"status": 500, "remaining": 3}
        mine = h.conversation("Waiting")
        h.sign_in()
        await h.synced()

        status = h.status()
        self.assertEqual((status["phase"], status["pendingCount"], status["lastError"]), ("backoff", 1, CODES["SERVER_ERROR"]))
        self.assertEqual(h.pending("Conversation"), [mine])
        self.assertIn(BACKOFF_MS[0], h.timers.pending())
        self.assertEqual(status["nextRetryAt"], iso(h.clock.now + BACKOFF_MS[0] / 1000))
        await h.timers.advance(BACKOFF_MS[0])
        self.assertIn(BACKOFF_MS[1], h.timers.pending())
        await h.timers.advance(BACKOFF_MS[1])
        self.assertIn(BACKOFF_MS[2], h.timers.pending())
        await h.timers.advance(BACKOFF_MS[2])

        self.assertEqual(h.server.conversations[mine]["title"], "Waiting")
        status = h.status()
        self.assertEqual((status["phase"], status["pendingCount"], status["lastError"]), ("idle", 0, None))

    async def test_a_row_written_while_it_is_pushed_goes_up_again_also_within_the_same_millisecond(self):
        h = self.h
        with mock.patch("hosts.mac.sync.state.time", SimpleNamespace(time=lambda: NOW)):
            mine = h.conversation("As it was read")
            started, go_on = h.cloud.hold(P, "POST /api/v1/sync/build")
            h.sign_in()
            self.assertTrue(await asyncio.to_thread(started.wait, 15))
            h.edit(mine, at=1, title="As it is now")
            go_on.set()
            await h.synced()
        self.assertEqual((h.server.conversations[mine]["title"], h.pending("Conversation")), ("As it is now", []))

    async def test_pushes_again_after_a_lost_200_and_the_server_has_the_row_once(self):
        h = self.h
        h.server.lose_replies = 1
        mine = h.conversation("Once")
        h.message(mine, "user", "hi")
        h.sign_in()
        await h.synced()

        status = h.status()
        self.assertEqual((status["phase"], status["pendingCount"], status["lastError"]), ("offline", 2, CODES["UNREACHABLE"]))
        await h.timers.advance(BACKOFF_MS[0])

        self.assertEqual(len(h.server.pushes), 2)
        self.assertEqual(len(h.server.conversations), 1)
        self.assertEqual(len(h.server.messages), 1)
        self.assertEqual((h.status()["phase"], h.status()["pendingCount"]), ("idle", 0))

    async def test_last_writer_wins_both_ways_by_updated_at(self):
        h = self.h
        h.sign_in()
        await h.synced()
        older = h.conversation("Mine, older", space="build")
        newer = h.conversation("Mine, newer", space="build")
        h.server.put_conversation({"id": older, "title": "Theirs, newer", "createdAt": h.stamp(), "updatedAt": h.stamp(60)})
        h.server.put_conversation({"id": newer, "title": "Theirs, older", "createdAt": h.stamp(), "updatedAt": h.stamp(-60)})

        await h.client.sync_now()

        self.assertEqual(h.row(older)["title"], "Theirs, newer")
        self.assertEqual(h.server.conversations[older]["title"], "Theirs, newer")
        self.assertEqual(h.row(newer)["title"], "Mine, newer")
        self.assertEqual(h.server.conversations[newer]["title"], "Mine, newer")
        self.assertEqual(h.state.pending_count(P), 0)

    async def test_a_tombstone_wins_over_an_edit_on_either_side(self):
        h = self.h
        h.sign_in()
        await h.synced()
        edited_here = h.conversation("Edited here")
        deleted_here = h.conversation("Deleted here")
        await h.client.sync_now()
        h.edit(edited_here, title="Edited here again", at=10)
        h.delete(deleted_here)
        h.server.delete_conversation(edited_here, h.stamp(-1))
        h.server.put_conversation({"id": deleted_here, "title": "Edited there", "createdAt": h.stamp(), "updatedAt": h.stamp(60)})

        await h.client.sync_now()

        self.assertIsNone(h.row(edited_here))
        self.assertTrue(h.server.conversations[edited_here].get("deletedAt"))
        self.assertIsNone(h.row(deleted_here))
        self.assertTrue(h.server.conversations[deleted_here].get("deletedAt"))
        self.assertEqual(h.state.pending_count(P), 0)

    async def test_a_pulled_edit_of_a_conversation_deleted_here_is_not_brought_back(self):
        h = self.h
        h.sign_in()
        await h.synced()
        gone = h.conversation("Deleted here")
        await h.client.sync_now()
        h.delete(gone)
        h.server.put_conversation({"id": gone, "title": "Edited there", "createdAt": h.stamp(), "updatedAt": h.stamp(60)})
        h.server.lose_replies = 1
        await h.client.sync_now()
        self.assertIsNone(h.row(gone), "the pull after a lost push reply does not resurrect it")

    async def test_halts_on_426_keeps_the_marks_ignores_writes_and_recovers_on_sync_now(self):
        h = self.h
        h.server.minimum_version = "2.0.0"
        h.sign_in()
        await h.synced()
        mine = h.conversation("Stuck")

        status = h.status()
        self.assertEqual((status["phase"], status["lastError"], status["nextRetryAt"]), ("halted", CODES["UPDATE_REQUIRED"], None))
        self.assertEqual(status["minimumVersion"], "2.0.0", "the page names the version to update to")
        self.assertEqual(h.pending("Conversation"), [mine])
        self.assertEqual(h.timers.pending(), [PERIODIC_MS])
        h.edit(mine, title="Still stuck", at=1)
        self.assertEqual(h.timers.pending(), [PERIODIC_MS])
        pushes = len(h.server.pushes)
        await h.timers.advance(PERIODIC_MS)
        self.assertEqual(len(h.server.pushes), pushes)
        self.assertTrue(h.state.get(P)["halted"])

        h.server.minimum_version = None
        await h.client.sync_now()
        status = h.status()
        self.assertEqual((status["phase"], status["pendingCount"], status["lastError"], status["minimumVersion"]), ("idle", 0, None, None))
        self.assertEqual(h.server.conversations[mine]["title"], "Still stuck")
        self.assertFalse(h.state.get(P)["halted"])

    async def test_runs_one_sync_at_a_time_and_queues_exactly_one_more(self):
        h = self.h
        h.server.put_conversation({"id": THEIRS, "title": "Theirs", "createdAt": "2026-12-01T00:00:00.000Z",
                                   "updatedAt": "2026-12-01T00:00:00.000Z"})
        for i in range(3):
            h.server.put_message({"id": f"4444444{i}-4444-4444-8444-444444444444", "conversationId": THEIRS, "text": f"m{i}"})
        h.sign_in()
        await h.synced()
        mine = h.conversation("Mine")
        h.message(mine, "user", "hi")
        with self.assertLogs(sync_engine.logger, level="INFO") as logs:
            await asyncio.gather(h.client.sync_now(), h.client.sync_now(), h.client.sync_now())
            await h.synced()
        self.assertEqual(len(h.messages(THEIRS)), 3)
        self.assertEqual(len(h.messages(mine)), 1)
        self.assertEqual(len(h.server.messages), 4)
        self.assertEqual(sum("sync started" in line for line in logs.output), 2)


class Triggers(SyncTest):
    async def test_syncs_10s_after_the_last_local_write_the_timer_starting_over_with_each_write(self):
        h = self.h
        h.sign_in()
        await h.synced()
        mine = h.conversation("First")
        await h.settle()
        self.assertIn(DEBOUNCE_MS, h.timers.pending())
        await h.timers.advance(DEBOUNCE_MS - 1000)
        self.assertNotIn(mine, h.server.conversations)
        h.edit(mine, title="Second", at=1)
        await h.timers.advance(DEBOUNCE_MS - 1000)
        self.assertNotIn(mine, h.server.conversations)
        await h.timers.advance(1000)
        self.assertEqual(h.server.conversations[mine]["title"], "Second")
        self.assertEqual(len(h.server.pushes), 1)

    async def test_syncs_every_5_minutes_while_signed_in(self):
        h = self.h
        h.sign_in()
        await h.synced()
        self.assertEqual(len(h.server.pulls), 1)
        await h.timers.advance(PERIODIC_MS)
        self.assertEqual(len(h.server.pulls), 2)
        await h.timers.advance(PERIODIC_MS)
        self.assertEqual(len(h.server.pulls), 3)
        h.sign_in(mode="local", partition="local")
        await h.timers.advance(PERIODIC_MS)
        self.assertEqual(len(h.server.pulls), 3, "signed out, the periodic timer syncs nothing")

    async def test_a_write_in_the_local_or_another_partition_is_nobodys_trigger(self):
        h = self.h
        h.sign_in()
        await h.synced()
        h.conversation("Not mine", partition="cust-2")
        h.conversation("Not mine either", partition="local")
        await h.settle()
        self.assertEqual(h.timers.pending(), [PERIODIC_MS])
        self.assertEqual(h.state.pending_count(P), 0)
        self.assertEqual(h.state.pending_count("cust-2"), 1, "pending for when that account syncs, no trigger now")
        self.assertEqual(h.state.pending_count("local"), 0, "This Mac's rows never sync")

    async def test_with_no_connection_offline_a_probe_every_30s_and_a_sync_as_soon_as_the_origin_answers(self):
        h = self.h
        h.server.drops = 2
        h.sign_in()
        await h.synced()
        mine = h.conversation("Offline write")
        await h.settle()

        status = h.status()
        self.assertEqual((status["phase"], status["online"], status["lastError"], status["pendingCount"]),
                         ("offline", False, CODES["UNREACHABLE"], 1))
        self.assertTrue({PROBE_MS, BACKOFF_MS[0]} <= set(h.timers.pending()))
        await h.timers.advance(PROBE_MS)
        self.assertEqual(len(h.server.pushes), 0, "the probe found no connection; nothing was pushed")
        await h.timers.advance(PROBE_MS)
        self.assertEqual(h.server.conversations[mine]["title"], "Offline write")
        self.assertEqual((h.status()["phase"], h.status()["online"]), ("idle", True))
        self.assertEqual(h.timers.pending(), [PERIODIC_MS - 2 * PROBE_MS])

    async def test_a_cached_account_waits_offline_and_only_asks_whether_our_api_answers(self):
        h = self.h
        h.cloud.token = None
        h.sign_in(mode="cached")
        status = h.status()
        self.assertEqual((status["account"], status["phase"], status["online"]), (P, "offline", False))
        self.assertEqual(h.timers.pending(), [PROBE_MS, PERIODIC_MS])
        await h.timers.advance(PROBE_MS)
        self.assertEqual(h.cloud.calls, ["GET /health"])
        self.assertEqual(len(h.server.pushes) + len(h.server.pulls), 0)
        self.assertIn(PROBE_MS, h.timers.pending())

    async def test_pulls_before_a_turn_on_a_cloud_conversation_while_online_and_skips_a_mac_one(self):
        h = self.h
        h.server.put_conversation({"id": THEIRS, "title": "Theirs", "createdAt": "2026-12-01T00:00:00.000Z",
                                   "updatedAt": "2026-12-01T00:00:00.000Z"})
        h.sign_in()
        await h.synced()
        mine = h.conversation("Mine")
        await h.client.sync_now()
        pulls = len(h.server.pulls)
        h.server.put_message({"id": "44444444-4444-4444-8444-444444444444", "conversationId": THEIRS, "text": "server reply"})

        await h.client.pull_before_turn(P, mine)
        self.assertEqual(len(h.server.pulls), pulls)
        await h.client.pull_before_turn(P, THEIRS)
        self.assertEqual(len(h.server.pulls), pulls + 1)
        self.assertEqual(h.messages(THEIRS), ["server reply"])

    async def test_signed_out_as_this_mac_runs_nothing_and_says_so(self):
        h = self.h
        h.conversation("Local work", partition="local")
        h.sign_in(mode="local", partition="local")
        await h.settle()
        self.assertEqual(len(h.server.pushes) + len(h.server.pulls), 0)
        status = h.status()
        self.assertEqual((status["account"], status["phase"], status["online"], status["pendingCount"]), (None, "signedOut", False, 0))
        self.assertEqual(status["local"]["conversations"], 1)
        self.assertEqual(status["offer"], None)


class ServerAnswers(SyncTest):
    async def test_takes_a_clamped_updated_at_back_into_the_row(self):
        h = self.h
        mine = h.conversation("Clock ahead", at=3600)
        h.sign_in()
        await h.synced()
        taken = iso(NOW)
        self.assertEqual(h.server.conversations[mine]["updatedAt"], taken)
        self.assertEqual(h.row(mine)["updatedAt"], taken)
        self.assertEqual(h.state.pending_count(P), 0)

    async def test_tries_a_row_refused_for_an_unknown_parent_once_after_the_pull_and_logs_refusals_by_code(self):
        h = self.h
        h.sign_in()
        await h.synced()
        mine = h.conversation("Orphan reply")
        orphan = h.message(mine, "assistant", "answer", previous="66666666-6666-4666-8666-666666666666")
        bad_agent = h.conversation("Unknown agent", agentId="77777777-7777-4777-8777-777777777777", space="build")

        with self.assertLogs("hosts.mac.sync.rows", level="INFO") as logs:
            await h.client.sync_now()

        self.assertEqual((h.pending("Message"), h.pending("Conversation")), ([], []))
        self.assertEqual(h.state.refused(P), {("Message", orphan): "SYNC_UNKNOWN_PARENT", ("Conversation", bad_agent): "SYNC_UNKNOWN_AGENT"})
        self.assertNotIn(bad_agent, h.server.conversations)
        self.assertTrue(any("table=Conversation code=SYNC_UNKNOWN_AGENT" in line for line in logs.output))
        self.assertNotIn("answer", json.dumps(logs.output))
        self.assertEqual(sum(1 for p in h.server.pushes if p.get("messages")), 2)

    async def test_pulls_from_the_start_again_when_the_server_refuses_the_cursor(self):
        h = self.h
        h.state.set(P, cursor="not-this-accounts")
        h.server.put_conversation({"id": THEIRS, "title": "History", "createdAt": "2026-12-01T00:00:00.000Z",
                                   "updatedAt": "2026-12-01T00:00:00.000Z"})
        h.sign_in()
        await h.synced()
        self.assertEqual([p["since"] for p in h.server.pulls], ["not-this-accounts", None])
        self.assertEqual(h.row(THEIRS)["title"], "History")
        self.assertEqual(h.status()["phase"], "idle")

    async def test_a_refused_token_backs_off(self):
        h = self.h
        h.server.failures = {"status": 401, "body": {"code": "UNAUTHORIZED"}, "remaining": 1}
        mine = h.conversation("Refused")
        h.sign_in()
        await h.synced()
        self.assertEqual(h.cloud.rejected, [P])
        status = h.status()
        self.assertEqual((status["phase"], status["lastError"], status["pendingCount"]), ("backoff", CODES["UNAUTHORIZED"], 1))
        self.assertIsNone(h.row(mine).get("syncOrigin"))

    async def test_a_bad_id_refuses_that_row_and_the_rest_go(self):
        h = self.h
        h.sign_in()
        await h.synced()
        h.conversation("Not a uuid", id="chat-1")
        good = h.conversation("Fine")
        await h.client.sync_now()
        self.assertEqual(h.server.conversations[good]["title"], "Fine")
        self.assertNotIn("chat-1", h.server.conversations)
        self.assertEqual(h.pending("Conversation"), [])
        self.assertTrue(h.state.is_marked(P, "Conversation", "chat-1"), "it exists only here")
        self.assertEqual(h.status()["phase"], "idle")

    async def test_a_turns_messages_named_by_content_v3_ids_are_accepted(self):
        from turn_semantics.ids import response_message_id, user_message_id

        h = self.h
        mine = h.conversation("Fix the build")
        prompt_id = user_message_id(mine, "fix it", None, [], [])
        reply_id = response_message_id(prompt_id, "anthropic")
        self.assertEqual((prompt_id[14], reply_id[14]), ("3", "3"))
        h.message(mine, "user", "fix it", id=prompt_id)
        h.message(mine, "assistant", "done", id=reply_id, previous=prompt_id, sequence=1)
        h.sign_in()
        await h.synced()
        self.assertEqual([m["id"] for m in h.server.messages.values() if m["conversationId"] == mine], [prompt_id, reply_id])
        self.assertEqual(h.server.messages[reply_id]["previousMessageId"], prompt_id)
        self.assertEqual(h.pending("Message"), [])

    async def test_a_push_too_large_goes_in_smaller_batches(self):
        h = self.h
        h.client._push_bytes = 2000
        h.sign_in()
        await h.synced()
        mine = h.conversation("Big")
        for i in range(12):
            h.message(mine, "user", "x" * 300, sequence=i)
        await h.client.sync_now()
        self.assertEqual(len([m for m in h.server.messages.values() if m["conversationId"] == mine]), 12)
        self.assertGreater(len(h.server.pushes), 2)
        self.assertEqual(h.state.pending_count(P), 0)


class FirstSignedInLaunch(SyncTest):
    async def test_with_no_cursor_pulls_the_whole_history_page_by_page(self):
        h = self.h
        for i in range(450):
            h.server.put_conversation({"id": f"{i:08d}-0000-4000-8000-000000000000", "title": f"History {i}",
                                       "createdAt": "2026-11-01T00:00:00.000Z", "updatedAt": "2026-11-01T00:00:00.000Z"})
        h.sign_in()
        await h.synced()
        self.assertEqual([p["limit"] for p in h.server.pulls], [200, 200, 200])
        self.assertIsNone(h.server.pulls[0]["since"])
        self.assertEqual(len(h.storage.query(P, "Conversation")), 450)
        self.assertEqual(h.state.get(P)["cursor"], "450m")
        self.assertEqual(h.state.pending_count(P), 0)

    async def test_leaves_the_cursor_empty_when_the_first_pull_fails(self):
        h = self.h
        h.server.failures = {"status": 503, "remaining": 5}
        h.sign_in()
        await h.synced()
        self.assertEqual((h.status()["phase"], h.status()["lastError"]), ("backoff", CODES["SERVER_ERROR"]))
        self.assertIsNone(h.state.get(P)["cursor"])
        self.assertEqual(h.state.get(P)["last_error"], CODES["SERVER_ERROR"])


class Partitions(SyncTest):
    async def test_attach_marks_every_moved_row_pending_and_remove_clears_marks_and_state(self):
        h = self.h
        local = h.conversation("Local work", partition="local")
        h.storage.put_item("local", "Message", {"messageId": new_id(), "conversationId": local, "role": "user", "text": "hi",
                                                "sequence": 0, "createdAt": h.stamp(), "updatedAt": h.stamp()})
        h.storage.put_item("local", "CustomerProjects", {"projectId": new_id(), "name": "P", "createdAt": h.stamp(), "updatedAt": h.stamp()})
        h.storage.put_item("local", "CustomerMemory", {"memoryId": "MEM#1", "text": "not synced"})
        self.assertEqual(h.state.pending_count("local"), 0)

        moved = h.storage.attach_partition("local", P)

        self.assertEqual(moved["sync_marks"], 3)
        self.assertEqual(h.state.pending_count(P), 3)
        self.assertEqual(h.pending("Conversation"), [local])
        h.state.set(P, cursor="9")
        h.storage.remove_partition(P, delete_workflows=lambda ids: None)
        self.assertEqual(h.state.pending_count(P), 0)
        self.assertIsNone(h.state.get(P)["cursor"])
        with h.storage.db.conn() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM sync_state WHERE account_id = ?", (P,)).fetchone()[0], 0)

    async def test_an_attach_while_signed_in_pushes_the_moved_rows(self):
        h = self.h
        h.sign_in()
        await h.synced()
        local = h.conversation("Local work", partition="local")
        h.storage.attach_partition("local", P)
        h.client.run("attach")
        await h.synced()
        self.assertEqual(h.server.conversations[local]["title"], "Local work")
        self.assertEqual(h.state.pending_count(P), 0)


class StatusToTheHost(SyncTest):
    async def test_posts_the_status_to_the_host_on_each_change(self):
        h = self.h
        h.server.failures = {"status": 500, "remaining": 1}
        h.sign_in()
        await h.synced()
        self.assertEqual(h.sink.phases(), ["idle", "syncing", "backoff"])
        self.assertEqual(h.sink.statuses[-1]["account"], P)
        self.assertEqual(h.sink.statuses[-1]["lastError"], CODES["SERVER_ERROR"])
        await h.timers.advance(BACKOFF_MS[0])
        self.assertEqual(h.sink.phases()[-2:], ["syncing", "idle"])
        h.sign_in(mode="local", partition="local")
        await h.settle()
        self.assertEqual(h.sink.phases()[-1], "signedOut")
        self.assertIsNone(h.sink.statuses[-1]["account"])

    async def test_a_later_status_has_a_higher_number_posted_or_answered_and_one_that_says_the_same_is_not_posted(self):
        h = self.h
        h.sign_in()
        await h.synced()
        posted = [status["seq"] for status in h.sink.statuses]
        self.assertEqual(posted, sorted(set(posted)))
        self.assertGreater(h.client.status()["seq"], posted[-1])
        h.client._emit()
        await h.settle()
        self.assertEqual(len(h.sink.statuses), len(posted))


class Routes(unittest.TestCase):
    """Electron's handle on the client: /engine/sync/account, /now and /status."""

    def setUp(self):
        from hosts.mac import sync
        from hosts.mac.sync import routes

        self.calls: list = []
        test = self

        class Client:
            def account(self, **kw):
                test.calls.append(("account", kw))
                return kw["partition"] != "cust-leaving"

            def status(self):
                return {"phase": "idle", "account": "cust-1"}

            async def sync_now(self):
                test.calls.append(("now", {}))
                return {"phase": "idle", "account": "cust-1", "forced": True}

        sync.install(Client())
        self.addCleanup(sync.install, None)
        app = FastAPI()
        app.include_router(routes.router)
        self.client = TestClient(app)

    def test_account_now_and_status(self):
        body = {"mode": "signedIn", "partition": "cust-1", "user": {"id": "cust-1"}, "runnerId": "r-1"}
        self.assertEqual(self.client.post("/engine/sync/account", json=body).json()["phase"], "idle")
        self.assertEqual(self.calls[-1], ("account", {"mode": "signedIn", "partition": "cust-1", "user": {"id": "cust-1"},
                                                      "runner_id": "r-1", "device_name": "", "leaving": False}))
        with mock.patch.object(removals, "list_accounts") as listed:
            self.client.post("/engine/sync/account", json={**body, "accounts": ["cust-1", 7, "cust-2"]})
        listed.assert_called_once_with(["cust-1", "cust-2"])
        for leaving, taken in ((True, True), ("true", False), (1, False)):
            self.client.post("/engine/sync/account", json={**body, "leaving": leaving})
            self.assertIs(self.calls[-1][1]["leaving"], taken)
        self.assertEqual(self.client.post("/engine/sync/account", json={"mode": "none"}).status_code, 200)
        self.assertEqual(self.calls[-1][1]["partition"], None)
        self.assertEqual(self.client.post("/engine/sync/account", json={"mode": "signedIn", "partition": "bad id!"}).status_code, 400)
        refused = self.client.post("/engine/sync/account", json={"mode": "signedIn", "partition": "cust-leaving"})
        self.assertEqual((refused.status_code, refused.json()), (409, {"code": "ACCOUNT_NOT_SIGNED_IN"}))
        self.assertEqual(self.client.post("/engine/sync/now").json()["forced"], True)
        self.assertEqual(self.client.get("/engine/sync/status").json(), {"phase": "idle", "account": "cust-1"})

    def test_without_a_client_the_routes_say_the_engine_is_starting(self):
        from hosts.mac import sync

        sync.install(None)
        self.assertEqual(self.client.get("/engine/sync/status").status_code, 503)


if __name__ == "__main__":
    unittest.main()
