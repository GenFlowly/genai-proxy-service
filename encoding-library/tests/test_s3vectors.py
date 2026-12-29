"""S3Vectors, the stub: each port call's S3 Vectors API arguments, over a fake client."""
import json
import subprocess
import sys
import unittest
from dataclasses import replace
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from conformance.fake_s3vectors import FakeClientError, FakeS3Vectors  # noqa: E402
from encoding_library.adapters.s3vectors import MAX_DELETE, MAX_PUT, S3Vectors, parse_vector_key, vector_key  # noqa: E402
from encoding_library.core import metrics  # noqa: E402
from encoding_library.core.registry import ModelSpec  # noqa: E402
from encoding_library.core.types import VectorRow  # noqa: E402

BUCKET = "vectors-test"
P1, P2 = "CU-S3-A", "CU-S3-B"
SPEC = ModelSpec(id="voyage/voyage-4-large", vendor="voyage", name="voyage-4-large", dims=3, max_tokens=32000, revision="r1")


class NotEnabledTest(unittest.TestCase):
    def test_every_method_raises_before_anything_else_without_a_client(self):
        index = S3Vectors(BUCKET)
        for call in (lambda: index.upsert(P1, "memory", SPEC, [VectorRow("a", 0, [1.0, 0.0, 0.0])]),
                     lambda: index.upsert(P1, "memory", SPEC, []), lambda: index.delete(P1),
                     lambda: index.delete(P1, keys=["a"]), lambda: index.search([P1], SPEC, [1.0, 0.0, 0.0]),
                     lambda: index.search([], SPEC, [1.0]), lambda: index.count(P1, SPEC),
                     lambda: index.describe("memory", SPEC), lambda: index.texts([], SPEC)):
            with self.assertRaisesRegex(NotImplementedError, "^s3vectors is not enabled$"):
                call()

    def test_building_and_refusing_loads_no_aws_sdk(self):
        code = ("import sys\nfrom encoding_library.adapters.s3vectors import S3Vectors\n"
                "from encoding_library.core.registry import ModelSpec\n"
                "try:\n    S3Vectors('b').count('p', ModelSpec('m', 'v', 'm', 3, 9))\n"
                "except NotImplementedError:\n    pass\n"
                "print(sorted(m for m in sys.modules if m.split('.')[0] in ('boto3', 'botocore')))")
        done = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=60)
        self.assertEqual((done.stdout.strip(), done.returncode), ("[]", 0), done.stderr)


