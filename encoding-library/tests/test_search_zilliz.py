"""The hybrid search over production's cloud collections, which record no
scope: the text index says which conversations are chats, and a search with
too few of them in front asks once more, wider. A store that filters exactly
is never asked twice.

Over the fake client, and over the Milvus server RAG_TEST_MILVUS_URI names.
"""
import importlib.util
import os
import shutil
import sys
import tempfile
import unittest
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from conformance.fake_milvus import FakeMilvus  # noqa: E402
from conformance.fake_s3vectors import FakeS3Vectors  # noqa: E402
from encoding_library.adapters.memory import HashVendor, MemoryText, MemoryVectors  # noqa: E402
from encoding_library.adapters.s3vectors import S3Vectors  # noqa: E402
from encoding_library.adapters.sqlite_db import Database  # noqa: E402
from encoding_library.adapters.sqlite_vectors import SqliteVectors  # noqa: E402
from encoding_library.adapters.zilliz import DEFAULT_KINDS, ZillizVectors, collection_name  # noqa: E402
from encoding_library.core import (  # noqa: E402
    Doc, EmbedTarget, ModelSpec, Rag, RagConfig, StaticRegistry, VectorRow, embed_everything,
)
from encoding_library.core import metrics  # noqa: E402
from encoding_library.core.search.hybrid import WIDER_TIMES  # noqa: E402
from encoding_library.core.types import MATCH_BOTH, MATCH_KEYWORD, MATCH_SEMANTIC, MODE_HYBRID, Chunk  # noqa: E402

HAS_PYMILVUS = importlib.util.find_spec("pymilvus") is not None
MILVUS_URI = os.environ.get("RAG_TEST_MILVUS_URI")

ME, OTHER = "CU-SEARCH-ME", "CU-SEARCH-OTHER"
QUERY = "blood pressure plan"
# Shares one word of three with the query: found by meaning, never by words (the search policy wants every word).
CHAT_TEXT = "pressure cooker"
# Under the floor: these words share no bucket of HashVendor's with the query's.
UNRELATED = "marble lantern"


