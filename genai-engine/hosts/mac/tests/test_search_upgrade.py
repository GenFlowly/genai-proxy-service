"""An update starts the engine on a file that has the search index of 0.1.2
(fixtures/search_index_0.1.2.sql): the new one is built beside it, a search
answers all the while, and nothing is paid for."""
import json
import os
import shutil
import sqlite3
import unittest
from pathlib import Path
from unittest import mock

from encoding_library.adapters.dynamo_registry import HOSTED_MODELS, hosted_spec
from hosts.mac import db, hostclient, legacy_index, search
from hosts.mac.embed_gateway import account_vendors
from hosts.mac.rag import AGENT_DATA, AGENT_DATA_KINDS, GRANITE
from hosts.mac.routes import search as routes
from hosts.mac.storage import SqliteStorage
from hosts.mac.tests import search_fixture as fx
from hosts.mac.tests.search_case import MODEL, SearchCase, no_network

INDEX = Path(__file__).parent / "fixtures" / "search_index_0.1.2.sql"
VENDOR_MODEL = "voyage/voyage-4-large"


class UpgradeTest(SearchCase):
    SPECS = [MODEL, *map(hosted_spec, HOSTED_MODELS)]

    def vendors(self):
        return {**super().vendors(), **account_vendors()}

    def prepare(self):
        with mock.patch.object(db, "MIGRATIONS", db.MIGRATIONS[:8]), mock.patch.object(db, "SCHEMA_VERSION", 8):
            db.migrate(self.path)
        database = db.Database(self.path)
        database.conn().executescript(INDEX.read_text())
        database.set_meta(f"account_embedding_model:{fx.OTHER}", VENDOR_MODEL)
        store = SqliteStorage(database)
        fx.write_account(store)
        fx.write_other_account(store)
        database.close()
        db.migrate(self.path)

    def earlier(self):
        """The tables of the earlier index that are in the file."""
        conn = sqlite3.connect(self.path)
        try:
            return [r[0] for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'search\\_%' ESCAPE '\\'"
                " OR name LIKE 'vec\\_%' ESCAPE '\\')")]
        finally:
            conn.close()

    def send_folder(self):
        for kind, documents in fx.agent_documents().items():
            for raw in documents:
                self.index.put_agent_document(**routes._agent_doc(kind, raw))
            self.index.keep_agent_documents(kind, self.index.agent_revs(kind))

    def items_of(self, query, where=fx.MESSAGES):
        kinds = {fx.MESSAGES: ["conversation"], fx.AGENT: list(AGENT_DATA_KINDS)}.get(where, [where])
        keys = self.found(query, AGENT_DATA if where == fx.AGENT else fx.ACCOUNT, kinds)
        return [fx.exchange_of(key) for key in keys] if where == fx.MESSAGES else keys

    def by_words(self):
        """The recorded answers that the words alone gave."""
        for row in fx.recorded()["answers"]:
            items = [hit["item"].split(":", 1)[-1] if row["where"] == fx.AGENT else hit["item"] for hit in row["hits"] if hit["words"]]
            if items:
                yield row["question"], row["where"], items

    def assert_all_found(self):
        asked = 0
        for query, where, items in self.by_words():
            with self.subTest(query):
                self.assertLessEqual(set(items), set(self.items_of(query, where)))
                asked += 1
        self.assertGreater(asked, 8)

    def test_a_search_answers_from_the_start_and_the_old_tables_go_when_everything_is_indexed(self):
        rows = self.database.conn().execute("SELECT * FROM items ORDER BY account_id, tbl, pk").fetchall()
        self.assertTrue(self.earlier())
        self.assert_all_found()
        with no_network():
            self.settle()
        self.assertTrue(self.earlier(), "the agents' folder isn't sent yet")
        self.assert_all_found()
        self.send_folder()
        self.assertEqual((self.earlier(), bool(self.database.meta(db.ERASE_DUE))), ([], True))
        self.settle()
        self.assert_all_found()
        self.assertEqual(self.database.conn().execute("SELECT * FROM items ORDER BY account_id, tbl, pk").fetchall(), rows)
        self.assertEqual([r[0] for r in self.database.conn().execute("SELECT key FROM engine_meta WHERE key LIKE '%search%'")], [])

    def test_the_agents_folder_is_not_waited_for_longer_than_to_the_next_start(self):
        self.settle()
        self.assertTrue(self.earlier())
        self.restart()
        self.assertEqual(self.earlier(), [])

    def test_a_chat_isnt_found_twice_while_it_is_in_both(self):
        self.index.sync_item(fx.ACCOUNT, "conversation", "R-garden-1")
        self.assertEqual(self.found("garlic", fx.ACCOUNT), ["R-garden-1"])
        self.assertEqual(self.items_of("tomatoes"), ["R-garden-2"], "the rest of its conversation is found in the old one")
        self.settle()
        self.assertEqual(self.items_of("tomatoes"), ["R-garden-2"])

    def test_an_interrupted_rebuild_goes_on_where_it_was(self):
        everything = sum(len(list(self.rag.records.iter_docs(account, kind))) for account in (fx.ACCOUNT, fx.OTHER)
                         for kind in ("conversation", "memory", "instruction", "part"))
        put, written = self.index.put, []

        def cut_off_after_ten(doc):
            if len(written) == 10:
                raise KeyboardInterrupt
            put(doc)
            written.append(doc.key)

        with mock.patch.object(self.index, "put", cut_off_after_ten), self.assertRaises(KeyboardInterrupt):
            self.settle()
        self.assertTrue(self.earlier())
        self.restart()
        self.assert_all_found()
        with mock.patch.object(self.index, "put", side_effect=self.index.put) as rest:
            self.settle()
        self.assertEqual(rest.call_count, everything - 10)
        self.send_folder()
        self.assertEqual(self.earlier(), [])
        self.assert_all_found()

    def test_a_row_that_cannot_be_indexed_keeps_the_old_tables(self):
        put = self.index.put

        def failing(doc):
            if doc.key != "MEM#jazz":
                put(doc)

        with mock.patch.object(self.index, "put", failing):
            self.settle()
            self.send_folder()
        self.assertTrue(self.earlier())
        self.assertEqual(self.found("jazz", fx.ACCOUNT, ["memory"]), ["MEM#jazz"])

    def test_an_account_whose_vectors_a_vendor_made_starts_on_the_local_model_and_calls_no_vendor(self):
        [model] = self.database.conn().execute("SELECT model FROM vector_collections WHERE model != ?", (GRANITE,)).fetchone()
        self.assertEqual(model, VENDOR_MODEL)
        host = mock.Mock()
        with no_network(), mock.patch.object(hostclient, "_host", host), mock.patch("httpx.Client.send") as sent:
            self.settle()
        self.assertEqual((host.mock_calls, sent.mock_calls), ([], []))
        spec = self.rag.spec(GRANITE)
        self.assertEqual((self.index.models.of(fx.OTHER), self.index.waiting_in_all()), (GRANITE, 0))
        self.assertEqual(self.rag.vectors.count(fx.OTHER, spec), 1)
        self.assertEqual({r[0] for r in self.database.conn().execute("SELECT model FROM rag_vector_stamps")}, {GRANITE})

    def test_another_account_finds_nothing_in_the_old_tables(self):
        self.assertEqual(self.found("garlic", fx.OTHER), ["Q-other"])
        self.assertEqual(self.found("garlic", "cust-nobody"), [])
        self.assertEqual(self.found("coupon", fx.ACCOUNT, AGENT_DATA_KINDS), [])

    def test_a_removal_and_an_attach_take_the_old_tables_along(self):
        self.store.remove_partition(fx.OTHER, delete_workflows=lambda ids: None)
        self.store.attach_partition(fx.ACCOUNT, "cust-new")
        conn = self.database.conn()
        for table in legacy_index.account_tables(conn):
            self.assertEqual({r[0] for r in conn.execute(f"SELECT account_id FROM {table}")} - {"cust-new", AGENT_DATA}, set(), table)
        self.assertEqual((self.found("garlic", fx.ACCOUNT), self.found("garlic", fx.OTHER)), ([], []))
        self.assertIn("Q-garden-1", self.found("garlic", "cust-new"))

    def test_a_disk_without_room_for_both_lets_the_old_one_go_first(self):
        full = shutil._ntuple_diskusage(10, 10, os.path.getsize(self.path))
        with mock.patch.object(shutil, "disk_usage", lambda path: full):
            self.restart()
        self.assertEqual(self.earlier(), [])
        self.settle()
        self.assert_all_found_but_the_folder()

    def assert_all_found_but_the_folder(self):
        for query, where, items in self.by_words():
            if where != fx.AGENT:
                self.assertLessEqual(set(items), set(self.items_of(query, where)), query)


class NewInstallTest(SearchCase):
    def test_a_new_file_has_nothing_of_the_earlier_index(self):
        self.assertFalse(legacy_index.present(self.database))
        self.assertIsNone(self.database.meta(db.ERASE_DUE))
        names = {r[0] for r in self.database.conn().execute("SELECT name FROM sqlite_master")}
        self.assertNotIn("vector_collections", names)


if __name__ == "__main__":
    unittest.main()
