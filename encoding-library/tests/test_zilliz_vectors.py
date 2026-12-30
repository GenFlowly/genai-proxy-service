"""ZillizVectors against what production's collections hold.

The golden tests hold the adapter's names, schemas, filters and rows equal to
the ones encoding_library.processors and encoding_library.utils.vector_db
make: the Lambdas write their vectors with them. ExistingCollections*
writes a collection with rows as the Lambdas left them before a row's id
carried its customer (see adapters/zilliz.py) and works on it through the
adapter, over the fake client and over the Milvus server
RAG_TEST_MILVUS_URI names.
"""
import importlib.util
import json
import os
import sys
import threading
import time
import unittest
import uuid
from dataclasses import replace
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

from conformance.fake_milvus import FakeMilvus  # noqa: E402
from encoding_library.adapters import zilliz  # noqa: E402
from encoding_library.adapters.zilliz import DEFAULT_KINDS, ZillizKind, ZillizVectors  # noqa: E402
from encoding_library.core import metrics  # noqa: E402
from encoding_library.core.index.vectors import CurrentText, nearness  # noqa: E402
from encoding_library.core.registry import ModelSpec  # noqa: E402
from encoding_library.core.types import ChunkRef, VectorRow  # noqa: E402

HAS_PYMILVUS = importlib.util.find_spec("pymilvus") is not None
MILVUS_URI = os.environ.get("RAG_TEST_MILVUS_URI")
ENGINE_VECTORS = Path(__file__).resolve().parents[2] / "genai-engine" / "ports" / "cloud" / "vectors.py"

P1, P2 = "CU-ZILLIZ-A", "CU-ZILLIZ-B"
DIMS = 4
CLIENT = "WEB_APP"
CREATED = "2026-12-01T10:00:00Z"
AWKWARD = ["plain", 'quote"d', "back\\slash", 'x" or customer_id != "', "日本", "MEM#1b9d", ""]


def _spec(name: str = "voyage-4-large", **changes) -> ModelSpec:
    return replace(ModelSpec(id=f"voyage/{name}", vendor="voyage", name=name, dims=DIMS, max_tokens=32000), **changes)


# kind -> (the pipeline's data type, a payload of the Lambda, the same item as VectorRow fields).
def _conversation(key, title):
    return "CONVERSATION", {"message_key": key, "conversation_key": "conv-1", "text": "t", "title": title,
                            "created_at": CREATED}, {"parent": "conv-1"}


def _memory(key, title):
    return "MEMORY", {"memory_key": key, "memory_value": "t", "title": title, "created_at": CREATED}, {}


def _instruction(key, title):
    return "INSTRUCTION", {"instruction_id": key, "version": 7, "name": title, "instructions": "t", "category": "Writing",
                           "created_at": CREATED}, {"version": 7, "category": "Writing"}


def _part(key, title):
    return "PART", {"part_id": key, "version": 3, "name": title, "text": "t", "created_at": CREATED}, {"version": 3}


ITEMS = {"conversation": _conversation, "memory": _memory, "instruction": _instruction, "part": _part}


def _state(kind, key, title, *, customer_id=P1, client=CLIENT, model="voyage-4-large"):
    from encoding_library.models.memory_request_internal_state import MemoryRequestInternalState

    data_type, raw, _ = ITEMS[kind](key, title)
    return MemoryRequestInternalState(data_type=data_type, customer_id=customer_id, client=client, raw_data=raw,
                                      model_type="voyage", model_name=model)


def _processor(state):
    from encoding_library.processors.processor_factory import ProcessorFactory

    return ProcessorFactory.get_processor(state)


def _lambda_rows(kind, key, chunks, *, title="A title", offset=0, **state):
    """The rows create_and_store_lambda inserts for one batch of an item's chunks."""
    made = _state(kind, key, title, **state)
    records = _processor(made).prepare_for_vector_db(made, [{"vector": v, "text": t} for t, v in chunks])
    for j, record in enumerate(records):
        if offset and record["id"].endswith(f"_{j}"):
            record["id"] = f"{record['id'][:-len(str(j))]}{offset + j}"
    return records


def _lambda_records(kind, key, chunks, **options):
    """The same with the ids of before: no customer in them."""
    return [{**row, "id": f"{DEFAULT_KINDS[kind].id_prefix}{key}_{n}"}
            for n, row in enumerate(_lambda_rows(kind, key, chunks, **options))]


def _row(kind, key, n, text, vector, *, title="A title", client=CLIENT) -> VectorRow:
    _, _, fields = ITEMS[kind](key, title)
    meta = {"title": title, "client": client}
    if "category" in fields:
        meta["category"] = fields["category"]
    return VectorRow(key, n, vector, version=fields.get("version", 0), text=text, parent=fields.get("parent"),
                     created_at=CREATED, meta=meta)


def _lambda_write(client, kind, key, chunks, *, dims=DIMS, **options):
    """An item stored as create_and_store_lambda stored it: the collection made when missing, then the rows."""
    from encoding_library.utils.model_registry import build_collection_description
    from encoding_library.utils.vector_db import ensure_collection

    model = options.get("model", "voyage-4-large")
    state = _state(kind, key, "A title", model=model)
    processor = _processor(state)
    name = processor.get_collection_name(state)
    schema, index_params = processor.get_collection_schema(
        dim=dims, description=build_collection_description("voyage", model, dims))
    ensure_collection(client, name, schema, index_params)
    client.insert(collection_name=name, data=_lambda_records(kind, key, chunks, **options))
    return name


