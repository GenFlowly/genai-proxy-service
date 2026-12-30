"""The VectorIndex conformance suite over every adapter, and the adapters beside each other.

ZillizVectors runs over the in-memory fake client always, and over a Milvus
server when RAG_TEST_MILVUS_URI names one (RAG_TEST_MILVUS_TOKEN when it
needs a token). Milvus Lite is no stand-in: it keeps one row per id across
partition keys and drops the collection description.
"""
import importlib.util
import os
import random
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

from conformance import database_on_milvus  # noqa: E402
from conformance.fake_milvus import FakeMilvus  # noqa: E402
from conformance.fake_s3vectors import FakeS3Vectors  # noqa: E402
from conformance.vector_index import VectorIndexConformance, random_unit_vectors  # noqa: E402
from encoding_library.adapters import zilliz, zilliz_requests  # noqa: E402
from encoding_library.adapters.memory import MemoryVectors  # noqa: E402
from encoding_library.adapters.s3vectors import S3Vectors  # noqa: E402
from encoding_library.adapters.sqlite_db import Database  # noqa: E402
from encoding_library.adapters.sqlite_vectors import SqliteVectors  # noqa: E402
from encoding_library.adapters.zilliz import ZillizVectors  # noqa: E402
from encoding_library.core.registry import ModelSpec  # noqa: E402
from encoding_library.core.types import VectorRow  # noqa: E402

HAS_NUMPY = importlib.util.find_spec("numpy") is not None
HAS_PYMILVUS = importlib.util.find_spec("pymilvus") is not None


class MemoryVectorsConformanceTest(VectorIndexConformance, unittest.TestCase):
    adapter = MemoryVectors

    def make(self):
        return MemoryVectors()


@unittest.skipUnless(HAS_NUMPY, "numpy is not installed")
class SqliteVectorsConformanceTest(VectorIndexConformance, unittest.TestCase):
    ADAPTER = "sqlite_vectors"
    adapter = SqliteVectors
    KEEPS_TEXT = False

    def make(self):
        folder = tempfile.mkdtemp(prefix="rag-vectors-")
        self.addCleanup(shutil.rmtree, folder, ignore_errors=True)
        db = Database(os.path.join(folder, "rag.db"))
        self.addCleanup(db.close)
        return SqliteVectors(db)


@unittest.skipUnless(HAS_PYMILVUS, "pymilvus is not installed")
class ZillizFakeConformanceTest(VectorIndexConformance, unittest.TestCase):
    """Every partition on one cluster, as on a platform cluster."""
    ADAPTER = "zilliz"
    adapter, stand_in = ZillizVectors, "a fake Milvus client"

    def make(self):
        self.client = FakeMilvus()
        return ZillizVectors(lambda partition: self.client)


@unittest.skipUnless(HAS_PYMILVUS, "pymilvus is not installed")
class ZillizFullAnswerTest(unittest.TestCase):
    def test_keys_go_on_past_an_answer_cut_at_the_servers_limit_whatever_it_left_out(self):
        rng = random.Random(7)
        spec = ModelSpec(id="test/m", vendor="test", name="m", dims=2, max_tokens=512)
        rows = [VectorRow(f"ké{key}", n, [1.0, 0.0], parent=f"p{key % 3}") for key in range(40) for n in range(3)]
        for limit in (2, 3, 4, 7, 119, 120, 121):
            with self.subTest(limit=limit):
                client = FakeMilvus()
                index = ZillizVectors(lambda partition: client)
                index.upsert("P", "conversation", spec, rows)
                index.upsert("Q", "conversation", spec, [VectorRow("another", 0, [1.0, 0.0], parent="p1")])
                rng.shuffle(client.collections["rag_vectors_2"].rows)
                client.calls.clear()
                with mock.patch.object(zilliz_requests, "MAX_ROWS", limit):
                    self.assertEqual(index.keys("P", "conversation"), {row.key: row.parent for row in rows})
                    self.assertEqual(index.keys("P", "conversation", parent="p1"),
                                     {row.key: "p1" for row in rows if row.parent == "p1"})
                read = [call["filter"] for name, call in client.calls if name == "query"]
                self.assertTrue(read and all(sent.startswith('customer_id == "P"') for sent in read))

    def test_versions_go_on_past_an_answer_cut_at_the_servers_limit(self):
        index = ZillizVectors(lambda partition: client)
        client = FakeMilvus()
        spec = ModelSpec(id="test/m", vendor="test", name="m", dims=2, max_tokens=512)
        rows = [VectorRow(f"k{key}", n, [1.0, 0.0], version=key) for key in range(9) for n in range(3)]
        index.upsert("P", "part", spec, rows)
        with mock.patch.object(zilliz, "MAX_ROWS", 4):
            found = index.versions("P", spec, "part", [f"k{key}" for key in range(12)])
        self.assertEqual(found, {f"k{key}": key for key in range(9)})


