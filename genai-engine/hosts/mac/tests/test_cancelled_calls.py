"""A cancelled database call leaves nothing open on the file: no cursor and no transaction, which would keep every
other writer out, and no snapshot, on which the connection's own next write fails (UA-908). And no call has the file
locked while it waits for the event loop, which may itself be waiting for the file."""
import asyncio
import shutil
import sqlite3
import tempfile
import unittest

import aiosqlite
from langgraph.checkpoint.base import empty_checkpoint

from hosts.mac import checkpoints, db, events

CONFIG = {"configurable": {"thread_id": "t", "checkpoint_ns": "", "checkpoint_id": "c"}}


class CancelledCallsTest(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        from hosts.mac import use_mac_bindings

        use_mac_bindings()

    async def asyncSetUp(self):
        folder = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, folder)
        self.path = f"{folder}/engine.sqlite"
        db.migrate(self.path)
        self.addCleanup(setattr, events, "_conn", events._conn)
        self.addCleanup(setattr, events, "_lock", events._lock)
        self.other = sqlite3.connect(self.path, timeout=0, isolation_level=None)
        self.addCleanup(self.other.close)
        self.cancel_at = None
        self.steps = 0
        self.at_each_step = lambda: None

    async def connect(self, **settings) -> aiosqlite.Connection:
        """A connection that cancels `self.task` at its `cancel_at`th step, and again at each one after it."""
        conn = await aiosqlite.connect(self.path, timeout=0, **settings)
        self.addAsyncCleanup(conn.close)
        execute = conn._execute

        async def step(*args, **kwargs):
            out = await execute(*args, **kwargs)
            self.steps += 1
            self.at_each_step()
            if self.cancel_at is not None and self.steps >= self.cancel_at:
                self.task.cancel()
                await asyncio.sleep(0)
            return out

        conn._execute = step
        return conn

    async def cancelled_everywhere(self, call, after) -> None:
        """Cancels the call from each of its steps on; `after` has to work every time."""
        for at in range(1, 50):
            self.cancel_at, self.steps = at, 0
            self.task = asyncio.ensure_future(call())
            await asyncio.wait([self.task])
            self.cancel_at, cancelled = None, self.task.cancelled()
            if self.steps < at:
                self.assertFalse(cancelled)
                self.assertGreater(at, 1)
                return
            with self.subTest(step=at):
                self.assertTrue(cancelled)
                self.other.execute("INSERT INTO engine_meta (key, value) VALUES (hex(randomblob(8)), '1')")
                await after()
        self.fail("the call never ended")

    async def test_the_event_channels(self):
        await events.setup(await self.connect(isolation_level=None))
        for n in range(3):
            await events.publish("r", {"activity": {"at": n}})

        async def published():
            await events.publish("r", {"n": 1})

        for name, call in (("read_since", lambda: events.read_since("r")), ("elapsed_ms", lambda: events.elapsed_ms("r")),
                           ("latest_seq", lambda: events.latest_seq("r")), ("publish", published),
                           ("delete_run", lambda: events.delete_run("another"))):
            with self.subTest(name):
                await self.cancelled_everywhere(call, published)

    async def test_a_page_that_leaves_a_reply_ends_no_other_one(self):
        """As the page's stream is cancelled when it goes, at whatever it is reading then."""
        from turn_semantics import turn as turns

        await events.setup(await self.connect(isolation_level=None))
        for n in range(3):
            await events.publish("read", {"activity": {"at": n}})
        await events.publish("read", {"status": "completed"}, terminal=True)

        async def follow():
            async for _ in turns.stream("read"):
                pass

        await self.cancelled_everywhere(follow, lambda: events.publish("written", {"n": 1}))

    async def test_the_checkpoints(self):
        saver = checkpoints.saver(await self.connect(**checkpoints.CONNECTION))
        await saver.setup()

        async def saved():
            await saver.aput_writes(CONFIG, [("a", 1)], "0")

        await saver.aput(CONFIG, empty_checkpoint(), {}, {})
        for name, call in (("aput", lambda: saver.aput(CONFIG, empty_checkpoint(), {}, {})),
                           ("aput_writes", lambda: saver.aput_writes(CONFIG, [("a", 1)], "x")),
                           ("aget_tuple", lambda: saver.aget_tuple({"configurable": {"thread_id": "t"}})),
                           ("adelete_thread", lambda: saver.adelete_thread("t"))):
            with self.subTest(name):
                await self.cancelled_everywhere(call, saved)

    async def test_another_connection_can_write_at_every_step_of_a_call(self):
        """The event loop goes on from one step to the next, so what it writes itself in between can't wait for the call."""
        saver = checkpoints.saver(await self.connect(**checkpoints.CONNECTION))
        await saver.setup()
        await events.setup(await self.connect(isolation_level=None))
        self.at_each_step = lambda: self.other.execute("INSERT INTO engine_meta (key, value) VALUES (hex(randomblob(8)), '1')")
        for name, call in (("publish", lambda: events.publish("r", {"n": 1})), ("append", lambda: events.append("r", ['{"n": 2}'] * 3)),
                           ("delete_run", lambda: events.delete_run("r")),
                           ("aput", lambda: saver.aput(CONFIG, empty_checkpoint(), {}, {})),
                           ("aput_writes", lambda: saver.aput_writes(CONFIG, [("a", 1), ("b", 2)], "0")),
                           ("adelete_thread", lambda: saver.adelete_thread("t"))):
            with self.subTest(name):
                self.steps = 0
                await call()
                self.assertGreater(self.steps, 0)

    async def test_a_runs_checkpoints_and_writes_go_together(self):
        saver = checkpoints.saver(await self.connect(**checkpoints.CONNECTION))
        await saver.setup()

        def left():
            return tuple(self.other.execute(f"SELECT count(*) FROM {table}").fetchone()[0] for table in ("checkpoints", "writes"))

        await saver.aput(CONFIG, empty_checkpoint(), {}, {})
        await saver.aput_writes(CONFIG, [("a", 1)], "0")
        self.assertEqual(left(), (1, 1))
        self.other.execute("CREATE TRIGGER held BEFORE DELETE ON writes BEGIN SELECT RAISE(ABORT, 'held'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            await saver.adelete_thread("t")
        self.assertEqual(left(), (1, 1))
        self.other.execute("DROP TRIGGER held")
        seen = set()
        self.at_each_step = lambda: seen.add(left())
        await saver.adelete_thread("t")
        self.assertEqual((left(), seen), ((0, 0), {(0, 0)}))

    async def test_a_steps_writes_are_kept_together_or_not_at_all(self):
        conn = await self.connect(**checkpoints.CONNECTION)
        await conn.execute("CREATE TABLE kept (n INTEGER PRIMARY KEY)")
        with self.assertRaises(sqlite3.IntegrityError):
            await conn.executemany("INSERT INTO kept VALUES (?)", [(1,), (2,), (1,)])
        self.assertEqual(self.other.execute("SELECT * FROM kept").fetchall(), [])
        await conn.executemany("INSERT INTO kept VALUES (?)", [(1,), (2,)])
        self.assertEqual(self.other.execute("SELECT * FROM kept").fetchall(), [(1,), (2,)])


if __name__ == "__main__":
    unittest.main()