class _ScopedSearch:
    def connect(self):
        raise NotImplementedError

    def setUp(self):
        super().setUp()
        self.client = self.connect()
        self.spec = ModelSpec(id="hash/small", vendor="hash", name=f"scoped-{uuid.uuid4().hex[:10]}", dims=64, max_tokens=512,
                              floor=0.1)
        self.addCleanup(self._drop)
        self.text = MemoryText()
        self.vectors = ZillizVectors(lambda partition: self.client, consistency_level="Strong")
        self.vendor = HashVendor()
        self.rag = Rag(RagConfig(), text=self.text, vectors=self.vectors, vendors={"hash": self.vendor},
                       registry=StaticRegistry([self.spec]), may_embed=embed_everything)

    def _drop(self):
        for name in self.client.list_collections():
            if name.endswith(self.spec.name.replace("-", "_")):
                self.client.drop_collection(name)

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
        rows = self.client.query(collection_name=collection_name(DEFAULT_KINDS["conversation"], self.spec.name),
                                 filter=f'customer_id == "{ME}"', output_fields=["*"], consistency_level="Strong", limit=10)
        self.assertEqual([("scope" in row) for row in rows], [False, False])

    def test_a_chat_behind_sixty_nearer_builds_is_still_found(self):
        self.write(self.exchange("chat", CHAT_TEXT, "chat"), *self.builds(60))
        query = HashVendor().embed([QUERY], spec=self.spec, key=None).vectors[0]
        nearest = self.vectors.search(ME, self.spec, query, top_k=61)
        self.assertEqual(nearest[-1].ref.key, "chat")
        result = self.search(scopes=["chat"])
        self.assertEqual([(i.key, i.match) for i in result.items], [("chat", MATCH_SEMANTIC)])

    def asked(self):
        """The (top_k, kinds, keys) of every search of the store from here on."""
        asked = []
        real = self.rag.vectors.search

        def search(partitions, spec, vector, **options):
            asked.append((options["top_k"], options["kinds"], options.get("keys")))
            return real(partitions, spec, vector, **options)

        self.rag.vectors = type("Counting", (), {"search": staticmethod(search)})()
        return asked

    def test_a_chat_behind_a_thousand_nearer_builds_is_found_by_one_wider_search(self):
        self.write(self.exchange("chat", CHAT_TEXT, "chat"), *self.builds(1000))
        asked = self.asked()
        result = self.search(scopes=["chat"])
        self.assertEqual([(i.key, i.match) for i in result.items], [("chat", MATCH_SEMANTIC)])
        self.assertEqual(asked, [(50, None, None), (50 * WIDER_TIMES, ["conversation"], None)])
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

    def test_the_text_index_is_read_until_there_are_enough_candidates_and_no_further(self):
        self.write(*self.builds(140), self.exchange("chat", CHAT_TEXT, "chat"))
        asked = []
        real = self.text.get
        self.text.get = lambda refs: asked.append(len(refs)) or real(refs)
        targets = {ME: EmbedTarget(self.spec.id)}
        for scopes, reads, found in ((["build"], [50], 50), (["chat"], [50, 91], 1), (None, [50], 50)):
            asked.clear()
            # No chunk holds every word, so the vector leg alone answers.
            result = self.rag.search([ME], QUERY + " zebra", scopes=scopes, targets=targets, top_n=500)
            self.assertEqual((asked, len(result.items)), (reads, found), scopes)
        self.write(*self.builds(1000))
        asked.clear()
        self.rag.search([ME], QUERY + " zebra", scopes=["chat"], targets=targets, top_n=500)
        self.assertEqual(asked, [50, 100, 50, 400, 401])
        self.write(*[self.exchange(f"near-{n:02d}", QUERY, "chat") for n in range(20)])
        asked.clear()
        result = self.rag.search([ME], QUERY + " zebra", scopes=["build"], targets=targets, top_n=500)
        self.assertEqual((asked, len(result.items)), ([50, 100], 50))

    def test_it_is_asked_once_more_only_when_there_may_be_more(self):
        self.write(self.exchange("chat", CHAT_TEXT, "chat"), *self.builds(120))
        once = [(50, None, None)]
        for options, expected in (({}, once), ({"parents": ["conv-chat"]}, once), ({"scopes": ["build"]}, once),
                                  ({"scopes": ["chat"]}, [*once, (1000, ["conversation"], None)])):
            asked = self.asked()
            self.search(**options)
            self.assertEqual(asked, expected, options)

    def test_a_store_that_gave_all_it_has_is_not_asked_again(self):
        self.write(self.exchange("chat", CHAT_TEXT, "chat"), *self.builds(30))
        asked = self.asked()
        self.assertEqual([i.key for i in self.search(scopes=["chat"]).items], ["chat"])
        self.assertEqual(len(asked), 1)

    def test_the_wider_answer_joins_the_first_and_is_held_to_the_floor_and_the_grants(self):
        self.write(self.exchange("near", QUERY, "chat"), self.exchange("chat", CHAT_TEXT, "chat"), *self.builds(300),
                   self.exchange("under-the-floor", UNRELATED, "chat"), self.exchange("private", CHAT_TEXT, "chat", OTHER))
        real = self.vectors.search

        def leaky(partition, spec, vector, *, top_k, **filters):
            """Answers the wider search with another customer's chunk too."""
            found = real(partition, spec, vector, top_k=top_k, **filters)
            return found + (real(OTHER, spec, vector, top_k=5) if top_k > 50 else [])

        self.vectors.search = leaky
        self.assertEqual([(i.partition, i.key, i.match) for i in self.search(scopes=["chat"]).items],
                         [(ME, "near", MATCH_BOTH), (ME, "chat", MATCH_SEMANTIC)])

    def test_it_is_not_asked_again_past_the_floor(self):
        far = [self.exchange(f"far-{n:03d}", f"{UNRELATED} {n}", "build") for n in range(200)]
        self.write(self.exchange("chat", CHAT_TEXT, "chat"), *self.builds(60), *far)
        asked = self.asked()
        self.assertEqual([i.key for i in self.search(scopes=["chat"]).items], ["chat"])
        self.assertEqual(len(asked), 1)

    def test_each_kind_is_judged_on_its_own(self):
        """A few parts that end under the floor say nothing of the conversations; memories have no scope to look for."""
        self.write(self.exchange("chat", CHAT_TEXT, "chat"), *self.builds(400),
                   *[Doc(ME, "part", f"part-{n}", f"{UNRELATED} {n}") for n in range(5)],
                   *[Doc(ME, "memory", f"MEM#{n}", f"blood pressure plan {n}") for n in range(300)])
        asked = self.asked()
        self.assertEqual([i.key for i in self.search(scopes=["chat"]).items], ["chat"])
        self.assertEqual(asked, [(50, None, None), (1000, ["conversation"], None)])

    def test_the_wider_search_stays_within_what_was_granted(self):
        """The searcher's own items, of which only some were asked for."""
        mine = [self.exchange(f"build-{n:03d}", f"blood pressure plan {n}", "build") for n in range(300)]
        self.write(self.exchange("chat", CHAT_TEXT, "chat"), self.exchange("not-asked-for", QUERY, "chat"), *mine)
        named = ["chat", *(doc.key for doc in mine)]
        asked = self.asked()
        found = self.rag.search([], QUERY, grants={ME: [("conversation", key) for key in named]}, scopes=["chat"],
                                targets={ME: EmbedTarget(self.spec.id)}, searcher=ME)
        self.assertEqual([(i.partition, i.key) for i in found.items], [(ME, "chat")])
        self.assertEqual(asked, [(50, ["conversation"], sorted(named)), (1000, ["conversation"], sorted(named))])

    def test_a_wider_search_that_fails_leaves_what_was_found(self):
        self.write(self.exchange("near", QUERY, "chat"), self.exchange("chat", CHAT_TEXT, "chat"), *self.builds(300))
        sink = metrics.MemorySink()
        metrics.set_sink(sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        real = self.vectors.search

        def search(partition, spec, vector, *, top_k, **filters):
            if top_k > 50:
                raise RuntimeError("private words")
            return real(partition, spec, vector, top_k=top_k, **filters)

        self.vectors.search = search
        with self.assertLogs("encoding_library.core.search.hybrid", level="WARNING") as logs:
            result = self.search(scopes=["chat"])
        self.assertEqual(([i.key for i in result.items], result.part_failed), (["near"], True))
        self.assertNotIn("private", "".join(logs.output))
        self.assertEqual(sink.total(metrics.ADAPTER_ERRORS, adapter="search", operation="vector_search_wider"), 1)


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


@unittest.skipUnless(HAS_PYMILVUS and MILVUS_URI, "RAG_TEST_MILVUS_URI names no Milvus server")
class ScopedSearchMilvusServerTest(_ScopedSearch, unittest.TestCase):
    def connect(self):
        from pymilvus import MilvusClient

        client = MilvusClient(uri=MILVUS_URI, token=os.environ.get("RAG_TEST_MILVUS_TOKEN", ""))
        self.addCleanup(client.close)
        return client


if __name__ == "__main__":
    unittest.main()
