"""An update starts the engine on a file that has the search index of 0.1.2
(fixtures/search_index_0.1.2.sql): it goes, the present one is made from the
rows, and nothing is paid for."""
import asyncio
import sqlite3
import unittest
from pathlib import Path
from unittest import mock

from encoding_library.adapters.dynamo_registry import HOSTED_MODELS, hosted_spec
from hosts.mac import cleanup, db, hostclient
from hosts.mac.embed_gateway import account_vendors
from hosts.mac.rag import ACCOUNT_KINDS, AGENT_DATA, AGENT_DATA_KINDS, GRANITE
from hosts.mac.routes import search as routes
from hosts.mac.storage import SqliteStorage
from hosts.mac.tests import search_fixture as fx
from hosts.mac.tests.search_case import MODEL, SearchCase, no_network

INDEX = Path(__file__).parent / "fixtures" / "search_index_0.1.2.sql"
VENDOR_MODEL = "voyage/voyage-4-large"
# In the earlier index alone.
ONLY_THERE = "zanzibar"


class UpgradeTest(SearchCase):
    SPECS = [MODEL, *map(hosted_spec, HOSTED_MODELS)]

    def vendors(self):
        return {**super().vendors(), **account_vendors()}

    def prepare(self):
        with mock.patch.object(db, "MIGRATIONS", db.MIGRATIONS[:8]), mock.patch.object(db, "SCHEMA_VERSION", 8):
            db.migrate(self.path)
        database = db.Database(self.path)
        database.conn().executescript(INDEX.read_text())
        database.conn().execute("UPDATE search_chunks SET text = text || ? WHERE rid = (SELECT MIN(rid) FROM search_chunks)", (f" {ONLY_THERE}",))
        database.set_meta(f"account_embedding_model:{fx.OTHER}", VENDOR_MODEL)
        store = SqliteStorage(database)
        fx.write_account(store)
        fx.write_other_account(store)
        self.rows = self.items(database)
        self.before = self.earlier()
        self.assertTrue(self.in_the_file(ONLY_THERE))
        database.close()
        db.migrate(self.path)

    @staticmethod
    def items(database):
        return [tuple(r) for r in database.conn().execute("SELECT * FROM items ORDER BY account_id, tbl, pk")]

    def in_the_file(self, word):
        return any(word.encode() in path.read_bytes() for path in Path(self.dir).glob("engine.sqlite*"))

    def earlier(self):
        """The tables of the earlier index that are in the file."""
        conn = sqlite3.connect(self.path)
        try:
            return {r[0] for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'search\\_%' ESCAPE '\\'"
                " OR name LIKE 'vec\\_%' ESCAPE '\\' OR name = 'vector_collections')")}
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

    def assert_all_found(self):
        """The recorded answers that the words alone gave."""
        asked = 0
        for row in fx.recorded()["answers"]:
            items = {hit["item"].split(":", 1)[-1] if row["where"] == fx.AGENT else hit["item"] for hit in row["hits"] if hit["words"]}
            if items:
                with self.subTest(row["question"]):
                    self.assertLessEqual(items, set(self.items_of(row["question"], row["where"])))
                asked += 1
        self.assertGreater(asked, 8)

    def test_the_earlier_index_is_gone_and_everything_is_found_once_the_rows_are_read_and_the_folder_is_sent(self):
        self.assertTrue({"search_docs", "search_chunks", "search_fts", "search_trigram", "vector_collections"} < self.before)
        self.assertTrue(any(name.startswith("vec_") for name in self.before))
        self.assertEqual(self.earlier(), set())
        self.assertEqual(self.index.agent_revs("note"), {}, "so Electron sends every note again")
        with no_network():
            self.settle()
        self.send_folder()
        self.settle()
        self.assert_all_found()
        self.assertEqual(self.items(self.database), self.rows)
        self.assertEqual([r[0] for r in self.database.conn().execute("SELECT key FROM engine_meta WHERE key LIKE 'search%'")], [])

    def test_its_text_leaves_the_file_too(self):
        self.assertTrue(self.database.meta(db.ERASE_DUE))
        with mock.patch.object(cleanup, "_database", lambda: self.database):
            self.assertTrue(asyncio.run(cleanup.erase()))
        self.assertFalse(self.in_the_file(ONLY_THERE))
        self.assertIsNone(self.database.meta(db.ERASE_DUE))

    def test_an_interrupted_rebuild_goes_on_where_it_was(self):
        everything = sum(len(list(self.rag.records.iter_docs(account, kind))) for account in (fx.ACCOUNT, fx.OTHER) for kind in ACCOUNT_KINDS)
        put, written = self.index.put, []

        def cut_off_after_ten(doc):
            if len(written) == 10:
                raise KeyboardInterrupt
            put(doc)
            written.append(doc.key)

        with mock.patch.object(self.index, "put", cut_off_after_ten), self.assertRaises(KeyboardInterrupt):
            self.settle()
        self.restart()
        with mock.patch.object(self.index, "put", side_effect=self.index.put) as rest:
            self.settle()
        self.assertEqual(rest.call_count, everything - 10)
        self.send_folder()
        self.assert_all_found()

    def test_an_account_whose_vectors_a_vendor_made_starts_on_the_local_model_and_calls_no_vendor(self):
        self.assertIn(VENDOR_MODEL, INDEX.read_text())
        host = mock.Mock()
        with no_network(), mock.patch.object(hostclient, "_host", host), mock.patch("httpx.Client.send") as sent:
            self.settle()
        self.assertEqual((host.mock_calls, sent.mock_calls), ([], []))
        spec = self.rag.spec(GRANITE)
        self.assertEqual((self.index.models.of(fx.OTHER), self.index.waiting_in_all()), (GRANITE, 0))
        self.assertEqual(self.rag.vectors.count(fx.OTHER, spec), 1)
        self.assertEqual({r[0] for r in self.database.conn().execute("SELECT model FROM rag_vector_stamps")}, {GRANITE})


class NewInstallTest(SearchCase):
    def test_a_new_file_has_nothing_of_the_earlier_index(self):
        self.assertIsNone(self.database.meta(db.ERASE_DUE))
        names = {r[0] for r in self.database.conn().execute("SELECT name FROM sqlite_master")}
        self.assertNotIn("vector_collections", names)


if __name__ == "__main__":
    unittest.main()
