"""The hybrid search over the Zilliz collections: every filter holds in the
store, so one search answers, however many nearer items of another
conversation space, conversation or kind there are.

Over the fake client, and over the Milvus server RAG_TEST_MILVUS_URI names.
"""
import importlib.util
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from conformance import database_on_milvus  # noqa: E402
from conformance.fake_milvus import FakeMilvus  # noqa: E402
from conformance.fake_s3vectors import FakeS3Vectors  # noqa: E402
from encoding_library.adapters.memory import HashVendor, MemoryText, MemoryVectors  # noqa: E402
from encoding_library.adapters.s3vectors import S3Vectors  # noqa: E402
from encoding_library.adapters.sqlite_db import Database  # noqa: E402
from encoding_library.adapters.sqlite_vectors import SqliteVectors  # noqa: E402
from encoding_library.adapters.zilliz import ZillizVectors  # noqa: E402
from encoding_library.core import (  # noqa: E402
    Doc, EmbedTarget, ModelSpec, Rag, RagConfig, StaticRegistry, VectorRow, embed_everything,
)
from encoding_library.core.types import MATCH_BOTH, MATCH_KEYWORD, MATCH_SEMANTIC, MODE_HYBRID, Chunk  # noqa: E402

HAS_PYMILVUS = importlib.util.find_spec("pymilvus") is not None

ME, OTHER = "CU-SEARCH-ME", "CU-SEARCH-OTHER"
QUERY = "blood pressure plan"
# Shares one word of three with the query: found by meaning, never by words (the search policy wants every word).
CHAT_TEXT = "pressure cooker"


class _ScopedSearch:
    def connect(self):
        raise NotImplementedError

    def setUp(self):
        super().setUp()
        self.client = self.connect()
        self.spec = ModelSpec(id="hash/small", vendor="hash", name="small", dims=64, max_tokens=512,
                              floor=0.1)
        self.text = MemoryText()
        self.vectors = ZillizVectors(lambda partition: self.client, consistency_level="Strong")
        self.vendor = HashVendor()
        self.rag = Rag(RagConfig(), text=self.text, vectors=self.vectors, vendors={"hash": self.vendor},
                       registry=StaticRegistry([self.spec]), may_embed=embed_everything)

    def write(self, *docs):
        by_target = {}
        for doc in docs:
            self.text.put(doc, [Chunk(0, doc.text)])
            vector = HashVendor().embed([doc.text], spec=self.spec, key=None).vectors[0]
            by_target.setdefault((doc.partition, doc.kind), []).append(
                VectorRow(doc.key, 0, vector, text=doc.text, scope=doc.scope, parent=doc.parent))
        for (partition, kind), rows in by_target.items():
            self.vectors.upsert(partition, kind, self.spec, rows)

    def exchange(self, key, text, scope, partition=ME):
        return Doc(partition, "conversation", key, text, scope=scope, parent=f"conv-{key}")

    def builds(self, count):
        return [self.exchange(f"build-{n:03d}", f"blood pressure plan {n}", "build") for n in range(count)]

    def search(self, query=QUERY, **options):
        result = self.rag.search([ME], query, targets={ME: EmbedTarget(self.spec.id)}, **options)
        self.assertEqual(result.mode, MODE_HYBRID)
        return result

    def test_a_scoped_search_finds_a_chat_by_meaning_and_no_build_one(self):
        self.write(self.exchange("chat", CHAT_TEXT, "chat"), self.exchange("build", "pressure valve", "build"))
        (item,) = self.search(scopes=["chat"]).items
        self.assertEqual((item.key, item.match), ("chat", MATCH_SEMANTIC))
        self.assertEqual([i.key for i in self.search(scopes=["build"]).items], ["build"])
        self.assertEqual({i.key for i in self.search().items}, {"chat", "build"})

    def asked(self):
        """The (top_k, kinds, keys) of every search of the store from here on."""
        asked = []
        real = self.rag.vectors.search

        def search(partitions, spec, vector, **options):
            asked.append((options["top_k"], options["kinds"], options.get("keys")))
            return real(partitions, spec, vector, **options)

        self.rag.vectors = type("Counting", (), {"search": staticmethod(search)})()
        return asked

    def test_a_chat_behind_a_thousand_nearer_builds_is_found_by_the_one_search(self):
        self.write(self.exchange("chat", CHAT_TEXT, "chat"), *self.builds(1000))
        asked = self.asked()
        result = self.search(scopes=["chat"])
        self.assertEqual([(i.key, i.match) for i in result.items], [("chat", MATCH_SEMANTIC)])
        self.assertEqual(asked, [(50, None, None)])
        self.assertEqual(len(self.vendor.calls), 1)

    def test_a_scoped_search_keeps_out_other_customers_and_items_not_granted(self):
        self.write(self.exchange("chat", CHAT_TEXT, "chat"), self.exchange("theirs", CHAT_TEXT, "chat", OTHER),
                   self.exchange("shared", CHAT_TEXT, "chat", OTHER), self.exchange("shared-build", CHAT_TEXT, "build", OTHER))
        self.assertEqual({(i.partition, i.key) for i in self.search(scopes=["chat"]).items}, {(ME, "chat")})
        grants = {OTHER: [("conversation", "shared"), ("conversation", "shared-build")]}
        self.assertEqual({(i.partition, i.key, i.match) for i in self.search(CHAT_TEXT, scopes=["chat"], grants=grants).items},
                         {(ME, "chat", MATCH_BOTH), (OTHER, "shared", MATCH_KEYWORD)})

    def test_a_search_in_one_conversation_finds_nothing_of_the_kinds_without_a_parent(self):
        self.write(self.exchange("chat", CHAT_TEXT, "chat"), self.exchange("other", CHAT_TEXT, "chat"),
                   Doc(ME, "memory", "MEM#1", CHAT_TEXT))
        self.assertEqual([i.key for i in self.search(parents=["conv-chat"]).items], ["chat"])
        self.assertEqual({i.key for i in self.search().items}, {"chat", "other", "MEM#1"})


