"""What every VectorIndex adapter does, as adapters.memory.MemoryVectors does it.

A test class mixes VectorIndexConformance into unittest.TestCase and provides
make(). The kinds are ones every adapter can hold: KIND and OTHER_KIND are
plain, PARENT_KIND keeps a parent. Cosines are compared to COSINE_PLACES
(a store may keep float16 or float32 vectors).
"""
import math
from dataclasses import replace
from typing import Optional
from unittest import mock

from conformance.named import OverAnAdapter
from encoding_library.core import metrics
from encoding_library.core.index.vectors import CurrentText
from encoding_library.core.registry import ModelSpec
from encoding_library.core.types import ChunkRef, CollectionInfo, VectorRow

DIMS = 8


def vec(*values: float, dims: int = DIMS) -> list[float]:
    return [float(v) for v in values] + [0.0] * (dims - len(values))


class VectorIndexConformance(OverAnAdapter):
    P1 = "CU-CONF-A"
    P2 = "CU-CONF-B"
    KIND = "memory"
    OTHER_KIND = "instruction"
    PARENT_KIND = "conversation"
    COSINE_PLACES = 3
    # The adapter's name in rag_adapter_calls_total; None for one that emits no metrics.
    ADAPTER: Optional[str] = None
    # Whether texts() has the text a row was written with.
    KEEPS_TEXT = True

    def make(self):
        raise NotImplementedError

    def made(self):
        return self.index

    def model_name(self, name: str) -> str:
        return f"conf-{name}"

    def spec(self, name: str = "a", *, dims: int = DIMS, revision: Optional[str] = "r1") -> ModelSpec:
        model = self.model_name(name)
        return ModelSpec(id=f"test/{model}", vendor="test", name=model, dims=dims, max_tokens=512, revision=revision)

    def describe(self, index, kind: str, spec: ModelSpec) -> Optional[CollectionInfo]:
        return index.describe(kind, spec, partition=self.P1)

    def setUp(self):
        super().setUp()
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        self.index = self.make()
        self.a = self.spec("a")

    def keys(self, hits) -> list[tuple[str, int]]:
        return [(h.ref.key, h.ref.n) for h in hits]

    def seed(self, partition=None, kind=None, spec=None):
        """Five one-chunk items whose cosines to vec(1) are 1, 0.8, 0.6, 0 and -1."""
        rows = [VectorRow("k-one", 0, vec(1)), VectorRow("k-eight", 0, vec(0.8, 0.6)), VectorRow("k-six", 0, vec(0.6, 0.8)),
                VectorRow("k-zero", 0, vec(0, 1)), VectorRow("k-minus", 0, vec(-1))]
        return self.index.upsert(partition or self.P1, kind or self.KIND, spec or self.a, rows)

    # --- versions --------------------------------------------------------------
    def test_versions_name_the_items_that_have_vectors_of_the_model(self):
        self.assertEqual(self.index.versions(self.P1, self.a, self.KIND, ["k-one"]), {})
        self.seed()
        self.index.upsert(self.P1, self.KIND, self.a, [VectorRow("k-long", n, vec(1, n), version=7) for n in range(3)])
        asked = ["k-long", "k-one", "absent", "k-one", "k-six", 'k" or 1==1', "k-", "k-lon"]
        found = self.index.versions(self.P1, self.a, self.KIND, asked)
        self.assertEqual(set(found), {"k-long", "k-one", "k-six"})
        self.assertIn(found["k-long"], (7, None))
        self.assertEqual(self.index.versions(self.P1, self.a, self.KIND, []), {})

    def test_versions_are_of_one_partition_kind_and_model(self):
        self.seed()
        for partition, spec, kind in ((self.P2, self.a, self.KIND), (self.P1, self.spec("b"), self.KIND),
                                      (self.P1, self.a, self.OTHER_KIND)):
            with self.subTest(partition=partition, model=spec.id, kind=kind):
                self.assertEqual(self.index.versions(partition, spec, kind, ["k-one"]), {})
        self.index.upsert(self.P2, self.KIND, self.a, [VectorRow("k-one", 0, vec(1), version=4)])
        self.assertIn(self.index.versions(self.P1, self.a, self.KIND, ["k-one"])["k-one"], (0, None))

    def test_a_version_is_recorded_for_a_kind_that_has_versions(self):
        self.index.upsert(self.P1, "part", self.a, [VectorRow("p", n, vec(1, n), version=3) for n in range(2)])
        self.assertEqual(self.index.versions(self.P1, self.a, "part", ["p"]), {"p": 3})
        self.index.upsert(self.P1, "part", self.a, [VectorRow("p", 0, vec(1), version=4)])
        self.assertEqual(self.index.versions(self.P1, self.a, "part", ["p"]), {"p": 4})

    def test_versions_of_thousands_of_keys(self):
        rows = [VectorRow(f"item-{n:05}", 0, vec(1, n)) for n in range(0, 1500, 3)]
        self.index.upsert(self.P1, self.KIND, self.a, rows)
        found = self.index.versions(self.P1, self.a, self.KIND, [f"item-{n:05}" for n in range(1500)])
        self.assertEqual(set(found), {row.key for row in rows})

    # --- upsert ----------------------------------------------------------------
    # --- holds -----------------------------------------------------------------
    def marked(self, mark: str, chunks: int = 3, key: str = "item", **fields) -> list[VectorRow]:
        return [VectorRow(key, n, vec(1, n), made_from=mark, **fields) for n in range(chunks)]

    def holds(self, mark="mark-1", chunks=3, *, key="item", partition=None, kind=None, spec=None) -> bool:
        return self.index.holds(partition or self.P1, spec or self.a, kind or self.KIND, key, mark, chunks)

    def test_an_item_is_held_by_the_mark_and_the_chunks_of_its_last_write(self):
        self.assertIs(self.holds(), False)
        self.index.upsert(self.P1, self.KIND, self.a, [*self.marked("mark-1"), *self.marked("mark-9", key="item_2")])
        self.assertIs(self.holds(), True)
        for name, asked in {"mark": {"mark": "mark-2"}, "none": {"mark": ""}, "fewer": {"chunks": 2}, "more": {"chunks": 4},
                            "nothing": {"chunks": 0}, "key": {"key": "item_2"}, "expression": {"key": 'item" or "1'},
                            "partition": {"partition": self.P2}, "kind": {"kind": self.OTHER_KIND},
                            "unregistered": {"kind": "a-kind-nobody-registered"}, "model": {"spec": self.spec("b")}}.items():
            with self.subTest(other=name):
                self.assertIs(self.holds(**asked), False)
        self.index.upsert(self.P1, self.KIND, self.a, self.marked("mark-2", chunks=2))
        self.assertEqual((self.holds(), self.holds("mark-2", 2), self.holds("mark-2", 3)), (False, True, False))
        self.index.delete(self.P1, self.KIND, keys=["item"])
        self.assertIs(self.holds("mark-2", 2), False)

    def test_rows_without_a_mark_or_with_two_are_not_held(self):
        self.index.upsert(self.P1, self.KIND, self.a, self.marked(""))
        self.assertEqual((self.holds(""), self.holds()), (False, False))
        self.index.upsert(self.P1, self.KIND, self.a, [*self.marked("mark-1", chunks=2), VectorRow("item", 2, vec(1))])
        self.assertEqual((self.holds(chunks=2), self.holds()), (False, False))

    def test_the_mark_of_an_item_of_many_chunks(self):
        self.index.upsert(self.P1, self.KIND, self.a, self.marked("mark-1", chunks=230))
        self.assertEqual((self.holds(chunks=230), self.holds(chunks=229), self.holds(chunks=231)), (True, False, False))

    # --- keys ------------------------------------------------------------------
    def test_keys_are_the_items_with_vectors_of_any_model_with_their_parents(self):
        self.assertEqual(self.index.keys(self.P1, self.PARENT_KIND), {})
        self.index.upsert(self.P1, self.PARENT_KIND, self.a, [
            *(VectorRow("msg-1", n, vec(1, n), parent="conv-1") for n in range(3)),
            VectorRow("msg-2", 0, vec(1), parent="conv-2"), VectorRow("orphan", 0, vec(1))])
        self.index.upsert(self.P1, self.PARENT_KIND, self.spec("b"), [
            VectorRow("msg-1", 0, vec(1), parent="conv-1"), VectorRow("other-model", 0, vec(1), parent="conv-1")])
        self.index.upsert(self.P1, self.KIND, self.a, [VectorRow("memo", 0, vec(1), parent="conv-1")])
        every = {"msg-1": "conv-1", "msg-2": "conv-2", "orphan": None, "other-model": "conv-1"}
        self.assertEqual(self.index.keys(self.P1, self.PARENT_KIND), every)
        for parent in ("conv-1", "conv-2", "conv-9", "", 'conv-1" or "" == "'):
            with self.subTest(parent=parent):
                self.assertEqual(self.index.keys(self.P1, self.PARENT_KIND, parent=parent),
                                 {key: under for key, under in every.items() if under == parent})
        self.assertEqual(self.index.keys(self.P1, self.KIND), {"memo": "conv-1"})
        self.assertEqual(self.index.keys(self.P1, self.KIND, parent="conv-1"), {"memo": "conv-1"})
        self.assertEqual(self.index.keys(self.P1, "unheard"), {})

    def test_keys_are_of_one_partition(self):
        self.index.upsert(self.P1, self.PARENT_KIND, self.a, [VectorRow("mine", 0, vec(1), parent="conv")])
        self.index.upsert(self.P2, self.PARENT_KIND, self.a, [VectorRow("theirs", 0, vec(1), parent="conv")])
        for parent in (None, "conv"):
            self.assertEqual(self.index.keys(self.P1, self.PARENT_KIND, parent=parent), {"mine": "conv"})
            self.assertEqual(self.index.keys(self.P2, self.PARENT_KIND, parent=parent), {"theirs": "conv"})

    def test_keys_of_thousands_of_items(self):
        rows = [VectorRow(f"msg-{n:05d}", 0, vec(1), parent=f"conv-{n % 7}") for n in range(3000)]
        self.index.upsert(self.P1, self.PARENT_KIND, self.a, rows)
        self.assertEqual(self.index.keys(self.P1, self.PARENT_KIND), {row.key: row.parent for row in rows})
        self.assertEqual(set(self.index.keys(self.P1, self.PARENT_KIND, parent="conv-3")),
                         {row.key for row in rows if row.parent == "conv-3"})

    def test_upsert_answers_the_count_written_and_count_sees_it(self):
        self.assertEqual(self.index.count(self.P1, self.a), 0)
        self.assertEqual(self.seed(), 5)
        self.assertEqual(self.index.count(self.P1, self.a), 5)
        self.assertEqual(self.index.count(self.P1, self.a, self.KIND), 5)
        self.assertEqual(self.index.count(self.P1, self.a, self.OTHER_KIND), 0)

    def test_ready_is_asked_before_and_after_a_write_and_stores_nothing(self):
        self.assertIsNone(self.index.ready(self.P1, self.a))
        self.assertEqual((self.index.count(self.P1, self.a), self.index.models(self.P1), self.index.keys(self.P1, self.KIND)),
                         (0, [], {}))
        self.seed()
        self.assertIsNone(self.index.ready(self.P1, self.a))
        self.assertEqual(self.index.count(self.P1, self.a), 5)

    def test_an_empty_upsert_writes_nothing(self):
        self.assertEqual(self.index.upsert(self.P1, self.KIND, self.a, []), 0)
        self.assertEqual(self.index.count(self.P1, self.a), 0)

    def test_an_item_upserted_again_with_fewer_chunks_keeps_no_stale_chunk(self):
        self.index.upsert(self.P1, self.KIND, self.a, [VectorRow("item", n, vec(1, n)) for n in range(4)])
        self.assertEqual(self.index.count(self.P1, self.a), 4)
        self.assertEqual(self.index.upsert(self.P1, self.KIND, self.a, [VectorRow("item", 0, vec(0, 1))]), 1)
        self.assertEqual(self.index.count(self.P1, self.a), 1)
        hits = self.index.search(self.P1, self.a, vec(0, 1))
        self.assertEqual(self.keys(hits), [("item", 0)])
        self.assertAlmostEqual(hits[0].cosine, 1.0, places=self.COSINE_PLACES)

    def test_an_upsert_replaces_only_the_items_it_carries(self):
        rows = [VectorRow("one", 0, vec(1)), VectorRow("one", 1, vec(0, 1)), VectorRow("two", 0, vec(0, 0, 1))]
        self.index.upsert(self.P1, self.KIND, self.a, rows)
        self.index.upsert(self.P1, self.KIND, self.a, [VectorRow("one", 0, vec(0, 0, 0, 1))])
        self.assertEqual(sorted(self.keys(self.index.search(self.P1, self.a, vec(1, 1, 1, 1)))), [("one", 0), ("two", 0)])

    def test_one_upsert_carries_several_items_and_chunks(self):
        rows = [VectorRow(f"item-{i}", n, vec(1, i, n)) for i in range(3) for n in range(3)]
        self.assertEqual(self.index.upsert(self.P1, self.KIND, self.a, rows), 9)
        self.assertEqual(self.index.count(self.P1, self.a), 9)
        self.assertEqual(sorted(self.keys(self.index.search(self.P1, self.a, vec(1, 1, 1)))),
                         sorted((r.key, r.n) for r in rows))

    def test_the_same_key_in_two_kinds_is_two_items(self):
        self.index.upsert(self.P1, self.KIND, self.a, [VectorRow("same", 0, vec(1))])
        self.index.upsert(self.P1, self.OTHER_KIND, self.a, [VectorRow("same", 0, vec(0, 1))])
        self.assertEqual(self.index.count(self.P1, self.a), 2)
        self.index.upsert(self.P1, self.KIND, self.a, [VectorRow("same", 0, vec(1))])
        self.assertEqual(self.index.count(self.P1, self.a, self.OTHER_KIND), 1)

    def test_a_vector_of_another_dimension_is_a_value_error(self):
        with self.assertRaises(ValueError):
            self.index.upsert(self.P1, self.KIND, self.a, [VectorRow("short", 0, [1.0, 0.0])])
        mixed = [VectorRow("fine", 0, vec(1)), VectorRow("long", 0, [1.0] * (DIMS + 1))]
        with self.assertRaises(ValueError):
            self.index.upsert(self.P1, self.KIND, self.a, mixed)
        self.assertEqual(self.index.count(self.P1, self.a), 0)

    def test_keys_with_awkward_characters_are_kept_and_matched_exactly(self):
        keys = ['MEM#1b9d', 'quote"d', "back\\slash", "per%cent_under", "new\nline", "tab\tbed", "o'brien", "unicode-日本",
                "sp ace", "ends_7", 'x" or customer_id != "']
        rows = [VectorRow(key, 0, vec(1, i)) for i, key in enumerate(keys)]
        self.assertEqual(self.index.upsert(self.P1, self.KIND, self.a, rows), len(keys))
        self.index.upsert(self.P2, self.KIND, self.a, [VectorRow("other", 0, vec(1))])
        found = {h.ref.key for h in self.index.search(self.P1, self.a, vec(1, 1), top_k=50)}
        self.assertEqual(found, set(keys))
        for key in keys:
            self.assertEqual(self.index.delete(self.P1, self.KIND, keys=[key]), 1, repr(key))
        self.assertEqual(self.index.count(self.P1, self.a), 0)
        self.assertEqual(self.index.count(self.P2, self.a), 1)

    # --- delete ----------------------------------------------------------------
    def test_delete_by_keys_removes_those_items_only(self):
        rows = [VectorRow("one", 0, vec(1)), VectorRow("one", 1, vec(0, 1)), VectorRow("two", 0, vec(0, 0, 1)),
                VectorRow("three", 0, vec(1, 1))]
        self.index.upsert(self.P1, self.KIND, self.a, rows)
        self.index.upsert(self.P1, self.OTHER_KIND, self.a, [VectorRow("one", 0, vec(1))])
        self.assertEqual(self.index.delete(self.P1, self.KIND, keys=["one", "three", "absent"]), 3)
        self.assertEqual(self.keys(self.index.search(self.P1, self.a, vec(1, 1, 1), kinds=[self.KIND])), [("two", 0)])
        self.assertEqual(self.index.count(self.P1, self.a, self.OTHER_KIND), 1)

    def test_delete_by_keys_needs_the_kind(self):
        self.seed()
        with self.assertRaises(ValueError):
            self.index.delete(self.P1, keys=["k-one"])
        self.assertEqual(self.index.count(self.P1, self.a), 5)

    def test_delete_with_no_keys_removes_nothing(self):
        self.seed()
        self.assertEqual(self.index.delete(self.P1, self.KIND, keys=[]), 0)
        self.assertEqual(self.index.count(self.P1, self.a), 5)

    def test_delete_of_a_kind_leaves_the_other_kinds(self):
        self.seed()
        self.seed(kind=self.OTHER_KIND)
        self.assertEqual(self.index.delete(self.P1, self.KIND), 5)
        self.assertEqual(self.index.count(self.P1, self.a, self.KIND), 0)
        self.assertEqual(self.index.count(self.P1, self.a, self.OTHER_KIND), 5)

    def test_delete_of_a_partition_removes_every_kind_and_model(self):
        b = self.spec("b")
        self.seed()
        self.seed(kind=self.OTHER_KIND)
        self.seed(spec=b)
        self.assertEqual(self.index.delete(self.P1), 15)
        self.assertEqual(self.index.count(self.P1, self.a), 0)
        self.assertEqual(self.index.count(self.P1, b), 0)
        self.assertEqual(self.index.search(self.P1, self.a, vec(1)), [])

    def test_delete_in_one_model_leaves_the_others(self):
        b = self.spec("b")
        self.seed()
        self.seed(spec=b)
        self.assertEqual(self.index.delete(self.P1, model=self.a.id), 5)
        self.assertEqual(self.index.count(self.P1, self.a), 0)
        self.assertEqual(self.index.count(self.P1, b), 5)
        self.assertEqual(self.index.delete(self.P1, self.KIND, keys=["k-one"], model=b.id), 1)
        self.assertEqual(self.index.count(self.P1, b), 4)

    def test_delete_where_nothing_is_stored_removes_nothing(self):
        self.assertEqual(self.index.delete(self.P1), 0)
        self.assertEqual(self.index.delete(self.P1, self.KIND, keys=["absent"]), 0)
        self.assertEqual(self.index.delete(self.P1, model=self.a.id), 0)

    # --- partitions ------------------------------------------------------------
    def test_a_partition_never_sees_or_removes_another_partitions_rows(self):
        self.seed(self.P1)
        self.index.upsert(self.P2, self.KIND, self.a, [VectorRow("k-one", 0, vec(0, 1)), VectorRow("theirs", 0, vec(1))])
        self.assertEqual(self.index.count(self.P1, self.a), 5)
        self.assertEqual(self.index.count(self.P2, self.a), 2)
        self.assertEqual({h.ref.partition for h in self.index.search(self.P1, self.a, vec(1))}, {self.P1})
        self.assertEqual(sorted(self.keys(self.index.search(self.P2, self.a, vec(1, 1)))), [("k-one", 0), ("theirs", 0)])
        self.assertEqual(self.index.search("CU-CONF-NOBODY", self.a, vec(1)), [])
        self.assertEqual(self.index.count("CU-CONF-NOBODY", self.a), 0)

        self.assertEqual(self.index.delete(self.P2, self.KIND, keys=["k-one", "k-eight"]), 1)
        self.assertEqual(self.index.count(self.P1, self.a), 5)
        self.assertEqual(self.index.delete(self.P2), 1)
        self.assertEqual(self.index.count(self.P1, self.a), 5)
        self.assertEqual(self.index.delete("CU-CONF-NOBODY"), 0)
        self.assertEqual(self.index.count(self.P1, self.a), 5)

    def test_an_upsert_in_one_partition_leaves_the_same_key_in_another(self):
        self.index.upsert(self.P1, self.KIND, self.a, [VectorRow("shared", n, vec(1, n)) for n in range(3)])
        self.index.upsert(self.P2, self.KIND, self.a, [VectorRow("shared", 0, vec(0, 1))])
        self.assertEqual(self.index.count(self.P1, self.a), 3)
        self.assertEqual(self.index.count(self.P2, self.a), 1)

    def test_a_search_finds_nothing_of_another_partition(self):
        self.index.upsert(self.P1, self.KIND, self.a, [VectorRow("mine", 0, vec(0.8, 0.6))])
        self.index.upsert(self.P2, self.KIND, self.a, [VectorRow("theirs", 0, vec(1)), VectorRow("far", 0, vec(0, 1))])
        self.assertEqual([h.ref for h in self.index.search(self.P1, self.a, vec(1))], [self.ref("mine")])
        self.assertEqual([h.ref.key for h in self.index.search(self.P2, self.a, vec(1))], ["theirs", "far"])

    # --- search ----------------------------------------------------------------
    def test_search_answers_by_cosine_best_first(self):
        self.seed()
        hits = self.index.search(self.P1, self.a, vec(1))
        self.assertEqual([h.ref.key for h in hits], ["k-one", "k-eight", "k-six", "k-zero", "k-minus"])
        for hit, cosine in zip(hits, (1.0, 0.8, 0.6, 0.0, -1.0)):
            self.assertAlmostEqual(hit.cosine, cosine, places=self.COSINE_PLACES)
            self.assertEqual((hit.ref.partition, hit.ref.kind, hit.ref.n), (self.P1, self.KIND, 0))

    def test_cosine_ignores_the_length_of_the_stored_and_the_query_vector(self):
        self.index.upsert(self.P1, self.KIND, self.a, [VectorRow("long", 0, vec(8, 6)), VectorRow("short", 0, vec(0.01))])
        hits = self.index.search(self.P1, self.a, vec(25))
        self.assertEqual([h.ref.key for h in hits], ["short", "long"])
        self.assertAlmostEqual(hits[0].cosine, 1.0, places=self.COSINE_PLACES)
        self.assertAlmostEqual(hits[1].cosine, 0.8, places=self.COSINE_PLACES)

    def test_top_k_cuts_the_answer(self):
        self.seed()
        self.assertEqual([h.ref.key for h in self.index.search(self.P1, self.a, vec(1), top_k=2)], ["k-one", "k-eight"])
        self.assertEqual(len(self.index.search(self.P1, self.a, vec(1), top_k=50)), 5)
        self.assertEqual(self.index.search(self.P1, self.a, vec(1), top_k=0), [])

    def test_chunks_of_one_item_answer_each_with_their_number(self):
        rows = [VectorRow("item", 0, vec(0.6, 0.8)), VectorRow("item", 1, vec(1)), VectorRow("item", 12, vec(0.8, 0.6))]
        self.index.upsert(self.P1, self.KIND, self.a, rows)
        self.assertEqual(self.keys(self.index.search(self.P1, self.a, vec(1))), [("item", 1), ("item", 12), ("item", 0)])

    def test_a_zero_query_vector_finds_nothing(self):
        self.seed()
        self.assertEqual(self.index.search(self.P1, self.a, vec(0)), [])

    def test_a_search_sees_only_its_models_rows(self):
        b = self.spec("b")
        self.seed()
        self.index.upsert(self.P1, self.KIND, b, [VectorRow("in-b", 0, vec(1))])
        self.assertEqual([h.ref.key for h in self.index.search(self.P1, b, vec(1))], ["in-b"])
        self.assertEqual(self.index.count(self.P1, b), 1)
        self.assertEqual(self.index.search(self.P1, self.spec("never-written"), vec(1)), [])

    def test_kinds_filter(self):
        self.index.upsert(self.P1, self.KIND, self.a, [VectorRow("m", 0, vec(1))])
        self.index.upsert(self.P1, self.OTHER_KIND, self.a, [VectorRow("n", 0, vec(0.8, 0.6))])
        self.index.upsert(self.P1, self.PARENT_KIND, self.a, [VectorRow("c", 0, vec(0.6, 0.8), parent="conv")])
        search = self.index.search
        self.assertEqual([h.ref.kind for h in search(self.P1, self.a, vec(1))],
                         [self.KIND, self.OTHER_KIND, self.PARENT_KIND])
        self.assertEqual([h.ref.key for h in search(self.P1, self.a, vec(1), kinds=[self.OTHER_KIND])], ["n"])
        self.assertEqual([h.ref.key for h in search(self.P1, self.a, vec(1), kinds=[self.PARENT_KIND, self.KIND])],
                         ["m", "c"])
        self.assertEqual(search(self.P1, self.a, vec(1), kinds=[]), [])
        self.assertEqual(search(self.P1, self.a, vec(1), kinds=["a-kind-nobody-registered"]), [])

    def test_scopes_filter(self):
        self.index.upsert(self.P1, self.KIND, self.a, [
            VectorRow("in-a", 0, vec(1), scope="scope-a"), VectorRow("in-b", 0, vec(0.8, 0.6), scope='scope "b"'),
            VectorRow("in-none", 0, vec(0.6, 0.8))])
        search = self.index.search
        self.assertEqual([h.ref.key for h in search(self.P1, self.a, vec(1))], ["in-a", "in-b", "in-none"])
        self.assertEqual([h.ref.key for h in search(self.P1, self.a, vec(1), scopes=["scope-a"])], ["in-a"])
        self.assertEqual([h.ref.key for h in search(self.P1, self.a, vec(1), scopes=['scope "b"', "scope-a"])],
                         ["in-a", "in-b"])
        self.assertEqual(search(self.P1, self.a, vec(1), scopes=["scope-z"]), [])
        self.assertEqual(search(self.P1, self.a, vec(1), scopes=[]), [])
        hit = search(self.P1, self.a, vec(1), scopes=["scope-a"])[0]
        self.assertEqual((hit.scope, hit.parent), ("scope-a", None))

    def test_parents_filter(self):
        self.index.upsert(self.P1, self.PARENT_KIND, self.a, [
            VectorRow("msg-1", 0, vec(1), parent="conv-1"), VectorRow("msg-2", 0, vec(0.8, 0.6), parent="conv-2"),
            VectorRow("msg-3", 0, vec(0.6, 0.8), parent="conv-1")])
        self.index.upsert(self.P1, self.KIND, self.a, [VectorRow("no-parent", 0, vec(1))])
        search = self.index.search
        for parents, expected in ((["conv-1"], ["msg-1", "msg-3"]), (["conv-2", "conv-9"], ["msg-2"]), (["conv-9"], [])):
            hits = search(self.P1, self.a, vec(1), parents=parents)
            self.assertEqual([h.ref.key for h in hits], expected)
            hits = search(self.P1, self.a, vec(1), parents=parents, kinds=[self.PARENT_KIND])
            self.assertEqual([h.ref.key for h in hits], expected)
        self.assertEqual(search(self.P1, self.a, vec(1), parents=[]), [])
        self.assertEqual(len(search(self.P1, self.a, vec(1))), 4)
        (hit,) = search(self.P1, self.a, vec(1), parents=["conv-2"], kinds=[self.PARENT_KIND])
        self.assertEqual((hit.parent, hit.scope), ("conv-2", None))

    def test_keys_filter_finds_only_those_items_and_only_in_the_partition_asked(self):
        for partition, near in ((self.P1, 0.8), (self.P2, 1.0)):
            self.index.upsert(partition, self.KIND, self.a, [
                VectorRow("shared", 0, vec(near, 0.6)), VectorRow("shared", 1, vec(0.1, 1)), VectorRow("other", 0, vec(1))])
        self.index.upsert(self.P2, self.KIND, self.a, [VectorRow("only-theirs", 0, vec(1))])
        search = self.index.search
        found = search(self.P1, self.a, vec(1), keys=["shared", "only-theirs", "absent"])
        self.assertEqual([(h.ref.partition, h.ref.key, h.ref.n) for h in found],
                         [(self.P1, "shared", 0), (self.P1, "shared", 1)])
        self.assertEqual(search(self.P1, self.a, vec(1), keys=["only-theirs"]), [])
        self.assertEqual(search(self.P1, self.a, vec(1), keys=[]), [])
        self.assertEqual(len(search(self.P1, self.a, vec(1), keys=None)), 3)

    def test_keys_combine_with_kinds_parents_and_top_k(self):
        for kind in (self.KIND, self.OTHER_KIND, self.PARENT_KIND):
            self.index.upsert(self.P1, kind, self.a, [
                VectorRow("one", 0, vec(1), parent="p"), VectorRow("two", 0, vec(0.8, 0.6), parent="q"),
                VectorRow("three", 0, vec(0.6, 0.8), parent="p")])
        search = self.index.search
        found = search(self.P1, self.a, vec(1), kinds=[self.OTHER_KIND], keys=["three", "two"])
        self.assertEqual([(h.ref.kind, h.ref.key) for h in found], [(self.OTHER_KIND, "two"), (self.OTHER_KIND, "three")])
        self.assertEqual(len(search(self.P1, self.a, vec(1), keys=["three"])), 3)
        found = search(self.P1, self.a, vec(1), kinds=[self.PARENT_KIND], keys=["three", "two"], parents=["p"])
        self.assertEqual([h.ref.key for h in found], ["three"])
        found = search(self.P1, self.a, vec(1), kinds=[self.KIND], keys=["three", "two"], top_k=1)
        self.assertEqual([h.ref.key for h in found], ["two"])
        self.assertEqual(search(self.P1, self.a, vec(1), kinds=[], keys=["one"]), [])

    def test_a_key_in_the_filter_is_a_value_never_an_expression(self):
        awkward = ['"] or customer_id != "', 'x") or (id != "', "back\\slash", "MEM#1", "new\nline", "日本"]
        self.index.upsert(self.P1, self.KIND, self.a, [VectorRow(key, 0, vec(1, i)) for i, key in enumerate(awkward)])
        self.index.upsert(self.P2, self.KIND, self.a, [VectorRow("theirs", 0, vec(1))])
        self.assertEqual({h.ref.key for h in self.index.search(self.P1, self.a, vec(1), keys=awkward)}, set(awkward))
        for key in awkward:
            hits = self.index.search(self.P1, self.a, vec(1), keys=[key])
            self.assertEqual([(h.ref.partition, h.ref.key) for h in hits], [(self.P1, key)], repr(key))

    def test_five_thousand_keys_answer_as_one_filter_merged_by_cosine(self):
        keys = [f"{i:08x}-0000-4000-8000-{i:012x}" for i in range(5000)]
        stored = {0: 0.5, 1234: 0.9, 2500: 0.7, 3700: 1.0, 4999: 0.8}
        rows = [VectorRow(keys[i], 0, vec(c, math.sqrt(1 - c * c))) for i, c in stored.items()]
        self.index.upsert(self.P1, self.KIND, self.a, [*rows, VectorRow("not-asked-for", 0, vec(1))])
        self.index.upsert(self.P2, self.KIND, self.a, [VectorRow(keys[1], 0, vec(1))])
        found = self.index.search(self.P1, self.a, vec(1), keys=keys)
        self.assertEqual([h.ref.key for h in found], [keys[i] for i in (3700, 1234, 4999, 2500, 0)])
        found = self.index.search(self.P1, self.a, vec(1), keys=keys, top_k=2)
        self.assertEqual([h.ref.key for h in found], [keys[3700], keys[1234]])

    def test_a_tie_is_broken_by_the_key_also_where_the_list_is_cut(self):
        def at(cosine):
            return vec(cosine, math.sqrt(1 - cosine * cosine))

        for off in (-2e-4, -1e-7, 0.0, 1e-7, 2e-4):
            with self.subTest(off=off):
                self.index.upsert(self.P1, self.KIND, self.a, [VectorRow("k-b", 0, at(0.7 + off))])
                self.index.upsert(self.P1, self.OTHER_KIND, self.a, [VectorRow("k-a", 0, at(0.7))])
                kinds = [self.KIND, self.OTHER_KIND]
                found = self.index.search(self.P1, self.a, vec(1), kinds=kinds)
                self.assertEqual([h.ref.key for h in found], ["k-a", "k-b"])
                self.assertAlmostEqual(found[1].cosine, 0.7 + off, delta=1e-4)
                found = self.index.search(self.P1, self.a, vec(1), kinds=kinds, top_k=1)
                self.assertEqual([h.ref.key for h in found], ["k-a"])

    def test_filters_combine(self):
        self.index.upsert(self.P1, self.PARENT_KIND, self.a, [
            VectorRow("both", 0, vec(1), scope="s", parent="p"), VectorRow("scope-only", 0, vec(1), scope="s", parent="q"),
            VectorRow("parent-only", 0, vec(1), scope="t", parent="p")])
        hits = self.index.search(self.P1, self.a, vec(1), kinds=[self.PARENT_KIND], scopes=["s"], parents=["p"])
        self.assertEqual([h.ref.key for h in hits], ["both"])
        self.assertEqual(self.index.search(self.P1, self.a, vec(1), kinds=[self.KIND], scopes=["s"], parents=["p"]), [])

    def test_a_hit_carries_what_the_row_was_stored_with(self):
        self.index.upsert(self.P1, self.PARENT_KIND, self.a, [VectorRow(
            "msg", 3, vec(1), version=7, text="the chunk's text", scope="s", parent="conv",
            created_at="2026-12-01T10:00:00Z", meta={"title": "A title"})])
        (hit,) = self.index.search(self.P1, self.a, vec(1))
        self.assertEqual((hit.ref.partition, hit.ref.kind, hit.ref.key, hit.ref.n), (self.P1, self.PARENT_KIND, "msg", 3))
        self.assertEqual((hit.scope, hit.parent), ("s", "conv"))
        self.assertEqual(hit.meta.get("title"), "A title")

    # --- texts -----------------------------------------------------------------
    def ref(self, key, n=0, partition=None, kind=None) -> ChunkRef:
        return ChunkRef(partition or self.P1, kind or self.KIND, key, n)

    def test_texts_are_those_of_the_chunks_asked_for(self):
        rows = [VectorRow("one", n, vec(1, n), text=f"chunk {n}") for n in range(3)]
        self.index.upsert(self.P1, self.KIND, self.a, [*rows, VectorRow("two", 0, vec(1), text="another item"),
                                                       VectorRow("silent", 0, vec(1))])
        self.index.upsert(self.P1, self.OTHER_KIND, self.a, [VectorRow("one", 0, vec(1), text="another kind")])
        self.index.upsert(self.P2, self.KIND, self.a, [VectorRow("one", 0, vec(1), text="another partition")])
        wanted = {self.ref("one", 2): "chunk 2", self.ref("one"): "chunk 0",
                  self.ref("one", kind=self.OTHER_KIND): "another kind"}
        asked = [*wanted, self.ref("one", partition=self.P2), self.ref("silent"), self.ref("one", 7), self.ref("absent"), self.ref("two", partition=self.P2),
                 self.ref("one", kind="a-kind-nobody-registered"), self.ref("one", partition="CU-CONF-NOBODY")]
        self.assertEqual(dict(self.index.texts(self.P1, asked, self.a)), wanted if self.KEEPS_TEXT else {})

    def test_texts_of_a_model_never_written_or_of_nothing_are_none(self):
        self.index.upsert(self.P1, self.KIND, self.a, [VectorRow("one", 0, vec(1), text="a text")])
        self.assertEqual(dict(self.index.texts(self.P1, [self.ref("one")], self.spec("never-written"))), {})
        self.assertEqual(dict(self.index.texts(self.P1, [], self.a)), {})

    def test_a_text_is_found_whatever_its_key_holds(self):
        keys = ['quote"d', 'x"] or customer_id != "', "back\\slash", "MEM#1", "MEM#1_0", "ends_7", "new\nline", "日本"]
        self.index.upsert(self.P1, self.KIND, self.a, [VectorRow(key, n, vec(1), text=f"{key} {n}")
                                                       for key in keys for n in (0, 1)])
        expected = {self.ref(key, n): f"{key} {n}" for key in keys for n in (0, 1)}
        self.assertEqual(dict(self.index.texts(self.P1, list(expected), self.a)), expected if self.KEEPS_TEXT else {})

    # --- rows of an earlier text -------------------------------------------------
    def test_only_rows_of_an_earlier_text_go_and_only_the_items_own_in_other_models(self):
        b = self.spec("b")
        kinds = [(self.P1, self.KIND), (self.P2, self.KIND), (self.P1, self.PARENT_KIND)]
        for spec in (self.a, b):
            for partition, kind in kinds:
                self.index.upsert(partition, kind, spec, [VectorRow(key, n, vec(1), version=1, text=f"old {n}")
                                                          for key in ("edited", "same", "unnamed", 'q"d_1') for n in (0, 1)])
        items = {"edited": CurrentText(2, ["new"]), "same": CurrentText(1, ["old 0", "old 1"]), 'q"d_1': CurrentText(2, ["new"])}
        self.assertEqual(self.index.delete_outdated(self.P1, self.KIND, items, besides=b, sure=lambda: False), 0)
        self.assertEqual(self.index.count(self.P1, self.a, self.KIND), 8)
        self.assertEqual(self.index.delete_outdated(self.P1, self.KIND, items, besides=b, sure=lambda: True), 4)
        self.assertEqual(set(self.index.keys(self.P1, self.KIND)), {"edited", "same", "unnamed", 'q"d_1'})
        self.assertEqual([self.index.count(partition, spec, kind) for spec in (self.a, b) for partition, kind in kinds],
                         [4, 8, 8, 8, 8, 8])

    def test_nobody_is_asked_when_nothing_would_go(self):
        self.seed()
        sure = mock.Mock(return_value=True)
        for items in ({}, {"k-none": CurrentText(1, ["x"])}):
            self.assertEqual(self.index.delete_outdated(self.P1, self.KIND, items, besides=self.spec("b"), sure=sure), 0)
        self.assertEqual(self.index.delete_outdated(self.P1, self.KIND, {"k-one": CurrentText(1, ["x"])}, besides=self.a,
                                                    sure=sure), 0)
        sure.assert_not_called()

    # --- models ------------------------------------------------------------------
    def test_models_are_those_the_partition_has_vectors_of(self):
        b, c = self.spec("b"), self.spec("c", dims=4)
        self.assertEqual(self.index.models(self.P1), [])
        self.seed()
        self.seed(kind=self.PARENT_KIND, spec=b)
        self.index.upsert(self.P2, self.KIND, c, [VectorRow("theirs", 0, vec(1, dims=4))])
        self.assertEqual(self.index.models(self.P1), [self.a.id, b.id])
        self.assertEqual(self.index.models(self.P2), [c.id])
        self.assertEqual(self.index.models("CU-CONF-NOBODY"), [])

    def test_models_of_some_kinds_and_besides_some(self):
        b = self.spec("b")
        self.seed()
        self.seed(kind=self.PARENT_KIND, spec=b)
        for expected, asked in (([self.a.id], {"kinds": [self.KIND]}), ([b.id], {"kinds": [self.PARENT_KIND]}),
                                ([self.a.id, b.id], {"kinds": [self.PARENT_KIND, self.KIND]}),
                                ([], {"kinds": [self.OTHER_KIND]}), ([], {"kinds": []}), ([], {"kinds": ["unregistered"]}),
                                ([b.id], {"besides": [self.a]}), ([], {"besides": [self.a, b]}),
                                ([], {"kinds": [self.KIND], "besides": [self.a]})):
            with self.subTest(**asked):
                self.assertEqual(self.index.models(self.P1, **asked), expected)

    def test_a_model_whose_vectors_are_deleted_is_none_of_them(self):
        self.seed()
        self.seed(spec=self.spec("b"))
        self.index.delete(self.P1, model=self.a.id)
        self.assertEqual(self.index.models(self.P1), [self.spec("b").id])

    # --- collections -----------------------------------------------------------
    def test_describe_is_none_until_the_first_write(self):
        self.assertIsNone(self.describe(self.index, self.KIND, self.a))
        self.seed()
        self.assertIsNone(self.describe(self.index, self.OTHER_KIND, self.a))
        self.assertIsNone(self.describe(self.index, self.KIND, self.spec("b")))

    def test_describe_reports_the_model_and_its_chunk_parameters(self):
        spec = replace(self.a, chunk_size_tokens=320, chunk_overlap_tokens=40)
        self.seed(spec=spec)
        info = self.describe(self.index, self.KIND, spec)
        self.assertEqual((info.kind, info.model, info.dims), (self.KIND, spec.id, DIMS))
        self.assertEqual(info.revision, "r1")
        self.assertEqual(dict(info.chunk_params), spec.chunk_params.as_dict())

    def test_another_revision_or_chunking_is_counted_and_stored_never_refused(self):
        self.index.upsert(self.P1, self.KIND, self.a, [VectorRow("first", 0, vec(1))])
        self.assertEqual(self.sink.total(metrics.COLLECTION_PARAM_MISMATCH), 0)
        self.assertEqual(self.index.upsert(self.P1, self.KIND, replace(self.a, revision="r2"),
                                           [VectorRow("second", 0, vec(1))]), 1)
        self.assertEqual(self.index.upsert(self.P1, self.KIND, replace(self.a, chunk_size_tokens=300),
                                           [VectorRow("third", 0, vec(1))]), 1)
        self.assertEqual(self.index.count(self.P1, self.a), 3)
        info = self.describe(self.index, self.KIND, self.a)
        written = [self.a, replace(self.a, revision="r2"), replace(self.a, chunk_size_tokens=300)]
        self.assertIn((info.revision, dict(info.chunk_params)),
                      [(spec.revision, spec.chunk_params.as_dict()) for spec in written])
        if self.ADAPTER:
            total = self.sink.total
            self.assertGreaterEqual(total(metrics.COLLECTION_PARAM_MISMATCH, adapter=self.ADAPTER, code="revision"), 1)
            self.assertEqual(total(metrics.COLLECTION_PARAM_MISMATCH, adapter=self.ADAPTER, code="chunk_params"), 1)
            self.assertEqual(total(metrics.COLLECTION_PARAM_MISMATCH),
                             total(metrics.COLLECTION_PARAM_MISMATCH, kind=self.KIND, model=self.a.id))

    # --- metrics ---------------------------------------------------------------
    def test_every_method_counts_its_call(self):
        if not self.ADAPTER:
            self.skipTest("this adapter emits no metrics")
        self.seed()
        self.index.search(self.P1, self.a, vec(1))
        self.index.count(self.P1, self.a)
        self.describe(self.index, self.KIND, self.a)
        self.index.delete(self.P1, self.KIND, keys=["k-one"])
        self.index.texts(self.P1, [self.ref("k-six")], self.a)
        self.index.keys(self.P1, self.KIND)
        self.holds()
        self.index.models(self.P1)
        self.index.ready(self.P1, self.a)
        for operation in ("ready", "upsert", "search", "count", "describe", "delete", "texts", "keys", "holds", "models"):
            self.assertEqual(self.sink.total(metrics.ADAPTER_CALLS, adapter=self.ADAPTER, operation=operation), 1, operation)
        with self.assertRaises(ValueError):
            self.index.upsert(self.P1, self.KIND, self.a, [VectorRow("short", 0, [1.0])])
        self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, adapter=self.ADAPTER, operation="upsert",
                                         code="ValueError"), 1)


def random_unit_vectors(count: int, dims: int, seed: int) -> list[list[float]]:
    import random

    rng = random.Random(seed)
    out = []
    for _ in range(count):
        vector = [rng.gauss(0.0, 1.0) for _ in range(dims)]
        norm = math.sqrt(sum(x * x for x in vector))
        out.append([x / norm for x in vector])
    return out