@unittest.skipUnless(HAS_PYMILVUS, "pymilvus is not installed")
class ZillizOwnClustersConformanceTest(VectorIndexConformance, unittest.TestCase):
    """Every partition on its own cluster, as with a customer's own Zilliz."""
    ADAPTER = "zilliz"
    adapter, stand_in = ZillizVectors, "a fake Milvus client"

    def make(self):
        self.clients: dict[str, FakeMilvus] = {}
        return ZillizVectors(lambda partition: self.clients.setdefault(partition, FakeMilvus()))


@unittest.skipUnless(HAS_PYMILVUS, "pymilvus is not installed")
class ZillizTenantGuardConformanceTest(VectorIndexConformance, unittest.TestCase):
    """Through the platform cluster's tenant guard: it refuses any call the adapter does not scope to the partition."""
    ADAPTER = "zilliz"
    adapter, stand_in = ZillizVectors, "a fake Milvus client"

    def make(self):
        from encoding_library.utils.vector_db import TenantGuardedClient

        self.client = FakeMilvus()
        return ZillizVectors(lambda partition: TenantGuardedClient(self.client, partition, "cluster-test"))


@unittest.skipUnless(HAS_PYMILVUS and database_on_milvus.URI, database_on_milvus.SKIP_REASON)
class ZillizMilvusServerConformanceTest(VectorIndexConformance, unittest.TestCase):
    ADAPTER = "zilliz"
    adapter = ZillizVectors

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.database = database_on_milvus.MilvusDatabase()
        cls.addClassCleanup(cls.database.close)

    def make(self):
        self.addCleanup(self.database.empty)
        return ZillizVectors(lambda partition: self.database.client, consistency_level="Strong")


class S3VectorsConformanceTest(VectorIndexConformance, unittest.TestCase):
    """The stub over a fake S3 Vectors client: the port holds on a store that is not Milvus-shaped."""
    ADAPTER = "s3vectors"
    adapter, stand_in = S3Vectors, "a fake S3 Vectors client"
    KEEPS_TEXT = False

    def make(self):
        self.client = FakeS3Vectors()
        return S3Vectors("test-bucket", client=self.client)


CROSS_DIMS = 96
CROSS_COUNT = 2000
CROSS_QUERIES = 8


def _cross_spec(name: str) -> ModelSpec:
    return ModelSpec(id=f"test/{name}", vendor="test", name=name, dims=CROSS_DIMS, max_tokens=512, revision="r1")


def _top(index, spec, query, partition="CU-CROSS") -> list[tuple[str, int]]:
    return [(h.ref.key, h.ref.n) for h in index.search(partition, spec, query, top_k=10)]