@unittest.skipUnless(HAS_PYMILVUS, "pymilvus is not installed")
class ScopedSearchFakeTest(_ScopedSearch, unittest.TestCase):
    def connect(self):
        return FakeMilvus()

    def test_the_text_index_is_read_for_the_candidates_and_no_further(self):
        self.write(*self.builds(140), self.exchange("chat", CHAT_TEXT, "chat"))
        asked = []
        real = self.text.get
        self.text.get = lambda refs: asked.append(len(refs)) or real(refs)
        targets = {ME: EmbedTarget(self.spec.id)}
        for scopes, reads, found in ((["build"], [50], 50), (["chat"], [1], 1), (None, [50], 50)):
            asked.clear()
            # No chunk holds every word, so the vector leg alone answers.
            result = self.rag.search([ME], QUERY + " zebra", scopes=scopes, targets=targets, top_n=500)
            self.assertEqual((asked, len(result.items)), (reads, found), scopes)

    def test_the_store_is_asked_once_whatever_is_filtered_on(self):
        self.write(self.exchange("chat", CHAT_TEXT, "chat"), *self.builds(120),
                   *[Doc(ME, "memory", f"MEM#{n}", f"blood pressure plan {n}") for n in range(60)])
        for options in ({}, {"parents": ["conv-chat"]}, {"scopes": ["build"]}, {"scopes": ["chat"]},
                        {"scopes": ["chat"], "kinds": ["memory"]}):
            asked = self.asked()
            self.search(**options)
            self.assertEqual(asked, [(50, options.get("kinds"), None)], options)

    def test_a_search_stays_within_what_was_granted(self):
        """The searcher's own items, of which only some were asked for."""
        mine = [self.exchange(f"build-{n:03d}", f"blood pressure plan {n}", "build") for n in range(300)]
        self.write(self.exchange("chat", CHAT_TEXT, "chat"), self.exchange("not-asked-for", QUERY, "chat"), *mine)
        named = ["chat", *(doc.key for doc in mine)]
        asked = self.asked()
        found = self.rag.search([], QUERY, grants={ME: [("conversation", key) for key in named]}, scopes=["chat"],
                                targets={ME: EmbedTarget(self.spec.id)}, searcher=ME)
        self.assertEqual([(i.partition, i.key) for i in found.items], [(ME, "chat")])
        self.assertEqual(asked, [(50, ["conversation"], sorted(named))])


