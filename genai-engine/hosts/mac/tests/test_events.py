"""A run's events on the Mac's file: many in one statement, numbered in their order."""
import json
import shutil
import tempfile
import unittest

import aiosqlite

from hosts.mac import db, events


class EventsTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        folder = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, folder)
        db.migrate(f"{folder}/engine.sqlite")
        self.addCleanup(setattr, events, "_conn", events._conn)
        self.addCleanup(setattr, events, "_lock", events._lock)
        self.conn = await aiosqlite.connect(f"{folder}/engine.sqlite", isolation_level=None)
        self.addAsyncCleanup(self.conn.close)
        await events.setup(self.conn)

    async def test_events_get_the_next_numbers_in_their_order_and_only_the_last_ends_the_run(self):
        await self.conn.execute("INSERT INTO runs (run_id, account_id) VALUES ('r', 'acc')")
        self.assertEqual(await events.publish("r", {"run_began": True}), 1)
        many = [{"content": f"{n} \u00e9 \"'"} for n in range(300)] + [{"awaiting_input": None}, {"a": [1, {"b": "\u0000"}]}]
        self.assertEqual(await events.append("r", [json.dumps(e) for e in many], terminal=True), 303)
        self.assertEqual(await events.publish("another", {"run_began": True}), 1)

        rows = await events.read_since("r", 1)
        self.assertEqual([row["seq"] for row in rows], list(range(2, 304)))
        self.assertEqual([row["event"] for row in rows], many)
        self.assertEqual([row["seq"] for row in rows if row["terminal"]], [303])
        async with self.conn.execute("SELECT DISTINCT account_id FROM run_events WHERE run_id = 'r'") as cur:
            self.assertEqual([tuple(row) for row in await cur.fetchall()], [("acc",)])


if __name__ == "__main__":
    unittest.main()
