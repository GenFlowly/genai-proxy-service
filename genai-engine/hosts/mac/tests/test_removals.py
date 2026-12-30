"""An account's data removed while no engine could start goes at the next start, before anything else (removals.py, UA-833)."""
import json
import os
import shutil
import tempfile
import unittest
from unittest import mock

from hosts.mac import db, removals
from hosts.mac.blobs import FolderBlobs
from hosts.mac.storage import SqliteStorage
from hosts.mac.tests.test_durability import _Durable, _seed


def as_account(partition: str) -> str:
    return json.dumps({"mode": "signedIn", "partition": partition, "user": {"id": partition}})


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
            json.dump(["cust-A"], f)

        self.sidecar.start()

        self.assertEqual(self.sidecar.get("/engine/health").json()["pendingRuns"], 1)
        self.assertEqual((self.rows_of("cust-A", runs["cust-A"]), os.path.exists(files["cust-A"]), os.path.exists(note)), ({}, False, False))
        self.parked(runs["cust-B"], after_seq=asked["cust-B"]["seq"])
        self.assertTrue(os.path.exists(files["cust-B"]))
        self.resume(runs["cust-B"], identity=as_account("cust-B"))
        self.assertEqual(self.done(runs["cust-B"])["event"]["status"], "completed")

        # What the account has here from then on stays.
        _seed(self.sidecar, "cust-A")
        again = self.turn("back again", identity=as_account("cust-A"))
        seq = self.parked(again)["seq"]
        self.sidecar.stop()
        self.sidecar.start()
        self.parked(again, after_seq=seq)
        self.assertIn("items", self.rows_of("cust-A", again))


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
        self.assertEqual((removals.run(self.store, self.dir), len(self.left())), (0, 3))
        self.write(json.dumps(["cust-A", "local", "../cust-B", 7]))
        self.assertEqual((removals.run(self.store, self.dir), self.left(), os.path.exists(self.note)), (1, ["cust-B", "local"], False))
        for text in ('{"cust-B": 1}', "", "not json"):
            self.write(text)
            with mock.patch.object(removals.logger, "warning"):
                self.assertEqual((removals.run(self.store, self.dir), self.left()), (0, ["cust-B", "local"]), text)

    def test_the_engine_doesnt_start_while_the_rows_cant_go_and_the_note_stays_for_the_next_try(self):
        self.write(json.dumps(["cust-A"]))
        with mock.patch.object(self.store, "_note_files", side_effect=OSError("disk full")), self.assertRaises(OSError):
            removals.run(self.store, self.dir)
        self.assertEqual((len(self.left()), os.path.exists(self.note)), (3, True))
        self.assertEqual((removals.run(self.store, self.dir), self.left()), (1, ["cust-B", "local"]))

    def test_a_file_that_cant_be_deleted_holds_nothing_up_and_goes_later(self):
        key = "customers/cust-A/a.png"
        os.makedirs(os.path.join(self.folder.root, "customers", "cust-A"))
        with open(os.path.join(self.folder.root, key), "wb") as f:
            f.write(b"picture")
        self.write(json.dumps(["cust-A"]))
        with mock.patch.object(FolderBlobs, "delete", side_effect=OSError("busy")):
            self.assertEqual((removals.run(self.store, self.dir), os.path.exists(self.note)), (1, False))
        self.assertTrue(self.store.files_due())
        self.assertEqual((self.store.finish_files(), self.folder.list("customers/")), (1, []))


if __name__ == "__main__":
    unittest.main()