class MappingTest(unittest.TestCase):
    def setUp(self):
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        self.client = FakeS3Vectors()
        self.index = S3Vectors(BUCKET, client=self.client, index_prefix="rag-dev")
        self.name = self.index.index_name("memory", SPEC.id)

    def _calls(self, operation):
        return [arguments for name, arguments in self.client.calls if name == operation]

    def _write(self, partition=P1, key="a", chunks=1, **fields):
        return self.index.upsert(partition, "memory", SPEC, [VectorRow(key, n, [1.0, float(n), 0.0], **fields)
                                                           for n in range(chunks)])

    def test_an_index_is_named_by_prefix_kind_and_model(self):
        self.assertRegex(self.name, r"^rag-dev\.memory\.[0-9a-f]{16}$")
        self.assertNotEqual(self.name, self.index.index_name("memory", "voyage/voyage-4"))
        for bad in ("Note", "note.x", "", "note/x", "-note"):
            with self.assertRaises(ValueError):
                self.index.index_name(bad, SPEC.id)
        with self.assertRaises(ValueError):
            self.index.index_name("k" * 60, SPEC.id)
        with self.assertRaises(ValueError):
            S3Vectors(BUCKET, index_prefix="Rag Dev")

    def test_a_first_write_creates_the_index_with_its_model_and_chunking(self):
        self._write()
        self.assertEqual(self._calls("create_index"), [{
            "vectorBucketName": BUCKET, "indexName": self.name, "dataType": "float32", "dimension": 3,
            "distanceMetric": "cosine", "metadataConfiguration": {"nonFilterableMetadataKeys": ["meta"]},
            "tags": {"rag-model": SPEC.id, "rag-revision": "r1", "rag-splitter": "recursive/v1", "rag-size-tokens": "1000",
                     "rag-overlap-tokens": "200", "rag-encoder": "gpt2"}}])
        self._write(key="b")
        self.assertEqual(len(self._calls("create_index")), 1)

    def test_a_row_is_one_vector_under_its_partition_key_and_number(self):
        self._write(version=7, scope="s", parent="p", created_at="2026-12-01T10:00:00Z", text="never sent",
                    meta={"title": "T"})
        (sent,) = self._calls("put_vectors")
        self.assertEqual(sent, {"vectorBucketName": BUCKET, "indexName": self.name, "vectors": [{
            "key": '["CU-S3-A","a",0]', "data": {"float32": [1.0, 0.0, 0.0]},
            "metadata": {"partition": P1, "key": "a", "version": 7, "scope": "s", "parent": "p",
                         "created_at": "2026-12-01T10:00:00Z", "meta": '{"title": "T"}'}}]})
        self.assertNotIn("never sent", json.dumps(sent))

    def test_a_vector_key_reads_back_whatever_it_holds(self):
        for key in ('quote"d', "a,b]", "日本", "new\nline", "[1]"):
            self.assertEqual(parse_vector_key(vector_key(P1, key, 3)), (P1, key, 3))
        for foreign in ("plain", "[]", '["a","b"]', "[1,2,3]", '{"a":1}'):
            self.assertIsNone(parse_vector_key(foreign), foreign)

    def test_a_search_filters_on_the_partitions_scopes_and_parents(self):
        self._write()
        self.index.search([P1, P2, P1], SPEC, [1.0, 0.0, 0.0], kinds=["memory"], top_k=5)
        self.index.search([P1], SPEC, [1.0, 0.0, 0.0], scopes=["s"], parents=["p", "q"], top_k=5000)
        plain, filtered = self._calls("query_vectors")
        self.assertEqual(plain, {"vectorBucketName": BUCKET, "indexName": self.name,
                                 "queryVector": {"float32": [1.0, 0.0, 0.0]}, "topK": 5,
                                 "filter": {"partition": {"$in": [P1, P2]}}, "returnMetadata": True, "returnDistance": True})
        self.assertEqual(filtered["filter"], {"$and": [{"partition": {"$in": [P1]}}, {"scope": {"$in": ["s"]}},
                                                       {"parent": {"$in": ["p", "q"]}}]})
        self.assertEqual(filtered["topK"], 100)

    def test_many_keys_go_in_several_queries_each_within_the_partitions(self):
        self._write()
        index = S3Vectors(BUCKET, client=self.client, index_prefix="rag-dev", max_filter_keys=2)
        index.search([P1], SPEC, [1.0, 0.0, 0.0], keys=["a", "b", "a", "c"], parents=["p"])
        self.assertEqual([c["filter"] for c in self._calls("query_vectors")], [
            {"$and": [{"partition": {"$in": [P1]}}, {"parent": {"$in": ["p"]}}, {"key": {"$in": keys}}]}
            for keys in (["a", "b"], ["c"])])

    def test_a_hit_of_a_partition_not_asked_for_is_dropped(self):
        self._write(P2, key="theirs")
        self.client.query_vectors = lambda **arguments: {"vectors": [
            {"key": vector_key(P2, "theirs", 0), "distance": 0.0}, {"key": vector_key(P1, "mine", 0), "distance": 0.25}]}
        hits = self.index.search([P1], SPEC, [1.0, 0.0, 0.0])
        self.assertEqual([(h.ref.partition, h.ref.key, h.cosine) for h in hits], [(P1, "mine", 0.75)])

    def test_a_rewrite_removes_only_the_items_stale_chunks(self):
        self._write(chunks=3)
        self._write(key="b")
        self._write(P2, chunks=3)
        self.client.calls.clear()
        self._write(chunks=1)
        self.assertEqual(self._calls("delete_vectors"), [{"vectorBucketName": BUCKET, "indexName": self.name,
                                                          "keys": [vector_key(P1, "a", 1), vector_key(P1, "a", 2)]}])
        self.assertEqual((self.index.count(P1, SPEC), self.index.count(P2, SPEC)), (2, 3))

    def test_calls_are_cut_to_the_apis_sizes(self):
        rows = [VectorRow(f"k-{n:04d}", 0, [1.0, 0.0, 0.0]) for n in range(MAX_PUT + 1)]
        self.index = S3Vectors(BUCKET, client=FakeS3Vectors(page_size=1000))
        self.client = self.index._client
        self.assertEqual(self.index.upsert(P1, "memory", SPEC, rows), len(rows))
        self.assertEqual([len(c["vectors"]) for c in self._calls("put_vectors")], [MAX_PUT, 1])
        self.assertEqual(self.index.delete(P1), len(rows))
        self.assertEqual([len(c["keys"]) for c in self._calls("delete_vectors")], [MAX_DELETE, 1])

    def test_a_lost_creation_race_checks_the_winners_index(self):
        winner = S3Vectors(BUCKET, client=self.client, index_prefix="rag-dev")
        create = self.client.create_index

        def raced(**arguments):
            self.client.create_index = create
            winner.upsert(P2, "memory", replace(SPEC, revision="r0"), [VectorRow("w", 0, [1.0, 0.0, 0.0])])
            raise FakeClientError("ConflictException", "the index exists")

        self.client.create_index = raced
        self.assertEqual(self._write(), 1)
        self.assertEqual(self.sink.total(metrics.COLLECTION_PARAM_MISMATCH, adapter="s3vectors", code="revision"), 1)

    def test_an_error_that_is_not_a_missing_index_is_raised(self):
        def denied(**arguments):
            raise FakeClientError("AccessDeniedException", "denied")

        self.client.get_index = denied
        with self.assertRaises(FakeClientError):
            self._write()
        with self.assertRaises(FakeClientError):
            self.index.describe("memory", SPEC)
        self.assertEqual(self._calls("put_vectors"), [])


if __name__ == "__main__":
    unittest.main()
