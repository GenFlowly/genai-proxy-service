"""The guard itself (loop_writes.py): it sees a write on the loop, whoever makes it, and nothing else."""
import asyncio
import shutil
import tempfile
import unittest
from unittest import mock

from hosts.mac import db
from hosts.mac.sync.state import SyncState
from hosts.mac.tests import loop_writes
from hosts.mac.threads import in_thread


class LoopWritesTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, folder)
        self.path = f"{folder}/engine.sqlite"
        db.migrate(self.path)
        self.database = db.Database(self.path)
        self.addCleanup(self.database.close)
        self.state = SyncState(self.database)
        patched = mock.patch.object(loop_writes, "seen", [])
        self.seen = patched.start()
        self.addCleanup(patched.stop)

    def in_a_callback(self, call) -> list[str]:
        """What the guard says of `call` made by the loop, with nothing of this test in between."""
        async def run():
            asyncio.get_running_loop().call_soon(call)
            await asyncio.sleep(0.01)

        asyncio.run(run())
        said, self.seen[:] = list(self.seen), []
        return said

    def test_a_write_on_the_loop_is_seen_with_who_made_it(self):
        import functools

        for what, call in (("INSERT", functools.partial(self.state.set, "a", cursor="1")), ("BEGIN", functools.partial(self.state.unmark, "a", [("t", "k")])),
                           ("INSERT", functools.partial(self.database.set_meta, "k", "v"))):
            with self.subTest(what):
                said = self.in_a_callback(call)
                self.assertTrue(said and f": {what} by " in said[0], said)
                self.assertIn(self.id(), said[0])
        self.assertIn("state.py:", self.in_a_callback(functools.partial(self.state.set, "a", cursor="2"))[0])

    def test_a_read_a_write_in_a_thread_and_a_tests_own_write_are_not(self):
        import functools

        self.assertEqual(self.in_a_callback(functools.partial(self.state.get, "a")), [])
        self.assertEqual(self.in_a_callback(functools.partial(self.state.pending_count, "a")), [])

        async def written():
            await in_thread(self.state.set, "a", cursor="1")
            self.state.set("a", cursor="2")

        asyncio.run(written())
        self.state.set("a", cursor="3")
        self.assertEqual(self.seen, [])

    def test_what_takes_the_lock(self):
        for sql in ("INSERT INTO t VALUES (1)", " update t set n = 1", "BEGIN IMMEDIATE", "VACUUM", "CREATE TABLE t (n)", "PRAGMA wal_checkpoint(TRUNCATE)",
                    "WITH w AS (SELECT 1) INSERT INTO t SELECT * FROM w"):
            self.assertTrue(loop_writes._TAKES_THE_LOCK.match(sql), sql)
        for sql in ("SELECT 1", "BEGIN", "COMMIT", "PRAGMA busy_timeout = 1", "WITH w AS (SELECT 1) SELECT * FROM w", "-- INSERT INTO t"):
            self.assertFalse(loop_writes._TAKES_THE_LOCK.match(sql), sql)

    def test_a_sidecars_own_are_read_from_its_log(self):
        loop_writes.of_sidecar(f"INFO something\n{loop_writes.MARK}INSERT by state.py:1 set\n")
        self.assertEqual(len(self.seen), 1)
        self.assertIn("INSERT by state.py:1 set (in the sidecar)", self.seen[0])


if __name__ == "__main__":
    unittest.main()
