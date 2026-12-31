"""encoding_library over the engine's own file (hosts/mac/rag.py): what is
saved is found, by words at once and by meaning once it is embedded, only by
its account, and without a connection. The granite cases need
ENGINE_TEST_MODELS_DIR."""
import os
import shutil
import tempfile
import unittest
from unittest import mock

from encoding_library.adapters.memory import HashVendor
from encoding_library.adapters.onnx_vendor import OnnxVendor
from encoding_library.core.chunk import recursive
from encoding_library.core.config import MODE_BATCH
from encoding_library.core.registry import ChunkParams, StaticRegistry, UnknownModel
from encoding_library.core.types import Doc, EmbedTarget
from hosts.mac import db, rag
from hosts.mac.storage import SqliteStorage
from hosts.mac.tests.harness import MODELS_DIR
from hosts.mac.tests.search_case import MODEL, no_network

TARGET = EmbedTarget(rag.GRANITE)


class _File(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="rag")
        self.addCleanup(shutil.rmtree, self.dir, True)
        path = os.path.join(self.dir, "engine.sqlite")
        db.migrate(path)
        self.database = db.Database(path)
        self.addCleanup(self.database.close)
        self.store = SqliteStorage(self.database)
        self.rag = rag.open_rag(self.database, None, vendors={OnnxVendor.name: HashVendor()}, registry=StaticRegistry([MODEL]))

    def memory(self, account, key, text, version=1):
        self.store.put_item(account, "CustomerMemory", {"memoryId": key, "text": text, "version": version})
        return self.rag.ingest(self.rag.records.load(account, "memory", key), target=TARGET)

    def found(self, query, account, *, target=TARGET, **kw):
        result = self.rag.search([account], query, targets={account: target} if target else {}, **kw)
        return [item.key for item in result.items], result.mode


class WiringTest(_File):
    def test_a_save_is_found_by_words_and_by_meaning_once_the_pass_ran(self):
        report = self.memory("cust-1", "MEM#1", "Prefers window seats")
        self.assertTrue(report.queued and not report.embedded, "no save waits for the model")
        self.assertEqual(self.found("window", "cust-1", target=None), (["MEM#1"], "keyword_only"))
        done = self.rag.embed_pending(targets=lambda partition: TARGET, mode=MODE_BATCH)
        self.assertEqual((done.items, self.rag.pending.counts()), (1, {}))
        self.assertEqual(self.found("window seats", "cust-1"), (["MEM#1"], "hybrid"))

    def test_another_account_finds_nothing(self):
        self.memory("cust-1", "MEM#1", "Prefers window seats")
        self.rag.embed_pending(targets=lambda partition: TARGET, mode=MODE_BATCH)
        self.assertEqual(self.found("window seats", "cust-2")[0], [])
        self.assertIsNone(self.rag.records.load("cust-2", "memory", "MEM#1"))

    def test_an_item_whose_row_is_gone_leaves_with_its_next_save(self):
        self.memory("cust-1", "MEM#1", "Prefers window seats")
        doc = self.rag.records.load("cust-1", "memory", "MEM#1")
        self.store.delete_item("cust-1", "CustomerMemory", {"memoryId": "MEM#1"})
        self.assertTrue(self.rag.ingest(doc, target=TARGET).deleted)
        self.assertEqual(self.found("window", "cust-1")[0], [])

    def test_the_agents_folder_needs_no_row(self):
        self.rag.ingest(Doc(rag.AGENT_DATA, "note", "a.md", "The blog is deployed by a tag", 1), target=TARGET)
        self.assertEqual(self.found("deployed", rag.AGENT_DATA)[0], ["a.md"])

    def test_the_chunker_needs_no_network(self):
        recursive.forget_encodings()
        self.addCleanup(recursive.forget_encodings)
        with no_network(), mock.patch.dict(os.environ, {"TIKTOKEN_CACHE_DIR": self.dir}):
            chunks = recursive.chunk("A line of words.\n\n" * 600, ChunkParams(), cache_dir=rag.settings(None).tiktoken_cache_dir)
        self.assertGreater(len(chunks), 1)

    def test_an_accounts_vendor_counts_tokens_with_the_packages_table(self):
        recursive.forget_encodings()
        self.addCleanup(recursive.forget_encodings)
        library = rag.open_rag(self.database, None)
        with no_network(), mock.patch("tiktoken.get_encoding", side_effect=AssertionError("a download")):
            for name in ("voyage", "openai"):
                with self.subTest(vendor=name):
                    self.assertLess(library.vendors[name]._tokens("word " * 1000), 1500)

    def test_the_engines_own_variables_set_the_librarys_numbers(self):
        with mock.patch.dict(os.environ, {"RAG_EMBED_PASS_CHUNKS": "7", "EMBED_BATCH": "2", "RAG_RRF_K": "30"}):
            config = rag.settings("/models")
        self.assertEqual((config.embed_pass_chunks, config.local_batch, config.rrf_k, config.default_mode, config.models_dir),
                         (7, 2, 30, MODE_BATCH, "/models"))

    def test_a_model_that_is_downloaded_later_is_found(self):
        models = rag.InstalledModels([os.path.join(self.dir, "models")])
        with self.assertRaises(UnknownModel):
            models.spec("tiny")
        os.makedirs(os.path.join(self.dir, "models", "tiny"))
        with open(os.path.join(self.dir, "models", "tiny", "manifest.json"), "w") as f:
            f.write('{"id": "tiny", "dims": 8, "maxTokens": 512}')
        self.assertEqual(models.spec("tiny").dims, 8)


@unittest.skipUnless(MODELS_DIR, "ENGINE_TEST_MODELS_DIR names no model folder")
class GraniteTest(_File):
    def test_the_bundled_model_finds_by_meaning_offline(self):
        self.rag = rag.open_rag(self.database, MODELS_DIR)
        self.memory("cust-1", "MEM#1", "Is allergic to peanuts")
        self.memory("cust-1", "MEM#2", "Writes Python at work")
        with no_network():
            self.assertEqual(self.rag.embed_pending(targets=lambda partition: TARGET, mode=MODE_BATCH).items, 2)
            keys, mode = self.found("which programming language do they use", "cust-1")
        self.assertEqual((keys[0], mode), ("MEM#2", "hybrid"))


if __name__ == "__main__":
    unittest.main()