class OthersClustersTest(unittest.TestCase):
    """The clusters of customers who shared an item: whatever state they are in, a search does not notice."""

    def setUp(self):
        self.spec = ModelSpec(id="hash/small", vendor="hash", name="small", dims=64, max_tokens=512, floor=0.1)
        self.mine, self.opened = FakeMilvus(), []
        self.text = MemoryText()
        self.vendor = HashVendor()

    def cluster_of(self, partition):
        self.opened.append(partition)
        if partition == ME:
            return self.mine
        raise AssertionError("the cluster of another customer was opened")

    def write(self, partition, key, text):
        self.text.put(Doc(partition, "part", key, text), [Chunk(0, text)])
        if partition == ME:
            ZillizVectors(lambda _: self.mine).upsert(
                ME, "part", self.spec, [VectorRow(key, 0, HashVendor().embed([text], spec=self.spec, key=None).vectors[0])])

    def search(self, query, grants, **options):
        rag = Rag(RagConfig(), text=self.text, vectors=ZillizVectors(self.cluster_of), vendors={"hash": self.vendor},
                  registry=StaticRegistry([self.spec]), may_embed=embed_everything)
        return rag.search([ME], query, grants=grants, targets={ME: EmbedTarget(self.spec.id)},
                          earlier=lambda partition, spec: EmbedTarget(spec.id), **options)

    def test_no_cluster_of_a_customer_who_shared_something_is_opened(self):
        self.write(ME, "mine", QUERY)
        grants = {}
        for n in range(200):
            self.write(f"CU-SHARER-{n}", f"shared-{n}", QUERY)
            grants[f"CU-SHARER-{n}"] = [("part", f"shared-{n}")]
        result = self.search(QUERY, grants, top_n=300)
        self.assertEqual({(i.partition, i.key) for i in result.items if i.partition == ME}, {(ME, "mine")})
        self.assertEqual({i.match for i in result.items if i.partition != ME}, {MATCH_KEYWORD})
        self.assertGreater(len(result.items), 1)
        self.assertEqual((set(self.opened), result.part_failed, len(self.vendor.calls)), ({ME}, False, 1))

    def test_nothing_found_is_nothing_found_whoever_shared_something(self):
        self.write(ME, "mine", QUERY)
        self.write(OTHER, "shared", QUERY)
        result = self.search("marble", {OTHER: [("part", "shared")]})
        self.assertEqual((result.items, result.mode, result.part_failed), ([], MODE_HYBRID, False))
        self.assertEqual(set(self.opened), {ME})


class ExactStoreTest(unittest.TestCase):
    """A store that applies every filter is asked once, whatever the text index drops of its answer."""

    def stores(self):
        yield MemoryVectors()
        if importlib.util.find_spec("numpy") is not None:
            folder = tempfile.mkdtemp(prefix="rag-exact-")
            self.addCleanup(shutil.rmtree, folder, ignore_errors=True)
            db = Database(os.path.join(folder, "rag.db"))
            self.addCleanup(db.close)
            yield SqliteVectors(db)
        yield S3Vectors("test-bucket", client=FakeS3Vectors(page_size=1000))
        if HAS_PYMILVUS:
            client = FakeMilvus()
            yield ZillizVectors(lambda partition: client)

    def test_it_is_never_asked_twice(self):
        spec = ModelSpec(id="hash/small", vendor="hash", name="small", dims=64, max_tokens=512, floor=0.1)
        docs = [Doc(ME, "conversation", f"{scope}-{n:03d}", f"blood pressure plan {n}", scope=scope, parent=f"conv-{n % 2}")
                for scope in ("chat", "build") for n in range(150)]
        for vectors in self.stores():
            text = MemoryText()
            vectors.upsert(ME, "conversation", spec, [
                VectorRow(d.key, 0, HashVendor().embed([d.text], spec=spec, key=None).vectors[0], scope=d.scope,
                          parent=d.parent) for d in docs])
            # The text index holds three of them: every other vector is stale, and the leg comes out short.
            for doc in (docs[0], docs[1], docs[150]):
                text.put(doc, [Chunk(0, doc.text)])
            rag = Rag(RagConfig(), text=text, vectors=vectors, vendors={"hash": HashVendor()},
                      registry=StaticRegistry([spec]), may_embed=embed_everything)
            real, asked = vectors.search, []
            vectors.search = lambda *args, **options: asked.append(options["top_k"]) or real(*args, **options)
            for options in ({}, {"scopes": ["chat"]}, {"parents": ["conv-0"]}, {"scopes": ["build"], "parents": ["conv-1"]},
                            {"scopes": ["chat"], "kinds": ["conversation"]}):
                with self.subTest(store=type(vectors).__name__, **options):
                    asked.clear()
                    result = rag.search([ME], QUERY, targets={ME: EmbedTarget(spec.id)}, **options)
                    self.assertEqual((result.mode, asked), (MODE_HYBRID, [50]))


@unittest.skipUnless(HAS_PYMILVUS and database_on_milvus.URI, database_on_milvus.SKIP_REASON)
class ScopedSearchMilvusServerTest(_ScopedSearch, unittest.TestCase):
    def connect(self):
        database = database_on_milvus.MilvusDatabase()
        self.addCleanup(database.close)
        return database.client


if __name__ == "__main__":
    unittest.main()
