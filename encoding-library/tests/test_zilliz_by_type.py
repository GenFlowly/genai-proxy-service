"""The collections of before those by size (adapters.zilliz_by_type): which are read and cleared, and by which names
and ids. The rows are the ones the Lambdas and the engine wrote (engine_rows). Every case runs over the fake client
and over the Milvus server RAG_TEST_MILVUS_URI names."""
import importlib.util
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import engine_rows  # noqa: E402
from conformance import database_on_milvus  # noqa: E402
from conformance.fake_milvus import FakeMilvus  # noqa: E402
from encoding_library.adapters.zilliz import ZillizVectors, collection_name  # noqa: E402
from encoding_library.adapters.zilliz_by_type import PLACES, ByType, named, owner, split_chunk_id  # noqa: E402
from encoding_library.core.registry import ModelSpec  # noqa: E402
from encoding_library.core.types import VectorRow  # noqa: E402

HAS_PYMILVUS = importlib.util.find_spec("pymilvus") is not None
P1, P2 = "CU-TYPE-A", "CU-TYPE-B"
DIMS = 4
KINDS = ("conversation", "memory", "instruction", "part")
ONE = [1.0, 0.0, 0.0, 0.0]


class IdsTest(unittest.TestCase):
    def test_the_number_is_told_from_every_form_an_id_has_had(self):
        for key in ("k", "MEM#1", "a_1", "a#1", "x_1_2", "-_"):
            for value, n in ((f"{owner(P1)}{key}_7", 7), (f"{owner(P1)}part:{key}_7", 7), (f"{key}_12", 12), (f"{key}#3", 3),
                             (f"memory:{key}#4", 4), (key, 0)):
                with self.subTest(value=value):
                    self.assertEqual(split_chunk_id(value, key), n)

    def test_names_and_owners_are_those_of_the_rows(self):
        self.assertEqual(named("memory", "voyage-4-large"), "memory_voyage_4_large")
        for kind in KINDS:
            self.assertEqual(named(PLACES[kind][0].token, "voyage-4-large"), engine_rows.lambda_collection_name(kind, "voyage-4-large"))
            self.assertTrue(engine_rows.record(kind, "k", 0, ONE, P1)["id"].startswith(owner(P1)))