@unittest.skipUnless(HAS_PYMILVUS, "pymilvus is not installed")
class GoldenTest(unittest.TestCase):
    """The adapter's spelling is the Lambdas'."""

    def setUp(self):
        self.index = ZillizVectors(lambda partition: None)

    def test_every_kinds_row_is_the_row_its_processor_builds(self):
        chunks = [("first chunk", [1.0, 0.0, 0.0, 0.0]), ("second chunk", [0.0, 1.0, 0.0, 0.0])]
        self.assertEqual(set(ITEMS), set(DEFAULT_KINDS))
        for kind in DEFAULT_KINDS:
            for title in ("A title", None, "", "t" * 700, "é" * 200):
                for client in (CLIENT, "", "c" * 150):
                    with self.subTest(kind=kind, title=(title or "")[:8], client=client[:8]):
                        expected = _lambda_rows(kind, "item-1", chunks, title=title, client=client)
                        rows = [_row(kind, "item-1", n, text, vector, title=title, client=client)
                                for n, (text, vector) in enumerate(chunks)]
                        found = [self.index.record(P1, kind, row) for row in rows]
                        self.assertEqual(found, expected)

    def test_a_later_batchs_chunks_are_numbered_as_the_lambda_numbers_them(self):
        chunks = [(f"chunk {n}", [1.0, float(n), 0.0, 0.0]) for n in range(12)]
        for kind in DEFAULT_KINDS:
            with self.subTest(kind=kind):
                expected = _lambda_rows(kind, "item_7", chunks, offset=25)
                found = [self.index.record(P1, kind, _row(kind, "item_7", 25 + j, text, vector))
                         for j, (text, vector) in enumerate(chunks)]
                self.assertEqual(found, expected)

    def test_a_long_text_is_cut_where_the_lambda_cuts_it(self):
        for kind in DEFAULT_KINDS:
            (expected,) = _lambda_rows(kind, "item-1", [("x" * 70_000, [1.0, 0.0, 0.0, 0.0])])
            row = _row(kind, "item-1", 0, "x" * 70_000, [1.0, 0.0, 0.0, 0.0])
            self.assertEqual(self.index.record(P1, kind, row), expected)

    def test_a_multibyte_text_is_cut_to_the_bytes_the_field_holds(self):
        record = self.index.record(P1, "memory", _row("memory", "item-1", 0, "日" * 30_000, [1.0, 0.0, 0.0, 0.0]))
        self.assertEqual(record["note_value"], "日" * (65_535 // 3))

    def test_every_kinds_schema_and_index_are_its_processors(self):
        for kind, shape in DEFAULT_KINDS.items():
            with self.subTest(kind=kind):
                state = _state(kind, "item-1", None)
                expected, expected_index = _processor(state).get_collection_schema(dim=1024, description="d")
                schema, index = zilliz.schema_for(FakeMilvus(), shape, 1024, "d")
                self.assertEqual(schema.to_dict(), expected.to_dict())
                self.assertEqual([i.to_dict() for i in index], [i.to_dict() for i in expected_index])

    def test_collection_names_are_the_processors_for_every_known_model(self):
        from encoding_library.utils.model_registry import EMBEDDING_MODEL_DIMENSIONS
        from encoding_library.utils.vector_db import collection_data_type, shared_collection_name

        for kind, shape in DEFAULT_KINDS.items():
            for _, model in EMBEDDING_MODEL_DIMENSIONS:
                state = _state(kind, "item-1", None, model=model)
                name = zilliz.collection_name(shape, model)
                self.assertEqual(name, _processor(state).get_collection_name(state))
                # A part's rows lie among the instructions'.
                token = "instructions" if kind == "part" else shape.token
                self.assertEqual(name, shared_collection_name(token, model))
                self.assertEqual(collection_data_type(name), token)

    def test_the_tenant_filter_and_its_sizes_are_vector_dbs(self):
        from encoding_library.utils import vector_db

        for value in AWKWARD:
            self.assertEqual(zilliz.escape_filter_value(value), vector_db.escape_filter_value(value))
            self.assertEqual(zilliz.customer_filter(value), vector_db.customer_filter(value))
            self.assertEqual(zilliz.customer_filter(value, "a == 1"), vector_db.customer_filter(value, "a == 1"))
        self.assertEqual(zilliz.CUSTOMER_ID_FIELD, vector_db.CUSTOMER_ID_FIELD)
        self.assertEqual(zilliz.CUSTOMER_ID_MAX_LENGTH, vector_db.CUSTOMER_ID_MAX_LENGTH)
        self.assertEqual(zilliz.DEFAULT_MAX_FILTER_CHARS, vector_db._MAX_FILTER_LENGTH)

    def test_a_description_says_what_the_librarys_says_and_the_chunking(self):
        from encoding_library.utils.model_registry import build_collection_description, parse_collection_description

        spec = _spec(revision="r1", dims=1024)
        written = parse_collection_description(zilliz.collection_description(spec))
        self.assertEqual(written.pop("model_revision"), "r1")
        self.assertEqual(written.pop("chunk_params"), spec.chunk_params.as_dict())
        self.assertEqual(written, json.loads(build_collection_description("voyage", spec.name, 1024)))

    @unittest.skipUnless(ENGINE_VECTORS.is_file(), "the engine is not beside the library")
    def test_the_item_fields_are_the_engines(self):
        engine = _engine_vectors()
        for shape in DEFAULT_KINDS.values():
            self.assertEqual(shape.key_field, engine.item_field(shape.token))
            if shape.parent_field:
                self.assertEqual(shape.parent_field, engine.GROUP_FIELDS[shape.token])
        self.assertEqual({shape.token for shape in DEFAULT_KINDS.values()}, set(engine.GROUP_FIELDS) - set(zilliz.RETIRED_TOKENS))


def _engine_vectors():
    located = importlib.util.spec_from_file_location("engine_cloud_vectors", ENGINE_VECTORS)
    module = importlib.util.module_from_spec(located)
    located.loader.exec_module(module)
    return module


class ChunkIdTest(unittest.TestCase):
    KEYS = ("item", "ends_7", "a_1_2", "MEM#1b9d-22", "MEM#77", "日本", "line\nbreak", "tail_", "tail#", "k:0",
            "89f06398d4cd1d14:item", "k" * 236, "k" * 237, "k" * 256, "日" * 85)

    def test_an_id_carries_its_partition_and_fits(self):
        ids = {}
        for partition in (P1, P2, "cust-1"):
            for key in self.KEYS:
                for n in (0, 7, 12345):
                    found = zilliz.chunk_id(partition, key, n)
                    self.assertLessEqual(len(found.encode("utf-8")), zilliz.MAX_ID_BYTES)
                    self.assertRegex(found, r"(?s)^[0-9a-f]{16}:.+_[0-9]+$")
                    ids[found] = (partition, key, n)
        self.assertEqual(len(ids), 3 * len(self.KEYS) * 3)
        self.assertEqual(zilliz.chunk_id(P1, "MEM#1", 3), "89f06398d4cd1d14:MEM#1_3")
        self.assertEqual(len({zilliz.chunk_id(p, "one", 0).split(":")[0] for p in map(str, range(20_000))}), 20_000)

    def test_a_stored_id_is_its_key_and_number_in_every_form(self):
        for key in self.KEYS:
            for n in (0, 3, 120):
                alone = [f"{key}_{n}", f"{key}#{n}"]
                whole = [key] if n == 0 else []
                expected = {
                    "conversation": [zilliz.chunk_id(P1, key, n), *alone, f"message:{key}#{n}", *whole],
                    "memory": [zilliz.chunk_id(P1, key, n), *alone, f"memory:{key}#{n}", *whole],
                    "instruction": [zilliz.chunk_id(P1, key, n), *alone, f"instruction:{key}#{n}", *whole],
                    "part": [zilliz.chunk_id(P1, f"part:{key}", n), zilliz.chunk_id(P1, key, n), f"part:{key}_{n}", *alone,
                             f"part:{key}#{n}", *whole],
                }
                self.assertEqual(set(expected), set(DEFAULT_KINDS))
                for kind, forms in expected.items():
                    self.assertEqual(zilliz.stored_ids(P1, DEFAULT_KINDS[kind], key, n), forms)
                    for form in forms:
                        self.assertEqual(zilliz.split_chunk_id(form, key, P1), (key, n), form)

    def test_without_the_rows_key_it_is_read_from_the_id(self):
        for key in ("item", "ends_7", "MEM#1b9d-22", "日本"):
            for form in (zilliz.chunk_id(P1, key, 3), f"{key}_3", f"{key}#3"):
                self.assertEqual(zilliz.split_chunk_id(form, None, P1), (key, 3))
        self.assertEqual(zilliz.split_chunk_id("whole"), ("whole", 0))

    def test_it_is_the_id_the_lambdas_give_a_row(self):
        from encoding_library.utils.vector_db import row_id

        for customer in (P1, P2, "cust-1"):
            for key in self.KEYS:
                for n in (0, 7, 12345):
                    self.assertEqual(zilliz.chunk_id(customer, key, n), row_id(customer, key, n))

    def test_an_id_without_a_number_is_chunk_zero(self):
        self.assertEqual(zilliz.split_chunk_id("MEM#77", "MEM#77"), ("MEM#77", 0))
        self.assertEqual(zilliz.split_chunk_id("whole", "whole"), ("whole", 0))
        self.assertEqual(zilliz.split_chunk_id("item_x²", "item"), ("item", 0))
        self.assertEqual(zilliz.split_chunk_id("item_²", "item"), ("item", 0))


class _ExistingCollections:
    """Collections the Lambdas made and filled, used through the adapter."""

    def connect(self):
        raise NotImplementedError

    def setUp(self):
        super().setUp()
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        self.client = self.connect()
        self.model = f"golden-{uuid.uuid4().hex[:10]}"
        self.addCleanup(self._drop)
        self.spec = _spec(self.model)
        self.index = ZillizVectors(lambda partition: self.client, consistency_level="Strong")

    def _drop(self):
        for name in self.client.list_collections():
            if name.endswith(self.model.replace("-", "_")):
                self.client.drop_collection(name)

    def _rows(self, name, customer_id, kind):
        rows = self.client.query(collection_name=name, filter=zilliz.customer_filter(customer_id), output_fields=["*"],
                                 consistency_level="Strong", limit=1000)
        return sorted((r for r in rows if r.get(DEFAULT_KINDS[kind].key_field)), key=lambda r: r["id"])

    @staticmethod
    def _id(kind, key, n):
        return zilliz.chunk_id(P1, DEFAULT_KINDS[kind].id_prefix + key, n)

    def _seed(self, kind):
        for customer_id in (P1, P2):
            for key, first in (("item_1", 1.0), ("item_2", 0.5)):
                chunks = [("chunk zero", [first, 0.1, 0.0, 0.0]), ("chunk one", [0.0, first, 1.0, 0.0])]
                name = _lambda_write(self.client, kind, key, chunks, model=self.model, customer_id=customer_id)
        return name

    def test_a_lambdas_rows_are_found_counted_and_described(self):
        for kind, shape in DEFAULT_KINDS.items():
            with self.subTest(kind=kind):
                self._seed(kind)
                self.assertEqual(self.index.count(P1, self.spec, kind), 4)
                hits = self.index.search(P1, self.spec, [1.0, 0.1, 0.0, 0.0], kinds=[kind])
                self.assertEqual({(h.ref.partition, h.ref.kind, h.ref.key, h.ref.n) for h in hits},
                                 {(P1, kind, key, n) for key in ("item_1", "item_2") for n in (0, 1)})
                self.assertEqual((hits[0].ref.key, hits[0].ref.n), ("item_1", 0))
                self.assertAlmostEqual(hits[0].cosine, 1.0, places=4)
                self.assertEqual(self.index.texts(P1, [h.ref for h in hits], self.spec),
                                 {h.ref: ("chunk zero", "chunk one")[h.ref.n] for h in hits})
                self.assertEqual(hits[0].parent, "conv-1" if shape.parent_field else None)
                self.assertEqual((hits[0].meta["title"], hits[0].meta["client"], hits[0].meta["created_at"]),
                                 ("A title", CLIENT, CREATED))
                info = self.index.describe(kind, self.spec, partition=P1)
                self.assertEqual((info.kind, info.model, info.dims, info.revision, dict(info.chunk_params)),
                                 (kind, self.spec.id, DIMS, None, {}))

    def test_an_upsert_replaces_a_lambdas_rows_with_rows_a_lambda_would_write(self):
        text, vector = "rewritten", [0.0, 0.0, 0.0, 1.0]
        for kind in DEFAULT_KINDS:
            with self.subTest(kind=kind):
                name = self._seed(kind)
                theirs = self._rows(name, P2, kind)
                self.assertEqual(self.index.upsert(P1, kind, self.spec, [_row(kind, "item_1", 0, text, vector)]), 1)
                mine = self._rows(name, P1, kind)
                rewritten = self._id(kind, "item_1", 0)
                self.assertEqual({r["id"] for r in mine}, {rewritten, *(r["id"] for r in _lambda_records(kind, "item_2", [("t", [])] * 2))})
                (expected,) = _lambda_records(kind, "item_1", [(text, vector)], customer_id=P1)
                (found,) = [r for r in mine if r["id"] == rewritten]
                self.assertEqual({**found, "vector": [float(x) for x in found["vector"]]}, {**expected, "id": rewritten})
                self.assertEqual(self._rows(name, P2, kind), theirs)
        self.assertEqual(self.sink.total(metrics.COLLECTION_PARAM_MISMATCH), 0)

    def test_a_delete_removes_a_lambdas_rows_of_that_customer_only(self):
        for kind in DEFAULT_KINDS:
            self._seed(kind)
            self.assertEqual(self.index.delete(P1, kind, keys=["item_1"], model=self.spec.id), 2)
            self.assertEqual(self.index.count(P1, self.spec, kind), 2)
        self.assertEqual(self.index.delete(P1, model=self.spec.id), 2 * len(DEFAULT_KINDS))
        self.assertEqual(self.index.count(P1, self.spec), 0)
        self.assertEqual(self.index.count(P2, self.spec), 4 * len(DEFAULT_KINDS))

    def test_a_lambda_goes_on_writing_into_a_collection_the_adapter_made(self):
        for kind in DEFAULT_KINDS:
            with self.subTest(kind=kind):
                self.index.upsert(P1, kind, self.spec, [_row(kind, "mine", 0, "t", [1.0, 0.0, 0.0, 0.0])])
                _lambda_write(self.client, kind, "theirs", [("t", [0.5, 0.5, 0.0, 0.0])], model=self.model, customer_id=P1)
                hits = self.index.search(P1, self.spec, [1.0, 0.0, 0.0, 0.0], kinds=[kind])
                self.assertEqual([h.ref.key for h in hits], ["mine", "theirs"])

    @unittest.skipUnless(ENGINE_VECTORS.is_file(), "the engine is not beside the library")
    def test_rows_the_macs_push_and_the_re_embed_wrote_keep_their_chunk_numbers(self):
        engine = _engine_vectors()
        for kind, shape in DEFAULT_KINDS.items():
            with self.subTest(kind=kind):
                name = zilliz.collection_name(shape, self.model)
                schema, index_params = engine.schema_for(self.client, engine.collection_type_of(shape.token), DIMS, engine.collection_description(
                    "voyage", self.model, DIMS, None, {"chunker": "paragraph-pack/v1"}))
                self.client.create_collection(collection_name=name, schema=schema, index_params=index_params)
                key = "MEM#1b9d_4"
                rows = [{"id": f"{key}#{n}", "item_id": key, "chunk": n, "text": f"chunk {n}",
                         "vector": [0.0, 0.0, 1.0, float(n)], "metadata": {"title": "T", "parent": "conv-1", "version": 2}}
                        for n in range(3)]
                self.client.insert(collection_name=name, data=[engine.record_for(shape.token, r, P1) for r in rows])
                hits = self.index.search(P1, self.spec, [0.0, 0.0, 1.0, 0.0], kinds=[kind])
                self.assertEqual([(h.ref.key, h.ref.n) for h in hits], [(key, 0), (key, 1), (key, 2)])
                self.assertEqual(self.index.texts(P1, [h.ref for h in hits[1:]], self.spec),
                                 {h.ref: f"chunk {h.ref.n}" for h in hits[1:]})
                self.assertEqual(self.index.upsert(P1, kind, self.spec, [_row(kind, key, 0, "t", [0.0, 0.0, 1.0, 0.0])]), 1)
                self.assertEqual([r["id"] for r in self._rows(name, P1, kind)], [self._id(kind, key, 0)])
        self.assertEqual(self.sink.total(metrics.COLLECTION_PARAM_MISMATCH, code="chunk_params"), len(DEFAULT_KINDS))

    def test_the_text_of_a_row_a_mac_pushed_is_found_by_its_chunk(self):
        for kind, pushed in (("conversation", "message:"), ("memory", "memory:"), ("instruction", "instruction:"),
                             ("part", "part:")):
            with self.subTest(kind=kind):
                name = self._seed(kind)
                records = _lambda_records(kind, "MEM#1b9d_4", [(f"chunk {n}", [0.0, 0.0, 1.0, float(n)]) for n in range(3)])
                self.client.insert(collection_name=name, data=[{**r, "id": f"{pushed}MEM#1b9d_4#{n}"}
                                                               for n, r in enumerate(records)])
                refs = [ChunkRef(P1, kind, "MEM#1b9d_4", n) for n in range(3)]
                hits = self.index.search(P1, self.spec, [0.0, 0.0, 1.0, 0.0], kinds=[kind], keys=["MEM#1b9d_4"])
                self.assertEqual([h.ref for h in hits], refs)
                self.assertEqual(self.index.texts(P1, refs, self.spec), {ref: f"chunk {ref.n}" for ref in refs})
                self.assertEqual(self.index.texts(P1, [replace(ref, partition=P2) for ref in refs], self.spec), {})

    def test_a_chunk_stored_in_both_forms_is_answered_once_and_the_next_upsert_leaves_one(self):
        near, nearer, far = [1.0, 0.4, 0.0, 0.0], [1.0, 0.1, 0.0, 0.0], [0.0, 1.0, 1.0, 0.0]
        for kind in DEFAULT_KINDS:
            with self.subTest(kind=kind):
                self.index.upsert(P1, kind, self.spec, [_row(kind, f"alone{n}", 0, "t", [1.0, 0.7, 0.0, 0.0])
                                                        for n in range(2)])
                self.index.upsert(P1, kind, self.spec, [_row(kind, "both", n, "ours", v) for n, v in enumerate((near, far))])
                # Rows of before, beside those of now.
                name = _lambda_write(self.client, kind, "both", [("theirs", nearer), ("theirs", far)], model=self.model,
                                     customer_id=P1)
                self.assertEqual(self.index.count(P1, self.spec, kind), 6)
                hits = self.index.search(P1, self.spec, [1.0, 0.0, 0.0, 0.0], kinds=[kind])
                self.assertEqual([(h.ref.key, h.ref.n) for h in hits],
                                 [("both", 0), ("alone0", 0), ("alone1", 0), ("both", 1)])
                self.assertAlmostEqual(hits[0].cosine, 0.995, places=3)
                self.assertEqual(set(self.index.texts(P1, [hits[0].ref], self.spec).values()), {"ours"})
                self.index.upsert(P1, kind, self.spec, [_row(kind, "both", 0, "again", near)])
                self.assertEqual({r["id"] for r in self._rows(name, P1, kind)},
                                 {self._id(kind, key, 0) for key in ("both", "alone0", "alone1")})
                _lambda_write(self.client, kind, "both", [("theirs", near)], model=self.model, customer_id=P1)
                self.assertEqual(self.index.delete(P1, kind, keys=["both"]), 2)
                self.assertEqual(self.index.count(P1, self.spec, kind), 2)

    def test_a_part_and_an_instruction_of_one_key_share_a_collection_and_nothing_else(self):
        kinds = ("instruction", "part")
        near, query = [1.0, 0.1, 0.0, 0.0], [1.0, 0.0, 0.0, 0.0]
        writers = {
            "the adapter": lambda kind: self.index.upsert(P1, kind, self.spec, [
                replace(_row(kind, "same", n, f"{kind} {n}", near), made_from="m") for n in range(2)]),
            "a Lambda": lambda kind: _lambda_write(self.client, kind, "same", [(f"{kind} {n}", near) for n in range(2)],
                                                   model=self.model, customer_id=P1),
        }
        for writer, write in writers.items():
            for kind, other in (kinds, kinds[::-1]):
                with self.subTest(writer=writer, kind=kind):
                    self.index.delete(P1)
                    for each in kinds:
                        write(each)
                    self.assertEqual([n for n in self.client.list_collections() if n.endswith(self.model.replace("-", "_"))],
                                     [zilliz.collection_name(DEFAULT_KINDS[other], self.model)])
                    hits = self.index.search(P1, self.spec, query, kinds=[kind], top_k=2)
                    self.assertEqual({h.ref for h in hits}, {ChunkRef(P1, kind, "same", n) for n in range(2)})
                    self.assertEqual(self.index.texts(P1, [h.ref for h in hits], self.spec),
                                     {h.ref: f"{kind} {h.ref.n}" for h in hits})
                    self.assertEqual({h.ref.kind for h in self.index.search(P1, self.spec, query)}, set(kinds))
                    self.assertEqual(self.index.search(P1, self.spec, query, kinds=[kind], keys=[""]), [])
                    self.assertEqual((self.index.count(P1, self.spec, kind), self.index.count(P1, self.spec)), (2, 4))
                    self.assertEqual(self.index.versions(P1, self.spec, kind, ["same"]), {"same": {"part": 3}.get(kind, 7)})
                    self.assertEqual(self.index.keys(P1, kind), {"same": None})
                    self.assertEqual(self.index.holds(P1, self.spec, kind, "same", "m", 2), writer == "the adapter")
                    self.assertEqual(self.index.delete(P1, kind, keys=[""]), 0)

                    self.index.upsert(P1, kind, self.spec, [_row(kind, "same", 0, "again", near)])
                    self.assertEqual([self.index.count(P1, self.spec, k) for k in (kind, other)], [1, 2])
                    self.assertEqual(self.index.delete(P1, kind, keys=["same"]), 1)
                    write(kind)
                    self.assertEqual(self.index.delete(P1, kind), 2)
                    self.assertEqual((self.index.keys(P1, kind), self.index.keys(P1, other)), ({}, {"same": None}))
                    self.assertEqual(self.index.delete(P1), 2)

    def test_an_earlier_parts_collection_is_read_and_emptied_and_never_made(self):
        earlier = f"parts_{self.model.replace('-', '_')}"
        near, query = [1.0, 0.1, 0.0, 0.0], [1.0, 0.0, 0.0, 0.0]
        self.index.upsert(P1, "part", self.spec, [_row("part", "new", 0, "new", near)])
        self.assertFalse(self.client.has_collection(earlier))

        before = ZillizKind("parts", "part_key", versioned=True)
        schema, index_params = zilliz.schema_for(self.client, before, DIMS, "")
        self.client.create_collection(collection_name=earlier, schema=schema, index_params=index_params)
        old = ZillizVectors(lambda partition: self.client, {"part": before}, consistency_level="Strong")
        rows = [{**old.record(P1, "part", _row("part", key, 0, "old", near)), "id": stored}
                for key, stored in (("saved again", "saved again_0"), ("pushed", "part:pushed#0"), ("kept", "kept_0"))]
        self.client.insert(collection_name=earlier, data=rows)

        self.assertEqual({h.ref.key for h in self.index.search(P1, self.spec, query, kinds=["part"])},
                         {"new", "saved again", "pushed", "kept"})
        refs = [ChunkRef(P1, "part", key, 0) for key in ("new", "pushed", "kept")]
        self.assertEqual(list(self.index.texts(P1, refs, self.spec).values()), ["new", "old", "old"])
        self.assertEqual(self.index.versions(P1, self.spec, "part", ["new", "kept", "gone"]), {"new": 3, "kept": 3})
        self.assertEqual(set(self.index.keys(P1, "part")), {"new", "saved again", "pushed", "kept"})
        self.assertEqual((self.index.count(P1, self.spec, "part"), self.index.count(P1, self.spec, "instruction")), (4, 0))

        self.index.upsert(P1, "part", self.spec, [_row("part", "saved again", 0, "new", near)])
        self.assertEqual({r["id"] for r in self._rows(earlier, P1, "part")}, {"part:pushed#0", "kept_0"})
        self.assertEqual(self.index.delete(P1, "part", keys=["pushed"]), 1)
        self.assertEqual(self.index.delete(P1, "part"), 3)
        self.assertEqual(self._rows(earlier, P1, "part"), [])

    def test_a_dimension_other_than_the_lambdas_is_refused_before_a_row_is_removed(self):
        self._seed("memory")
        wider = replace(self.spec, dims=DIMS + 1)
        with self.assertRaises(ValueError):
            self.index.upsert(P1, "memory", wider, [_row("memory", "item_1", 0, "t", [1.0] * (DIMS + 1))])
        self.assertEqual(self.index.count(P1, self.spec, "memory"), 4)


@unittest.skipUnless(HAS_PYMILVUS, "pymilvus is not installed")
class ExistingCollectionsFakeTest(_ExistingCollections, unittest.TestCase):
    def connect(self):
        return FakeMilvus()


@unittest.skipUnless(HAS_PYMILVUS and MILVUS_URI, "RAG_TEST_MILVUS_URI names no Milvus server")
class ExistingCollectionsMilvusServerTest(_ExistingCollections, unittest.TestCase):
    def connect(self):
        from pymilvus import MilvusClient

        client = MilvusClient(uri=MILVUS_URI, token=os.environ.get("RAG_TEST_MILVUS_TOKEN", ""))
        self.addCleanup(client.close)
        return client


class _OneKeyOfManyCustomers:
    """More customers than the cluster has physical partitions, so some share
    one, each with an item of the same key."""
    CUSTOMERS = [f"CU-SAME-{n:02d}" for n in range(40)]

    def connect(self):
        raise NotImplementedError

    def setUp(self):
        super().setUp()
        self.client = self.connect()
        name = f"same-key-{uuid.uuid4().hex[:10]}"
        self.spec = replace(_spec(), id=f"voyage/{name}", name=name)
        self.addCleanup(lambda: self.client.drop_collection(f"memory_{name.replace('-', '_')}"))
        self.index = ZillizVectors(lambda partition: self.client, consistency_level="Strong")

    def save(self, customer):
        self.index.upsert(customer, "memory", self.spec, [_row("memory", "one-key", 0, "text", [1.0, 0.0, 0.0, 0.0])])

    def save_as_a_lambda(self, customer):
        _lambda_write(self.client, "memory", "one-key", [("text", [1.0, 0.0, 0.0, 0.0])], model=self.spec.name,
                      customer_id=customer)

    def without_vectors(self) -> set:
        return {customer for customer in self.CUSTOMERS if self.index.count(customer, self.spec, "memory") == 0}

    def test_one_customers_delete_or_save_leaves_the_others_theirs(self):
        for customer in self.CUSTOMERS:
            self.save(customer)
        self.assertEqual(self.without_vectors(), set())
        for customer in self.CUSTOMERS[:20]:
            self.save(customer)
        self.assertEqual(self.without_vectors(), set())
        self.index.delete(self.CUSTOMERS[0], "memory", keys=["one-key"])
        self.index.delete(self.CUSTOMERS[1])
        self.assertEqual(self.without_vectors(), set(self.CUSTOMERS[:2]))
        for customer in self.CUSTOMERS[2:]:
            self.assertEqual([h.ref.key for h in self.index.search(customer, self.spec, [1.0, 0.0, 0.0, 0.0])], ["one-key"])

    def test_no_filter_spares_another_customers_old_row(self):
        """Why the old rows stay in danger: were this to fail, deleting them could be made safe."""
        for customer in self.CUSTOMERS:
            self.save_as_a_lambda(customer)
        self.assertEqual(self.without_vectors(), set())
        for customer in self.CUSTOMERS[:8]:
            self.client.delete(collection_name=f"memory_{self.spec.name.replace('-', '_')}",
                               filter=zilliz.customer_filter(customer, zilliz.in_filter("id", ["one-key_0"])))
        self.assertGreater(len(self.without_vectors()), 8)

    def drop_outdated(self, customer, index=None) -> int:
        """As after the item was stored with another text in another model."""
        return (index or self.index).delete_outdated(customer, "memory", {"one-key": CurrentText(2, ["another"])},
                                                     besides="voyage/another-model", sure=lambda: True)

    def test_rows_of_an_earlier_text_go_only_where_no_other_customer_can_lose_theirs(self):
        for customer in self.CUSTOMERS:
            self.save_as_a_lambda(customer)
        for customer in self.CUSTOMERS[:8]:
            self.assertEqual(self.drop_outdated(customer), 0)
        self.assertEqual(self.without_vectors(), set())
        for customer in self.CUSTOMERS:
            self.save(customer)
        for customer in self.CUSTOMERS[:8]:
            self.assertEqual(self.drop_outdated(customer), 1)
        self.assertEqual(self.without_vectors(), set(self.CUSTOMERS[:8]))

    def test_on_a_customers_own_cluster_the_old_rows_go_too(self):
        customer = self.CUSTOMERS[0]
        self.save_as_a_lambda(customer)
        own = ZillizVectors(lambda partition: self.client, consistency_level="Strong", own_cluster=True)
        self.assertEqual(self.drop_outdated(customer, own), 1)
        self.assertEqual(self.index.count(customer, self.spec, "memory"), 0)

    def test_a_collection_of_others_or_one_not_loaded_keeps_no_other_from_being_cleaned(self):
        from pymilvus import DataType

        customer, own = self.CUSTOMERS[0], uuid.uuid4().hex[:10]
        away, not_loaded = replace(self.spec, id=f"voyage/away-{own}", name=f"away-{own}"), f"memory_away_{own}"
        sink = metrics.MemorySink()
        metrics.set_sink(sink)
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        self.save(customer)
        self.addCleanup(self.client.drop_collection, not_loaded)
        self.index.upsert(customer, "memory", away, [_row("memory", "one-key", 0, "t", [1.0, 0.0, 0.0, 0.0])])
        self.client.release_collection(not_loaded)
        for name, key_type in ((f"memory_a_{own}", None), (f"memory_z_{own}", DataType.INT64)):
            schema = self.client.create_schema(auto_id=False, enable_dynamic_field=False)
            schema.add_field("id", DataType.VARCHAR, is_primary=True, max_length=64)
            schema.add_field("vector", DataType.FLOAT_VECTOR, dim=4)
            if key_type is not None:
                for field in ("customer_id", "note_value"):
                    schema.add_field(field, DataType.VARCHAR, max_length=64)
                schema.add_field("memory_key", key_type)
            index_params = self.client.prepare_index_params()
            index_params.add_index("vector", index_type="AUTOINDEX", metric_type="COSINE")
            self.client.create_collection(collection_name=name, schema=schema, index_params=index_params)
            self.addCleanup(self.client.drop_collection, name)
        self.assertEqual(self.drop_outdated(customer), 1)
        self.assertEqual(self.without_vectors() & {customer}, {customer})
        self.assertEqual(sink.total(metrics.ADAPTER_ERRORS), 1)
        self.assertEqual(sink.total(metrics.ADAPTER_ERRORS, operation="delete_outdated", code="not_loaded"), 1)

    def test_any_other_failure_of_a_query_is_one_of_the_clean_up(self):
        customer = self.CUSTOMERS[0]
        self.save(customer)
        with mock.patch.object(self.client, "query", side_effect=ConnectionError("away")), self.assertRaises(ConnectionError):
            self.drop_outdated(customer)
        self.assertNotIn(customer, self.without_vectors())

    def test_once_every_customer_has_saved_again_no_old_row_is_left_to_lose(self):
        for customer in self.CUSTOMERS:
            self.save_as_a_lambda(customer)
        for customer in self.CUSTOMERS:
            self.save(customer)
        self.assertEqual(self.without_vectors(), set())
        self.assertEqual({self.index.count(customer, self.spec, "memory") for customer in self.CUSTOMERS}, {1})
        self.index.delete(self.CUSTOMERS[0], "memory", keys=["one-key"])
        self.assertEqual(self.without_vectors(), {self.CUSTOMERS[0]})


@unittest.skipUnless(HAS_PYMILVUS, "pymilvus is not installed")
class OneKeyOfManyCustomersFakeTest(_OneKeyOfManyCustomers, unittest.TestCase):
    def connect(self):
        return FakeMilvus()


@unittest.skipUnless(HAS_PYMILVUS and MILVUS_URI, "RAG_TEST_MILVUS_URI names no Milvus server")
class OneKeyOfManyCustomersMilvusServerTest(_OneKeyOfManyCustomers, unittest.TestCase):
    def connect(self):
        from pymilvus import MilvusClient

        client = MilvusClient(uri=MILVUS_URI, token=os.environ.get("RAG_TEST_MILVUS_TOKEN", ""))
        self.addCleanup(client.close)
        return client


@unittest.skipUnless(HAS_PYMILVUS and MILVUS_URI, "RAG_TEST_MILVUS_URI names no Milvus server")
class FirstWritesAtOnceMilvusServerTest(unittest.TestCase):
    """Customers whose first items arrive while the collection for them is being made."""

    def test_every_one_of_them_is_stored(self):
        from pymilvus import MilvusClient

        client = MilvusClient(uri=MILVUS_URI, token=os.environ.get("RAG_TEST_MILVUS_TOKEN", ""))
        self.addCleanup(client.close)
        name = f"first-{uuid.uuid4().hex[:10]}"
        spec = replace(_spec(), id=f"voyage/{name}", name=name)
        self.addCleanup(lambda: client.drop_collection(f"memory_{name.replace('-', '_')}"))
        index = ZillizVectors(lambda partition: client, consistency_level="Strong")
        customers = [f"CU-FIRST-{n:02d}" for n in range(24)]
        errors = []

        def write(n):
            time.sleep(n * 0.06)
            try:
                index.upsert(customers[n], "memory", spec, [_row("memory", "one-key", 0, "text", [1.0, 0.0, 0.0, 0.0])])
            except Exception as e:
                errors.append(e)

        writers = [threading.Thread(target=write, args=(n,)) for n in range(len(customers))]
        for writer in writers:
            writer.start()
        for writer in writers:
            writer.join()
        self.assertEqual(errors, [])
        self.assertEqual([index.count(customer, spec, "memory") for customer in customers], [1] * len(customers))


@unittest.skipUnless(HAS_PYMILVUS, "pymilvus is not installed")
class RequestTest(unittest.TestCase):
    """What reaches the cluster, call by call."""

    def setUp(self):
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        self.client = FakeMilvus()
        self.index = ZillizVectors(lambda partition: self.client)
        self.spec = _spec()

    def _write(self, partition=P1, kind="memory", keys=("a",), spec=None):
        rows = [_row(kind, key, 0, "text", [1.0, float(i), 0.0, 0.0]) for i, key in enumerate(keys)]
        return self.index.upsert(partition, kind, spec or self.spec, rows)

    def _calls(self, *names):
        return [(name, kwargs) for name, kwargs in self.client.calls if name in names]

    def test_a_first_write_creates_then_deletes_then_inserts(self):
        self._write(keys=("a", "b"))
        self.assertEqual([name for name, _ in self.client.calls], ["has_collection", "create_collection", "delete", "insert"])
        (_, created), (_, deleted), (_, inserted) = self._calls("create_collection", "delete", "insert")
        self.assertEqual(created["collection_name"], "memory_voyage_4_large")
        self.assertEqual(deleted, {"collection_name": "memory_voyage_4_large",
                                   "filter": f'customer_id == "{P1}" and (memory_key in ["a", "b"])',
                                   "timeout": deleted["timeout"]})
        self.assertEqual([r["customer_id"] for r in inserted["data"]], [P1, P1])

    def test_a_search_asks_for_cosine_the_fields_and_the_tenant(self):
        self._write(kind="conversation")
        self.client.calls.clear()
        self.index.search(P1, self.spec, [1.0, 0.0, 0.0, 0.0], kinds=["conversation"], parents=["conv-1", 'c"2'], top_k=7)
        (_, sent), = self._calls("search")
        self.assertEqual(sent["collection_name"], "conversation_voyage_4_large")
        self.assertEqual(sent["filter"], f'customer_id == "{P1}" and (conversation_key in ["conv-1", "c\\"2"])')
        self.assertEqual(sent["limit"], 7)
        self.assertEqual(sent["search_params"], {"metric_type": "COSINE"})
        self.assertEqual(set(sent["output_fields"]), {"message_key", "conversation_key", "title", "client", "created_at"})
        self.assertNotIn("consistency_level", sent)

    def test_search_params_are_the_hosts_and_the_metric_is_not(self):
        index = ZillizVectors(lambda partition: self.client, search_params={"metric_type": "L2", "params": {"level": 3}})
        self._write()
        index.search(P1, self.spec, [1.0, 0.0, 0.0, 0.0])
        self.assertEqual(self._calls("search")[0][1]["search_params"], {"metric_type": "COSINE", "params": {"level": 3}})

    def test_every_filter_sent_is_scoped_and_passes_the_platform_guard(self):
        from encoding_library.utils.vector_db import TenantGuardedClient

        index = ZillizVectors(lambda partition: TenantGuardedClient(self.client, partition, "cluster-test"))
        for kind in DEFAULT_KINDS:
            index.upsert(P1, kind, self.spec, [_row(kind, key or "k", 0, "t", [1.0, 0.0, 0.0, 0.0]) for key in AWKWARD])
        index.search(P1, self.spec, [1.0, 0.0, 0.0, 0.0])
        index.search(P1, self.spec, [1.0, 0.0, 0.0, 0.0], parents=AWKWARD)
        index.count(P1, self.spec)
        index.models(P1)
        for kind in DEFAULT_KINDS:
            index.delete_outdated(P1, kind, {key: CurrentText(9, ["x"]) for key in AWKWARD if key},
                                  besides=self.EARLIER.id, sure=lambda: True)
        index.texts(P1, [ChunkRef(P1, kind, key, n) for kind in DEFAULT_KINDS for key in AWKWARD if key for n in (0, 1)],
                    self.spec)
        index.delete(P1, "memory", keys=AWKWARD)
        index.delete(P1)
        filters = [kwargs["filter"] for _, kwargs in self._calls("search", "query", "delete")]
        self.assertTrue(filters)
        for sent in filters:
            self.assertTrue(sent == f'customer_id == "{P1}"' or sent.startswith(f'customer_id == "{P1}" and ('), sent)

    def test_a_client_issued_to_another_customer_is_refused_by_the_guard(self):
        from encoding_library.utils.vector_db import TenantGuardedClient, TenantIsolationError

        self._write()
        index = ZillizVectors(lambda partition: TenantGuardedClient(self.client, P2, "cluster-test"))
        for call in (lambda: index.search(P1, self.spec, [1.0, 0.0, 0.0, 0.0]), lambda: index.count(P1, self.spec),
                     lambda: index.models(P1),
                     lambda: index.delete_outdated(P1, "memory", {"a": CurrentText(2, ["x"])}, besides=self.EARLIER.id,
                                                   sure=lambda: True),
                     lambda: index.texts(P1, [ChunkRef(P1, "memory", "a", 0)], self.spec),
                     lambda: index.delete(P1), lambda: index.delete(P1, "memory", keys=["a"]),
                     lambda: index.upsert(P1, "memory", self.spec, [_row("memory", "a", 0, "t", [1.0, 0.0, 0.0, 0.0])])):
            with self.assertRaises(TenantIsolationError):
                call()
        self.assertEqual(self.index.count(P1, self.spec), 1)

    def test_keys_too_many_or_too_long_for_one_filter_go_in_several(self):
        from encoding_library.utils.vector_db import TenantGuardedClient

        index = ZillizVectors(lambda partition: TenantGuardedClient(self.client, partition, "cluster-test"))
        keys = [f"{n:04d}" + 'k"' * 100 for n in range(700)]
        rows = [_row("memory", key, 0, "t", [1.0, 0.0, 0.0, 0.0]) for key in keys]
        self.assertEqual(index.upsert(P1, "memory", self.spec, rows), 700)
        self.assertEqual(index.upsert(P1, "memory", self.spec, rows), 700)
        self.assertEqual(index.count(P1, self.spec), 700)
        self.client.calls.clear()
        self.assertEqual(index.delete(P1, "memory", keys=keys), 700)
        sent = [kwargs["filter"] for _, kwargs in self._calls("delete")]
        self.assertGreater(len(sent), 2)
        self.assertLessEqual(max(map(len, sent)), zilliz.DEFAULT_MAX_FILTER_CHARS)

    # --- models ------------------------------------------------------------------
    EARLIER = _spec("text-embedding-3-small", id="openai/text-embedding-3-small", vendor="openai")

    def test_a_shared_clusters_models_are_a_customers_only_with_a_row_of_theirs(self):
        from encoding_library.utils.vector_db import TenantGuardedClient

        index = ZillizVectors(lambda partition: TenantGuardedClient(self.client, partition, "cluster-test"))
        self._write()
        self._write(P2, spec=self.EARLIER)
        self._write(P2, kind="part", spec=self.EARLIER)
        self.assertEqual(index.models(P1), [self.spec.id])
        self.assertEqual(index.models(P2), [self.EARLIER.id])
        self.assertEqual((index.models(P2, kinds=["part"]), index.models(P2, kinds=["instruction"])), ([self.EARLIER.id], []))

    def test_a_model_left_out_costs_no_request_and_another_one_row_and_its_description(self):
        for kind in ("conversation", "memory", "part"):
            self._write(kind=kind)
        self.client.calls.clear()
        self.assertEqual(self.index.models(P1, besides=[self.spec.id]), [])
        self.assertEqual([name for name, _ in self.client.calls], ["list_collections"])
        for kind in ("conversation", "memory", "part"):
            self._write(kind=kind, spec=self.EARLIER)
        self.client.calls.clear()
        self.assertEqual(self.index.models(P1, besides=[self.spec.id]), [self.EARLIER.id])
        self.assertEqual([name for name, _ in self.client.calls], ["list_collections", "query", "describe_collection"])
        (_, sent), = self._calls("query")
        self.assertEqual((sent["limit"], sent["output_fields"]), (1, ["id"]))

    def test_a_save_costs_one_list_and_one_question_for_each_other_model(self):
        self._write()
        items = {"a": CurrentText(1, ["text"])}
        for earlier, expected in ((False, ["list_collections"]), (True, ["list_collections", "query"])):
            if earlier:
                self._write(spec=self.EARLIER)
            self.client.calls.clear()
            self.index.delete_outdated(P1, "memory", items, besides=self.spec.id, sure=lambda: False)
            self.assertEqual([name for name, _ in self.client.calls], expected)

    def test_a_collection_that_names_no_model_has_the_hosts_only_when_it_is_named_by_it(self):
        self._write(kind="memory")
        self._write(kind="conversation", spec=self.EARLIER)
        described = self.client.describe_collection
        self.client.describe_collection = lambda name, **kw: {**described(name, **kw), "description": ""}
        self.assertEqual(self.index.models(P1), [])
        index = ZillizVectors(lambda partition: self.client, undescribed_model=self.spec.id)
        self.assertEqual(index.models(P1), [self.spec.id])

    def test_a_search_over_many_parents_and_scopes_answers_as_one_filter_would(self):
        kinds = {"conversation": replace(DEFAULT_KINDS["conversation"], scope_field="scope")}
        whole = ZillizVectors(lambda partition: self.client, kinds)
        cut = ZillizVectors(lambda partition: self.client, kinds, max_filter_chars=130)
        rows = [replace(_row("conversation", f"m-{n:02d}", 0, "t", [1.0, n / 10, 0.0, 0.0]), parent=f"c-{n}",
                        scope=f"s-{n % 5}") for n in range(20)]
        whole.upsert(P1, "conversation", self.spec, rows)
        asked = {"parents": [f"c-{n}" for n in range(16)], "scopes": ["s-0", "s-1", "s-2", "s-3"], "top_k": 9,
                 "keys": [f"m-{n:02d}" for n in range(1, 19)]}
        expected = whole.search(P1, self.spec, [1.0, 0.0, 0.0, 0.0], **asked)
        self.assertEqual(len(expected), 9)
        self.client.calls.clear()
        self.assertEqual(cut.search(P1, self.spec, [1.0, 0.0, 0.0, 0.0], **asked), expected)
        sent = [kwargs["filter"] for _, kwargs in self._calls("search")]
        self.assertGreater(len(sent), 8)
        self.assertEqual(len(sent), len(set(sent)))

    def test_a_long_key_list_takes_the_room_the_short_conditions_leave(self):
        from encoding_library.utils.vector_db import TenantGuardedClient

        index = ZillizVectors(lambda partition: TenantGuardedClient(self.client, partition, "cluster-test"))
        index.upsert(P1, "conversation", self.spec, [_row("conversation", "m", 0, "t", [1.0, 0.0, 0.0, 0.0])])
        self.client.calls.clear()
        keys = [str(uuid.UUID(int=n)) for n in range(5000)]
        index.search(P1, self.spec, [1.0, 0.0, 0.0, 0.0], kinds=["conversation"], keys=keys, parents=["conv-1"])
        sent = [kwargs["filter"] for _, kwargs in self._calls("search")]
        self.assertEqual(len(sent), 4)
        asked = []
        for expression in sent:
            self.assertLessEqual(len(expression), zilliz.DEFAULT_MAX_FILTER_CHARS)
            self.assertTrue(expression.startswith(f'customer_id == "{P1}" and (message_key in ["'), expression[:80])
            self.assertTrue(expression.endswith('"] and conversation_key in ["conv-1"])'), expression[-60:])
            asked += expression.split("message_key in [")[1].split("]")[0].replace('"', "").split(", ")
        self.assertEqual(asked, keys)

    def test_texts_are_asked_for_by_id_in_both_spellings_within_the_tenant(self):
        self._write(keys=("a", 'b"c'))
        self.client.calls.clear()
        refs = [ChunkRef(P1, "memory", 'b"c', 0)]
        self.assertEqual(self.index.texts(P1, refs, self.spec), {refs[0]: "text"})
        (_, sent), = self._calls("query")
        self.assertEqual(sent["filter"], f'customer_id == "{P1}" and (id in ["{zilliz.chunk_id(P1, "b", 0)[:-3]}b\\"c_0",'
                                         ' "b\\"c_0", "b\\"c#0", "memory:b\\"c#0", "b\\"c"])')
        self.assertEqual(sent["output_fields"], ["id", "memory_key", "note_value"])

    def test_a_row_the_filter_let_through_for_another_chunk_is_not_answered(self):
        self._write(keys=("a", "b"))
        self.client.query = lambda **kwargs: [dict(row) for row in self.client.collections["memory_voyage_4_large"].rows]
        ref = ChunkRef(P1, "memory", "a", 0)
        self.assertEqual(self.index.texts(P1, [ref], self.spec), {ref: "text"})

    def test_a_chunk_stored_twice_takes_one_place_of_top_k(self):
        self.index.upsert(P1, "instruction", self.spec, [_row("instruction", "twice", n, "t", [1.0, n / 10, 0.0, 0.0]) for n in range(2)])
        _lambda_write(self.client, "instruction", "twice", [("t", [1.0, n / 10, 0.0, 0.0]) for n in range(2)])
        self.index.upsert(P1, "memory", self.spec, [_row("memory", f"m{n}", 0, "t", [1.0, 0.5 + n, 0.0, 0.0])
                                                    for n in range(3)])
        hits = self.index.search(P1, self.spec, [1.0, 0.0, 0.0, 0.0], top_k=4)
        self.assertEqual([(h.ref.key, h.ref.n) for h in hits], [("twice", 0), ("twice", 1), ("m0", 0), ("m1", 0)])

    def test_rows_are_inserted_in_batches(self):
        index = ZillizVectors(lambda partition: self.client, insert_batch=2)
        rows = [_row("memory", "a", n, "t", [1.0, 0.0, 0.0, 0.0]) for n in range(5)]
        self.assertEqual(index.upsert(P1, "memory", self.spec, rows), 5)
        self.assertEqual([len(kwargs["data"]) for _, kwargs in self._calls("insert")], [2, 2, 1])
        self.assertEqual(len(self._calls("delete")), 1)

    def test_a_lost_creation_race_writes_into_the_winners_collection(self):
        client = self.client

        class Raced:
            def __getattr__(self, name):
                return getattr(client, name)

            def create_collection(self, **kwargs):
                _lambda_write(client, "memory", "theirs", [("t", [1.0, 0.0, 0.0, 0.0])])
                raise RuntimeError("the collection exists")

        index = ZillizVectors(lambda partition: Raced())
        self.assertEqual(index.upsert(P1, "memory", self.spec, [_row("memory", "mine", 0, "t", [1.0, 0.0, 0.0, 0.0])]), 1)
        self.assertEqual(self.index.count(P1, self.spec), 2)

    def _refusing_deletes(self, times, code):
        client, refused = self.client, []

        class Refusing:
            def __getattr__(self, name):
                return getattr(client, name)

            def delete(self, **kwargs):
                if len(refused) < times:
                    refused.append(kwargs)
                    error = RuntimeError("refused")
                    error.code = code
                    raise error
                return client.delete(**kwargs)

        return Refusing(), refused

    def test_a_write_waits_for_a_collection_another_writer_is_still_creating(self):
        self._write(keys=("a", "b"))
        for write in (lambda index: index.upsert(P1, "memory", self.spec, [_row("memory", "a", 0, "t", [1.0, 0.0, 0.0, 0.0])]),
                      lambda index: index.delete(P1, "memory", keys=["b"])):
            client, refused = self._refusing_deletes(3, zilliz.NOT_LOADED)
            self.assertEqual(write(ZillizVectors(lambda partition: client)), 1)
            self.assertEqual(len(refused), 3)
        self.assertEqual(self.index.count(P1, self.spec), 1)

    def test_it_waits_no_longer_than_it_was_told_and_for_no_other_error(self):
        self._write()
        for code, wait, calls in ((zilliz.NOT_LOADED, 0.2, 3), (zilliz.NOT_LOADED, 0, 1), (7, 30, 1), (None, 30, 1)):
            client, refused = self._refusing_deletes(10 ** 6, code)
            index = ZillizVectors(lambda partition: client, load_wait_seconds=wait)
            with self.assertRaisesRegex(RuntimeError, "refused"):
                index.upsert(P1, "memory", self.spec, [_row("memory", "a", 0, "t", [1.0, 0.0, 0.0, 0.0])])
            self.assertLessEqual(len(refused), calls)
        self.assertEqual(self.index.count(P1, self.spec), 1)

    def test_a_collection_that_cannot_be_created_fails_the_write(self):
        client = self.client

        class Refusing:
            def __getattr__(self, name):
                return getattr(client, name)

            def create_collection(self, **kwargs):
                raise RuntimeError("quota")

        index = ZillizVectors(lambda partition: Refusing())
        with self.assertRaises(RuntimeError):
            index.upsert(P1, "memory", self.spec, [_row("memory", "a", 0, "t", [1.0, 0.0, 0.0, 0.0])])
        self.assertEqual(self._calls("insert"), [])

    # --- partitions --------------------------------------------------------------
    def test_only_the_cluster_of_the_partition_asked_is_ever_opened(self):
        clients, asked = {P1: FakeMilvus(), P2: FakeMilvus()}, []

        def client_for(partition):
            asked.append(partition)
            return clients[partition]

        index = ZillizVectors(client_for)
        index.upsert(P1, "memory", self.spec, [_row("memory", "mine", 0, "t", [1.0, 0.1, 0.0, 0.0])])
        index.upsert(P2, "memory", self.spec, [_row("memory", "theirs", 0, "t", [1.0, 0.0, 0.0, 0.0])])
        asked.clear()
        clients[P2].calls.clear()
        theirs = ChunkRef(P2, "memory", "theirs", 0)
        self.assertEqual([h.ref.key for h in index.search(P1, self.spec, [1.0, 0.0, 0.0, 0.0], keys=["mine", "theirs"])], ["mine"])
        self.assertEqual(index.texts(P1, [theirs, ChunkRef(P1, "memory", "mine", 0)], self.spec), {ChunkRef(P1, "memory", "mine", 0): "t"})
        self.assertEqual(index.texts(P1, [theirs], self.spec), {})
        self.assertEqual((set(asked), clients[P2].calls), ({P1}, []))
        clients[P1].calls.clear()
        self.assertEqual(index.texts(P1, [ChunkRef(P2, "memory", "mine", 0)], self.spec), {})
        self.assertEqual(clients[P1].calls, [])

    def test_a_call_without_a_usable_partition_never_reaches_a_cluster(self):
        self._write()
        self.client.calls.clear()
        for partition in ("", "   ", None, "x" * 65, "é" * 40):
            for call in (lambda p: self.index.search(p, self.spec, [1.0, 0.0, 0.0, 0.0]),
                         lambda p: self.index.texts(p, [ChunkRef(P1, "memory", "a", 0)], self.spec),
                         lambda p: self.index.count(p, self.spec), lambda p: self.index.delete(p),
                         lambda p: self.index.delete(p, "memory", keys=["a"]),
                         lambda p: self.index.describe("memory", self.spec, partition=p),
                         lambda p: self.index.upsert(p, "memory", self.spec, [_row("memory", "a", 0, "t", [1.0, 0.0, 0.0, 0.0])])):
                with self.assertRaises(ValueError):
                    call(partition)
        self.assertEqual(self.client.calls, [])

    # --- kinds and models ---------------------------------------------------------
    def _exchanges(self, count):
        rows = [replace(_row("conversation", f"m-{n:03d}", 0, "t", [1.0, n / 100, 0.0, 0.0]), parent=f"c-{n % 2}",
                        scope="chat") for n in range(count)]
        self.index.upsert(P1, "conversation", self.spec, rows)
        self.client.calls.clear()

    def test_a_filter_the_kind_does_not_record_is_left_out_and_more_candidates_answered(self):
        self._exchanges(30)
        self.assertNotIn("scope", self.client.collections["conversation_voyage_4_large"].rows[0])
        hits = self.index.search(P1, self.spec, [1.0, 0.0, 0.0, 0.0], kinds=["conversation"], scopes=["chat"], top_k=5)
        self.assertEqual([h.ref.key for h in hits], [f"m-{n:03d}" for n in range(5 * zilliz.UNRECORDED_OVERFETCH)])
        self.assertEqual({h.scope for h in hits}, {None})
        (_, sent), = self._calls("search")
        self.assertEqual((sent["filter"], sent["limit"]), (f'customer_id == "{P1}"', 5 * zilliz.UNRECORDED_OVERFETCH))

    def test_the_tenant_the_keys_and_a_recorded_parent_are_never_left_out(self):
        self._exchanges(30)
        self.index.upsert(P2, "conversation", self.spec, [_row("conversation", "m-001", 0, "t", [1.0, 0.0, 0.0, 0.0])])
        self.client.calls.clear()
        hits = self.index.search(P1, self.spec, [1.0, 0.0, 0.0, 0.0], kinds=["conversation"], scopes=["build"],
                                 parents=["c-1"], keys=["m-001", "m-002", "m-003"])
        self.assertEqual([(h.ref.partition, h.ref.key, h.parent, h.scope) for h in hits],
                         [(P1, "m-001", "c-1", None), (P1, "m-003", "c-1", None)])
        (_, sent), = self._calls("search")
        self.assertEqual(sent["filter"], f'customer_id == "{P1}" and (message_key in ["m-001", "m-002", "m-003"]'
                                         ' and conversation_key in ["c-1"])')

    def test_a_kind_that_records_the_field_is_still_cut_at_top_k_beside_one_that_does_not(self):
        self._exchanges(30)
        self.index.upsert(P1, "memory", self.spec, [_row("memory", f"n-{n:03d}", 0, "t", [1.0, n / 100, 0.0, 0.0])
                                                  for n in range(30)])
        hits = self.index.search(P1, self.spec, [1.0, 0.0, 0.0, 0.0], parents=["c-0"], top_k=3)
        kinds = [h.ref.kind for h in hits]
        self.assertEqual((kinds.count("conversation"), kinds.count("memory")), (3, 3 * zilliz.UNRECORDED_OVERFETCH))
        self.assertEqual({h.parent for h in hits if h.ref.kind == "conversation"}, {"c-0"})
        self.assertEqual(hits, sorted(hits, key=nearness))

    def test_an_empty_filter_matches_nothing_whether_or_not_it_is_recorded(self):
        self._exchanges(3)
        for empty in ({"scopes": []}, {"parents": []}, {"kinds": []}, {"keys": []}):
            self.assertEqual(self.index.search(P1, self.spec, [1.0, 0.0, 0.0, 0.0], **empty), [])
        self.assertEqual(self._calls("search"), [])

    def test_the_wider_search_stays_within_milvuss_own_ceiling(self):
        self._exchanges(3)
        self.index.search(P1, self.spec, [1.0, 0.0, 0.0, 0.0], scopes=["chat"], top_k=zilliz.MAX_TOP_K)
        self.assertEqual(self._calls("search")[0][1]["limit"], zilliz.MAX_TOP_K)

    def test_a_kind_nobody_registered_is_refused_on_write_and_empty_on_read(self):
        with self.assertRaises(ValueError):
            self.index.upsert(P1, "email", self.spec, [VectorRow("a", 0, [1.0, 0.0, 0.0, 0.0])])
        self.assertEqual(self.index.count(P1, self.spec, "email"), 0)
        self.assertEqual(self.index.delete(P1, "email"), 0)
        self.assertIsNone(self.index.describe("email", self.spec, partition=P1))

    def test_a_partitions_delete_reaches_every_model_and_only_registered_collections(self):
        self._write()
        self._write(kind="memory", spec=_spec("voyage-context-4"))
        for name in ("email_voyage_4_large", "CU-1_memory_voyage_4", "memoryarchive", "unrelated"):
            self.client.collections[name] = self.client.collections["memory_voyage_4_large"]
        self.client.calls.clear()
        self.assertEqual(self.index.delete(P1), 2)
        self.assertEqual({kwargs["collection_name"] for _, kwargs in self._calls("delete")},
                         {"memory_voyage_4_large", "memory_voyage_context_4"})

    def test_a_partitions_delete_empties_the_notes_and_nothing_else_touches_them(self):
        """Notes are gone; what was stored of them goes with its customer."""
        notes = ZillizVectors(lambda partition: self.client, {"note": ZillizKind("notes", "note_key")})
        others = _spec("voyage-context-4")
        for partition, spec in ((P1, self.spec), (P1, others), (P2, self.spec)):
            notes.upsert(partition, "note", spec, [VectorRow("n1", 0, [1.0, 0.0, 0.0, 0.0], text="an old note")])
        self._write()
        self.assertEqual([h.ref.kind for h in self.index.search(P1, self.spec, [1.0, 0.0, 0.0, 0.0])], ["memory"])
        self.assertEqual(self.index.count(P1, self.spec), 1)
        self.assertEqual((self.index.delete(P1, "memory"), notes.count(P1, self.spec)), (1, 1))
        self.assertEqual((self.index.delete(P1, model=others.id), notes.count(P1, self.spec)), (1, 1))
        self.assertEqual((self.index.delete(P1), notes.count(P1, self.spec), notes.count(P2, self.spec)), (1, 0, 1))
        with self.assertRaises(ValueError):
            self.index.upsert(P1, "note", self.spec, [VectorRow("n1", 0, [1.0, 0.0, 0.0, 0.0])])

    def test_a_token_that_starts_another_does_not_own_its_collections(self):
        kinds = {"memory": ZillizKind("memory", "memory_key"), "shared": ZillizKind("memory_shared", "memory_key")}
        index = ZillizVectors(lambda partition: self.client, kinds)
        for kind in kinds:
            index.upsert(P1, kind, self.spec, [VectorRow("a", 0, [1.0, 0.0, 0.0, 0.0])])
        self.assertEqual(index.delete(P1, "memory"), 1)
        self.assertEqual((index.count(P1, self.spec, "memory"), index.count(P1, self.spec, "shared")), (0, 1))

    # --- what is refused, what is logged ---------------------------------------------
    def test_the_longest_key_the_field_takes_is_stored_and_a_longer_one_refused_whole(self):
        long = ["k" * 256, "日" * 85, "k" * 255 + "j"]
        self.assertEqual(self._write(keys=long), 3)
        self.assertEqual({h.ref.key for h in self.index.search(P1, self.spec, [1.0, 0.0, 0.0, 0.0])}, set(long))
        self.assertEqual(self.index.texts(P1, [ChunkRef(P1, "memory", key, 0) for key in long], self.spec),
                         {ChunkRef(P1, "memory", key, 0): "text" for key in long})
        self.assertEqual(self.index.delete(P1, "memory", keys=long[:1]), 1)
        self.client.calls.clear()
        for key in ("", "k" * 257, "日" * 86):
            with self.assertRaises(ValueError):
                self.index.upsert(P1, "memory", self.spec, [VectorRow("fine", 0, [1.0, 0.0, 0.0, 0.0]),
                                                          VectorRow(key, 0, [1.0, 0.0, 0.0, 0.0])])
        self.assertEqual(self.client.calls, [])

    def test_a_mismatch_is_logged_by_code_without_the_partition_or_the_text(self):
        self._write()
        with self.assertLogs("encoding_library.adapters.zilliz", level="WARNING") as logs:
            self._write(keys=("secret-key",), spec=_spec(revision="r2"))
        self.assertEqual(len(logs.output), 1)
        self.assertIn("collection_param_mismatch adapter=zilliz kind=memory code=revision", logs.output[0])
        for private in (P1, "secret-key", "text"):
            self.assertNotIn(private, logs.output[0])

    def test_a_refusal_names_no_customer(self):
        for call in (lambda: self.index.upsert(P1, "email", self.spec, []), lambda: self.index.count("x" * 65, self.spec),
                     lambda: self.index.upsert(P1, "memory", self.spec, [VectorRow("secret-key", 0, [1.0])])):
            with self.assertRaises(ValueError) as refused:
                call()
            for private in (P1, "x" * 65, "secret-key"):
                self.assertNotIn(private, str(refused.exception))


if __name__ == "__main__":
    unittest.main()
