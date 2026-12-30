"""A sync cut off at each of its steps in turn: in every storage call it makes, and after every answer of the cloud
before it is heard. Whoever comes back finds it all synced, with what was written meanwhile, as if nothing had
happened; and once the account was removed, nothing of it is written any more."""
import asyncio
import shutil
import tempfile
import threading
import unittest
from pathlib import Path
from typing import Optional
from unittest import mock

import ports
from hosts.mac.blobs import FolderBlobs
from hosts.mac.sync import blobs as blob_sync
from hosts.mac.sync import engine as sync_engine
from hosts.mac.sync import rows, wire
from hosts.mac.tests import sandbox
from hosts.mac.tests.test_sync import P
from hosts.mac.tests.test_sync_items import ItemsHarness

load_tests = sandbox.whole_module(__name__)

MINE, THEIRS = "11111111-1111-4111-8111-111111111111", "33333333-3333-4333-8333-33333333333%d"
MESSAGE, THEIR_MESSAGE = "22222222-2222-4222-8222-222222222222", "44444444-4444-4444-8444-44444444444%d"
SMALL, LARGE, MOST = b"\x89PNG\r\n\x1a\n" + b"x" * 30, b"%PDF-1.4\n" + b"0" * 91, 50
UP, TOO_LARGE_UP, DOWN, TOO_LARGE_DOWN, MISSING = (f"customers/{P}/attachments/{name}" for name in ("up", "large-up", "down", "large-down", "missing"))
SYNC = "/api/v1/sync/build"
TIME = "2026-12-01T00:00:00.000Z"


def ref(key: str) -> dict:
    return {"attachmentId": key.rsplit("/", 1)[-1], "s3Key": key, "mediaType": "image/png", "filename": None}


class Cut:
    """Calls `then` in the sync's step `at`, and lets the step go on a while after that. A step is a call and which
    one of its name: the files go beside the rows, so the order of all of them isn't the same each time."""

    def __init__(self, at: Optional[tuple[str, int]], then, meanwhile=lambda: None):
        self.at, self.then, self.meanwhile = at, then, meanwhile
        self.steps: list[tuple[str, int]] = []
        self.under_way = 0
        self.done = asyncio.Event()

    def _next(self, what: str) -> bool:
        self.steps.append((what, 1 + sum(name == what for name, _ in self.steps)))
        return self.steps[-1] == self.at

    def _act(self) -> None:
        self.then()
        self.done.set()

    def thread(self, in_thread):
        async def step(fn, *args, **kwargs):
            if not self._next(getattr(fn, "__name__", "call")):
                return await in_thread(fn, *args, **kwargs)
            loop, go_on = asyncio.get_running_loop(), threading.Event()

            def held():
                loop.call_soon_threadsafe(self._act)
                loop.call_soon_threadsafe(loop.call_later, 0.03, go_on.set)
                go_on.wait(10)
                try:
                    self.meanwhile()
                    return fn(*args, **kwargs)
                finally:
                    self.under_way -= 1

            self.under_way += 1
            return await in_thread(held)

        return step

    def call(self, real):
        async def step(line, method, path, *args, **kwargs):
            reply = await real(line, method, path, *args, **kwargs)
            if self._next(f"{method} {path}"):
                self.meanwhile()
                self._act()
                await asyncio.sleep(0.03)
            return reply

        return step


