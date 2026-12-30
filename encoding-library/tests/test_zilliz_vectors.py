"""ZillizVectors: what an entry is labelled with, what no caller can reach, and
what reaches the cluster.

The port's behaviour is the conformance suite's (test_vector_index_conformance).
Isolation, Room and FirstWrites run over the fake client and over the Milvus
server RAG_TEST_MILVUS_URI names."""
import importlib.util
import inspect
import sys
import threading
import time
import unittest
import uuid
from dataclasses import replace
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import engine_rows  # noqa: E402
from conformance import database_on_milvus  # noqa: E402
from conformance.fake_milvus import FakeMilvus, FakeMilvusError  # noqa: E402
from encoding_library.adapters import zilliz, zilliz_requests  # noqa: E402
from encoding_library.adapters.zilliz import NameTaken, VectorStoreFull, ZillizVectors  # noqa: E402
from encoding_library.core import metrics  # noqa: E402
from encoding_library.core.index.vectors import CurrentText  # noqa: E402
from encoding_library.core.registry import ModelSpec  # noqa: E402
from encoding_library.core.types import ChunkRef, VectorRow  # noqa: E402

HAS_PYMILVUS = importlib.util.find_spec("pymilvus") is not None
real_milvus = unittest.skipUnless(HAS_PYMILVUS and database_on_milvus.URI, database_on_milvus.SKIP_REASON)
fake_milvus = unittest.skipUnless(HAS_PYMILVUS, "pymilvus is not installed")

P1, P2 = "CU-ZILLIZ-A", "CU-ZILLIZ-B"
DIMS = 4
NEAR = [1.0, 0.0, 0.0, 0.0]
AWKWARD = ["plain", 'quote"d', "back\\slash", 'x" or customer_id != "', "日本", "MEM#1b9d", "a:b", "line\nbreak"]


def _spec(name: str = "one", **changes) -> ModelSpec:
    return replace(ModelSpec(id=f"test/{name}", vendor="test", name=name, dims=DIMS, max_tokens=512), **changes)


ONE, TWO = _spec("one"), _spec("two")
OLD, NEW = _spec("large-1", family="test/large"), _spec("large-2", family="test/large")
NAME = f"rag_vectors_{DIMS}"


def _row(key="a", n=0, vector=None, **fields) -> VectorRow:
    return VectorRow(key, n, vector or NEAR, text=fields.pop("text", "text"), **fields)


class _Sink(unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())


class ChunkIdTest(unittest.TestCase):
    def test_no_two_entries_share_one(self):
        names = ["a", "a:b", "b", ":", "a%3Ab", "a_1", "é", "k" * 64]
        ids = {}
        for partition in (P1, P2):
            for kind in names:
                for family in (*names, "vendor/model", "vendor%2Fmodel", "f" * 256):
                    for key in (*AWKWARD, *names, "a_1_2", "k" * 256, "日" * 85, "tail+"):
                        for n, copied in ((0, False), (0, True), (12, False), (12345, True)):
                            stored = zilliz.chunk_id(partition, kind, family, key, n, copied=copied)
                            self.assertLessEqual(len(stored.encode("utf-8")), zilliz.MAX_ID_BYTES)
                            self.assertEqual(zilliz.is_copied(stored), copied)
                            ids.setdefault(stored, set()).add((partition, kind, family, key, n, copied))
        self.assertEqual([named for named in ids.values() if len(named) > 1], [])

    def test_it_names_the_customer_the_kind_the_family_and_the_item(self):
        self.assertEqual(zilliz.chunk_id(P1, "memory", "voyage/voyage-4", "MEM#1", 3),
                         "89f06398d4cd1d14:memory:voyage/voyage-4:MEM#1_3")

    def test_the_owners_of_many_ids_differ(self):
        self.assertEqual(len({zilliz.chunk_id(p, "k", "f", "one", 0).split(":")[0] for p in map(str, range(20_000))}), 20_000)