@unittest.skipUnless(HAS_NUMPY, "numpy is not installed")
class CrossAdapterTest(unittest.TestCase):
    """The same seeded vectors in two adapters answer the same top 10."""

    @classmethod
    def setUpClass(cls):
        import numpy as np

        raw = random_unit_vectors(CROSS_COUNT + CROSS_QUERIES, CROSS_DIMS, seed=20261226)
        cls.raw, cls.queries = raw[:CROSS_COUNT], raw[CROSS_COUNT:]
        # What a float16 store keeps of them: with these, both adapters hold the same numbers.
        cls.halves = np.asarray(cls.raw, dtype=np.float16).astype(np.float64).tolist()

    def _rows(self, vectors):
        return [VectorRow(f"item-{i // 4:04d}", i % 4, vector) for i, vector in enumerate(vectors)]

    def _sqlite(self):
        folder = tempfile.mkdtemp(prefix="rag-vectors-")
        self.addCleanup(shutil.rmtree, folder, ignore_errors=True)
        db = Database(os.path.join(folder, "rag.db"))
        self.addCleanup(db.close)
        return SqliteVectors(db)

    def test_sqlite_answers_memorys_top_ten_exactly(self):
        spec = _cross_spec("cross")
        memory, sqlite = MemoryVectors(), self._sqlite()
        for index in (memory, sqlite):
            self.assertEqual(index.upsert("CU-CROSS", "memory", spec, self._rows(self.halves)), CROSS_COUNT)
        for query in self.queries:
            expected = memory.search("CU-CROSS", spec, query, top_k=10)
            found = sqlite.search("CU-CROSS", spec, query, top_k=10)
            self.assertEqual([h.ref for h in found], [h.ref for h in expected])
            for mine, theirs in zip(found, expected):
                self.assertAlmostEqual(mine.cosine, theirs.cosine, places=5)

    def test_sqlites_float16_storage_moves_a_cosine_by_less_than_a_thousandth(self):
        spec = _cross_spec("cross")
        memory, sqlite = MemoryVectors(), self._sqlite()
        memory.upsert("CU-CROSS", "memory", spec, self._rows(self.raw))
        sqlite.upsert("CU-CROSS", "memory", spec, self._rows(self.raw))
        for query in self.queries:
            exact = {h.ref: h.cosine for h in memory.search("CU-CROSS", spec, query, top_k=20)}
            found = sqlite.search("CU-CROSS", spec, query, top_k=10)
            self.assertGreaterEqual(len({h.ref for h in found} & set(list(exact)[:10])), 9)
            for hit in found:
                if hit.ref in exact:
                    self.assertLess(abs(hit.cosine - exact[hit.ref]), 1e-3)

    def _milvus(self, client, consistency):
        spec = _cross_spec("cross")
        index_there = ZillizVectors(lambda partition: client, consistency_level=consistency)
        memory = MemoryVectors()
        for index in (memory, index_there):
            self.assertEqual(index.upsert("CU-CROSS", "memory", spec, self._rows(self.raw)), CROSS_COUNT)
        self.assertEqual(index_there.count("CU-CROSS", spec), CROSS_COUNT)
        overlaps = []
        for query in self.queries:
            expected = memory.search("CU-CROSS", spec, query, top_k=10)
            found = index_there.search("CU-CROSS", spec, query, top_k=10)
            overlaps.append(len({h.ref for h in found} & {h.ref for h in expected}))
            cosines = {h.ref: h.cosine for h in expected}
            for hit in found:
                if hit.ref in cosines:
                    self.assertAlmostEqual(hit.cosine, cosines[hit.ref], places=4)
        self.assertGreaterEqual(min(overlaps), 9, overlaps)

    @unittest.skipUnless(HAS_PYMILVUS, "pymilvus is not installed")
    def test_the_fake_milvus_answers_memorys_top_ten(self):
        self._milvus(FakeMilvus(), None)

    @unittest.skipUnless(HAS_PYMILVUS and database_on_milvus.URI, database_on_milvus.SKIP_REASON)
    def test_a_milvus_server_answers_at_least_nine_of_memorys_top_ten(self):
        database = database_on_milvus.MilvusDatabase()
        self.addCleanup(database.close)
        self._milvus(database.client, "Strong")


if __name__ == "__main__":
    unittest.main()