class _ByType(unittest.TestCase):
    def connect(self):
        raise NotImplementedError

    def setUp(self):
        super().setUp()
        self.client = self.connect()
        self.vectors = ZillizVectors(lambda partition: self.client, consistency_level="Strong")

    def by_type(self, partition=P1):
        return ByType(self.vectors.open(partition, writes=True))

    def add(self, kind, key, *, partition=P1, model="one", chunks=2, parent="talk"):
        return engine_rows.lambda_write(self.client, kind, model, DIMS, engine_rows.lambda_rows(
            kind, key, [(f"text {n}", ONE) for n in range(chunks)], customer_id=partition, title="", client="", created_at="",
            parent=parent, version=1), vendor="test")

    def raw(self, name, *ids, key_field="note_key", partition=P1):
        """A collection that is the clusters' of before without being a kind's: its rows have what each of them has."""
        if not self.client.has_collection(name):
            schema, index = engine_rows.lambda_collection(self.client, "memory", DIMS)
            self.client.create_collection(collection_name=name, schema=schema, index_params=index)
        self.client.insert(collection_name=name, data=[
            {"id": one, "customer_id": partition, "vector": ONE, "note_value": "t", "title": "", "client": "", "created_at": "",
             "memory_key": "", key_field: one} for one in ids])

    def ids(self, partition=P1) -> dict:
        found = {}
        for name in self.client.list_collections():
            for row in self.client.query(collection_name=name, filter=f'customer_id == "{partition}"', output_fields=["id"],
                                         consistency_level="Strong", limit=1000):
                found[name] = found.get(name, 0) + 1
        return found

    def test_a_kinds_rows_go_and_no_other_ones(self):
        for partition in (P1, P2):
            for kind in KINDS:
                self.add(kind, "k", partition=partition)
        self.raw("parts_one", "old part", key_field="part_key")
        whole = self.ids()
        gone = {"conversation": {"conversation_one": 2}, "memory": {"memory_one": 2}, "instruction": {"instructions_one": 2},
                "part": {"instructions_one": 2, "parts_one": 1}}
        for kind in KINDS:
            with self.subTest(kind=kind):
                before = self.ids()
                self.assertEqual(self.by_type().delete(kind), sum(gone[kind].values()))
                self.assertEqual(self.ids(), {name: rows for name in before if (rows := before[name] - gone[kind].get(name, 0))})
        self.assertEqual(self.ids(), {})
        self.assertEqual(sum(self.ids(P2).values()), sum(whole.values()) - 1)

    def test_an_items_rows_go_from_every_models_collection_or_from_one(self):
        for model in ("one", "two"):
            for key in ("a", "b"):
                self.add("memory", key, model=model)
        self.assertEqual(self.by_type().delete("memory", keys=["a"], model="test/two"), 2)
        self.assertEqual(self.ids(), {"memory_one": 4, "memory_two": 2})
        self.assertEqual(self.by_type().delete("memory", keys=["a", "none"]), 2)
        self.assertEqual(self.ids(), {"memory_one": 2, "memory_two": 2})

    def test_a_partition_goes_with_its_notes_and_leaves_what_is_not_the_items(self):
        for kind in KINDS:
            self.add(kind, "k")
        self.raw("notes_one", "n")
        self.raw("email_one", "e")
        self.raw("customers_things", "t")
        self.add("memory", "k", partition=P2)
        self.by_type().delete()
        self.assertEqual(self.ids(), {"email_one": 1, "customers_things": 1})
        self.assertEqual(self.ids(P2), {"memory_one": 2})

    def test_items_are_listed_with_the_conversation_they_belong_to(self):
        for key, parent in (("a", "talk"), ("b", "other")):
            self.add("conversation", key, parent=parent)
        for kind in ("instruction", "part"):
            self.add(kind, f"an {kind}")
        self.raw("parts_one", "old part", key_field="part_key")
        by_type = self.by_type()
        self.assertEqual(by_type.keys("conversation"), {"a": "talk", "b": "other"})
        self.assertEqual(by_type.keys("conversation", parent="talk"), {"a": "talk"})
        self.assertEqual((by_type.keys("instruction"), by_type.keys("part")),
                         ({"an instruction": None}, {"an part": None, "old part": None}))
        self.assertEqual((by_type.keys("part", parent="talk"), by_type.keys("unheard of")), ({}, {}))
        self.assertEqual(self.by_type(P2).keys("conversation"), {})

    def test_a_collection_others_made_under_such_a_name_is_left_alone(self):
        from pymilvus import DataType

        schema = self.client.create_schema(auto_id=False, enable_dynamic_field=False)
        schema.add_field(field_name="id", datatype=DataType.INT64, is_primary=True)
        schema.add_field(field_name="vector", datatype=DataType.FLOAT_VECTOR, dim=DIMS)
        index = self.client.prepare_index_params()
        index.add_index(field_name="vector", index_type="AUTOINDEX", metric_type="COSINE")
        self.client.create_collection(collection_name="memory_of_an_elephant", schema=schema, index_params=index)
        self.add("memory", "k")
        self.assertEqual(self.by_type().keys("memory"), {"k": None})
        self.assertEqual(self.by_type().made_with("memory_of_an_elephant", "test/one"), (None, None, {}))
        self.assertEqual(self.by_type().delete("memory"), 2)
        self.assertEqual(self.by_type().delete(), 0)
        self.assertTrue(self.client.has_collection("memory_of_an_elephant"))

    def test_the_model_is_the_descriptions_and_has_to_be_the_names_too(self):
        def make(name, description):
            schema, index = engine_rows.lambda_collection(self.client, "memory", DIMS, description)
            self.client.create_collection(collection_name=name, schema=schema, index_params=index)

        make("memory_voyage_one", engine_rows.lambda_description("voyage-one", DIMS))
        make("memory_voyage_two", engine_rows.lambda_description("voyage-one", DIMS))
        make("memory_voyage_three", "")
        make("memory_voyage_four", "their own words")
        told = {name: self.by_type().made_with(name, "voyage/voyage-three")[:2] for name in self.client.list_collections()}
        self.assertEqual(told, {"memory_voyage_one": ("voyage/voyage-one", DIMS), "memory_voyage_two": (None, DIMS),
                                "memory_voyage_three": ("voyage/voyage-three", DIMS), "memory_voyage_four": (None, DIMS)})

    def test_the_ports_deletions_and_lists_take_both_layouts(self):
        spec = ModelSpec(id="test/one", vendor="test", name="one", dims=DIMS, max_tokens=512)
        for kind in KINDS:
            self.add(kind, "old", chunks=1)
            self.vectors.upsert(P1, kind, spec, [VectorRow("new", 0, ONE, 1, "t", parent="talk" if kind == "conversation" else None)])
        for kind in KINDS:
            parent = "talk" if kind == "conversation" else None
            self.assertEqual(self.vectors.keys(P1, kind), {"old": parent, "new": parent})
        self.assertEqual(self.vectors.keys(P1, "conversation", parent="talk"), {"old": "talk", "new": "talk"})
        self.assertEqual(self.vectors.delete(P1, "memory", keys=["old", "new"]), 2)
        self.assertEqual(self.vectors.delete(P1, "part"), 2)
        self.assertEqual(self.ids(), {"conversation_one": 1, "instructions_one": 1, collection_name(DIMS): 2})
        self.vectors.delete(P1)
        self.assertEqual(self.ids(), {})

    def test_no_search_and_no_count_reads_the_older_ones(self):
        spec = ModelSpec(id="test/one", vendor="test", name="one", dims=DIMS, max_tokens=512)
        self.add("memory", "k")
        self.assertEqual((self.vectors.search(P1, spec, ONE), self.vectors.count(P1, spec), self.vectors.models(P1)), ([], 0, []))
        self.assertEqual((self.vectors.versions(P1, spec, "memory", ["k"]), self.client.list_collections()), ({}, ["memory_one"]))


@unittest.skipUnless(HAS_PYMILVUS, "pymilvus is not installed (pip install -e .[dev])")
class FakeByTypeTest(_ByType):
    def connect(self):
        return FakeMilvus()


@unittest.skipUnless(HAS_PYMILVUS and database_on_milvus.URI, database_on_milvus.SKIP_REASON)
class MilvusByTypeTest(_ByType):
    def connect(self):
        database = database_on_milvus.MilvusDatabase()
        self.addCleanup(database.close)
        return database.client


del _ByType


if __name__ == "__main__":
    unittest.main()