class CutOffTest(unittest.IsolatedAsyncioTestCase):
    maxDiff = None
    failing = None  # the answer of the first pull, in place of the cloud's

    def world(self) -> ItemsHarness:
        """An account with something for every step: to push and to pull, on more than one page, files both ways, one
        too large each way, and one that the cloud lacks."""
        self.of_step = unittest.TestCase()
        h = ItemsHarness(self.of_step)
        self.folder = FolderBlobs(tempfile.mkdtemp(prefix="blobs"))
        self.of_step.addCleanup(shutil.rmtree, self.folder.root, True)
        ports.install("blobs", self.folder)
        h.storage.blobs = self.folder
        self.of_step.addCleanup(blob_sync.install, None)
        self.sync = blob_sync.install(h.client, max_blob_bytes=MOST)
        for key, data in ((UP, SMALL), (TOO_LARGE_UP, LARGE)):
            self.folder.write(key, data)
        h.conversation("Mine", id=MINE)
        h.message(MINE, "user", "look", id=MESSAGE, attachments=[ref(UP), ref(TOO_LARGE_UP)])
        h.part("Tone", "Be brief.")
        h.server.blobs.update({DOWN: SMALL, TOO_LARGE_DOWN: LARGE})
        for n, key in enumerate((DOWN, TOO_LARGE_DOWN, MISSING)):
            h.server.put_conversation({"id": THEIRS % n, "title": f"Theirs {n}", "createdAt": TIME, "updatedAt": TIME})
            h.server.put_message({"id": THEIR_MESSAGE % n, "conversationId": THEIRS % n, "role": "user", "text": f"see {n}", "attachments": [ref(key)]})
        h.server.put_memory("Lives in Porto.", memory_id="MEM#1", at=TIME)
        h.state.set(P, cursor="not a cursor")
        return h

    async def ran(self, h: ItemsHarness, cut: Cut) -> None:
        failing = [self.failing] if self.failing else []
        real = wire.Wire._call

        async def answered(line, method, path, *args, **kwargs):
            if failing and (method, path) == ("GET", SYNC):
                return failing.pop()
            return await real(line, method, path, *args, **kwargs)

        with (mock.patch.object(sync_engine, "in_thread", cut.thread(sync_engine.in_thread)),
              mock.patch.object(blob_sync, "in_thread", cut.thread(blob_sync.in_thread)),
              mock.patch.object(wire.Wire, "_call", cut.call(answered)), mock.patch.object(wire, "MAX_PULL_LIMIT", 3)):
            h.sign_in()
            await h.settle()
            if cut.done.is_set():
                while cut.under_way:
                    await asyncio.sleep(0.005)

    async def each_step(self, scenario) -> list[str]:
        """`scenario(at)`, which gives back its cut, for every step of a sync that isn't cut off: the names of
        those it was cut off at."""
        whole = await scenario(None)
        return [at[0] for at in whole.steps if (await scenario(at)).done.is_set()]

    def came_to(self, h: ItemsHarness) -> dict:
        row = h.state.get(P)
        return {
            "there": sorted((c["title"], c["id"]) for c in h.server.conversations.values()),
            "their messages": sorted(m["text"] for m in h.server.messages.values()),
            "their parts": sorted(p["versions"][-1]["text"] for p in h.server.parts.values()),
            "their files": sorted(h.server.blobs),
            "here": sorted((r["title"], r["conversationId"]) for r in h.storage.query(P, "Conversation")),
            "messages": sorted(r["text"] for r in h.storage.query(P, "Message")),
            "files": sorted(key for key in (UP, TOO_LARGE_UP, DOWN, TOO_LARGE_DOWN, MISSING) if self.folder.size(key) is not None),
            "marks": {key: (mark["wanted"], bool(mark["uploaded_at"]), bool(mark["fetched_at"]), mark["skipped"])
                      for key in (UP, TOO_LARGE_UP, DOWN, TOO_LARGE_DOWN, MISSING) for mark in [self.sync.marks.row(P, key)]},
            "pending": h.state.pending_count(P),
            "all pulled": row["cursor"] == f"{h.server.seq}m",
            "state": (row["memory_history_pulled"], row["last_error"], row["halted"], h.status()["phase"]),
        }

    async def test_whoever_comes_back_finds_it_all_synced(self):
        async def scenario(at) -> Cut:
            h = self.world()

            def edited() -> None:
                h.clock.now += 1
                h.edit(MINE, title="Edited meanwhile")
                h.commit_part(h.part_ids()[0], "Be brief, and kind.")  # its id is the cloud's once it is there

            cut = Cut(at, lambda: h.client.account(mode="local", partition="local", user=None, runner_id=h.cloud.runner_id), edited)
            await self.ran(h, cut)
            if not cut.done.is_set():
                edited()
            h.sign_in()
            await h.settle()
            for _ in range(2):  # a file the cloud lacked, and a run that was to come later
                await h.client.sync_now()
                await h.settle()
            with self.subTest(at=at):
                self.assertEqual(self.came_to(h), self.WHOLE)
            await self.end(h)
            return cut

        self.covers(await self.each_step(scenario))

    async def test_nothing_is_written_once_the_account_was_removed(self):
        async def scenario(at) -> Cut:
            h, removals = self.world(), []

            async def remove() -> None:
                async with h.client.leaving(P):
                    await asyncio.to_thread(h.storage.remove_partition, P)

            cut = Cut(at, lambda: removals.append(asyncio.ensure_future(remove())))
            await self.ran(h, cut)
            await asyncio.gather(*removals)
            if cut.done.is_set():
                with self.subTest(at=at):
                    self.assertEqual(self.left(h), {})
            await self.end(h)
            return cut

        self.covers(await self.each_step(scenario))

    async def end(self, h: ItemsHarness) -> None:
        await h.client.stop()
        self.of_step.doCleanups()

    def left(self, h: ItemsHarness) -> dict:
        conn, out = h.database.conn(), {}
        for (table,) in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall():
            if "account_id" in [r[1] for r in conn.execute(f"PRAGMA table_info({table})")]:
                out[table] = conn.execute(f"SELECT COUNT(*) FROM {table} WHERE account_id = ?", (P,)).fetchone()[0]
        out["files"] = sum(path.is_file() for path in Path(self.folder.root).rglob("*"))
        return {what: n for what, n in out.items() if n}

    WHOLE = {
        "there": sorted([("Edited meanwhile", MINE), *((f"Theirs {n}", THEIRS % n) for n in range(3))]),
        "their messages": ["look", "see 0", "see 1", "see 2"],
        "their parts": ["Be brief, and kind."],
        "their files": sorted([UP, DOWN, TOO_LARGE_DOWN]),
        "here": sorted([("Edited meanwhile", MINE), *((f"Theirs {n}", THEIRS % n) for n in range(3))]),
        "messages": ["look", "see 0", "see 1", "see 2"],
        "files": sorted([UP, TOO_LARGE_UP, DOWN]),
        "marks": {UP: (0, True, False, None), TOO_LARGE_UP: (0, False, False, blob_sync.SKIPPED_TOO_LARGE), DOWN: (1, False, True, None),
                  TOO_LARGE_DOWN: (1, False, False, blob_sync.SKIPPED_TOO_LARGE), MISSING: (1, False, False, None)},
        "pending": 0,
        "all pulled": True,
        "state": (1, None, 0, "idle"),
    }

    def covers(self, steps: list[str]) -> None:
        """The world above still leads through every write."""
        self.assertLessEqual({"build_batch", "accept", "set", "_mark", "_to_send", "uploaded", "fetched", "defer", "skip",
                              f"GET {SYNC}", f"POST {SYNC}", "POST /api/v1/sync/blobs"}, set(steps))
        self.assertGreater(steps.count("set"), 3)


class WrittenAsAPushGoesUnansweredTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_change_made_as_that_is_noted_waits_for_the_pull(self):
        """The cloud's time for the part isn't known: pushed before the pull, the change could be the earlier one."""
        h = ItemsHarness(self)
        part = h.part("Tone", "Be brief.")
        batch = await asyncio.to_thread(rows.build_batch, h.storage, h.state, P, set(), wire.MAX_PUSH_BYTES, 500, h.stamp(), False, None)
        self.assertIn(("Parts", part), batch.pushed)
        went, edits = h.state.went, []

        def then_edited(*args) -> None:
            edits.append(threading.Thread(target=h.commit_part, args=(part, "Be kind.")))
            edits[0].start()
            edits[0].join(0.3)
            went(*args)

        with mock.patch.object(h.state, "went", then_edited):
            await asyncio.to_thread(rows.unanswered, h.state, P, batch)
        await asyncio.to_thread(edits[0].join)
        self.assertEqual(h.pending("Parts"), [])
        h.state.release(P)
        self.assertEqual(h.pending("Parts"), [part])


class CutOffAfterAnErrorTest(CutOffTest):
    failing = wire.Reply(500, None)

    def covers(self, steps: list[str]) -> None:
        self.assertLessEqual({"begin", "accept", "set", f"GET {SYNC}", f"POST {SYNC}"}, set(steps))


class CutOffAfterARefusalTest(CutOffAfterAnErrorTest):
    failing = wire.Reply(426, {"code": "UPDATE_REQUIRED", "params": {"minimumVersion": "9.0.0"}})


if __name__ == "__main__":
    unittest.main()
