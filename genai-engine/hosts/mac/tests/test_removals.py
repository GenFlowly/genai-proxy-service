"""An account's data removed while no engine could start goes at the next start, before anything else (removals.py, UA-833)."""
import json
import os
import shutil
import tempfile
import time
import unittest
from unittest import mock

from hosts.mac import db, exit_codes, removals
from hosts.mac.blobs import FolderBlobs
from hosts.mac.storage import SqliteStorage
from hosts.mac.sync import gaps as gaps_of
from hosts.mac.sync.state import SyncState
from hosts.mac.tests.test_durability import _Durable, _seed


def as_account(partition: str) -> str:
    return json.dumps({"mode": "signedIn", "partition": partition, "user": {"id": partition}})


def noted(*accounts, at=None) -> str:
    return json.dumps([{"account": account, "at": at or int(time.time() * 1000) + 1} for account in accounts])


class RemovedAtTheNextStartTest(_Durable):
    def rows_of(self, account: str, run: str) -> dict:
        """How many rows of any table name the account or its run."""
        conn = self.sidecar.db()
        try:
            out = {}
            for (table,) in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall():
                columns = {c[1] for c in conn.execute(f'PRAGMA table_info("{table}")')}
                for column, value in (("account_id", account), ("run_id", run), ("thread_id", run), ("workflow_uuid", run), ("destination_uuid", run)):
                    if column in columns and (n := conn.execute(f'SELECT COUNT(*) FROM "{table}" WHERE {column} = ?', (value,)).fetchone()[0]):
                        out[table] = n
            return out
        finally:
            conn.close()

    def test_its_rows_runs_and_files_go_and_no_run_of_it_goes_on_while_the_others_do(self):
        runs, asked, files = {}, {}, {}
        for account in ("cust-A", "cust-B"):
            _seed(self.sidecar, account)
            runs[account] = self.turn(f"draft for {account}", identity=as_account(account))
            asked[account] = self.parked(runs[account])
            files[account] = os.path.join(self.sidecar.data_dir, "blobs", "customers", account, "a.png")
            os.makedirs(os.path.dirname(files[account]), exist_ok=True)
            with open(files[account], "wb") as f:
                f.write(b"picture")
        self.assertLessEqual({"items", "runs", "run_events", "workflow_status", "checkpoints"}, set(self.rows_of("cust-A", runs["cust-A"])))
        self.sidecar.stop()
        note = removals.path_in(self.sidecar.data_dir)
        with open(note, "w") as f:
            f.write(noted("cust-A"))

        self.sidecar.start()

        self.assertEqual(self.sidecar.get("/engine/health").json()["pendingRuns"], 1)
        self.assertEqual((self.rows_of("cust-A", runs["cust-A"]), os.path.exists(files["cust-A"]), os.path.exists(note)), ({}, False, False))
        calls = [self.sidecar.get("/api/v1/agents", headers={"X-Identity": as_account(account)}).status_code for account in ("cust-A", "cust-B")]
        self.assertEqual(calls, [409, 200], "until the app says who it is")
        self.parked(runs["cust-B"], after_seq=asked["cust-B"]["seq"])
        self.assertTrue(os.path.exists(files["cust-B"]))
        self.resume(runs["cust-B"], identity=as_account("cust-B"))
        self.assertEqual(self.done(runs["cust-B"])["event"]["status"], "completed")

        # What the account has here from then on stays. It is the app's once the app says that it is signed in to it, not still.
        said = {"mode": "cached", "partition": "cust-A", "user": {"id": "cust-A"}, "runnerId": "r-1", "deviceName": "Mac"}
        self.assertEqual([self.sidecar.post("/engine/sync/account", json={**said, **more}).status_code for more in ({"leaving": True}, {})], [409, 200])
        _seed(self.sidecar, "cust-A")
        again = self.turn("back again", identity=as_account("cust-A"))
        seq = self.parked(again)["seq"]
        self.sidecar.stop()
        self.sidecar.start()
        self.parked(again, after_seq=seq)
        self.assertIn("items", self.rows_of("cust-A", again))

        # So does what it had when an engine that didn't know the note let it be used on: the removal is open until it is made again.
        self.sidecar.stop()
        with open(note, "w") as f:
            f.write(noted("cust-A", at=1))
        self.sidecar.start()
        self.assertTrue(self.sidecar.get("/engine/health").json()["removalOpen"])
        self.assertIn("items", self.rows_of("cust-A", again))
        self.resume(again, identity=as_account("cust-A"))
        self.assertEqual(self.done(again)["event"]["status"], "completed")
        with self.sidecar.client() as client:
            self.assertEqual(client.delete("/engine/partitions/cust-A").status_code, 200)
        self.assertNotIn("removalOpen", self.sidecar.get("/engine/health").json())
        self.assertEqual((self.rows_of("cust-A", again), os.path.exists(note)), ({}, False))


class NoteTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="engr")
        self.addCleanup(shutil.rmtree, self.dir, True)
        path = os.path.join(self.dir, "engine.sqlite")
        db.migrate(path)
        self.database = db.Database(path)
        self.addCleanup(self.database.close)
        self.folder = FolderBlobs(os.path.join(self.dir, "blobs"))
        self.store = SqliteStorage(self.database, blobs=self.folder)
        self.note = removals.path_in(self.dir)
        for account in ("cust-A", "cust-B", "local"):
            self.store.put_item(account, "Message", {"messageId": "M1", "text": "x"})

    def write(self, text: str) -> None:
        with open(self.note, "w") as f:
            f.write(text)

    def left(self) -> list[str]:
        return [a for a in ("cust-A", "cust-B", "local") if self.store.query(a, "Message")]

    def test_only_accounts_are_removed_and_without_a_note_nothing_is(self):
        self.assertEqual((removals.run(self.store, self.dir), len(self.left()), removals.is_open()), ([], 3, False))
        self.write(noted("cust-A"))
        self.assertEqual((removals.run(self.store, self.dir), self.left(), removals.is_open(), os.path.exists(self.note)), (["cust-A"], ["cust-B", "local"], False, False))

    def test_what_the_sync_kept_of_an_account_goes_with_it(self):
        gaps = SyncState(self.database).gaps

        def not_applied():
            raise ValueError("x")

        def keep(account):
            with mock.patch("hosts.mac.sync.gaps.MAX_KEPT", 1), self.assertLogs("hosts.mac.sync.gaps"):
                for kind, row in ((gaps_of.TOMBSTONES, {"table": "parts", "id": "P1"}), ("parts", {"id": "P2"}), ("parts", {"id": "P3"})):
                    self.database.write(lambda conn, kind=kind, row=row: gaps.apply(account, kind, row, not_applied))
            self.database.write(lambda conn: gaps.start(account, "cursor"))

        def kept(account):
            return {r[0] for r in self.database.conn().execute("SELECT kind FROM sync_gaps WHERE account_id = ?", (account,))}

        every = {gaps_of.TOMBSTONES, "parts", gaps_of.MORE, gaps_of.START}
        for account in ("cust-A", "cust-B", "cust-D"):
            keep(account)
            self.assertEqual(kept(account), every)
        self.write(noted("cust-A"))
        self.assertEqual(removals.run(self.store, self.dir), ["cust-A"])
        self.assertEqual((kept("cust-A"), kept("cust-B")), (set(), every))
        self.store.remove_partition("cust-B", lambda ids: None)
        self.assertEqual((kept("cust-B"), kept("cust-D")), (set(), every))

        # cust-D has nothing but that here, and the app no line for it.
        self.write("not json")
        with mock.patch.object(removals.logger, "warning"):
            removals.run(self.store, self.dir)
        removals.list_accounts([])
        for account, still in (("cust-C", True), ("cust-D", False)):
            self.store.remove_partition(account, lambda ids: None)
            removals.settle(self.store, self.dir, account)
            self.assertEqual(removals.is_open(), still)

    def test_a_note_that_cant_be_read_is_an_open_removal_and_stays_until_an_account_is_removed(self):
        for text in ('{"cust-B": 1}', "", "not json"):
            self.write(text)
            with mock.patch.object(removals.logger, "warning"):
                self.assertEqual((removals.run(self.store, self.dir), len(self.left()), removals.is_open(), os.path.exists(self.note)), ([], 3, True, True), text)
        self.store.put_item("System", "Message", {"messageId": "M1", "text": "x"})
        for listed in (None, ["cust-B"]):
            if listed is not None:
                removals.list_accounts(listed)
            self.store.remove_partition("cust-B", lambda ids: None)
            removals.settle(self.store, self.dir, "cust-B")
            self.assertEqual((removals.is_open(), os.path.exists(self.note)), (True, True), "cust-A has rows, and the app no line for it")
        # Signed in to again, and removed.
        removals.list_accounts(["cust-B", "cust-A"])
        self.store.remove_partition("cust-A", lambda ids: None)
        removals.settle(self.store, self.dir, "cust-A")
        self.assertEqual((removals.is_open(), os.path.exists(self.note)), (False, False))

    def test_an_entry_that_names_no_account_or_no_time_removes_nothing_and_holds_up_no_other(self):
        good, others = json.loads(noted("cust-A")), [*json.loads(noted("local", "../cust-B")), "cust-B", {"account": "cust-B"}, {"account": "cust-B", "at": True}]
        self.write(json.dumps([*others, *good]))
        self.assertEqual((removals.run(self.store, self.dir), self.left(), removals.is_open()), (["cust-A"], ["cust-B", "local"], True))
        with open(self.note) as f:
            self.assertEqual(json.load(f), others)
        self.assertEqual((os.stat(self.note).st_mode & 0o777, os.path.exists(f"{self.note}.new")), (0o600, False))
        for listed, still in ((["cust-C"], True), (["cust-B"], False)):
            removals.list_accounts(listed)
            removals.settle(self.store, self.dir, "cust-C")
            self.assertEqual((removals.is_open(), os.path.exists(self.note)), (still, still))

    def test_an_account_written_since_its_removal_keeps_everything_until_it_is_removed_again(self):
        at = int(time.time() * 1000) + 1
        self.write(noted("cust-A", "cust-B", at=at))
        self.database.write(lambda conn: conn.execute("INSERT INTO runs (run_id, account_id, created_at) VALUES ('r', 'cust-B', ?)", (at + 1,)))
        self.assertEqual((removals.run(self.store, self.dir), self.left(), removals.is_open()), (["cust-A"], ["cust-B", "local"], True))
        self.assertEqual((removals.run(self.store, self.dir), self.left(), removals.is_open()), ([], ["cust-B", "local"], True))
        removals.settle(self.store, self.dir, "cust-A")
        self.assertTrue(removals.is_open(), "another account's removal says nothing of it")
        # Removed again while no engine could start.
        self.write(noted("cust-B", at=at + 1))
        self.assertEqual((removals.run(self.store, self.dir), self.left(), removals.is_open()), (["cust-B"], ["local"], False))

    def test_the_engine_doesnt_start_while_the_rows_cant_go_and_the_note_stays_for_the_next_try(self):
        self.write(noted("cust-A"))
        with mock.patch.object(self.store, "_note_files", side_effect=OSError("disk full")), self.assertRaises(removals.RemovalFailed) as failed:
            removals.run(self.store, self.dir)
        self.assertNotIn("cust-A", str(failed.exception))
        self.assertEqual((len(self.left()), os.path.exists(self.note)), (3, True))
        self.assertEqual((removals.run(self.store, self.dir), self.left()), (["cust-A"], ["cust-B", "local"]))

    def test_the_engine_ends_with_a_code_of_its_own_then(self):
        from hosts.mac import __main__ as host
        from hosts.mac import bootstrap, config

        launch = mock.Mock(data_dir=self.dir)
        for error, code in ((removals.RemovalFailed("x"), exit_codes.REMOVAL), (OSError("x"), exit_codes.STARTUP)):
            with mock.patch.object(config, "parse", return_value=launch), mock.patch.object(config, "set_current"), mock.patch.object(host, "_lock"), \
                    mock.patch.object(host, "_log_to_stderr"), mock.patch.object(host.sys, "stdin"), mock.patch.object(host.sys, "stderr"), \
                    mock.patch.object(host.os, "umask"), mock.patch.dict(os.environ), mock.patch.object(tempfile, "tempdir", None), \
                    mock.patch.object(bootstrap, "prepare", side_effect=error), self.assertLogs("engine", "ERROR"), \
                    self.assertRaises(SystemExit) as ended:
                host.main()
            self.assertEqual(ended.exception.code, code)

    def test_a_file_that_cant_be_deleted_holds_nothing_up_and_goes_later(self):
        key = "customers/cust-A/a.png"
        os.makedirs(os.path.join(self.folder.root, "customers", "cust-A"))
        with open(os.path.join(self.folder.root, key), "wb") as f:
            f.write(b"picture")
        self.write(noted("cust-A"))
        with mock.patch.object(FolderBlobs, "delete", side_effect=OSError("busy")):
            self.assertEqual((removals.run(self.store, self.dir), os.path.exists(self.note)), (["cust-A"], False))
        self.assertTrue(self.store.files_due())
        self.assertEqual((self.store.finish_files(), self.folder.list("customers/")), (1, []))


if __name__ == "__main__":
    unittest.main()