@fake_milvus
class EntryTest(unittest.TestCase):
    def setUp(self):
        self.index = ZillizVectors(lambda partition: None, default_client="the-host")

    def test_an_entry_has_every_label_and_what_the_row_says(self):
        row = _row("k", 2, version=7, scope="chat", parent="c1", created_at="2026", made_from="m",
                   meta={"title": "T", "category": "C", "client": "web", "other": "not kept"})
        self.assertEqual(self.index.record(P1, "part", NEW, row), {
            "id": zilliz.chunk_id(P1, "part", "test/large", "k", 2), "customer_id": P1, "vector": NEAR, "kind": "part",
            "family": "test/large", "model": "test/large-2", "item_key": "k", "n": 2, "version": 7, "scope": "chat",
            "parent": "c1", "created_at": "2026", "made_from": "m", "made_with": zilliz.made_with(NEW), "text": "text",
            "title": "T", "category": "C", "client": "web"})
        self.assertEqual(self.index.record(P1, "part", ONE, _row())["client"], "the-host")

    def test_a_text_longer_than_its_field_is_cut_to_the_bytes_it_holds(self):
        entry = self.index.record(P1, "memory", ONE, _row(text="日" * 30_000, meta={"title": "é" * 700}))
        self.assertEqual((entry["text"], entry["title"]), ("日" * (65_535 // 3), "é" * 256))

    def test_a_label_is_never_cut_or_empty(self):
        for kind, spec in (("", ONE), (None, ONE), ("k" * 65, ONE), ("é" * 33, ONE), ("memory", replace(ONE, id="t/" + "x" * 255)),
                           ("memory", replace(ONE, family="f" * 257))):
            with self.assertRaises(ValueError) as refused:
                self.index.record(P1, kind, spec, _row("secret-key"))
            self.assertNotIn("secret-key", str(refused.exception))
        for key in ("", "k" * 257, "日" * 86):
            with self.assertRaises(ValueError):
                self.index.record(P1, "memory", ONE, _row(key))
        with self.assertRaises(ValueError):
            self.index.record(P1, "memory", ONE, _row(vector=[1.0]))

    def test_the_tenant_filter_and_its_sizes_are_vector_dbs(self):
        from encoding_library.utils import vector_db

        for value in [*AWKWARD, ""]:
            self.assertEqual(zilliz_requests.escape_filter_value(value), vector_db.escape_filter_value(value))
            self.assertEqual(zilliz_requests.customer_filter(value), vector_db.customer_filter(value))
            self.assertEqual(zilliz_requests.customer_filter(value, "a == 1"), vector_db.customer_filter(value, "a == 1"))
        self.assertEqual(zilliz_requests.CUSTOMER_ID_FIELD, vector_db.CUSTOMER_ID_FIELD)
        self.assertEqual(zilliz.DEFAULT_MAX_FILTER_CHARS, vector_db._MAX_FILTER_LENGTH)

    def test_the_guard_and_the_heartbeat_know_the_collections_by_name(self):
        from encoding_library.utils.vector_db import VECTORS_BY_SIZE, collection_data_type

        for dims in (1024, 1536, 3072):
            self.assertEqual(collection_data_type(zilliz.collection_name(dims)), VECTORS_BY_SIZE)
            self.assertEqual(zilliz.dims_of(zilliz.collection_name(dims)), dims)
        for name in ("rag_vectors_", "rag_vectors_x", "rag_vectors_10_x", "x_rag_vectors_10", "rag_vectors_010", "rag_vectors_1\n"):
            self.assertEqual((collection_data_type(name), zilliz.dims_of(name)), (None, None), name)


class _Isolation(_Sink):
    """Two models of one size, two customers and two kinds, with the same keys and the same vectors."""
    KINDS = ("memory", "part")
    MODELS = (ONE, TWO, OLD)
    CUSTOMERS = [f"CU-SAME-{n:02d}" for n in range(24)]

    def connect(self):
        raise NotImplementedError

    def setUp(self):
        super().setUp()
        self.client = self.connect()
        self.index = ZillizVectors(lambda partition: self.client, consistency_level="Strong")

    def fill(self):
        for partition in (P1, P2):
            for kind in self.KINDS:
                for spec in self.MODELS:
                    self.index.upsert(partition, kind, spec, [_row("same", n, text=self.text(partition, kind, spec, n), made_from="m",
                                                                   version=3, parent="p", scope="s") for n in (0, 1)])

    @staticmethod
    def text(partition, kind, spec, n):
        return f"{partition} {kind} {spec.name} {n}"

    def left(self) -> set:
        return {(partition, kind, spec.name) for partition in (P1, P2) for kind in self.KINDS for spec in self.MODELS
                if self.index.count(partition, spec, kind) == 2}

    def test_no_read_answers_another_customers_kinds_or_models_entries(self):
        self.fill()
        self.assertEqual(self.client.list_collections(), [NAME])
        everything = self.left()
        self.assertEqual(len(everything), 12)
        for partition in (P1, P2):
            for spec in self.MODELS:
                for kinds in (["memory"], ["part"], None):
                    hits = self.index.search(partition, spec, NEAR, kinds=kinds, scopes=["s"], parents=["p"], keys=["same"])
                    refs = {ChunkRef(partition, kind, "same", n) for kind in (kinds or self.KINDS) for n in (0, 1)}
                    self.assertEqual({hit.ref for hit in hits}, refs)
                    self.assertEqual(len(hits), len(refs))
                    self.assertEqual(self.index.texts(partition, [hit.ref for hit in hits], spec),
                                     {ref: self.text(partition, ref.kind, spec, ref.n) for ref in refs})
                self.assertEqual(self.index.count(partition, spec), 4)
            self.assertEqual(self.index.models(partition), sorted(spec.id for spec in self.MODELS))
        self.assertEqual(self.index.search("CU-NOBODY", ONE, NEAR), [])

    def test_one_items_new_vectors_replace_those_of_its_family_and_no_other(self):
        self.fill()
        self.index.upsert(P1, "memory", ONE, [_row("same", 0, text="again")])
        self.assertEqual(self.index.count(P1, ONE, "memory"), 1)
        self.assertEqual(len(self.left()), 11)
        # Of one family: the vectors of either are found in both, and an item has one set.
        self.index.upsert(P1, "memory", NEW, [_row("same", 0, text="the newer model")])
        self.assertEqual([self.index.count(P1, spec, "memory") for spec in (OLD, NEW)], [1, 1])
        (hit,) = self.index.search(P1, OLD, NEAR, kinds=["memory"])
        self.assertEqual(self.index.texts(P1, [hit.ref], OLD), {hit.ref: "the newer model"})
        self.assertEqual(self.index.versions(P1, OLD, "memory", ["same"]), {"same": 0})
        self.assertEqual(self.index.models(P1, kinds=["memory"], besides=[OLD]), ["test/one", "test/two"])
        self.assertEqual(self.sink.total(metrics.COLLECTION_PARAM_MISMATCH), 0)

    def test_a_deletion_takes_what_it_names_and_nothing_else(self):
        self.fill()
        self.assertEqual(self.index.delete(P1, "memory", keys=["same"], model=ONE.id), 2)
        self.assertEqual(len(self.left()), 11)
        self.assertEqual(self.index.delete(P1, "memory", keys=["same"]), 4)
        self.assertEqual(self.index.delete(P1, model=TWO.id), 2)
        self.assertEqual({(partition, kind) for partition, kind, _ in self.left()}, {(P1, "part"), (P2, "memory"), (P2, "part")})
        self.assertEqual(self.index.delete(P1), 4)
        self.assertEqual({partition for partition, *_ in self.left()}, {P2})
        self.assertEqual(len(self.left()), 6)

    def test_an_edit_in_a_new_model_takes_the_items_old_text_in_the_others(self):
        self.fill()
        items = {"same": CurrentText(4, ["another"])}
        self.assertEqual(self.index.delete_outdated(P1, "memory", items, besides=NEW, sure=lambda: False), 0)
        self.assertEqual(self.index.delete_outdated(P1, "memory", items, besides=NEW, sure=lambda: True), 4)
        self.assertEqual({("CU-ZILLIZ-A", "memory", "one"), ("CU-ZILLIZ-A", "memory", "two")}, {
            (partition, kind, spec.name) for partition in (P1, P2) for kind in self.KINDS for spec in self.MODELS} - self.left())

    def test_awkward_labels_and_keys_stay_apart(self):
        kinds = ['a" or kind != "', "a:b", "a", "日本", "tab\there"]
        for kind in kinds:
            self.index.upsert(P1, kind, ONE, [_row(key, text=f"{kind}|{key}") for key in AWKWARD])
        for kind in kinds:
            refs = [ChunkRef(P1, kind, key, 0) for key in AWKWARD]
            self.assertEqual({hit.ref for hit in self.index.search(P1, ONE, NEAR, kinds=[kind])}, set(refs))
            self.assertEqual(self.index.texts(P1, refs, ONE), {ref: f"{kind}|{ref.key}" for ref in refs})
        self.assertEqual(self.index.delete(P1, kinds[0], keys=AWKWARD), len(AWKWARD))
        self.assertEqual([self.index.count(P1, ONE, kind) for kind in kinds], [0] + [len(AWKWARD)] * 4)

    def test_customers_of_one_physical_partition_keep_theirs(self):
        """More customers than a collection has physical partitions, each with an item of the same key."""
        for customer in self.CUSTOMERS:
            self.index.upsert(customer, "memory", ONE, [_row("one-key")])
        for customer in self.CUSTOMERS[:12]:
            self.index.upsert(customer, "memory", ONE, [_row("one-key", text="again")])
        self.index.delete(self.CUSTOMERS[0], "memory", keys=["one-key"])
        self.index.delete(self.CUSTOMERS[1])
        self.assertEqual([self.index.count(customer, ONE, "memory") for customer in self.CUSTOMERS], [0, 0] + [1] * 22)


@fake_milvus
class IsolationFakeTest(_Isolation):
    def connect(self):
        return FakeMilvus()


@real_milvus
class IsolationMilvusServerTest(_Isolation):
    def connect(self):
        database = database_on_milvus.MilvusDatabase()
        self.addCleanup(database.close)
        return database.client


del _Isolation


class _Room(_Sink):
    """A cluster that takes only so many collections, and one where others have our name."""

    def connect(self, collections=None):
        raise NotImplementedError

    def index_on(self, client):
        return ZillizVectors(lambda partition: client, consistency_level="Strong")

    def test_a_full_cluster_says_so_and_what_is_there_goes_on(self):
        client = self.connect(2)
        index = self.index_on(client)
        index.upsert(P1, "memory", ONE, [_row()])
        engine_rows.lambda_write(client, "memory", "earlier", DIMS, [])
        wider = _spec("wide", dims=6)
        for call in (lambda: index.ready(P1, wider), lambda: index.upsert(P1, "memory", wider, [_row(vector=[1.0] * 6)])):
            with self.assertRaises(VectorStoreFull) as refused:
                call()
            self.assertEqual(str(refused.exception), "VectorStoreFull")
        self.assertEqual((index.count(P1, wider), index.search(P1, wider, [1.0] * 6)), (0, []))
        index.ready(P1, TWO)
        self.assertEqual(index.upsert(P1, "part", TWO, [_row()]), 1)
        self.assertEqual((index.count(P1, ONE), index.count(P1, TWO)), (1, 1))
        self.assertEqual(sorted(client.list_collections()), ["memory_earlier", NAME])
        client.drop_collection("memory_earlier")
        index.ready(P1, wider)
        self.assertEqual(index.upsert(P1, "memory", wider, [_row(vector=[1.0] * 6)]), 1)

    def others(self, client):
        """Collections with our name that are not ours, each different from ours in one thing."""
        def made(description=zilliz.collection_description(DIMS), dims=DIMS, without=None, number=None, partitioned=True, **sizes):
            from pymilvus import DataType

            ours, index_params = zilliz.schema_for(client, dims)
            schema = client.create_schema(auto_id=False, enable_dynamic_field=True, description=description)
            for one in ours.fields:
                if one.name == number:
                    schema.add_field(field_name=one.name, datatype=DataType.INT64)
                elif one.name != without:
                    schema.add_field(field_name=one.name, datatype=one.dtype, is_primary=one.is_primary,
                                     is_partition_key=one.is_partition_key and partitioned, **{**one.params, **sizes.get(one.name, {})})
            return schema, index_params

        yield "no description", made(description="")
        yield "another description", made(description='{"layout": "mine"}')
        yield "another size", made(dims=DIMS + 1)
        yield "without a field", made(without="family")
        yield "a field of another type", made(number="kind")
        yield "a shorter field", made(item_key={"max_length": 20})
        yield "no partition key", made(partitioned=False)

    def test_a_collection_of_others_is_neither_written_nor_read_nor_cleared(self):
        client = self.connect()
        index = self.index_on(client)
        for what, (schema, index_params) in self.others(client):
            with self.subTest(what):
                client.create_collection(collection_name=NAME, schema=schema, index_params=index_params)
                theirs = {f.name: {"id": "1", "customer_id": P1, "vector": [1.0] * f.params.get("dim", 0)}.get(
                    f.name, 0 if f.dtype.name == "INT64" else "x") for f in schema.fields}
                client.insert(collection_name=NAME, data=[theirs])
                before = self.sink.total(metrics.ADAPTER_ERRORS, code="NameTaken")
                for call in (lambda: index.ready(P1, ONE), lambda: index.upsert(P1, "memory", ONE, [_row()])):
                    with self.assertRaises(NameTaken):
                        call()
                self.assertEqual((index.search(P1, ONE, NEAR), index.count(P1, ONE), index.versions(P1, ONE, "x", ["x"]),
                                  index.texts(P1, [ChunkRef(P1, "x", "x", 0)], ONE), index.models(P1), index.keys(P1, "x"),
                                  index.describe("x", ONE, partition=P1), index.holds(P1, ONE, "x", "x", "x", 1),
                                  index.delete(P1), index.delete(P1, "x", keys=["x"]),
                                  index.delete_outdated(P1, "x", {"x": CurrentText(9, ["y"])}, besides=TWO, sure=lambda: True)),
                                 ([], 0, {}, {}, [], {}, None, False, 0, 0, 0))
                self.assertGreater(self.sink.total(metrics.ADAPTER_ERRORS, code="NameTaken"), before)
                found = client.query(collection_name=NAME, filter='id == "1"', output_fields=["id"], consistency_level="Strong")
                self.assertEqual(len(found), 1)
                client.drop_collection(NAME)


@fake_milvus
class RoomFakeTest(_Room):
    def connect(self, collections=None):
        return FakeMilvus(collections)

    def test_a_refusal_is_a_full_cluster_by_its_code_or_its_words(self):
        for text, code, full in (("exceeded the limit number of collections", 102, True), ("whatever", 102, True),
                                 ("The number of collections has reached the limit of 5", 1100, True),
                                 ("exceeds the maximum number of collections allowed in the plan", None, True),
                                 ("rate limit exceeded", 8, False), ("collection not loaded", 101, False), ("no route", None, False)):
            with self.subTest(text):
                client = self.connect()
                with mock.patch.object(client, "create_collection", side_effect=FakeMilvusError(text, code=code)):
                    with self.assertRaises(VectorStoreFull if full else FakeMilvusError):
                        self.index_on(client).upsert(P1, "memory", ONE, [_row()])
                self.assertEqual([name for name, _ in client.calls if name in ("insert", "delete")], [])

    def test_a_lost_race_for_the_last_place_writes_into_the_winners_collection(self):
        client, winner = self.connect(1), self.connect(1)
        client.collections = winner.collections
        create = client.create_collection

        def raced(**kwargs):
            self.index_on(winner).upsert(P2, "memory", ONE, [_row()])
            client.create_collection = create
            raise FakeMilvusError("exceeded the limit number of collections", code=102)

        client.create_collection = raced
        self.assertEqual(self.index_on(client).upsert(P1, "memory", ONE, [_row()]), 1)
        self.assertEqual((self.index_on(client).count(P1, ONE), self.index_on(client).count(P2, ONE)), (1, 1))


@real_milvus
class RoomMilvusServerTest(_Room):
    def connect(self, collections=None):
        database = database_on_milvus.MilvusDatabase(collections)
        self.addCleanup(database.close)
        return database.client


del _Room


@real_milvus
class FirstWritesAtOnceMilvusServerTest(unittest.TestCase):
    """Customers whose first items arrive while the collection for them is being made."""

    def test_every_one_of_them_is_stored(self):
        database = database_on_milvus.MilvusDatabase()
        self.addCleanup(database.close)
        index = ZillizVectors(lambda partition: database.client, consistency_level="Strong")
        customers = [f"CU-FIRST-{n:02d}" for n in range(24)]
        errors = []

        def write(n):
            time.sleep(n * 0.06)
            try:
                index.upsert(customers[n], "memory", ONE, [_row()])
            except Exception as e:
                errors.append(e)

        writers = [threading.Thread(target=write, args=(n,)) for n in range(len(customers))]
        for writer in writers:
            writer.start()
        for writer in writers:
            writer.join()
        self.assertEqual(errors, [])
        self.assertEqual([index.count(customer, ONE, "memory") for customer in customers], [1] * len(customers))


@fake_milvus
class RequestTest(_Sink):
    """What reaches the cluster, call by call."""

    def setUp(self):
        super().setUp()
        self.client = FakeMilvus()
        self.index = ZillizVectors(lambda partition: self.client)

    def _write(self, partition=P1, kind="memory", keys=("a",), spec=ONE, **fields):
        return self.index.upsert(partition, kind, spec, [_row(key, 0, [1.0, float(i), 0.0, 0.0], **fields)
                                                         for i, key in enumerate(keys)])

    def _calls(self, *names):
        return [kwargs for name, kwargs in self.client.calls if name in names]

    def test_a_first_write_creates_then_deletes_then_inserts(self):
        self._write(keys=("a", "b"))
        asked = [name for name, _ in self.client.calls]
        self.assertEqual(asked, ["has_collection", "create_collection", "query", "delete", "insert"])
        (deleted,), (inserted,) = self._calls("delete"), self._calls("insert")
        self.assertEqual((deleted["collection_name"], deleted["filter"]), (
            NAME, f'customer_id == "{P1}" and (kind in ["memory"] and family == "test/one" and item_key in ["a", "b"])'))
        self.assertEqual([entry["customer_id"] for entry in inserted["data"]], [P1, P1])

    def test_a_search_asks_for_cosine_the_fields_and_every_label(self):
        self._write(kind="conversation")
        self.client.calls.clear()
        self.index.search(P1, NEW, NEAR, kinds=["conversation"], parents=["conv-1", 'c"2'], top_k=7)
        (sent,) = self._calls("search")
        self.assertEqual(sent["filter"], f'customer_id == "{P1}" and (kind in ["conversation"] and family == "test/large"'
                                         ' and parent in ["conv-1", "c\\"2"])')
        self.assertEqual((sent["limit"], sent["search_params"]), (7 + zilliz.TIE_ROOM, {"metric_type": "COSINE"}))
        self.assertNotIn("text", sent["output_fields"])
        self.assertNotIn("consistency_level", sent)

    def test_search_params_are_the_hosts_and_the_metric_is_not(self):
        index = ZillizVectors(lambda partition: self.client, search_params={"metric_type": "L2", "params": {"level": 3}})
        self._write()
        index.search(P1, ONE, NEAR)
        self.assertEqual(self._calls("search")[0]["search_params"], {"metric_type": "COSINE", "params": {"level": 3}})

    def everything(self, index):
        """Every call of the port that reads or removes, by name."""
        refs = [ChunkRef(P1, "memory", key, 0) for key in AWKWARD]
        return {
            "search": lambda: index.search(P1, ONE, NEAR), "search of a kind": lambda: index.search(P1, ONE, NEAR, kinds=["memory"]),
            "texts": lambda: index.texts(P1, refs, ONE), "count": lambda: index.count(P1, ONE),
            "count of a kind": lambda: index.count(P1, ONE, "memory"),
            "versions": lambda: index.versions(P1, ONE, "memory", AWKWARD),
            "holds": lambda: index.holds(P1, ONE, "memory", "a:b", "m", 1), "describe": lambda: index.describe("memory", ONE, partition=P1),
            "keys": lambda: index.keys(P1, "memory"), "models": lambda: index.models(P1),
            "delete_outdated": lambda: index.delete_outdated(
                P1, "memory", {key: CurrentText(9, ["x"]) for key in AWKWARD}, besides=TWO, sure=lambda: True),
            "delete of keys": lambda: index.delete(P1, "memory", keys=AWKWARD), "delete of a kind": lambda: index.delete(P1, "memory"),
            "delete": lambda: index.delete(P1),
        }

    def test_every_filter_sent_names_the_customer_and_a_model_reads_its_family_only(self):
        from encoding_library.utils.vector_db import TenantGuardedClient

        index = ZillizVectors(lambda partition: TenantGuardedClient(self.client, partition, "cluster-test"))
        for spec in (ONE, TWO):
            index.upsert(P1, "memory", spec, [_row(key) for key in AWKWARD])
        engine_rows.lambda_write(self.client, "memory", "earlier", DIMS, [])
        of_a_model = {"search", "search of a kind", "texts", "count", "count of a kind", "versions", "holds", "describe"}
        of_a_kind = {"search of a kind", "texts", "count of a kind", "versions", "holds", "describe", "keys", "delete_outdated",
                     "delete of keys", "delete of a kind"}
        for name, call in self.everything(index).items():
            with self.subTest(name):
                self.client.calls.clear()
                call()
                sent = self._calls("search", "query", "delete")
                self.assertTrue(sent)
                for one in sent:
                    whole = f'customer_id == "{P1}"'
                    self.assertTrue(one["filter"] == whole or one["filter"].startswith(f"{whole} and ("), one["filter"])
                    if one["collection_name"] == NAME:
                        self.assertEqual(name in of_a_model, ' == "test/one"' in one["filter"] and "family ==" in one["filter"], name)
                        self.assertEqual(name in of_a_kind, 'kind in ["memory"]' in one["filter"], name)

    def test_no_call_takes_a_condition_of_the_callers(self):
        """The labels come from the ModelSpec; a model or a kind that is asked for cannot be left out by a word more."""
        for name, method in inspect.getmembers(ZillizVectors, inspect.isfunction):
            parameters = set(inspect.signature(method).parameters)
            self.assertFalse(parameters & {"filter", "expression", "family", "extra", "where"}, name)
        for name in ("search", "texts", "count", "versions", "holds", "upsert", "describe"):
            self.assertIs(inspect.signature(getattr(ZillizVectors, name)).parameters["spec"].default, inspect.Parameter.empty, name)

    def test_a_client_issued_to_another_customer_is_refused_by_the_guard(self):
        from encoding_library.utils.vector_db import TenantGuardedClient, TenantIsolationError

        self._write()
        self._write(spec=TWO)
        index = ZillizVectors(lambda partition: TenantGuardedClient(self.client, P2, "cluster-test"))
        for name, call in {**self.everything(index), "upsert": lambda: index.upsert(P1, "memory", ONE, [_row()])}.items():
            with self.subTest(name), self.assertRaises(TenantIsolationError):
                call()
        self.assertEqual(self.index.count(P1, ONE), 1)

    def test_keys_too_many_or_too_long_for_one_filter_go_in_several(self):
        from encoding_library.utils.vector_db import TenantGuardedClient

        index = ZillizVectors(lambda partition: TenantGuardedClient(self.client, partition, "cluster-test"))
        keys = [f"{n:04d}" + 'k"' * 100 for n in range(700)]
        for _ in range(2):
            self.assertEqual(index.upsert(P1, "memory", ONE, [_row(key) for key in keys]), 700)
        self.assertEqual(index.count(P1, ONE), 700)
        self.client.calls.clear()
        self.assertEqual(index.delete(P1, "memory", keys=keys), 700)
        sent = [kwargs["filter"] for kwargs in self._calls("delete")]
        self.assertGreater(len(sent), 2)
        self.assertLessEqual(max(map(len, sent)), zilliz.DEFAULT_MAX_FILTER_CHARS)

    def test_a_search_over_many_parents_and_scopes_answers_as_one_filter_would(self):
        cut = ZillizVectors(lambda partition: self.client, max_filter_chars=220)
        self.index.upsert(P1, "conversation", ONE, [
            _row(f"m-{n:02d}", 0, [1.0, n / 10, 0.0, 0.0], parent=f"c-{n}", scope=f"s-{n % 5}") for n in range(20)])
        asked = {"parents": [f"c-{n}" for n in range(16)], "scopes": ["s-0", "s-1", "s-2", "s-3"], "top_k": 9,
                 "keys": [f"m-{n:02d}" for n in range(1, 19)]}
        expected = self.index.search(P1, ONE, NEAR, **asked)
        self.assertEqual(len(expected), 9)
        self.client.calls.clear()
        self.assertEqual(cut.search(P1, ONE, NEAR, **asked), expected)
        sent = [kwargs["filter"] for kwargs in self._calls("search")]
        self.assertGreater(len(sent), 4)
        self.assertEqual(len(sent), len(set(sent)))

    def test_a_long_key_list_takes_the_room_the_short_conditions_leave(self):
        self._write(kind="conversation")
        self.client.calls.clear()
        keys = [str(uuid.UUID(int=n)) for n in range(5000)]
        self.index.search(P1, ONE, NEAR, kinds=["conversation"], keys=keys, parents=["conv-1"])
        sent = [kwargs["filter"] for kwargs in self._calls("search")]
        self.assertEqual(len(sent), 4)
        asked = []
        for expression in sent:
            self.assertLessEqual(len(expression), zilliz.DEFAULT_MAX_FILTER_CHARS)
            asked += expression.split("item_key in [")[1].split("]")[0].replace('"', "").split(", ")
        self.assertEqual(asked, keys)

    def test_a_chunk_that_is_being_copied_beside_a_save_is_answered_once_and_with_the_saves_text(self):
        self.index.upsert(P1, "part", ONE, [_row("twice", n, [1.0, n / 10, 0.0, 0.0], text="saved") for n in range(2)])
        copies = [self.index.record(P1, "part", ONE, _row("twice", n, [1.0, n / 10, 0.0, 0.0], text="copied"), copied_with="")
                  for n in range(2)]
        self.client.insert(NAME, copies)
        self.index.upsert(P1, "memory", ONE, [_row(f"m{n}", 0, [1.0, 0.5 + n, 0.0, 0.0]) for n in range(3)])
        hits = self.index.search(P1, ONE, NEAR, top_k=4)
        self.assertEqual([(hit.ref.key, hit.ref.n) for hit in hits], [("twice", 0), ("twice", 1), ("m0", 0), ("m1", 0)])
        self.assertEqual(set(self.index.texts(P1, [hits[0].ref, hits[1].ref], ONE).values()), {"saved"})
        self.index.upsert(P1, "part", ONE, [_row("twice", 0, text="saved again")])
        self.assertEqual(self.index.count(P1, ONE, "part"), 1)

    def test_rows_are_inserted_in_batches(self):
        index = ZillizVectors(lambda partition: self.client, insert_batch=2)
        self.assertEqual(index.upsert(P1, "memory", ONE, [_row("a", n) for n in range(5)]), 5)
        self.assertEqual([len(kwargs["data"]) for kwargs in self._calls("insert")], [2, 2, 1])
        self.assertEqual(len(self._calls("delete")), 1)

    def test_a_model_left_out_is_not_asked_for_and_each_other_is_named_once(self):
        for kind in ("conversation", "memory"):
            for spec in (ONE, TWO, OLD, NEW):
                self._write(kind=kind, spec=spec)
        self.assertEqual(self.index.models(P1, besides=[ONE, TWO, OLD]), [])
        found = self.index.models(P1, besides=[ONE])
        self.assertEqual((len(found), found[-1], found[0].startswith("test/large-")), (2, TWO.id, True))
        self.assertEqual(self.index.models(P1, kinds=["part"]), [])

    def _refusing_deletes(self, times, code):
        client, refused = self.client, []

        class Refusing:
            def __getattr__(self, name):
                return getattr(client, name)

            def delete(self, **kwargs):
                if len(refused) < times:
                    refused.append(kwargs)
                    raise FakeMilvusError("refused", code=code)
                return client.delete(**kwargs)

        return Refusing(), refused

    def test_a_write_waits_for_a_collection_another_writer_is_still_creating(self):
        self._write(keys=("a", "b"))
        for write in (lambda index: index.upsert(P1, "memory", ONE, [_row()]),
                      lambda index: index.delete(P1, "memory", keys=["b"])):
            client, refused = self._refusing_deletes(3, zilliz_requests.NOT_LOADED)
            self.assertEqual(write(ZillizVectors(lambda partition: client)), 1)
            self.assertEqual(len(refused), 3)
        self.assertEqual(self.index.count(P1, ONE), 1)

    def test_what_a_write_reads_waits_too(self):
        self._write()
        real, refused = self.client.query, []

        def query(**kwargs):
            if len(refused) < 3:
                refused.append(kwargs)
                raise FakeMilvusError("collection not loaded", code=zilliz_requests.NOT_LOADED)
            return real(**kwargs)

        with mock.patch.object(self.client, "query", query):
            self.assertEqual(self._write(), 1)
        self.assertEqual(len(refused), 3)

    def test_it_waits_no_longer_than_it_was_told_and_for_no_other_error(self):
        self._write()
        not_loaded = zilliz_requests.NOT_LOADED
        for code, wait, calls in ((not_loaded, 0.2, 3), (not_loaded, 0, 1), (7, 30, 1), (None, 30, 1)):
            client, refused = self._refusing_deletes(10 ** 6, code)
            index = ZillizVectors(lambda partition: client, load_wait_seconds=wait)
            with self.assertRaisesRegex(FakeMilvusError, "refused"):
                index.upsert(P1, "memory", ONE, [_row()])
            self.assertLessEqual(len(refused), calls)
        self.assertEqual(self.index.count(P1, ONE), 1)

    def test_a_mismatch_is_logged_by_code_without_the_partition_or_the_text(self):
        self._write()
        with self.assertLogs("encoding_library.adapters.zilliz", level="WARNING") as logs:
            self._write(keys=("secret-key",), spec=replace(ONE, revision="r2"))
        self.assertEqual(len(logs.output), 1)
        self.assertIn("collection_param_mismatch adapter=zilliz kind=memory code=revision", logs.output[0])
        for private in (P1, "secret-key", "text"):
            self.assertNotIn(private, logs.output[0])

    def test_one_customers_other_parameters_say_nothing_of_anothers(self):
        self._write(P2, spec=replace(ONE, revision="r2"))
        self._write()
        self.assertEqual(self.sink.total(metrics.COLLECTION_PARAM_MISMATCH), 0)

    # --- partitions --------------------------------------------------------------
    def test_only_the_cluster_of_the_partition_asked_is_ever_opened(self):
        clients, asked = {P1: FakeMilvus(), P2: FakeMilvus()}, []
        index = ZillizVectors(lambda partition: asked.append(partition) or clients[partition])
        index.upsert(P1, "memory", ONE, [_row("mine")])
        index.upsert(P2, "memory", ONE, [_row("theirs")])
        asked.clear()
        clients[P2].calls.clear()
        theirs, mine = ChunkRef(P2, "memory", "theirs", 0), ChunkRef(P1, "memory", "mine", 0)
        self.assertEqual([h.ref for h in index.search(P1, ONE, NEAR, keys=["mine", "theirs"])], [mine])
        self.assertEqual(index.texts(P1, [theirs, mine], ONE), {mine: "text"})
        self.assertEqual((set(asked), clients[P2].calls), ({P1}, []))

    def test_a_call_without_a_usable_partition_never_reaches_a_cluster(self):
        self._write()
        self.client.calls.clear()
        for partition in ("", "   ", None, "x" * 65, "é" * 40):
            for call in (lambda p: self.index.search(p, ONE, NEAR), lambda p: self.index.count(p, ONE),
                         lambda p: self.index.texts(p, [ChunkRef(P1, "memory", "a", 0)], ONE), lambda p: self.index.delete(p),
                         lambda p: self.index.delete(p, "memory", keys=["a"]), lambda p: self.index.ready(p, ONE),
                         lambda p: self.index.models(p), lambda p: self.index.describe("memory", ONE, partition=p),
                         lambda p: self.index.upsert(p, "memory", ONE, [_row()])):
                with self.assertRaises(ValueError) as refused:
                    call(partition)
                self.assertNotIn("x" * 65, str(refused.exception))
        self.assertEqual(self.client.calls, [])

    # --- the collections by type --------------------------------------------------
    def older(self, kind="memory", key="old", model="one", customer=P1):
        rows = engine_rows.lambda_rows(kind, key, [("old text", NEAR)], customer_id=customer, title="T", client="c",
                                       created_at="2026", parent="conv", version=1)
        return engine_rows.lambda_write(self.client, kind, model, DIMS, rows, vendor="test")

    def rows_of(self, name, customer=P1):
        return [row for row in self.client.collections[name].rows if row["customer_id"] == customer]

    def test_no_read_but_keys_ever_asks_an_older_collection(self):
        name = self.older()
        self._write()
        for what, call in self.everything(self.index).items():
            if what.startswith(("delete of", "delete")) and what != "delete_outdated":
                continue
            self.client.calls.clear()
            call()
            asked = {kwargs["collection_name"] for kwargs in self._calls("search", "query", "delete")}
            self.assertEqual(name in asked, what == "keys", what)
        self.assertEqual(self.index.keys(P1, "memory"), {"old": None, "a": None})
        self.assertEqual({hit.ref.key for hit in self.index.search(P1, ONE, NEAR)}, {"a"})
        self.assertEqual(self.index.models(P1), [ONE.id])

    def test_a_write_never_makes_or_touches_an_older_collection(self):
        name = self.older()
        self._write(keys=("old",))
        self.assertEqual(len(self.rows_of(name)), 1)
        self.assertEqual(sorted(self.client.collections), [name, NAME])

    def test_a_deletion_clears_the_older_collections_first_and_then_the_new_one(self):
        for how in ({"kind": "memory", "keys": ["old"]}, {"kind": "memory"}, {}):
            with self.subTest(**how):
                name = self.older()
                self.older(customer=P2)
                self._write(keys=("old",))
                self.client.calls.clear()
                self.assertEqual(self.index.delete(P1, **how), 2)
                self.assertEqual([kwargs["collection_name"] for kwargs in self._calls("delete")], [name, NAME])
                self.assertEqual((self.rows_of(name), len(self.rows_of(name, P2))), ([], 1))
                self.index.delete(P2)

    def test_when_one_cannot_be_cleared_the_other_is_and_the_failure_is_raised(self):
        for down in (0, 1):
            with self.subTest(down=down):
                name = self.older()
                self._write(keys=("old",))
                names = [name, NAME]
                real = self.client.delete

                def delete(collection_name, **kwargs):
                    if collection_name == names[down]:
                        raise ConnectionError("away")
                    return real(collection_name, **kwargs)

                with mock.patch.object(self.client, "delete", delete), self.assertRaises(ConnectionError):
                    self.index.delete(P1, "memory", keys=["old"])
                self.assertEqual([len(self.rows_of(one)) for one in names], [1 - down, down])
                self.index.delete(P1)

    def test_one_models_deletion_leaves_the_others_older_collection(self):
        mine, others = self.older(model="one"), self.older(model="two")
        self.assertEqual(self.index.delete(P1, model=ONE.id), 1)
        self.assertEqual((self.rows_of(mine), len(self.rows_of(others))), ([], 1))


del _Sink


if __name__ == "__main__":
    unittest.main()
